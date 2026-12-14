import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, ObjectRole, TenantRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { testDb } from '../../../db/helpers.js';
import { testEnv } from '../helpers.js';

const PASSWORD = 'correct-' + 'horse-22';

/** Opens a migrated database plus an app over it; every test gets its own pair. */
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
  position = 1024,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('organizations', {
      id,
      key,
      name: `Organization ${key}`,
      position,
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
  position = 1024,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id,
      organization_id: organizationId,
      key,
      name: `Project ${key}`,
      position,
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
  position = 1024,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id,
      project_id: projectId,
      name,
      position,
      is_public: false,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedChapter(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  title: string,
  position = 1024,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('chapters', {
      id,
      book_id: bookId,
      title,
      position,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

interface PageSeedOptions {
  chapterId?: string;
  parentPageId?: string;
  position?: number;
  deletedAt?: number;
}

async function seedPage(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  title: string,
  options: PageSeedOptions = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('pages', {
      id,
      book_id: bookId,
      chapter_id: options.chapterId ?? null,
      parent_page_id: options.parentPageId ?? null,
      title,
      slug: 'seeded-page',
      content_json: '{"type":"doc","content":[]}',
      version: 0,
      status: 'draft',
      position: options.position ?? 1024,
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
  objectType: 'organization' | 'project' | 'book',
  objectId: string,
  userId: string,
  role: ObjectRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('permissions', {
      id: newId(),
      object_type: objectType,
      object_id: objectId,
      principal_type: 'user',
      principal_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

/** Signs in and hands back the ready-to-use Cookie request header. */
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

interface NodeJson {
  type: string;
  id: string;
  parent: { type: string; id: string } | null;
  position: number;
}

interface TreeNodeJson {
  type: string;
  id: string;
  children?: TreeNodeJson[];
}

function nodeJson(response: { json(): unknown }): NodeJson {
  return response.json() as NodeJson;
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

function collectTreeIds(nodes: readonly TreeNodeJson[], into = new Set<string>()): Set<string> {
  for (const node of nodes) {
    into.add(node.id);
    if (node.children !== undefined) {
      collectTreeIds(node.children, into);
    }
  }
  return into;
}

/**
 * World: tenant with org1 {pA {b1, b2}, pB}, org2; orgT2 belongs to a second
 * tenant with its own admin. Book b1 carries the shared book-level grid
 * c1(1024) / c2(2048) / topPage1(3072), a page inside c1 with a sub-page and
 * a page inside c2.
 */
async function seedWorld(db: Kysely<Database>) {
  const tenantId = await seedTenant(db, 'main');
  const adminId = await seedUser(db, 'admin@example.com', 'Admin');
  await seedMembership(db, tenantId, adminId, 'admin');
  const editorId = await seedUser(db, 'editor@example.com', 'Editor');
  await seedMembership(db, tenantId, editorId, 'user');
  const readerId = await seedUser(db, 'reader@example.com', 'Reader');
  await seedMembership(db, tenantId, readerId, 'user');

  const org1 = await seedOrganization(db, tenantId, 'org1', 1024);
  const org2 = await seedOrganization(db, tenantId, 'org2', 2048);
  const pA = await seedProject(db, tenantId, org1, 'pa', 1024);
  const pB = await seedProject(db, tenantId, org1, 'pb', 2048);
  const b1 = await seedBook(db, tenantId, pA, 'Book One', 1024);
  const b2 = await seedBook(db, tenantId, pA, 'Book Two', 2048);
  const c1 = await seedChapter(db, tenantId, b1, 'Chapter One', 1024);
  const c2 = await seedChapter(db, tenantId, b1, 'Chapter Two', 2048);
  const c3 = await seedChapter(db, tenantId, b2, 'Chapter Three', 1024);
  const topPage1 = await seedPage(db, tenantId, b1, 'Top Page One', { position: 3072 });
  const pageInC1 = await seedPage(db, tenantId, b1, 'Page In C1', {
    chapterId: c1,
    position: 1024,
  });
  const subPage = await seedPage(db, tenantId, b1, 'Sub Page', {
    chapterId: c1,
    parentPageId: pageInC1,
    position: 1024,
  });
  const pageInC2 = await seedPage(db, tenantId, b1, 'Page In C2', {
    chapterId: c2,
    position: 1024,
  });

  const otherTenantId = await seedTenant(db, 'other');
  const otherAdminId = await seedUser(db, 'other@example.com', 'Other Admin');
  await seedMembership(db, otherTenantId, otherAdminId, 'admin');
  const orgT2 = await seedOrganization(db, otherTenantId, 'org-t2', 1024);
  const bookT2 = await seedBook(
    db,
    otherTenantId,
    await seedProject(db, otherTenantId, orgT2, 'pt2', 1024),
    'Foreign Book',
    1024,
  );

  return {
    tenantId,
    adminId,
    editorId,
    readerId,
    org1,
    org2,
    pA,
    pB,
    b1,
    b2,
    c1,
    c2,
    c3,
    topPage1,
    pageInC1,
    subPage,
    pageInC2,
    orgT2,
    bookT2,
  };
}

describe('nodes.rename', () => {
  let handle: DatabaseHandle;
  let db: Kysely<Database>;
  let app: TestApp;
  let world: Awaited<ReturnType<typeof seedWorld>>;
  let admin: string;

  beforeEach(async () => {
    resetLoginRateLimiter();
    ({ handle, db, app } = await openTest());
    world = await seedWorld(db);
    admin = await signIn(app, 'admin@example.com');
  });

  it('renames chapters and pages with edit; a renamed page gets a new slug', async () => {
    await seedGrant(db, world.tenantId, 'book', world.b1, world.editorId, 'editor');
    const editor = await signIn(app, 'editor@example.com');
    const chapter = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/chapter/${world.c1}/title`,
      headers: { cookie: editor },
      payload: { title: 'Renamed chapter' },
    });
    expect(chapter.statusCode).toBe(200);
    expect(nodeJson(chapter)).toEqual({
      type: 'chapter',
      id: world.c1,
      parent: { type: 'book', id: world.b1 },
      position: 1024,
    });
    const row = await scoped(db, world.tenantId)
      .selectFrom('chapters')
      .select(['title', 'updated_by'])
      .where('id', '=', world.c1)
      .executeTakeFirstOrThrow();
    expect(row.title).toBe('Renamed chapter');

    const page = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/page/${world.pageInC1}/title`,
      headers: { cookie: editor },
      payload: { title: 'Renamed Page!' },
    });
    expect(page.statusCode).toBe(200);
    const meta = await app.inject({
      method: 'GET',
      url: `/api/pages/${world.pageInC1}`,
      headers: { cookie: editor },
    });
    expect((meta.json() as { slug: string }).slug).toBe('renamed-page');
  });

  it('requires manage for organizations, projects and books', async () => {
    await seedGrant(db, world.tenantId, 'organization', world.org1, world.editorId, 'editor');
    const editor = await signIn(app, 'editor@example.com');
    const denied = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/organization/${world.org1}/title`,
      headers: { cookie: editor },
      payload: { title: 'Nope' },
    });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied)).toBe('forbidden');
    const bookDenied = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/book/${world.b1}/title`,
      headers: { cookie: editor },
      payload: { title: 'Nope' },
    });
    expect(bookDenied.statusCode).toBe(403);

    await seedGrant(db, world.tenantId, 'organization', world.org1, world.editorId, 'admin');
    const org = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/organization/${world.org1}/title`,
      headers: { cookie: editor },
      payload: { title: 'Renamed org' },
    });
    expect(org.statusCode).toBe(200);
    expect(nodeJson(org).parent).toBeNull();
    const project = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/project/${world.pA}/title`,
      headers: { cookie: admin },
      payload: { title: 'Renamed project' },
    });
    expect(nodeJson(project).parent).toEqual({ type: 'organization', id: world.org1 });
  });

  it('404s unknown, deleted and foreign-tenant ids', async () => {
    const unknown = await app.inject({
      method: 'PATCH',
      url: '/api/nodes/page/no-such-page/title',
      headers: { cookie: admin },
      payload: { title: 'Ghost' },
    });
    expect(unknown.statusCode).toBe(404);

    const deletedPage = await seedPage(db, world.tenantId, world.b1, 'Trashed', {
      deletedAt: nowMs(),
    });
    const deleted = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/page/${deletedPage}/title`,
      headers: { cookie: admin },
      payload: { title: 'Ghost' },
    });
    expect(deleted.statusCode).toBe(404);

    const other = await signIn(app, 'other@example.com');
    const foreign = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/organization/${world.org1}/title`,
      headers: { cookie: other },
      payload: { title: 'Stolen' },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('rejects an unknown node type with a validation error', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/nodes/attachment/${world.b1}/title`,
      headers: { cookie: admin },
      payload: { title: 'Whatever' },
    });
    expect(response.statusCode).toBe(400);
    expect(errorCode(response)).toBe('validation_error');
  });
});

describe('nodes.move', () => {
  let handle: DatabaseHandle;
  let db: Kysely<Database>;
  let app: TestApp;
  let world: Awaited<ReturnType<typeof seedWorld>>;
  let admin: string;

  beforeEach(async () => {
    resetLoginRateLimiter();
    ({ handle, db, app } = await openTest());
    world = await seedWorld(db);
    admin = await signIn(app, 'admin@example.com');
  });

  it('moves a project into another organization', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/nodes/project/${world.pA}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'organization', targetId: world.org2 },
    });
    expect(response.statusCode).toBe(200);
    expect(nodeJson(response)).toEqual({
      type: 'project',
      id: world.pA,
      parent: { type: 'organization', id: world.org2 },
      position: 1024,
    });
    const row = await scoped(db, world.tenantId)
      .selectFrom('projects')
      .select('organization_id')
      .where('id', '=', world.pA)
      .executeTakeFirstOrThrow();
    expect(row.organization_id).toBe(world.org2);
  });

  it('moves a book into another project', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/nodes/book/${world.b1}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'project', targetId: world.pB },
    });
    expect(response.statusCode).toBe(200);
    expect(nodeJson(response).parent).toEqual({ type: 'project', id: world.pB });
  });

  it('moves a chapter into another book and its pages follow', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/nodes/chapter/${world.c1}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'book', targetId: world.b2 },
    });
    expect(response.statusCode).toBe(200);
    expect(nodeJson(response).parent).toEqual({ type: 'book', id: world.b2 });
    const pages = await scoped(db, world.tenantId)
      .selectFrom('pages')
      .select(['id', 'book_id'])
      .where('id', 'in', [world.pageInC1, world.subPage])
      .execute();
    expect(pages.map((row) => row.book_id).sort()).toEqual([world.b2, world.b2]);
  });

  it('moves a page to the book top level within one book with edit alone', async () => {
    await seedGrant(db, world.tenantId, 'book', world.b1, world.editorId, 'editor');
    const editor = await signIn(app, 'editor@example.com');
    const response = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC1}/move`,
      headers: { cookie: editor },
      payload: { targetType: 'book', targetId: world.b1 },
    });
    expect(response.statusCode).toBe(200);
    expect(nodeJson(response).parent).toEqual({ type: 'book', id: world.b1 });
    const row = await scoped(db, world.tenantId)
      .selectFrom('pages')
      .select(['chapter_id', 'parent_page_id'])
      .where('id', '=', world.pageInC1)
      .executeTakeFirstOrThrow();
    expect(row.chapter_id).toBeNull();
    expect(row.parent_page_id).toBeNull();
    // The sub-page stays below the moved page and inherits the null chapter.
    const sub = await scoped(db, world.tenantId)
      .selectFrom('pages')
      .select(['chapter_id', 'parent_page_id', 'book_id'])
      .where('id', '=', world.subPage)
      .executeTakeFirstOrThrow();
    expect(sub.parent_page_id).toBe(world.pageInC1);
    expect(sub.chapter_id).toBeNull();
    expect(sub.book_id).toBe(world.b1);
  });

  it('moves a page into a chapter and under another page', async () => {
    const intoChapter = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.topPage1}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'chapter', targetId: world.c2 },
    });
    expect(intoChapter.statusCode).toBe(200);
    expect(nodeJson(intoChapter).parent).toEqual({ type: 'chapter', id: world.c2 });

    const underPage = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC2}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'page', targetId: world.pageInC1 },
    });
    expect(underPage.statusCode).toBe(200);
    expect(nodeJson(underPage).parent).toEqual({ type: 'page', id: world.pageInC1 });
    // A sub-page's chapter equals the parent's chapter (docs/spec/02).
    const row = await scoped(db, world.tenantId)
      .selectFrom('pages')
      .select(['chapter_id', 'parent_page_id'])
      .where('id', '=', world.pageInC2)
      .executeTakeFirstOrThrow();
    expect(row.chapter_id).toBe(world.c1);
    expect(row.parent_page_id).toBe(world.pageInC1);
  });

  it('rejects every target the hierarchy forbids', async () => {
    const forbidden: [string, string, string][] = [
      ['organization', 'book', world.b1],
      ['organization', 'organization', world.org2],
      ['project', 'project', world.pB],
      ['project', 'book', world.b1],
      ['book', 'book', world.b2],
      ['book', 'chapter', world.c1],
      ['chapter', 'chapter', world.c2],
      ['chapter', 'page', world.pageInC1],
      ['page', 'project', world.pA],
      ['page', 'organization', world.org1],
    ];
    for (const [type, targetType, targetId] of forbidden) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/nodes/${type}/${type === 'page' ? world.pageInC1 : type === 'chapter' ? world.c1 : type === 'book' ? world.b1 : type === 'project' ? world.pA : world.org1}/move`,
        headers: { cookie: admin },
        payload: { targetType, targetId },
      });
      expect(response.statusCode, `${type} -> ${targetType}`).toBe(400);
      expect(errorCode(response), `${type} -> ${targetType}`).toBe('invalid_move_target');
    }
  });

  it('refuses cycles into the page itself or its descendants', async () => {
    const self = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC1}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'page', targetId: world.pageInC1 },
    });
    expect(self.statusCode).toBe(400);
    expect(errorCode(self)).toBe('invalid_move_target');
    const descendant = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC1}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'page', targetId: world.subPage },
    });
    expect(descendant.statusCode).toBe(400);
    expect(errorCode(descendant)).toBe('invalid_move_target');
  });

  it('requires manage on the source book to move a page across books', async () => {
    await seedGrant(db, world.tenantId, 'book', world.b1, world.editorId, 'editor');
    await seedGrant(db, world.tenantId, 'book', world.b2, world.editorId, 'editor');
    const editor = await signIn(app, 'editor@example.com');
    const denied = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC1}/move`,
      headers: { cookie: editor },
      payload: { targetType: 'chapter', targetId: world.c3 },
    });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied)).toBe('forbidden');

    await seedGrant(db, world.tenantId, 'book', world.b1, world.editorId, 'admin');
    const allowed = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC1}/move`,
      headers: { cookie: editor },
      payload: { targetType: 'chapter', targetId: world.c3 },
    });
    expect(allowed.statusCode).toBe(200);
    expect(nodeJson(allowed).parent).toEqual({ type: 'chapter', id: world.c3 });
    const pages = await scoped(db, world.tenantId)
      .selectFrom('pages')
      .select(['id', 'book_id', 'chapter_id'])
      .where('id', 'in', [world.pageInC1, world.subPage])
      .execute();
    expect(pages.map((row) => `${row.book_id}:${row.chapter_id}`).sort()).toEqual(
      [`${world.b2}:${world.c3}`, `${world.b2}:${world.c3}`].sort(),
    );
  });

  it('places via beforeId/afterId among the new siblings and defaults to the end', async () => {
    // Book level shares one grid: c1(1024), c2(2048), topPage1(3072).
    const between = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC2}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'book', targetId: world.b1, afterId: world.c2 },
    });
    expect(between.statusCode).toBe(200);
    expect(nodeJson(between).position).toBe(2560); // midpoint(2048, 3072)

    const front = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.topPage1}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'book', targetId: world.b1, beforeId: world.c1 },
    });
    expect(nodeJson(front).position).toBe(512); // midpoint(0, 1024)

    const end = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC1}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'book', targetId: world.b1 },
    });
    expect(nodeJson(end).position).toBe(3584); // max(512,1024,2048,2560) + 1024
  });

  it('renumbers the sibling list when the neighbours leave no gap', async () => {
    const bGrid = await seedBook(db, world.tenantId, world.pB, 'Grid Book', 1024);
    const tightA = await seedChapter(db, world.tenantId, bGrid, 'A', 1024);
    const tightB = await seedChapter(db, world.tenantId, bGrid, 'B', 1025);

    const response = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC2}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'book', targetId: bGrid, afterId: tightA, beforeId: tightB },
    });
    expect(response.statusCode).toBe(200);
    expect(nodeJson(response).position).toBe(1536); // midpoint after renumber
    const positions = await scoped(db, world.tenantId)
      .selectFrom('chapters')
      .select(['id', 'position'])
      .where('id', 'in', [tightA, tightB])
      .execute();
    const byId = new Map(positions.map((row) => [row.id, row.position]));
    expect(byId.get(tightA)).toBe(1024);
    expect(byId.get(tightB)).toBe(2048);
  });

  it('rejects placement anchors that are not live siblings', async () => {
    const notSibling = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC2}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'book', targetId: world.b1, beforeId: world.pageInC1 },
    });
    expect(notSibling.statusCode).toBe(400);
    expect(errorCode(notSibling)).toBe('validation_error');

    const sameAnchor = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC2}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'book', targetId: world.b1, beforeId: world.c1, afterId: world.c1 },
    });
    expect(sameAnchor.statusCode).toBe(400);
    expect(errorCode(sameAnchor)).toBe('validation_error');
  });

  it('404s foreign sources and foreign or deleted targets', async () => {
    const unknownSource = await app.inject({
      method: 'POST',
      url: '/api/nodes/page/no-such-page/move',
      headers: { cookie: admin },
      payload: { targetType: 'book', targetId: world.b1 },
    });
    expect(unknownSource.statusCode).toBe(404);

    const foreignTarget = await app.inject({
      method: 'POST',
      url: `/api/nodes/project/${world.pA}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'organization', targetId: world.orgT2 },
    });
    expect(foreignTarget.statusCode).toBe(404);

    const deletedTarget = await seedChapter(db, world.tenantId, world.b2, 'Trashed chapter', 1024);
    await scoped(db, world.tenantId)
      .updateTable('chapters')
      .set({ deleted_at: nowMs() })
      .where('id', '=', deletedTarget)
      .execute();
    const deleted = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC1}/move`,
      headers: { cookie: admin },
      payload: { targetType: 'chapter', targetId: deletedTarget },
    });
    expect(deleted.statusCode).toBe(404);
  });

  it('keeps the moved page invisible to a reader-only caller of the target book', async () => {
    await seedGrant(db, world.tenantId, 'book', world.b1, world.readerId, 'reader');
    const reader = await signIn(app, 'reader@example.com');
    const response = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.pageInC1}/move`,
      headers: { cookie: reader },
      payload: { targetType: 'book', targetId: world.b1 },
    });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response)).toBe('forbidden');
  });
});

