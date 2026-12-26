/**
 * Server-side access to the live collaboration documents (card 23b,
 * docs/spec/04 "Collaboration" last bullet + "Publish and versions").
 *
 * `withLiveDoc` applies a change as a real Yjs transaction through a Hocuspocus
 * direct connection: when editors are connected they receive the change
 * immediately; when the document is not loaded yet, opening the connection
 * loads it (from `page_collab_state`, seeded from `pages.content_json`), the
 * transaction is applied, and disconnecting stores the result back.
 *
 * The handle is bound while `registerCollab` is active (src/server/collab/
 * server.ts) and released on `app.close()`. Without a bound handle this module
 * is inert — service unit tests and CLI runs still publish, they simply have
 * no live document to keep in sync.
 */

import { prosemirrorJSONToYDoc, yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import * as Y from 'yjs';
import type { Kysely } from 'kysely';
import type { JSONContent } from '@tiptap/core';

import { emptyDoc, getEditorSchema, validateDoc } from '../../shared/editor/schema.js';
import {
  PAGE_META_MAP,
  PAGE_META_STAMP_KEY,
  PAGE_META_STATUS_KEY,
} from '../../shared/page-meta.js';
import { scoped } from '../db/repositories/scoped.js';
import type { Database, PageStatus } from '../db/schema.js';
// Type-only imports: server.ts registers the handle exported here at runtime,
// so a value import in this direction would create a cycle.
import type { Server } from '@hocuspocus/server';
import type { CollabContext } from './server.js';

/** Same document naming as the collab server (`page:<pageId>`); kept local so
 * live.ts has no runtime edge into server.ts. */
function pageDocumentName(pageId: string): string {
  return `page:${pageId}`;
}

/** What `registerCollab` exposes for server-side document access. */
export interface LiveHandle {
  server: Server<CollabContext>;
  db: Kysely<Database>;
}

let bound: LiveHandle | null = null;

/** Called by `registerCollab` once the Hocuspocus server exists. */
export function bindLiveHandle(handle: LiveHandle): void {
  bound = handle;
}

/** Called from the Fastify `onClose` hook; only releases the matching handle
 * so a closing app never unbinds a newer one. */
export function unbindLiveHandle(handle: LiveHandle): void {
  if (bound === handle) {
    bound = null;
  }
}

/** True while this process has a collab server registered (card D4): the
 * shared live-write helper chooses between the direct-connection path and
 * storing the document as a `page_collab_state` row itself. */
export function isLiveBound(): boolean {
  return bound !== null;
}

/** Names of the currently loaded documents; empty when no collab server runs.
 * Used by the idle/LRU tests and as a cheap observability surface. */
export function peekLoadedDocumentNames(): string[] {
  return bound === null ? [] : [...bound.server.hocuspocus.documents.keys()];
}

/** How often `discardLiveDocuments` retries an unload while the document is
 * still busy (store debouncer or save mutex); mirrors the retry loop of the
 * idle unload in server.ts. */
const UNLOAD_RETRIES = 60;
const UNLOAD_RETRY_MS = 50;

/**
 * Drop the live documents of the given pages (card BR2, docs/spec/11
 * section 7 point 6): connected editors are disconnected, pending stores are
 * flushed and the in-memory documents are unloaded, so the next editor
 * session starts from the restored database state instead of a stale live
 * copy. Never throws: a document that refuses to unload after the retry
 * budget is left alone (its data is already correct on disk).
 */
export async function discardLiveDocuments(pageIds: string[]): Promise<number> {
  const live = bound;
  if (live === null || pageIds.length === 0) {
    return 0;
  }
  const core = live.server.hocuspocus;
  const names = pageIds.map(pageDocumentName);
  const loaded = names.filter((name) => core.documents.has(name));
  if (loaded.length === 0) {
    return 0;
  }
  for (const name of loaded) {
    core.closeConnections(name);
  }
  await core.flushPendingStores();
  for (const name of loaded) {
    for (let attempt = 0; attempt < UNLOAD_RETRIES; attempt += 1) {
      const document = core.documents.get(name);
      if (document === undefined) {
        break;
      }
      await core.unloadDocument(document);
      if (!core.documents.has(name)) {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, UNLOAD_RETRY_MS));
    }
  }
  return loaded.length;
}

