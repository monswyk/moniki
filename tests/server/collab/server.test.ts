/**
 * Collaboration server tests (card 23).
 *
 * A real app listens on 127.0.0.1 and @hocuspocus/provider clients connect
 * over real WebSockets (the `ws` client through the provider's polyfill
 * hook), so authentication, read-only enforcement, persistence and reload
 * are exercised over the actual wire path.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { WebSocket as WsClient } from 'ws';
import * as Y from 'yjs';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../src/server/app.js';
import { hashPassword } from '../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../src/server/auth/services.js';
import { loadConfig } from '../../../src/server/config.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import type { Database, ObjectRole, TenantRole } from '../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { testDb, type TestDatabase } from '../../db/helpers.js';
import { testEnv } from '../services/helpers.js';

const PASSWORD = 'correct-' + 'horse-23';

type TestApp = ReturnType<typeof buildApp>;

// ---------------------------------------------------------------------------
// Seed helpers (same shapes as tests/server/services/content/pages.test.ts)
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
  options: { contentJson?: string; deletedAt?: number } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('pages', {
      id,
      book_id: bookId,
      chapter_id: null,
      parent_page_id: null,
      title: 'Collab page',
      slug: 'collab-page',
      content_json: options.contentJson ?? '{"type":"doc","content":[]}',
      version: 0,
      status: 'draft',
      position: 1024,
      deleted_at: options.deletedAt ?? null,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedGrant(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  userId: string,
  role: ObjectRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('permissions', {
      id: newId(),
      object_type: 'book',
      object_id: bookId,
      principal_type: 'user',
      principal_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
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
}

/** Migrated scratch database plus one listening app instance on a free port. */
async function openLiveTest(): Promise<LiveTest> {
  const handle = await testDb();
  openHandles.push(handle);
  const app = startApp(handle);
  const port = await listen(app);
  return { app, db: handle.db, handle, port };
}

function startApp(handle: TestDatabase): TestApp {
  // Without deps.db the app opens its own pool on the scratch database, so
  // several instances can run after each other over the same data.
  const app = buildApp(loadConfig({ ...testEnv(), DATABASE_URL: handle.databaseUrl }), {
    migrate: false,
  });
  openApps.push(app);
  return app;
}

async function listen(app: TestApp): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  return (app.server.address() as AddressInfo).port;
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

/** POST /api/tokens over the session cookie and returns the raw token. */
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

// ---------------------------------------------------------------------------
// Provider clients
// ---------------------------------------------------------------------------

/**
 * Connects a provider to `documentName`. The token travels as the connection
 * parameter; the cookie needs a polyfill subclass because the websocket
 * provider instantiates `new WebSocketPolyfill(url)` without options.
 */
