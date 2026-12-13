import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type {
  Database,
  ObjectRole,
  PageStatus,
  TenantRole,
} from '../../../../src/server/db/schema.js';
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
  options: { title?: string; position?: number; deletedAt?: number } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('chapters', {
      id,
      book_id: bookId,
      title: options.title ?? 'Seeded chapter',
      position: options.position ?? 1024,
      deleted_at: options.deletedAt ?? null,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

interface PageSeedOptions {
  chapterId?: string;
  parentPageId?: string;
  title?: string;
  status?: PageStatus;
  position?: number;
  deletedAt?: number;
}

async function seedPage(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  options: PageSeedOptions = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('pages', {
      id,
      book_id: bookId,
      chapter_id: options.chapterId ?? null,
      parent_page_id: options.parentPageId ?? null,
      title: options.title ?? 'Seeded page',
      slug: 'seeded-page',
      content_json: '{"type":"doc","content":[]}',
      version: 0,
      status: options.status ?? 'draft',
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

interface TreeNodeJson {
  type: string;
  id: string;
  title: string;
  position: number;
  hasChildren: boolean;
  status?: PageStatus;
  children?: TreeNodeJson[];
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

/** A book with chapters, interleaved book-top pages, chapter-top pages and
 * sub-pages (one draft deep), plus one private sibling book nobody reads. */
async function seedWorld(db: Kysely<Database>, tenantId: string) {
  const orgOne = await seedOrganization(db, tenantId, 'org-one', 1024);
  const orgTwo = await seedOrganization(db, tenantId, 'org-two', 2048);
  const projA = await seedProject(db, tenantId, orgOne, 'p-a', 1024);
  const projB = await seedProject(db, tenantId, orgOne, 'p-b', 2048);
  const projHidden = await seedProject(db, tenantId, orgTwo, 'p-hidden', 1024);
  const bookOne = await seedBook(db, tenantId, projA, 'Book One', 1024);
  const bookTwo = await seedBook(db, tenantId, projB, 'Book Two', 1024);
  const bookHidden = await seedBook(db, tenantId, projHidden, 'Hidden Book', 1024);

  // The sibling grid of Book One: ch1, topA, ch2, topB, draftTop.
  const ch1 = await seedChapter(db, tenantId, bookOne, { title: 'Chapter One', position: 1024 });
  const topA = await seedPage(db, tenantId, bookOne, {
    title: 'Top A',
    status: 'published',
    position: 2048,
  });
  const ch2 = await seedChapter(db, tenantId, bookOne, { title: 'Chapter Two', position: 3072 });
  await seedPage(db, tenantId, bookOne, {
    title: 'Top B',
    status: 'published',
    position: 4096,
  });
  const draftTop = await seedPage(db, tenantId, bookOne, { title: 'Draft Top', position: 5120 });
  // Chapter One: published page `Deep` whose only children are drafts.
  const deep = await seedPage(db, tenantId, bookOne, {
    chapterId: ch1,
    title: 'Deep',
    status: 'published',
    position: 1024,
  });
  await seedPage(db, tenantId, bookOne, {
    parentPageId: deep,
    title: 'Draft Leaf',
    position: 1024,
  });
  await seedPage(db, tenantId, bookOne, {
    parentPageId: deep,
    title: 'Other Draft Leaf',
    position: 2048,
  });
  // Top A has a live sub-page.
  await seedPage(db, tenantId, bookOne, {
    parentPageId: topA,
    title: 'Under A',
    status: 'published',
    position: 1024,
  });
  // A soft-deleted chapter and its page never appear.
  const trashedChapter = await seedChapter(db, tenantId, bookOne, {
    title: 'Trashed Chapter',
    position: 6144,
    deletedAt: nowMs(),
  });
  await seedPage(db, tenantId, bookOne, {
    chapterId: trashedChapter,
    title: 'Trashed Chapter Page',
    status: 'published',
  });
  return {
    orgOne,
    orgTwo,
    projA,
    projB,
    projHidden,
    bookOne,
    bookTwo,
    bookHidden,
    ch1,
    ch2,
    topA,
    deep,
    draftTop,
    trashedChapter,
  };
}

describe('tree.get over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  async function fixture() {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, tenantId, bob, 'user');
    const cara = await seedUser(db, 'cara@example.com', 'Cara');
    await seedMembership(db, tenantId, cara, 'user');
    const adaCookie = await signIn(app, 'ada@example.com');
    const bobCookie = await signIn(app, 'bob@example.com');
    const caraCookie = await signIn(app, 'cara@example.com');
    const world = await seedWorld(db, tenantId);
    // Cara reads Book One only; Bob has no grants at all.
    await seedGrant(db, tenantId, 'book', world.bookOne, cara, 'reader');
    const tree = async (query: string, cookie: string = adaCookie) =>
      await app.inject({ method: 'GET', url: `/api/tree?${query}`, headers: { cookie } });
    const nodes = async (query: string, cookie: string = adaCookie): Promise<TreeNodeJson[]> => {
      const response = await tree(query, cookie);
      expect(response.statusCode).toBe(200);
      return (response.json() as { nodes: TreeNodeJson[] }).nodes;
    };
    return { app, db, tenantId, adaCookie, bobCookie, caraCookie, world, tree, nodes };
  }

  it('expands a tenant root level by level with truthful hasChildren', async () => {
    const { nodes, world } = await fixture();

    // depth 1: roots only, no children key anywhere.
    const shallow = await nodes('rootType=tenant&depth=1');
    expect(shallow.map((n) => [n.type, n.id, n.hasChildren])).toEqual([
      ['organization', world.orgOne, true],
      // The admin reads every book, so even the "hidden" one keeps Org Two
      // expandable; readers see it differently (see the readability test).
      ['organization', world.orgTwo, true],
    ]);
    expect(shallow[0]).not.toHaveProperty('children');

    // depth 2 (the default): projects under orgs, still cut below.
    const two = await nodes('rootType=tenant');
    expect(two).toHaveLength(2);
    expect(two[0]!.children!.map((n) => [n.type, n.id, n.hasChildren])).toEqual([
      ['project', world.projA, true],
      ['project', world.projB, true],
    ]);
    expect(two[0]!.children![0]).not.toHaveProperty('children');

    // depth 3: books under projects.
    const three = await nodes('rootType=tenant&depth=3');
    const bookNodes = three[0]!.children!.flatMap((project) => project.children ?? []);
    expect(bookNodes.map((n) => [n.id, n.hasChildren])).toEqual([
      [world.bookOne, true],
      [world.bookTwo, false],
    ]);
    expect(bookNodes[0]).not.toHaveProperty('children');
  });

  it('interleaves chapters and book-top pages, hangs sub-pages under parents', async () => {
    const { nodes, world } = await fixture();

    const two = await nodes(`rootType=book&rootId=${world.bookOne}&depth=2`);
    const book = two[0]!;
    expect(book).toMatchObject({ type: 'book', id: world.bookOne, hasChildren: true });
    // One shared position grid: ch1, Top A, ch2, Top B, Draft Top.
    expect(book.children!.map((n) => [n.type, n.title])).toEqual([
      ['chapter', 'Chapter One'],
      ['page', 'Top A'],
      ['chapter', 'Chapter Two'],
      ['page', 'Top B'],
      ['page', 'Draft Top'],
    ]);
    expect(book.children!.map((n) => n.position)).toEqual([1024, 2048, 3072, 4096, 5120]);
    expect(book.children!.map((n) => n.status)).toEqual([
      undefined,
      'published',
      undefined,
      'published',
      'draft',
    ]);

    // depth 3 expands one level below: chapter pages and sub-pages.
    const three = await nodes(`rootType=book&rootId=${world.bookOne}&depth=3`);
    const [ch1, topA, ch2] = three[0]!.children!;
    expect(ch1!.children!.map((n) => n.title)).toEqual(['Deep']);
    expect(topA!.children!.map((n) => n.title)).toEqual(['Under A']);
    expect(ch2!.children).toEqual([]); // expanded and empty
    expect(ch2!.hasChildren).toBe(false);
    expect(three[0]!.children![4]!.hasChildren).toBe(false); // Draft Top has no children
  });

  it('orders a service-created chapter and page mix on the shared grid', async () => {
    // Interleaving proven on rows the create services actually wrote — no
    // hand-seeded positions: every append lands strictly past every live
    // chapter AND top-level page of the book.
    const { app, nodes, world, adaCookie } = await fixture();
    const post = async (url: string, payload: object) => {
      const response = await app.inject({
        method: 'POST',
        url,
        payload,
        headers: { cookie: adaCookie },
      });
      expect(response.statusCode).toBe(200);
    };
    await post(`/api/books/${world.bookTwo}/chapters`, { title: 'Chapter A' }); // 1024
    await post('/api/pages', { bookId: world.bookTwo, title: 'Top A' }); // 2048
    await post(`/api/books/${world.bookTwo}/chapters`, { title: 'Chapter B' }); // 3072
    await post('/api/pages', { bookId: world.bookTwo, title: 'Top B' }); // 4096
    await post(`/api/books/${world.bookTwo}/chapters`, { title: 'Chapter C' }); // 5120

    const two = await nodes(`rootType=book&rootId=${world.bookTwo}&depth=2`);
    const book = two[0]!;
    expect(book.children!.map((n) => [n.type, n.title])).toEqual([
      ['chapter', 'Chapter A'],
      ['page', 'Top A'],
      ['chapter', 'Chapter B'],
      ['page', 'Top B'],
      ['chapter', 'Chapter C'],
    ]);
    const positions = book.children!.map((n) => n.position);
    expect(positions).toEqual([1024, 2048, 3072, 4096, 5120]);
    expect(new Set(positions).size).toBe(positions.length);
  });

  it('caps at the requested depth but keeps hasChildren truthful', async () => {
    const { nodes, world } = await fixture();
    // depth 2 on a chapter root: its pages show, their children only as
    // `hasChildren` — never attached.
    const two = await nodes(`rootType=chapter&rootId=${world.ch1}&depth=2`);
    expect(two).toHaveLength(1);
    const chapter = two[0]!;
    expect(chapter).toMatchObject({ type: 'chapter', id: world.ch1, hasChildren: true });
    expect(chapter.children!.map((n) => [n.title, n.hasChildren])).toEqual([['Deep', true]]);
    expect(chapter.children![0]).not.toHaveProperty('children');
    // depth 3 reaches the draft leaves for the admin.
    const three = await nodes(`rootType=chapter&rootId=${world.ch1}&depth=3`);
    expect(three[0]!.children![0]!.children!.map((n) => n.title)).toEqual([
      'Draft Leaf',
      'Other Draft Leaf',
    ]);
  });

  it('hides drafts from readers — including through hasChildren', async () => {
    const { nodes, world, caraCookie } = await fixture();
    const two = await nodes(`rootType=book&rootId=${world.bookOne}&depth=2`, caraCookie);
    const book = two[0]!;
    // Draft Top vanishes for the reader...
    expect(book.children!.map((n) => n.title)).toEqual([
      'Chapter One',
      'Top A',
      'Chapter Two',
      'Top B',
    ]);
    // ...and Deep has no VISIBLE children, so its hasChildren flips too.
    const ch1 = book.children![0]!;
    const three = await nodes(`rootType=book&rootId=${world.bookOne}&depth=3`, caraCookie);
    expect(three[0]!.children!.find((n) => n.id === ch1.id)!.children![0]).toMatchObject({
      title: 'Deep',
      hasChildren: false,
    });
  });

  it('hides everything the caller cannot read', async () => {
    const { nodes, tree, world, bobCookie, caraCookie } = await fixture();
    // Bob (no grants): an empty forest, even for the tenant root, and he
    // cannot root a tree at the book others can read either.
    expect(await nodes('rootType=tenant&depth=10', bobCookie)).toEqual([]);
    expect((await tree(`rootType=book&rootId=${world.bookOne}`, bobCookie)).statusCode).toBe(403);
    // Cara reads Book One only: Org One stays navigable as far as it holds
    // readable content, Org Two, Book Two and the hidden book never appear.
    const caraTree = await nodes('rootType=tenant&depth=4', caraCookie);
    expect(caraTree.map((n) => n.id)).toEqual([world.orgOne]);
    expect(caraTree[0]!.children).toHaveLength(1); // projB holds nothing readable
    const projA = caraTree[0]!.children![0]!;
    expect(projA.id).toBe(world.projA);
    expect(projA.children!.map((n) => n.id)).toEqual([world.bookOne]);
    // Book children for a reader: drafts excluded, chapters interleaved.
    expect(projA.children![0]!.children!.map((n) => n.title)).toEqual([
      'Chapter One',
      'Top A',
      'Chapter Two',
      'Top B',
    ]);
    // Trashed rows never surface: the seeded soft-deleted chapter and its
    // published page are absent from the admin's full tree as well.
    const adminTree = await nodes(`rootType=book&rootId=${world.bookOne}&depth=4`);
    const titles = adminTree[0]!.children!.flatMap((n) => [
      n.title,
      ...(n.children ?? []).flatMap((c) => [c.title, ...(c.children ?? []).map((p) => p.title)]),
    ]);
    expect(titles).not.toContain('Trashed Chapter');
    expect(titles).not.toContain('Trashed Chapter Page');
  });

  it('supports page roots and hides draft roots from readers', async () => {
    const { tree, nodes, world, caraCookie } = await fixture();
    // A page root carries `status` and expands to its children.
    const root = await nodes(`rootType=page&rootId=${world.deep}&depth=2`);
    expect(root).toHaveLength(1);
    expect(root[0]).toMatchObject({ type: 'page', id: world.deep, status: 'published' });
    expect(root[0]!.children!.map((n) => n.title)).toEqual(['Draft Leaf', 'Other Draft Leaf']);
    // The same root for a reader: Deep is published but its drafts are all
    // pruned — hasChildren turns false and children stays attached but empty.
    const readerRoot = await nodes(`rootType=page&rootId=${world.deep}&depth=2`, caraCookie);
    expect(readerRoot[0]).toMatchObject({ hasChildren: false, children: [] });

    // A published page root with visible children keeps hasChildren true.
    const topA = await nodes(`rootType=page&rootId=${world.topA}&depth=1`);
    expect(topA[0]).toMatchObject({ status: 'published', hasChildren: true });
    // A draft root is invisible to readers like any other draft, while the
    // admin roots at it without trouble.
    expect((await tree(`rootType=page&rootId=${world.draftTop}`, caraCookie)).statusCode).toBe(404);
    const adminDraft = await tree(`rootType=page&rootId=${world.draftTop}`);
    expect(adminDraft.statusCode).toBe(200);
    expect((adminDraft.json() as { nodes: TreeNodeJson[] }).nodes[0]).toMatchObject({
      status: 'draft',
      hasChildren: false,
    });
  });

  it('validates the query and gates unknown or unreadable roots', async () => {
    const { app, tree, world, bobCookie, caraCookie, adaCookie } = await fixture();
    expect((await tree('rootType=book', adaCookie)).statusCode).toBe(400);
    expect((await tree('rootType=book&rootId=&depth=2', adaCookie)).statusCode).toBe(400);
    expect(errorCode(await tree('rootType=book&rootId=&depth=2', adaCookie))).toBe(
      'validation_error',
    );
    expect(
      (await tree(`rootType=book&rootId=${world.bookOne}&depth=0`, adaCookie)).statusCode,
    ).toBe(400);
    expect(
      (await tree(`rootType=book&rootId=${world.bookOne}&depth=11`, adaCookie)).statusCode,
    ).toBe(400);
    expect(
      (await tree(`rootType=book&rootId=${world.bookOne}&depth=two`, adaCookie)).statusCode,
    ).toBe(400);
    expect((await tree(`rootType=tenant&rootId=${world.orgOne}`, adaCookie)).statusCode).toBe(400);
    // Anonymous never reaches the engine (pipeline 401).
    const anon = await app.inject({ method: 'GET', url: '/api/tree?rootType=tenant' });
    expect(anon.statusCode).toBe(401);
    expect(errorCode(anon)).toBe('unauthorized');
    // Unknown roots 404 like the get services; a root the caller holds no
    // role on answers 403 — and a soft-deleted chapter cannot be rooted.
    expect((await tree('rootType=organization&rootId=no-such-org', adaCookie)).statusCode).toBe(
      404,
    );
    expect(
      (await tree(`rootType=organization&rootId=${world.orgTwo}`, caraCookie)).statusCode,
    ).toBe(403);
    expect((await tree(`rootType=book&rootId=${world.bookOne}`, bobCookie)).statusCode).toBe(403);
    // A soft-deleted chapter cannot be rooted either.
    expect(
      (await tree(`rootType=chapter&rootId=${world.trashedChapter}`, adaCookie)).statusCode,
    ).toBe(404);
  });
});
