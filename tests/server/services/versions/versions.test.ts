import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { replaceContent } from '../../../../src/server/collab/live.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, ObjectRole, TenantRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { testDb } from '../../../db/helpers.js';
import { testEnv } from '../helpers.js';

/**
 * Version endpoints (docs/spec/04 "Publish and versions", card 28):
 * `versions.list`, `versions.get`, `versions.diff` (including `to=live`) and
 * `versions.restore`, exercised over HTTP against a migrated database.
 */

const PASSWORD = 'correct-' + 'horse-22';

async function openTest() {
  const handle: DatabaseHandle = await testDb();
  const app = buildApp(loadConfig(testEnv()), { db: handle, migrate: false });
  return { handle, db: handle.db, app };
}

type TestApp = Awaited<ReturnType<typeof openTest>>['app'];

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

async function seedOrganization(
  db: Kysely<Database>,
  tenantId: string,
  key: string,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('organizations', {
      id,
      key,
      name: `Organization ${key}`,
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedProject(
  db: Kysely<Database>,
  tenantId: string,
  organizationId: string,
  key: string,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id,
      organization_id: organizationId,
      key,
      name: `Project ${key}`,
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedBook(
  db: Kysely<Database>,
  tenantId: string,
  projectId: string,
  name: string,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id,
      project_id: projectId,
      name,
      position: 1024,
      is_public: false,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedGrant(
  db: Kysely<Database>,
  tenantId: string,
  objectId: string,
  userId: string,
  role: ObjectRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('permissions', {
      id: newId(),
      object_type: 'book',
      object_id: objectId,
      principal_type: 'user',
      principal_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

async function signIn(app: TestApp, email: string): Promise<string> {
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

interface DiffChangeJson {
  kind: string;
  blockId?: string | null;
  keys?: string[];
  block?: { blockId: string | null; type: string; text: string };
}

/** changed/moved carry `blockId` directly, added/removed nest it in `block`. */
function changeId(change: DiffChangeJson): string {
  return change.blockId ?? change.block?.blockId ?? 'n/a';
}

interface PageJson {
  id: string;
  title: string;
  status: string;
  version: number;
  contentJson: string | null;
}

/** The shared fixture pair: v1 -> v2 changes one word in b1, drops b2,
 * appends b3 and keeps b4 untouched. */
const docV1 = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      attrs: { blockId: 'b1' },
      content: [{ type: 'text', text: 'Hello world' }],
    },
    {
      type: 'paragraph',
      attrs: { blockId: 'b2' },
      content: [{ type: 'text', text: 'Doomed block' }],
    },
    {
      type: 'paragraph',
      attrs: { blockId: 'b4' },
      content: [{ type: 'text', text: 'Kept block' }],
    },
  ],
};

const docV2 = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      attrs: { blockId: 'b1' },
      content: [{ type: 'text', text: 'Hello brave world' }],
    },
    {
      type: 'paragraph',
      attrs: { blockId: 'b4' },
      content: [{ type: 'text', text: 'Kept block' }],
    },
    {
      type: 'paragraph',
      attrs: { blockId: 'b3' },
      content: [{ type: 'text', text: 'Fresh block' }],
    },
  ],
};

interface World {
  app: TestApp;
  db: Kysely<Database>;
  tenantId: string;
  bookId: string;
  ada: string;
  adaCookie: string;
  bob: string;
  bobCookie: string;
  rinCookie: string;
}

describe('versions services (card 28)', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  /** Ada is tenant admin, Bob a book editor, Rin a book reader. */
  async function world(): Promise<World> {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, tenantId, bob, 'user');
    const rin = await seedUser(db, 'rin@example.com', 'Rin');
    await seedMembership(db, tenantId, rin, 'user');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');
    await seedGrant(db, tenantId, bookId, bob, 'editor');
    await seedGrant(db, tenantId, bookId, rin, 'reader');
    return {
      app,
      db,
      tenantId,
      bookId,
      ada,
      adaCookie: await signIn(app, 'ada@example.com'),
      bob,
      bobCookie: await signIn(app, 'bob@example.com'),
      rinCookie: await signIn(app, 'rin@example.com'),
    };
  }

  async function createPage(w: World, title: string): Promise<string> {
    const response = await w.app.inject({
      method: 'POST',
      url: '/api/pages',
      payload: { bookId: w.bookId, title },
      headers: { cookie: w.adaCookie },
    });
    expect(response.statusCode).toBe(200);
    return (response.json() as PageJson).id;
  }

  async function publish(
    w: World,
    pageId: string,
    cookie: string,
    contentJson: unknown,
  ): Promise<number> {
    const response = await w.app.inject({
      method: 'POST',
      url: `/api/pages/${pageId}/publish`,
      payload: { contentJson },
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    return (response.json() as { version: number }).version;
  }

  async function getPage(w: World, pageId: string, cookie: string): Promise<PageJson> {
    const response = await w.app.inject({
      method: 'GET',
      url: `/api/pages/${pageId}`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as PageJson;
  }

  describe('versions.list', () => {
    it('lists versions newest first with author, source and creation time', async () => {
      const w = await world();
      const pageId = await createPage(w, 'History');
      await publish(w, pageId, w.adaCookie, docV1);
      await publish(w, pageId, w.bobCookie, docV2);

      const response = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/versions`,
        headers: { cookie: w.adaCookie },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        items: {
          version: number;
          title: string;
          author: { id: string; name: string } | null;
          source: string;
          createdAt: number;
        }[];
        total: number;
      };
      expect(body.total).toBe(2);
      expect(body.items).toHaveLength(2);
      expect(body.items[0]).toMatchObject({
        version: 2,
        title: 'History',
        author: { id: w.bob, name: 'Bob' },
        source: 'ui',
      });
      expect(body.items[1]).toMatchObject({ version: 1, author: { id: w.ada, name: 'Ada' } });
      expect(typeof body.items[0]!.createdAt).toBe('number');
    });

    it('pages newest-first with limit and offset', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Paged');
      await publish(w, pageId, w.adaCookie, docV1);
      await publish(w, pageId, w.adaCookie, docV2);
      await publish(w, pageId, w.adaCookie, docV1);

      const firstPage = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/versions?limit=2&offset=0`,
        headers: { cookie: w.adaCookie },
      });
      const firstBody = firstPage.json() as { items: { version: number }[]; total: number };
      expect(firstBody.items.map((item) => item.version)).toEqual([3, 2]);
      expect(firstBody.total).toBe(3);

      const lastPage = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/versions?limit=2&offset=2`,
        headers: { cookie: w.adaCookie },
      });
      expect(
        (lastPage.json() as { items: { version: number }[] }).items.map((i) => i.version),
      ).toEqual([1]);

      const beyond = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/versions?limit=10&offset=5`,
        headers: { cookie: w.adaCookie },
      });
      expect((beyond.json() as { items: unknown[] }).items).toEqual([]);
    });

    it('answers 404 for readers of a draft page and for foreign pages', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Draft only');
      const draftList = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/versions`,
        headers: { cookie: w.rinCookie },
      });
      expect(draftList.statusCode).toBe(404);

      const foreign = await w.app.inject({
        method: 'GET',
        url: '/api/pages/does-not-exist/versions',
        headers: { cookie: w.adaCookie },
      });
      expect(foreign.statusCode).toBe(404);
    });

    it('lets readers read the history of a published page', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Visible');
      await publish(w, pageId, w.adaCookie, docV1);
      const response = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/versions`,
        headers: { cookie: w.rinCookie },
      });
      expect(response.statusCode).toBe(200);
    });
  });

  describe('versions.get', () => {
    it('returns the stored title and content of one version', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Single');
      await publish(w, pageId, w.adaCookie, docV1);
      await publish(w, pageId, w.adaCookie, docV2);

      const response = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/versions/1`,
        headers: { cookie: w.adaCookie },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        version: 1,
        title: 'Single',
        contentJson: JSON.stringify(docV1),
      });
    });

    it('answers 404 for unknown versions and negative version numbers', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Single');
      await publish(w, pageId, w.adaCookie, docV1);
      const missing = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/versions/9`,
        headers: { cookie: w.adaCookie },
      });
      expect(missing.statusCode).toBe(404);
      const negative = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/versions/-1`,
        headers: { cookie: w.adaCookie },
      });
      expect(negative.statusCode).toBe(400);
    });
  });

  describe('versions.diff', () => {
    it('diffs two published versions with titles and block changes', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Diff me');
      await publish(w, pageId, w.adaCookie, docV1);
      await w.app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/publish`,
        payload: { contentJson: docV2, title: 'Renamed' },
        headers: { cookie: w.adaCookie },
      });

      const response = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/diff?from=1&to=2`,
        headers: { cookie: w.adaCookie },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        from: { version: number; title: string };
        to: { version: number; title: string };
        changes: { kind: string; blockId?: string | null; keys?: string[] }[];
        unchanged: number;
      };
      expect(body.from).toEqual({ version: 1, title: 'Diff me' });
      expect(body.to).toEqual({ version: 2, title: 'Renamed' });
      expect(body.unchanged).toBe(1); // b4
      const kinds = body.changes.map((change) => `${change.kind}:${changeId(change)}`);
      expect(kinds).toContain('added:b3');
      expect(kinds).toContain('removed:b2');
      expect(kinds).toContain('changed:b1');
      const changed = body.changes.find((change) => changeId(change) === 'b1');
      expect(changed!.keys).toEqual(['text']);
    });

    it('diffs against the unpublished live state with to=live', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Live diff');
      await publish(w, pageId, w.adaCookie, docV1);
      // Editors keep working: the live document moves past version 1
      // without a publish (card 23b server-side apply).
      await replaceContent(w.tenantId, pageId, docV2);

      const response = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/diff?from=1&to=live`,
        headers: { cookie: w.adaCookie },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        to: { version: number | string; title: string };
        changes: { kind: string; blockId?: string | null }[];
      };
      expect(body.to).toEqual({ version: 'live', title: 'Live diff' });
      const kinds = body.changes.map((change) => `${change.kind}:${changeId(change)}`);
      expect(kinds).toContain('changed:b1');
      expect(kinds).toContain('removed:b2');
      expect(kinds).toContain('added:b3');
    });

    it('rejects unknown from versions and non-numeric references', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Guards');
      await publish(w, pageId, w.adaCookie, docV1);
      const unknown = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/diff?from=7&to=1`,
        headers: { cookie: w.adaCookie },
      });
      expect(unknown.statusCode).toBe(404);
      const bogus = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/diff?from=1&to=somewhere`,
        headers: { cookie: w.adaCookie },
      });
      expect(bogus.statusCode).toBe(400);
    });
  });

  describe('versions.restore', () => {
    it('publishes the old content as a new version and updates the live doc', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Restore');
      await publish(w, pageId, w.adaCookie, docV1);
      await publish(w, pageId, w.bobCookie, docV2);

      const response = await w.app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/versions/1/restore`,
        headers: { cookie: w.bobCookie },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ version: 3 });

      // The live row carries the old content again at the new version.
      const page = await getPage(w, pageId, w.bobCookie);
      expect(page.version).toBe(3);
      expect(page.contentJson).toBe(JSON.stringify(docV1));

      // The history grew by exactly one row holding the old content.
      const rows = await scoped(w.db, w.tenantId)
        .selectFrom('page_versions')
        .select(['version', 'author_id', 'source', 'content_json'])
        .where('page_id', '=', pageId)
        .orderBy('version', 'asc')
        .execute();
      expect(rows.map((row) => row.version)).toEqual([1, 2, 3]);
      expect(rows[2]).toMatchObject({
        author_id: w.bob,
        source: 'ui',
        content_json: JSON.stringify(docV1),
      });

      // The live document followed the restore (card 23b apply inside publish).
      const liveDiff = await w.app.inject({
        method: 'GET',
        url: `/api/pages/${pageId}/diff?from=1&to=live`,
        headers: { cookie: w.bobCookie },
      });
      expect(liveDiff.statusCode).toBe(200);
      expect((liveDiff.json() as { changes: unknown[] }).changes).toEqual([]);
    });

    it('answers 404 for unknown versions and unknown pages', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Guards');
      await publish(w, pageId, w.adaCookie, docV1);
      const missingVersion = await w.app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/versions/42/restore`,
        headers: { cookie: w.adaCookie },
      });
      expect(missingVersion.statusCode).toBe(404);
      const missingPage = await w.app.inject({
        method: 'POST',
        url: '/api/pages/does-not-exist/versions/1/restore',
        headers: { cookie: w.adaCookie },
      });
      expect(missingPage.statusCode).toBe(404);
    });

    it('rejects readers with 403 and anonymous callers with 401', async () => {
      const w = await world();
      const pageId = await createPage(w, 'Gate');
      await publish(w, pageId, w.adaCookie, docV1);
      const reader = await w.app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/versions/1/restore`,
        headers: { cookie: w.rinCookie },
      });
      expect(reader.statusCode).toBe(403);
      const anonymous = await w.app.inject({
        method: 'POST',
        url: `/api/pages/${pageId}/versions/1/restore`,
      });
      expect(anonymous.statusCode).toBe(401);

      // The rejection left no version behind.
      const rows = await scoped(w.db, w.tenantId)
        .selectFrom('page_versions')
        .select('version')
        .where('page_id', '=', pageId)
        .execute();
      expect(rows).toHaveLength(1);
    });
  });
});