/** `pg` returns Buffer, better-sqlite3 Buffer or Uint8Array depending on build. */
function asUint8(value: Uint8Array): Uint8Array {
  return Buffer.isBuffer(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : value;
}

/**
 * Apply `fn` to the live document inside a transaction so connected editors
 * receive it (spec 04: server-side changes go through the live doc, never
 * around it). A document that is not loaded yet is loaded from the database by
 * the direct connection itself; applying and disconnecting stores it again.
 *
 * Without a bound collab handle there is no live document to update — the
 * calling service persists its own content, so the call is a no-op.
 */
export async function withLiveDoc(
  tenantId: string,
  pageId: string,
  fn: (ydoc: Y.Doc) => void,
): Promise<void> {
  const live = bound;
  if (live === null) {
    return;
  }
  const connection = await live.server.hocuspocus.openDirectConnection(pageDocumentName(pageId), {
    tenantId,
    pageId,
  });
  const document = connection.document;
  try {
    if (document === null) {
      throw new Error('collab: live document disappeared before the transaction');
    }
    await connection.transact(() => {
      fn(document);
    });
  } finally {
    // Default behaviour: store immediately, then let the idle policy (server.ts)
    // decide about unloading — never unload right here.
    await connection.disconnect();
  }
}

/**
 * Replace the fragment `default` with the given ProseMirror JSON, atomically
 * inside one transaction (card 23b point 1). `validateDoc` runs first so a
 * malformed document never reaches the live state.
 */
export async function replaceContent(
  tenantId: string,
  pageId: string,
  json: unknown,
): Promise<void> {
  validateDoc(json);
  if (bound === null) {
    return;
  }
  const seeded = prosemirrorJSONToYDoc(getEditorSchema(), json as JSONContent, 'default');
  try {
    await withLiveDoc(tenantId, pageId, (document) => {
      const fragment = document.getXmlFragment('default');
      fragment.delete(0, fragment.length);
      Y.applyUpdate(document, Y.encodeStateAsUpdate(seeded));
    });
  } finally {
    seeded.destroy();
  }
}

/**
 * Current content as ProseMirror JSON, preferring the most recent source:
 * the live document in memory, else the stored draft state in
 * `page_collab_state`, else `pages.content_json` (the published content).
 *
 * Reads only — a cold document is never loaded just to look at it. `db`
 * defaults to the collab handle's pool so service handlers can pass their
 * own (transaction-scoped or plain) connection explicitly.
 * Returns null only when neither a live server nor any database is reachable;
 * an unknown or deleted page also yields null (the page's own lookup decides).
 */
export async function getLiveJson(
  tenantId: string,
  pageId: string,
  db?: Kysely<Database>,
): Promise<unknown | null> {
  const live = bound;
  const loaded = live?.server.hocuspocus.documents.get(pageDocumentName(pageId));
  if (loaded !== undefined) {
    return yXmlFragmentToProsemirrorJSON(loaded.getXmlFragment('default'));
  }
  const database = db ?? live?.db;
  if (database === undefined) {
    return null;
  }
  const stored = await scoped(database, tenantId)
    .selectFrom('page_collab_state')
    .select('ydoc')
    .where('page_id', '=', pageId)
    .executeTakeFirst();
  const encoded = stored?.ydoc;
  if (encoded !== null && encoded !== undefined) {
    const scratch = new Y.Doc();
    try {
      Y.applyUpdate(scratch, asUint8(encoded));
      return yXmlFragmentToProsemirrorJSON(scratch.getXmlFragment('default'));
    } finally {
      scratch.destroy();
    }
  }
  const page = await scoped(database, tenantId)
    .selectFrom('pages')
    .select('content_json')
    .where('id', '=', pageId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (page === undefined) {
    return null;
  }
  return page.content_json === null ? emptyDoc() : JSON.parse(page.content_json);
}

/**
 * Stamp the page's current lifecycle status onto the live document so every
 * connected editor refetches the page and updates its badge and the
 * Publish/Unpublish toggle (card U1, spec 04 "Publish and versions"). The
 * stamp rides `withLiveDoc`, so it reaches connected clients immediately and
 * an unloaded document simply absorbs the value into its next load.
 *
 * Best-effort by design: the status itself is already committed when this
 * runs, and the stamp is only a propagation hint — a connected client that
 * misses one refetches on its next navigation or change. A failing stamp
 * must therefore never fail the publish/unpublish it follows. Without a
 * bound collab handle the call is a no-op, like every live.ts entry point.
 */
export async function stampPageStatus(
  tenantId: string,
  pageId: string,
  status: PageStatus,
): Promise<void> {
  if (bound === null) {
    return;
  }
  try {
    await withLiveDoc(tenantId, pageId, (document) => {
      const meta = document.getMap(PAGE_META_MAP);
      meta.set(PAGE_META_STATUS_KEY, status);
      // The stamp value makes repeated stamps of the same status observable
      // too (setting an unchanged value fires no Yjs change event).
      meta.set(PAGE_META_STAMP_KEY, Date.now());
    });
  } catch {
    // Intentionally silent — see the best-effort note above.
  }
}