function connect(
  port: number,
  documentName: string,
  credentials: { token?: string; cookie?: string } = {},
): CollabClient {
  const document = new Y.Doc();
  const query =
    credentials.token === undefined ? '' : `?token=${encodeURIComponent(credentials.token)}`;
  const cookieHeader = credentials.cookie;
  class UpgradeSocket extends WsClient {
    constructor(url: string) {
      super(
        url,
        undefined,
        cookieHeader === undefined ? {} : { headers: { cookie: cookieHeader } },
      );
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

/** Resolves once the server rejects the authentication, fails if it does not. */
function rejected(provider: HocuspocusProvider): Promise<void> {
  return Promise.race([
    once(provider, 'authenticationFailed'),
    once(provider, 'synced').then(() => {
      throw new Error('connection synced although it should have been rejected');
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('expected the server to reject')), 10_000).unref?.(),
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('collaboration server', () => {
  it('two editors on the same page converge', async () => {
    const live = await openLiveTest();
    const tenantId = await seedTenant(live.db, 'alpha');
    const alice = await seedUser(live.db, 'alice@example.com', 'Alice');
    const bob = await seedUser(live.db, 'bob@example.com', 'Bob');
    await seedMembership(live.db, tenantId, alice, 'user');
    await seedMembership(live.db, tenantId, bob, 'user');
    const bookId = await seedBook(live.db, tenantId, 'alpha');
    const pageId = await seedPage(live.db, tenantId, bookId);
    await seedGrant(live.db, tenantId, bookId, alice, 'editor');
    await seedGrant(live.db, tenantId, bookId, bob, 'editor');
    const aliceToken = await createToken(
      live.app,
      await signIn(live.app, 'alice@example.com'),
      'ws',
    );
    const bobCookie = await signIn(live.app, 'bob@example.com');

    // One client through the token parameter, one through the cookie.
    const aliceClient = connect(live.port, `page:${pageId}`, { token: aliceToken });
    const bobClient = connect(live.port, `page:${pageId}`, { cookie: bobCookie });
    await Promise.all([synced(aliceClient.provider), synced(bobClient.provider)]);

    appendParagraph(aliceClient.document, 'Alice was here');
    appendParagraph(bobClient.document, 'Bob was here');

    await waitFor(
      () =>
        fragmentText(aliceClient.document).includes('Bob was here') &&
        fragmentText(bobClient.document).includes('Alice was here'),
      'updates never reached the other client',
    );
    // Converged documents carry identical state.
    expect(Y.encodeStateAsUpdate(aliceClient.document)).toEqual(
      Y.encodeStateAsUpdate(bobClient.document),
    );
  }, 30_000);

  it('a reader connection cannot change the document', async () => {
    const live = await openLiveTest();
    const tenantId = await seedTenant(live.db, 'alpha');
    const editor = await seedUser(live.db, 'editor@example.com', 'Editor');
    const reader = await seedUser(live.db, 'reader@example.com', 'Reader');
    await seedMembership(live.db, tenantId, editor, 'user');
    await seedMembership(live.db, tenantId, reader, 'user');
    const bookId = await seedBook(live.db, tenantId, 'alpha');
    const pageId = await seedPage(live.db, tenantId, bookId);
    await seedGrant(live.db, tenantId, bookId, editor, 'editor');
    await seedGrant(live.db, tenantId, bookId, reader, 'reader');
    const editorToken = await createToken(
      live.app,
      await signIn(live.app, 'editor@example.com'),
      'ws',
    );
    const readerToken = await createToken(
      live.app,
      await signIn(live.app, 'reader@example.com'),
      'ws',
    );

    const editorClient = connect(live.port, `page:${pageId}`, { token: editorToken });
    await synced(editorClient.provider);
    appendParagraph(editorClient.document, 'Shared baseline');
    const readerClient = connect(live.port, `page:${pageId}`, { token: readerToken });
    await synced(readerClient.provider);
    // The reader sees the live content but its own writes are dropped.
    await waitFor(
      () => fragmentText(readerClient.document).includes('Shared baseline'),
      'reader never received the live content',
    );
    appendParagraph(readerClient.document, 'Reader write');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(fragmentText(readerClient.document)).toContain('Reader write'); // local only
    expect(fragmentText(editorClient.document)).not.toContain('Reader write');

    // Whatever reaches the database must not contain it either.
    const stored = await storedFragmentText(live.db, tenantId, pageId);
    if (stored !== null) {
      expect(stored).not.toContain('Reader write');
    }
    expect(fragmentText(editorClient.document)).toContain('Shared baseline');
  }, 30_000);

  it('rejects a token of another tenant', async () => {
    const live = await openLiveTest();
    const tenantA = await seedTenant(live.db, 'alpha');
    const tenantB = await seedTenant(live.db, 'beta');
    const bookId = await seedBook(live.db, tenantA, 'alpha');
    const pageId = await seedPage(live.db, tenantA, bookId);
    const outsider = await seedUser(live.db, 'outsider@example.com', 'Outsider');
    // Not even an admin role in its own tenant may reach tenant A's page.
    await seedMembership(live.db, tenantB, outsider, 'admin');
    const token = await createToken(live.app, await signIn(live.app, 'outsider@example.com'), 'ws');

    const outsiderClient = connect(live.port, `page:${pageId}`, { token });
    await rejected(outsiderClient.provider);
  }, 30_000);

  it('rejects unknown pages, deleted pages and foreign document names', async () => {
    const live = await openLiveTest();
    const tenantId = await seedTenant(live.db, 'alpha');
    const user = await seedUser(live.db, 'alice@example.com', 'Alice');
    await seedMembership(live.db, tenantId, user, 'user');
    const bookId = await seedBook(live.db, tenantId, 'alpha');
    await seedGrant(live.db, tenantId, bookId, user, 'editor');
    const deletedPage = await seedPage(live.db, tenantId, bookId, {
      deletedAt: nowMs() - 1_000,
    });
    const token = await createToken(live.app, await signIn(live.app, 'alice@example.com'), 'ws');

    const unknown = connect(live.port, `page:${newId()}`, { token });
    await rejected(unknown.provider);
    const deleted = connect(live.port, `page:${deletedPage}`, { token });
    await rejected(deleted.provider);
    const foreign = connect(live.port, `book:${bookId}`, { token });
    await rejected(foreign.provider);
  }, 30_000);

  it('starts from pages.content_json when no state row exists', async () => {
    const live = await openLiveTest();
    const tenantId = await seedTenant(live.db, 'alpha');
    const user = await seedUser(live.db, 'alice@example.com', 'Alice');
    await seedMembership(live.db, tenantId, user, 'user');
    const bookId = await seedBook(live.db, tenantId, 'alpha');
    const pageId = await seedPage(live.db, tenantId, bookId, {
      contentJson:
        '{"type":"doc","content":[{"type":"paragraph","content":' +
        '[{"type":"text","text":"Published first paragraph"}]}]}',
    });
    await seedGrant(live.db, tenantId, bookId, user, 'editor');
    const token = await createToken(live.app, await signIn(live.app, 'alice@example.com'), 'ws');

    const client = connect(live.port, `page:${pageId}`, { token });
    await synced(client.provider);
    expect(fragmentText(client.document)).toContain('Published first paragraph');
  }, 30_000);

  it('stores state debounced and reloads it in a new app instance', async () => {
    const live = await openLiveTest();
    const tenantId = await seedTenant(live.db, 'alpha');
    const user = await seedUser(live.db, 'alice@example.com', 'Alice');
    await seedMembership(live.db, tenantId, user, 'user');
    const bookId = await seedBook(live.db, tenantId, 'alpha');
    const pageId = await seedPage(live.db, tenantId, bookId);
    await seedGrant(live.db, tenantId, bookId, user, 'editor');
    const token = await createToken(live.app, await signIn(live.app, 'alice@example.com'), 'ws');

    const client = connect(live.port, `page:${pageId}`, { token });
    await synced(client.provider);
    appendParagraph(client.document, 'Persisted sentence');

    // Debounced store: the row appears after roughly two seconds at latest.
    const stored = await waitForStoredState(live.db, tenantId, pageId);
    expect(stored).toContain('Persisted sentence');

    // A brand-new app instance (fresh process state, same database) must
    // load exactly that state into the next document.
    destroyClient(client);
    await closeApp(live.app);
    const port = await listen(startApp(live.handle));
    const reloaded = connect(port, `page:${pageId}`, { token });
    await synced(reloaded.provider);
    expect(fragmentText(reloaded.document)).toContain('Persisted sentence');
  }, 60_000);
});
