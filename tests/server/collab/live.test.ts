/**
 * Server-side live document tests (card 23b).
 *
 * Extends the card 23 harness style: real app on 127.0.0.1, real provider
 * clients, plus the card 23b behaviours — `replaceContent` reaching a
 * connected editor, `pages.publish` publishing the live state (and pushing
 * provided content into the live doc), the 60-second idle unload (fake
 * timers), the shutdown sweep and the COLLAB_MAX_DOCS LRU guard.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { WebSocket as WsClient } from 'ws';
import * as Y from 'yjs';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../src/server/app.js';
import { hashPassword } from '../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../src/server/auth/services.js';
import { loadConfig } from '../../../src/server/config.js';
import { peekLoadedDocumentNames, replaceContent } from '../../../src/server/collab/live.js';
import type { CollabOptions } from '../../../src/server/collab/server.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import type { Database, TenantRole } from '../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { testDb, type TestDatabase } from '../../db/helpers.js';
import { testEnv } from '../services/helpers.js';

const PASSWORD = 'correct-' + 'horse-23b';

type TestApp = ReturnType<typeof buildApp>;

// ---------------------------------------------------------------------------
// Seed helpers (same shapes as server.test.ts / pages.test.ts)
// ---------------------------------------------------------------------------

async function seedTenant(db: Kysely<Database>, key: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({
      id,
      key,
      name: `Tenant ${key}`,
      status: 'active',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedUser(db: Kysely<Database>, email: string, name: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name,
      password_hash: await hashPassword(PASSWORD),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedMembership(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
  role: TenantRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

async function seedBook(db: Kysely<Database>, tenantId: string, key: string): Promise<string> {
  const organizationId = newId();
  await scoped(db, tenantId)
    .insertInto('organizations', {
      id: organizationId,
      key,
      name: `Organization ${key}`,
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  const projectId = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id: projectId,
      organization_id: organizationId,
      key,
      name: `Project ${key}`,
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  const bookId = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id: bookId,
      project_id: projectId,
      name: `Book ${key}`,
      position: 1024,
      is_public: false,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return bookId;
}

async function seedPage(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  contentJson: unknown,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('pages', {
      id,
      book_id: bookId,
      chapter_id: null,
      parent_page_id: null,
      title: 'Live page',
      slug: 'live-page',
      content_json: JSON.stringify(contentJson),
      version: 0,
      status: 'draft',
      position: 1024,
      deleted_at: null,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

function paragraphDoc(text: string): unknown {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

// ---------------------------------------------------------------------------
// Live apps and clients with guaranteed cleanup
// ---------------------------------------------------------------------------

const openApps: TestApp[] = [];
const openHandles: TestDatabase[] = [];
const openClients: CollabClient[] = [];

interface CollabClient {
  document: Y.Doc;
  provider: HocuspocusProvider;
  socket: HocuspocusProviderWebsocket;
}

function destroyClient(client: CollabClient): void {
  const index = openClients.indexOf(client);
  if (index !== -1) {
    openClients.splice(index, 1);
  }
  client.socket.disconnect();
  client.provider.destroy();
  client.socket.destroy();
}

async function closeApp(app: TestApp): Promise<void> {
  const index = openApps.indexOf(app);
  if (index !== -1) {
    openApps.splice(index, 1);
  }
  await app.close();
}

afterEach(async () => {
  vi.useRealTimers();
  for (const client of openClients.splice(0)) {
    destroyClient(client);
  }
  for (const app of openApps.splice(0)) {
    await app.close();
  }
  for (const handle of openHandles.splice(0)) {
    await handle.db.destroy();
  }
});

interface LiveTest {
  app: TestApp;
  db: Kysely<Database>;
  handle: TestDatabase;
  port: number;
  /** The collab server instance, captured through `AppDeps.collab.ref`. */
  collab: NonNullable<CollabOptions['ref']>;
}

interface LiveTestOptions {
  env?: Record<string, string>;
}

