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
 * with the generic reason the protocol sends — never with details. A
 * connection authenticated with a `read` API token is always `readOnly`,
 * whatever role its owner holds (card F4).
 *
 * Persistence is the `page_collab_state.ydoc` blob (card 05): the document
 * is loaded with `Y.applyUpdate` from that row, or seeded from
 * `pages.content_json` when no row exists yet; changes are written back
 * debounced (2 s, hard cap 10 s) as an upsert.
 *
 * Card 23b adds the warm-document policy: a document stays loaded for
 * `IDLE_UNLOAD_MS` after its last client leaves (spec 04), the loaded count
 * is logged whenever it changes, `maxLoadedDocuments` (COLLAB_MAX_DOCS)
 * evicts the least recently used unloaded document as a memory guard, and
 * `onClose` stores everything pending before the database pool goes away.
 * Server-side changes themselves live in `live.ts`.
 */
import { Server } from '@hocuspocus/server';
import type { Document as LoadedDocument } from '@hocuspocus/server';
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
import { bindLiveHandle, unbindLiveHandle } from './live.js';
import type { LiveHandle } from './live.js';

/** Collaborative documents are `page:<pageId>` — nothing else (spec 04). */
const PAGE_PREFIX = 'page:';
/** `pages.id` is varchar(36); reject oversized junk before touching the database. */
const MAX_PAGE_ID_LENGTH = 64;

/** Debounce for `onStoreDocument` writes (spec 04: two seconds). */
export const STORE_DEBOUNCE_MS = 2_000;
/** Hard cap for the debounce while clients keep typing (spec 04: ten seconds). */
export const STORE_MAX_DEBOUNCE_MS = 10_000;

/** A document unloads this long after its last client disconnected (spec 04:
 * "Documents unload 60 s after the last client leaves"); the pending store is
 * flushed first. */
export const IDLE_UNLOAD_MS = 60_000;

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

/** Knobs beyond the environment, used by tests: `idleUnloadMs` shortens the
 * warm-document window, `ref` receives the server instance once built. */
export interface CollabOptions {
  idleUnloadMs?: number;
  ref?: { current?: Server<CollabContext> };
}

export interface CollabDeps extends CollabOptions {
  db: Kysely<Database>;
  /** Same builder the HTTP routes use, so cookie/token semantics are identical. */
  buildContext: BuildContext;
  logger: FastifyBaseLogger;
  /** Memory guard (COLLAB_MAX_DOCS, default 200): when more documents are
   * loaded, the least recently used one without connections is stored and
   * evicted. */
  maxLoadedDocuments: number;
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
  const { db, buildContext, logger, maxLoadedDocuments, idleUnloadMs, ref } = deps;

  /** Uniform wire rejection; details stay in the server log only. */
  const reject = (detail: string): Error => {
    logger.debug({ detail }, 'collab connection rejected');
    return new Error('collab: rejected');
  };