describe('nodes.reorder', () => {
  let handle: DatabaseHandle;
  let db: Kysely<Database>;
  let app: TestApp;
  let world: Awaited<ReturnType<typeof seedWorld>>;
  let admin: string;

  beforeEach(async () => {
    resetLoginRateLimiter();
    ({ handle, db, app } = await openTest());
    world = await seedWorld(db);
    admin = await signIn(app, 'admin@example.com');
  });

  it('moves a node before, after and (by default) to the end of its siblings', async () => {
    // Book-level grid: c1(1024), c2(2048), topPage1(3072).
    const before = await app.inject({
      method: 'POST',
      url: `/api/nodes/chapter/${world.c2}/reorder`,
      headers: { cookie: admin },
      payload: { beforeId: world.c1 },
    });
    expect(before.statusCode).toBe(200);
    expect(nodeJson(before).position).toBe(512); // midpoint(0, 1024)
    expect(nodeJson(before).parent).toEqual({ type: 'book', id: world.b1 });

    const after = await app.inject({
      method: 'POST',
      url: `/api/nodes/chapter/${world.c1}/reorder`,
      headers: { cookie: admin },
      payload: { afterId: world.topPage1 },
    });
    expect(nodeJson(after).position).toBe(4096); // 3072 + 1024

    const end = await app.inject({
      method: 'POST',
      url: `/api/nodes/page/${world.topPage1}/reorder`,
      headers: { cookie: admin },
      payload: {},
    });
    expect(nodeJson(end).position).toBe(5120); // max(512, 4096) + 1024
  });

  it('reorders between two anchors and renumbers when no gap is left', async () => {
    const adjacentA = await seedChapter(db, world.tenantId, world.b1, 'A', 4096);
    const adjacentB = await seedChapter(db, world.tenantId, world.b1, 'B', 4097);
    const response = await app.inject({
      method: 'POST',
      url: `/api/nodes/chapter/${world.c1}/reorder`,
      headers: { cookie: admin },
      payload: { afterId: adjacentA, beforeId: adjacentB },
    });
    expect(response.statusCode).toBe(200);
    expect(nodeJson(response).position).toBe(3584); // midpoint(3072, 4096) after renumber
    const positions = await scoped(db, world.tenantId)
      .selectFrom('chapters')
      .select(['id', 'position'])
      .where('id', 'in', [world.c1, world.c2, adjacentA, adjacentB])
      .execute();
    const byId = new Map(positions.map((row) => [row.id, row.position]));
    // The live book-level list (c2, topPage1, A, B — one shared grid) was
    // renumbered to 1024/2048/3072/4096 by position order; c1 took the
    // midpoint between the re-read anchors.
    expect(byId.get(world.c2)).toBe(1024);
    expect(byId.get(adjacentA)).toBe(3072);
    expect(byId.get(adjacentB)).toBe(4096);
  });

  it('reorders organizations on the tenant level and needs no manage there', async () => {
    await seedGrant(db, world.tenantId, 'organization', world.org1, world.editorId, 'editor');
    const editor = await signIn(app, 'editor@example.com');
    const response = await app.inject({
      method: 'POST',
      url: `/api/nodes/organization/${world.org1}/reorder`,
      headers: { cookie: editor },
      payload: { afterId: world.org2 },
    });
    expect(response.statusCode).toBe(200);
    expect(nodeJson(response)).toEqual({
      type: 'organization',
      id: world.org1,
      parent: null,
      position: 3072, // org2 sits at 2048
    });
  });

  it('rejects anchors that do not share the parent', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/nodes/chapter/${world.c1}/reorder`,
      headers: { cookie: admin },
      payload: { beforeId: world.pageInC2 },
    });
    expect(response.statusCode).toBe(400);
    expect(errorCode(response)).toBe('validation_error');
  });
});

describe('nodes.delete', () => {
  let handle: DatabaseHandle;
  let db: Kysely<Database>;
  let app: TestApp;
  let world: Awaited<ReturnType<typeof seedWorld>>;
  let admin: string;

  beforeEach(async () => {
    resetLoginRateLimiter();
    ({ handle, db, app } = await openTest());
    world = await seedWorld(db);
    admin = await signIn(app, 'admin@example.com');
  });

  it('soft-deletes a chapter and its pages with one shared timestamp', async () => {
    const response = await app.inject({
      method: 'DELETE',
      url: `/api/nodes/chapter/${world.c1}`,
      headers: { cookie: admin },
    });
    expect(response.statusCode).toBe(200);
    expect(nodeJson(response)).toEqual({
      type: 'chapter',
      id: world.c1,
      parent: { type: 'book', id: world.b1 },
      position: 1024,
    });
    const chapter = await scoped(db, world.tenantId)
      .selectFrom('chapters')
      .select('deleted_at')
      .where('id', '=', world.c1)
      .executeTakeFirstOrThrow();
    const pages = await scoped(db, world.tenantId)
      .selectFrom('pages')
      .select(['id', 'deleted_at'])
      .where('id', 'in', [world.pageInC1, world.subPage])
      .execute();
    expect(chapter.deleted_at).not.toBeNull();
    expect(pages).toHaveLength(2);
    for (const page of pages) {
      expect(page.deleted_at).toBe(chapter.deleted_at);
    }
  });

  it('deletes a page subtree and the nodes vanish from get_tree', async () => {
    const treeUrl = `/api/tree?rootType=book&rootId=${world.b1}&depth=10`;
    const before = await app.inject({ method: 'GET', url: treeUrl, headers: { cookie: admin } });
    const beforeIds = collectTreeIds((before.json() as { nodes: TreeNodeJson[] }).nodes);
    expect(beforeIds.has(world.pageInC1)).toBe(true);
    expect(beforeIds.has(world.subPage)).toBe(true);

    const response = await app.inject({
      method: 'DELETE',
      url: `/api/nodes/page/${world.pageInC1}`,
      headers: { cookie: admin },
    });
    expect(response.statusCode).toBe(200);

    const after = await app.inject({ method: 'GET', url: treeUrl, headers: { cookie: admin } });
    const afterIds = collectTreeIds((after.json() as { nodes: TreeNodeJson[] }).nodes);
    expect(afterIds.has(world.pageInC1)).toBe(false);
    expect(afterIds.has(world.subPage)).toBe(false);
    expect(afterIds.has(world.c1)).toBe(true);
  });

  it('cascades an organization delete over projects, books, chapters and pages', async () => {
    const response = await app.inject({
      method: 'DELETE',
      url: `/api/nodes/organization/${world.org1}`,
      headers: { cookie: admin },
    });
    expect(response.statusCode).toBe(200);
    const live = await Promise.all([
      scoped(db, world.tenantId)
        .selectFrom('projects')
        .select('id')
        .where('deleted_at', 'is', null)
        .execute(),
      scoped(db, world.tenantId)
        .selectFrom('books')
        .select('id')
        .where('deleted_at', 'is', null)
        .execute(),
      scoped(db, world.tenantId)
        .selectFrom('chapters')
        .select('id')
        .where('deleted_at', 'is', null)
        .execute(),
      scoped(db, world.tenantId)
        .selectFrom('pages')
        .select('id')
        .where('deleted_at', 'is', null)
        .execute(),
    ]);
    for (const rows of live) {
      expect(rows).toHaveLength(0);
    }
  });

  it('requires tenant admin for organizations and edit for pages', async () => {
    await seedGrant(db, world.tenantId, 'organization', world.org1, world.editorId, 'admin');
    await seedGrant(db, world.tenantId, 'book', world.b1, world.readerId, 'reader');
    const orgAdmin = await signIn(app, 'editor@example.com');
    const reader = await signIn(app, 'reader@example.com');

    const orgDenied = await app.inject({
      method: 'DELETE',
      url: `/api/nodes/organization/${world.org1}`,
      headers: { cookie: orgAdmin },
    });
    expect(orgDenied.statusCode).toBe(403);
    expect(errorCode(orgDenied)).toBe('forbidden');

    const pageDenied = await app.inject({
      method: 'DELETE',
      url: `/api/nodes/page/${world.pageInC1}`,
      headers: { cookie: reader },
    });
    expect(pageDenied.statusCode).toBe(403);

    // A plain org admin may delete projects/books in their organization.
    const projectAllowed = await app.inject({
      method: 'DELETE',
      url: `/api/nodes/project/${world.pB}`,
      headers: { cookie: orgAdmin },
    });
    expect(projectAllowed.statusCode).toBe(200);
  });

  it('404s nodes of another tenant', async () => {
    const other = await signIn(app, 'other@example.com');
    const response = await app.inject({
      method: 'DELETE',
      url: `/api/nodes/book/${world.b1}`,
      headers: { cookie: other },
    });
    expect(response.statusCode).toBe(404);
    const own = await scoped(db, world.tenantId)
      .selectFrom('books')
      .select('deleted_at')
      .where('id', '=', world.b1)
      .executeTakeFirstOrThrow();
    expect(own.deleted_at).toBeNull();
  });
});