/** Migrated scratch database plus one listening app instance on a free port. */
async function openLiveTest(options: LiveTestOptions = {}): Promise<LiveTest> {
  const handle = await testDb();
  openHandles.push(handle);
  const collab: NonNullable<CollabOptions['ref']> = {};
  const app = buildApp(
    loadConfig({ ...testEnv(), DATABASE_URL: handle.databaseUrl, ...options.env }),
    { migrate: false, collab: { ref: collab } },
  );
  openApps.push(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  return { app, db: handle.db, handle, port, collab };
}

/** Signs in and hands back the ready-to-use Cookie request header. */
async function signIn(app: TestApp, email: string): Promise<string> {
  resetLoginRateLimiter();
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
  });
  const raw = (response.headers as Record<string, string | string[] | undefined>)['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) {
    throw new Error('expected a set-cookie header');
  }
  return first.split(';')[0]!;
}

async function createToken(app: TestApp, cookieHeader: string, name: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/tokens',
    payload: { name },
    headers: { cookie: cookieHeader },
  });
  const body = response.json() as { token?: string };
  if (typeof body.token !== 'string') {
    throw new Error(`token creation failed: ${response.statusCode}`);
  }
  return body.token;
}

/** Editor world: tenant, admin user, book, one page, ready token + cookie. */
async function openWorld(
  options: LiveTestOptions & { contentJson?: unknown } = {},
): Promise<
  LiveTest & { tenantId: string; bookId: string; pageId: string; token: string; cookie: string }
> {
  const live = await openLiveTest(options);
  const tenantId = await seedTenant(live.db, 'alpha');
  const editor = await seedUser(live.db, 'ada@example.com', 'Ada');
  await seedMembership(live.db, tenantId, editor, 'admin');
  const bookId = await seedBook(live.db, tenantId, 'org-one');
  const pageId = await seedPage(
    live.db,
    tenantId,
    bookId,
    options.contentJson ?? paragraphDoc('Start'),
  );
  const cookie = await signIn(live.app, 'ada@example.com');
  const token = await createToken(live.app, cookie, 'collab');
  return { ...live, tenantId, bookId, pageId, token, cookie };
}

// ---------------------------------------------------------------------------
// Provider clients (identical harness to server.test.ts)
// ---------------------------------------------------------------------------

function connect(
  port: number,
  documentName: string,
  credentials: { token?: string } = {},
): CollabClient {
  const document = new Y.Doc();
  const query =
    credentials.token === undefined ? '' : `?token=${encodeURIComponent(credentials.token)}`;
  class UpgradeSocket extends WsClient {
    constructor(url: string) {
      super(url);
    }
  }
  const socket = new HocuspocusProviderWebsocket({
    url: `ws://127.0.0.1:${port}/collab${query}`,
    WebSocketPolyfill: UpgradeSocket,
  });
  const provider = new HocuspocusProvider({
    name: documentName,
    document,
    websocketProvider: socket,
  });
  // With an external websocketProvider the constructor does not attach the
  // provider to the socket (manageSocket stays false); attach manually.
  provider.attach();
  const client: CollabClient = { document, provider, socket };
  openClients.push(client);
  return client;
}

function once(target: HocuspocusProvider, event: string): Promise<void> {
  return new Promise((resolve) => {
    const handler = (): void => {
      target.off(event, handler);
      resolve();
    };
    target.on(event, handler);
  });
}

function synced(provider: HocuspocusProvider): Promise<void> {
  if (provider.synced) {
    return Promise.resolve();
  }
  return Promise.race([
    once(provider, 'synced'),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('sync timed out')), 10_000).unref?.(),
    ),
  ]);
}

function appendParagraph(document: Y.Doc, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const inline = new Y.XmlText();
  inline.insert(0, text);
  paragraph.insert(0, [inline]);
  document.transact(() => {
    document.getXmlFragment('default').push([paragraph]);
  });
}