  // ---- Warm-document state (card 23b) -------------------------------------
  // Hocuspocus would unload a document the moment its last connection goes
  // away or a store completes. Spec 04 wants 60 s of warm state instead, so
  // those attempts are gated (see `core.unloadDocument` below); the only
  // unloads that ever run are ours: the idle timer, the LRU guard and the
  // shutdown sweep.
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Last time a document was connected/changed/loaded — the LRU clock. */
  const touched = new Map<string, number>();
  const forceUnload = new Set<string>();
  const idleMs = idleUnloadMs ?? IDLE_UNLOAD_MS;
  let lastLoggedCount = -1;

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
      if (role !== 'editor' && role !== 'admin' && role !== 'reader') {
        throw reject('no access to page');
      }
      // Read-only connections (card F4): the `reader` role per permission,
      // and every connection authenticated with a `read` API token — on the
      // server side, so no client can turn it into a writer.
      if (role === 'reader' || ctx.tokenAccess === 'read') {
        payload.connectionConfig.readOnly = true;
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

    // ---- Warm-document policy (card 23b) ------------------------------------
    // A client that connects again within the idle window cancels the unload.
    connected: async ({ documentName }) => {
      cancelIdleUnload(documentName);
      touch(documentName);
    },

    onChange: async ({ documentName }) => {
      touch(documentName);
    },

    afterLoadDocument: async ({ documentName }) => {
      touch(documentName);
      // The instance map receives the document only after the load promise
      // resolves, so counting and the LRU guard tick one macrotask later;
      // neither may ever throw here (the library would drop the document).
      const tick = setTimeout(() => {
        logLoadedCount();
        void enforceLoadedLimit().catch((error: unknown) => {
          logger.error({ err: error }, 'collab: memory guard failed');
        });
      }, 0);
      tick.unref();
    },

    afterUnloadDocument: async ({ documentName }) => {
      cancelIdleUnload(documentName);
      touched.delete(documentName);
      logLoadedCount();
    },

    // Fires for websocket disconnects and for the synthetic disconnect of a
    // closing direct connection, whenever no connection is left.
    onDisconnect: async (payload) => {
      touch(payload.documentName);
      if (payload.document.getConnectionsCount() === 0) {
        armIdleUnload(payload.documentName);
      }
    },
  });

  // ---- Unload gate and memory guard (card 23b) ------------------------------
  const core = hocuspocus.hocuspocus;
  const unloadOriginal = core.unloadDocument.bind(core);
  // Every internal unload attempt (last connection gone, store completed,
  // direct-connection disconnect) ends here unless we explicitly allowed it;
  // `isShuttingDown` opens the gate so `destroy()`'s own pipeline works.
  core.unloadDocument = async (document: LoadedDocument): Promise<void> => {
    if (!forceUnload.has(document.name) && !core.isShuttingDown) {
      return;
    }
    await unloadOriginal(document);
  };

  function touch(documentName: string): void {
    touched.set(documentName, Date.now());
  }

  /** Debug-level log of the loaded-document count, only when it changed. */
  function logLoadedCount(): void {
    const count = core.getDocumentsCount();
    if (count !== lastLoggedCount) {
      lastLoggedCount = count;
      logger.debug({ documents: count }, 'collab: loaded documents changed');
    }
  }

  function cancelIdleUnload(documentName: string): void {
    const timer = idleTimers.get(documentName);
    if (timer !== undefined) {
      clearTimeout(timer);
      idleTimers.delete(documentName);
    }
  }

  function armIdleUnload(documentName: string): void {
    cancelIdleUnload(documentName);
    const timer = setTimeout(() => {
      idleTimers.delete(documentName);
      const document = core.documents.get(documentName);
      if (document === undefined || document.getConnectionsCount() > 0) {
        return; // gone already, or a client reconnected in the meantime
      }
      void (async () => {
        core.flushPendingStores(); // spec 04: store first
        await unloadNow(document);
        logLoadedCount();
      })().catch((error: unknown) => {
        logger.error({ err: error, documentName }, 'collab: idle unload failed');
      });
    }, idleMs);
    timer.unref();
    idleTimers.set(documentName, timer);
  }

  /**
   * One of our own unloads. `unloadOriginal` refuses while a store is still
   * in flight (Hocuspocus keeps the document for safety), so retry briefly
   * until the store settles — that is how "store first, then unload" works.
   */
  async function unloadNow(document: LoadedDocument): Promise<void> {
    forceUnload.add(document.name);
    try {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        await unloadOriginal(document);
        if (!core.documents.has(document.name)) {
          return;
        }
        if (document.getConnectionsCount() > 0) {
          return; // a client came back; its disconnect re-arms the timer
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 50).unref();
        });
      }
      logger.warn({ documentName: document.name }, 'collab: document stayed loaded');
    } finally {
      forceUnload.delete(document.name);
    }
  }

  /** COLLAB_MAX_DOCS memory guard: evict the least recently used document
   * that has no connections, storing it first. */
  let evicting = false;
  async function enforceLoadedLimit(): Promise<void> {
    if (evicting) {
      return;
    }
    evicting = true;
    try {
      while (core.getDocumentsCount() > maxLoadedDocuments) {
        let victim: LoadedDocument | undefined;
        let oldest = Number.POSITIVE_INFINITY;
        for (const document of core.documents.values()) {
          if (document.getConnectionsCount() > 0) {
            continue; // actively edited documents are never candidates
          }
          const stamp = touched.get(document.name) ?? 0;
          if (stamp < oldest) {
            oldest = stamp;
            victim = document;
          }
        }
        if (victim === undefined) {
          logger.debug(
            { loaded: core.getDocumentsCount(), limit: maxLoadedDocuments },
            'collab: over the document limit but nothing evictable',
          );
          return;
        }
        const name = victim.name;
        core.flushPendingStores(); // store first
        await unloadNow(victim);
        logLoadedCount();
        if (core.documents.has(name)) {
          return; // could not evict right now; the next load retries
        }
        logger.debug(
          { documentName: name, loaded: core.getDocumentsCount() },
          'collab: evicted document under COLLAB_MAX_DOCS',
        );
      }
    } finally {
      evicting = false;
    }
  }

  // Publish/MCP/import paths reach the live documents through live.ts.
  const liveHandle: LiveHandle = { server: hocuspocus, db };
  bindLiveHandle(liveHandle);

  // Flush pending stores and close sockets before `app.close()` destroys the
  // database pool: registered last, Fastify runs `onClose` in reverse order.
  app.addHook('onClose', async () => {
    unbindLiveHandle(liveHandle);
    for (const timer of idleTimers.values()) {
      clearTimeout(timer);
    }
    idleTimers.clear();
    // `destroy()` only unloads documents that its connection close or store
    // paths touch; a clean warm document would otherwise stay loaded forever.
    // The gate opens for the shutdown, so sweep the connection-less ones and
    // let `destroy()` store and close the rest.
    core.isShuttingDown = true;
    core.flushPendingStores();
    for (const document of [...core.documents.values()]) {
      if (document.getConnectionsCount() === 0) {
        await unloadNow(document);
      }
    }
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

  if (ref !== undefined) {
    ref.current = hocuspocus;
  }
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
