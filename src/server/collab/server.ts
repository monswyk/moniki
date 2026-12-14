/**
 * Real-time collaboration server (card 23, docs/spec/04-editor-collaboration.md).
 *
 * Runs Hocuspocus inside the existing Fastify app: the route `GET /collab`
 * upgrades through `@fastify/websocket` and hands the socket plus the upgrade
 * request to `hocuspocus.handleConnection`. Hocuspocus never opens its own
 * HTTP listener, process or port here — the plain `Server` wrapper is only
 * used for its hook pipeline, document cache and graceful `destroy()`, and
 * `listen()` is never called.
 *
 * Documents are named `page:<pageId>`; every other name is rejected.
 * Authentication reuses the HTTP context builder (session cookie on the
 * upgrade request, or an API token passed as the connection parameter
 * `token`), so sessions and tokens behave exactly like on the REST API.
 * Rights come from the permission engine (card 11): editor/admin get a
 * read-write connection, reader a `readOnly` one, everyone else is rejected
 * with the generic reason the protocol sends — never with details.
 *
 * Persistence is the `page_collab_state.ydoc` blob (card 05): the document
 * is loaded with `Y.applyUpdate` from that row, or seeded from
 * `pages.content_json` when no row exists yet; changes are written back
 * debounced (2 s, hard cap 10 s) as an upsert. Publishing stays untouched —
 * card 23b owns apply-to-live-document, publish and unload behaviour.
 */
import { Server } from '@hocuspocus/server';
import websocket from '@fastify/websocket';
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest, RawServerDefault } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Kysely } from 'kysely';
import * as Y from 'yjs';
import { prosemirrorJSONToYDoc } from 'y-prosemirror';
import type { RawData } from 'ws';
import { emptyDoc, getEditorSchema } from '../../shared/editor/schema.js';
import type { Database } from '../db/schema.js';
import { nowMs } from '../db/util.js';
import { scoped } from '../db/repositories/scoped.js';
import type { BuildContext } from '../http/routes.js';
import { effectiveRole } from '../permissions/engine.js';
import type { ServiceContext } from '../services/define.js';

/** Collaborative documents are `page:<pageId>` — nothing else (spec 04). */
const PAGE_PREFIX = 'page:';
/** `pages.id` is varchar(36); reject oversized junk before touching the database. */
const MAX_PAGE_ID_LENGTH = 64;

/** Debounce for `onStoreDocument` writes (spec 04: two seconds). */
export const STORE_DEBOUNCE_MS = 2_000;
/** Hard cap for the debounce while clients keep typing (spec 04: ten seconds). */
export const STORE_MAX_DEBOUNCE_MS = 10_000;

/**
 * Context carried by every collaboration connection. `upgradeRequest` is the
 * Fastify upgrade request injected through `handleConnection` and is the only
 * field that exists before authentication; after `onAuthenticate` resolved,
 * the authenticated identity fields are merged in by the hook pipeline and
 * used by the persistence hooks.
 */
export interface CollabContext {
  upgradeRequest?: FastifyRequest;
  tenantId?: string;
  userId?: string;
  pageId?: string;
}

export interface CollabDeps {
  db: Kysely<Database>;
  /** Same builder the HTTP routes use, so cookie/token semantics are identical. */
  buildContext: BuildContext;
  logger: FastifyBaseLogger;
}

/** Extract the page id from a document name, or throw a generic rejection. */
export function pageIdFromDocumentName(documentName: string): string {
  if (!documentName.startsWith(PAGE_PREFIX)) {
    throw new Error('collab: unsupported document name');
  }
  const pageId = documentName.slice(PAGE_PREFIX.length);
  if (pageId === '' || pageId.length > MAX_PAGE_ID_LENGTH) {
    throw new Error('collab: unsupported document name');
  }
  return pageId;
}

/**
 * The context builder reads exactly `headers`, `log`, `t` and `ip` from its
 * request. The upgrade request can carry the session cookie but not the
 * bearer header of the connection parameter, so the token path replays the
 * request through this narrow shim instead of mutating the real one.
 */
function requestWithBearer(request: FastifyRequest, token: string): FastifyRequest {
  return {
    headers: { ...request.headers, authorization: `Bearer ${token}` },
    log: request.log,
    t: request.t,
    ip: request.ip,
  } as FastifyRequest;
}

/** Replay the upgrade request as the WHATWG request Hocuspocus hooks expect. */
export function toWebRequest(request: FastifyRequest): Request {
  const headers: [string, string][] = [];
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.push([name, item]);
    } else if (value !== undefined) {
      headers.push([name, value]);
    }
  }
  // Hooks only read `url` (query parameters) and the headers; the origin
  // scheme only matters for the URL shape, so it mirrors the forwarded proto.
  const scheme = request.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  const host = request.headers.host ?? 'localhost';
  // Fastify v5 exposes the request target only on the raw Node request.
  return new Request(`${scheme}://${host}${request.raw.url ?? '/'}`, { headers });
}