function fragmentText(document: Y.Doc): string {
  return document.getXmlFragment('default').toString();
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(message);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Decodes the stored collab state of a page, or null while none exists. */
async function storedFragmentText(
  db: Kysely<Database>,
  tenantId: string,
  pageId: string,
): Promise<string | null> {
  const row = await scoped(db, tenantId)
    .selectFrom('page_collab_state')
    .select('ydoc')
    .where('page_id', '=', pageId)
    .executeTakeFirst();
  if (row === undefined || row.ydoc === null) {
    return null;
  }
  const probe = new Y.Doc();
  Y.applyUpdate(probe, new Uint8Array(row.ydoc));
  const text = probe.getXmlFragment('default').toString();
  probe.destroy();
  return text;
}

/** Polls the debounced store until the page's state row exists. */
async function waitForStoredState(
  db: Kysely<Database>,
  tenantId: string,
  pageId: string,
): Promise<string> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const stored = await storedFragmentText(db, tenantId, pageId);
    if (stored !== null) {
      return stored;
    }
    if (Date.now() > deadline) {
      throw new Error('collab state was never stored');
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function loadedDocumentNames(): string[] {
  return peekLoadedDocumentNames();
}

function loadedCount(live: LiveTest): number {
  const server = live.collab.current;
  if (server === undefined) {
    throw new Error('collab server instance was never captured');
  }
  return server.hocuspocus.getDocumentsCount();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('server-side live documents (card 23b)', () => {
  it('replaceContent reaches a connected provider', async () => {
    const world = await openWorld({ contentJson: paragraphDoc('Alt-Absatz') });
    const client = connect(world.port, `page:${world.pageId}`, { token: world.token });
    await synced(client.provider);
    expect(fragmentText(client.document)).toContain('Alt-Absatz');

    await replaceContent(world.tenantId, world.pageId, paragraphDoc('Neu-Absatz'));

    await waitFor(
      () => fragmentText(client.document).includes('Neu-Absatz'),
      'connected client never received the replaced content',
    );
    expect(fragmentText(client.document)).not.toContain('Alt-Absatz');
  }, 30_000);

  it('pages.publish without contentJson publishes the live state', async () => {
    const world = await openWorld();
    const client = connect(world.port, `page:${world.pageId}`, { token: world.token });
    await synced(client.provider);
    appendParagraph(client.document, 'Live-Absatz');
    // The server document must have received the edit before publishing.
    await waitFor(
      () => fragmentText(client.document).includes('Live-Absatz'),
      'edit never reached the provider document',
    );

    const response = await world.app.inject({
      method: 'POST',
      url: `/api/pages/${world.pageId}/publish`,
      headers: { cookie: world.cookie },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ version: 1 });

    const page = await scoped(world.db, world.tenantId)
      .selectFrom('pages')
      .select(['content_json', 'status', 'version'])
      .where('id', '=', world.pageId)
      .executeTakeFirstOrThrow();
    expect(page.content_json).toContain('Live-Absatz');
    expect(page.status).toBe('published');
    expect(page.version).toBe(1);
    const revision = await scoped(world.db, world.tenantId)
      .selectFrom('page_versions')
      .select(['version', 'source', 'content_json'])
      .where('page_id', '=', world.pageId)
      .executeTakeFirstOrThrow();
    expect(revision.version).toBe(1);
    expect(revision.source).toBe('ui');
    expect(revision.content_json).toContain('Live-Absatz');
  }, 30_000);

  it('pages.publish with contentJson updates the live document', async () => {
    const world = await openWorld({ contentJson: paragraphDoc('Alt-Absatz') });
    const client = connect(world.port, `page:${world.pageId}`, { token: world.token });
    await synced(client.provider);
    expect(fragmentText(client.document)).toContain('Alt-Absatz');

    const response = await world.app.inject({
      method: 'POST',
      url: `/api/pages/${world.pageId}/publish`,
      headers: { cookie: world.cookie },
      payload: { contentJson: paragraphDoc('Import-Absatz') },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ version: 1 });

    // The connected editor sees the published content through the live doc.
    await waitFor(
      () => fragmentText(client.document).includes('Import-Absatz'),
      'connected client never received the published content',
    );
    expect(fragmentText(client.document)).not.toContain('Alt-Absatz');

    const page = await scoped(world.db, world.tenantId)
      .selectFrom('pages')
      .select(['content_json', 'version'])
      .where('id', '=', world.pageId)
      .executeTakeFirstOrThrow();
    expect(page.content_json).toContain('Import-Absatz');
    expect(page.version).toBe(1);
  }, 30_000);

  it('unloads a warm document sixty seconds after the last client, storing first', async () => {
    const world = await openWorld();
    const client = connect(world.port, `page:${world.pageId}`, { token: world.token });
    await synced(client.provider);
    appendParagraph(client.document, 'Idle-State');
    // Everything above ran on the real clock; the unload window is faked.
    vi.useFakeTimers();
    try {
      destroyClient(client);
      // The store settles within the first seconds after the disconnect.
      let elapsed = 0;
      let stored: string | null = null;
      while (stored === null && elapsed < 5_000) {
        await vi.advanceTimersByTimeAsync(250);
        elapsed += 250;
        stored = await storedFragmentText(world.db, world.tenantId, world.pageId);
      }
      expect(stored).toContain('Idle-State');
      // Still warm shortly before the window ends ...
      await vi.advanceTimersByTimeAsync(60_000 - elapsed - 1_000);
      expect(loadedCount(world)).toBe(1);
      // ... and unloaded once it passes, without losing the stored state.
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(100);
      expect(loadedCount(world)).toBe(0);
      expect(loadedDocumentNames()).not.toContain(`page:${world.pageId}`);
      expect(await storedFragmentText(world.db, world.tenantId, world.pageId)).toContain(
        'Idle-State',
      );
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it('app.close stores a pending change before the pool goes away', async () => {
    const world = await openWorld();
    const client = connect(world.port, `page:${world.pageId}`, { token: world.token });
    await synced(client.provider);
    appendParagraph(client.document, 'Shutdown-State');
    // Close immediately: the debounced store has not fired yet, and this
    // client is still connected — the shutdown path must do both.
    await closeApp(world.app);
    expect(await storedFragmentText(world.db, world.tenantId, world.pageId)).toContain(
      'Shutdown-State',
    );
  }, 30_000);

  it('evicts the least recently used document above COLLAB_MAX_DOCS', async () => {
    const world = await openWorld({ env: { COLLAB_MAX_DOCS: '2' } });
    const secondPage = await seedPage(world.db, world.tenantId, world.bookId, paragraphDoc('Zwei'));
    const thirdPage = await seedPage(world.db, world.tenantId, world.bookId, paragraphDoc('Drei'));

    const first = connect(world.port, `page:${world.pageId}`, { token: world.token });
    await synced(first.provider);
    appendParagraph(first.document, 'Erste-Seite');
    destroyClient(first);
    // The document stays warm after the disconnect (idle window) and its
    // content is stored; it is the LRU candidate from now on.
    expect(await waitForStoredState(world.db, world.tenantId, world.pageId)).toContain(
      'Erste-Seite',
    );

    const second = connect(world.port, `page:${secondPage}`, { token: world.token });
    await synced(second.provider);
    expect(loadedCount(world)).toBe(2);

    // Loading a third document crosses the limit: the warm, connection-less
    // first page is stored and evicted, the edited pages stay.
    const third = connect(world.port, `page:${thirdPage}`, { token: world.token });
    await synced(third.provider);
    await waitFor(
      () => !loadedDocumentNames().includes(`page:${world.pageId}`),
      'the LRU document was never evicted',
    );
    expect(loadedCount(world)).toBe(2);
    expect(loadedDocumentNames()).toContain(`page:${secondPage}`);
    expect(loadedDocumentNames()).toContain(`page:${thirdPage}`);
    expect(await storedFragmentText(world.db, world.tenantId, world.pageId)).toContain(
      'Erste-Seite',
    );
  }, 60_000);

  it('a read-only token gets a readOnly connection and cannot change the document (card F4)', async () => {
    const world = await openWorld();
    const response = await world.app.inject({
      method: 'POST',
      url: '/api/tokens',
      payload: { name: 'ro', access: 'read' },
      headers: { cookie: world.cookie },
    });
    expect(response.statusCode).toBe(200);
    const readToken = (response.json() as { token: string }).token;

    const readClient = connect(world.port, `page:${world.pageId}`, { token: readToken });
    await synced(readClient.provider);
    // The connection really joined the live document (authentication and
    // sync worked) before the write attempt.
    expect(fragmentText(readClient.document)).toContain('Start');

    appendParagraph(readClient.document, 'Restricted');
    // Give the server time to prove it accepted anything.
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    // A fresh connection sees the untouched server state.
    const fresh = connect(world.port, `page:${world.pageId}`, { token: world.token });
    await synced(fresh.provider);
    expect(fragmentText(fresh.document)).toContain('Start');
    expect(fragmentText(fresh.document)).not.toContain('Restricted');

    await world.handle.destroy();
  }, 30_000);
});