/** Kysely yields driver buffers for `blob` columns; Yjs wants Uint8Array. */
function asUint8(value: Uint8Array): Uint8Array {
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/**
 * Build the collaboration instance and register its route on the app.
 * Returns the instance so tests (and later cards) can reach the internals;
 * the app's `onClose` hook flushes pending stores and closes connections
 * before the database pool goes away.
 */
export function registerCollab<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse<IncomingMessage>, Logger>,
  deps: CollabDeps,
): Server<CollabContext> {
  const { db, buildContext, logger } = deps;

  /** Uniform wire rejection; details stay in the server log only. */
  const reject = (detail: string): Error => {
    logger.debug({ detail }, 'collab connection rejected');
    return new Error('collab: rejected');
  };

  const hocuspocus = new Server<CollabContext>({
    name: 'moniki-collab',
    quiet: true,
    debounce: STORE_DEBOUNCE_MS,
    maxDebounce: STORE_MAX_DEBOUNCE_MS,

    onAuthenticate: async (payload) => {
      const pageId = pageIdFromDocumentName(payload.documentName);
      const request = payload.context.upgradeRequest;
      if (request === undefined) {
        // Only reachable by an integration bug, never by a client.
        throw reject('missing upgrade request');
      }
      const token = payload.requestParameters.get('token');
      const ctx = await buildContext(
        token === null || token === '' ? request : requestWithBearer(request, token),
      );
      if (ctx.user === null || ctx.tenantId === null) {
        throw reject(token === null ? 'anonymous session cookie' : 'invalid token');
      }
      // The page must belong to this tenant and must not be deleted; the
      // engine then decides between read-write, read-only and rejection.
      const live = await scoped(db, ctx.tenantId)
        .selectFrom('pages')
        .select('id')
        .where('id', '=', pageId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (live === undefined) {
        throw reject('page not in tenant or deleted');
      }
      const role = await effectiveRole(ctx as ServiceContext, { type: 'page', id: pageId });
      if (role === 'editor' || role === 'admin') {
        // read-write connection, nothing to change
      } else if (role === 'reader') {
        payload.connectionConfig.readOnly = true;
      } else {
        throw reject('no access to page');
      }
      return { tenantId: ctx.tenantId, userId: ctx.user.id, pageId };
    },

    onLoadDocument: async (payload) => {
      const { tenantId, pageId } = payload.context;
      if (tenantId === undefined || pageId === undefined) {
        throw reject('document loaded without an authenticated context');
      }
      const stored = await scoped(db, tenantId)
        .selectFrom('page_collab_state')
        .select('ydoc')
        .where('page_id', '=', pageId)
        .executeTakeFirst();
      const ydoc = stored?.ydoc;
      if (ydoc !== null && ydoc !== undefined) {
        Y.applyUpdate(payload.document, asUint8(ydoc));
        return;
      }
      // No collaboration state yet: start from the last published content.
      const page = await scoped(db, tenantId)
        .selectFrom('pages')
        .select('content_json')
        .where('id', '=', pageId)
        .executeTakeFirst();
      if (page === undefined) {
        throw reject('page row disappeared');
      }
      const json = page.content_json === null ? emptyDoc() : JSON.parse(page.content_json);
      const seeded = prosemirrorJSONToYDoc(getEditorSchema(), json, 'default');
      try {
        Y.applyUpdate(payload.document, Y.encodeStateAsUpdate(seeded));
      } finally {
        seeded.destroy();
      }
    },

    onStoreDocument: async (payload) => {
      const { tenantId, pageId } = payload.lastContext;
      if (tenantId === undefined || pageId === undefined) {
        // Cannot happen for connection-driven changes; log and drop rather
        // than throw, so a failed store does not pin the document in memory.
        logger.error({ documentName: payload.documentName }, 'collab store without context');
        return;
      }
      // Buffer view over the encoded update: `pg` and better-sqlite3 both
      // bind Buffer for blob/bytea columns.
      const update = Y.encodeStateAsUpdate(payload.document);
      const state = Buffer.from(update.buffer, update.byteOffset, update.byteLength);
      const updated = nowMs();
      // Portable upsert: select, then insert or update inside one transaction.
      await db.transaction().execute(async (trx) => {
        const dbx = scoped(trx, tenantId);
        const existing = await dbx
          .selectFrom('page_collab_state')
          .select('page_id')
          .where('page_id', '=', pageId)
          .executeTakeFirst();
        if (existing === undefined) {
          await dbx
            .insertInto('page_collab_state', {
              page_id: pageId,
              ydoc: state,
              updated_at: updated,
            })
            .execute();
        } else {
          await dbx
            .updateTable('page_collab_state')
            .set({ ydoc: state, updated_at: updated })
            .where('page_id', '=', pageId)
            .execute();
        }
      });
    },
  });

  // Flush pending stores and close sockets before `app.close()` destroys the
  // database pool: registered last, Fastify runs `onClose` in reverse order.
  app.addHook('onClose', async () => {
    await hocuspocus.destroy();
  });

  // The websocket plugin loads asynchronously; the route must be declared
  // AFTER it, or fastify's onRoute hook never marks it as a websocket route.
  app.register(async (instance) => {
    await instance.register(websocket);
    instance.get('/collab', { websocket: true }, (socket, request) => {
      const client = hocuspocus.hocuspocus.handleConnection(socket, toWebRequest(request), {
        upgradeRequest: request,
      });
      socket.on('message', (data: RawData) => {
        client.handleMessage(toBinary(data));
      });
      socket.on('close', (code: number, reason: Buffer) => {
        client.handleClose({ code, reason: reason.toString('utf8') });
      });
      // An error is always followed by `close`; handle it so the socket does
      // not crash the process as an unhandled 'error' event.
      socket.on('error', (error: Error) => {
        logger.debug({ err: error }, 'collab socket error');
      });
      // Hocuspocus measures idle time from incoming messages; a protocol-level
      // pong counts as liveness for silent but healthy clients.
      socket.on('pong', () => {
        client.touch();
      });
    });
  });

  return hocuspocus;
}

/** Normalise a `ws` message payload to a single Uint8Array. */
function toBinary(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (Buffer.isBuffer(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  // Text frames are not part of the Hocuspocus protocol; encode and let the
  // message receiver reject them.
  return new Uint8Array(Buffer.from(data, 'utf8'));
}
