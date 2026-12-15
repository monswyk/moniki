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
import { slugify } from '../../../../src/server/services/content/pages.js';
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
  slug?: string;
  status?: PageStatus;
  version?: number;
  position?: number;
  contentJson?: string;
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
      slug: options.slug ?? 'seeded-page',
      content_json: options.contentJson ?? '{"type":"doc","content":[]}',
      version: options.version ?? 0,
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

interface PageJson {
  id: string;
  bookId: string;
  chapterId: string | null;
  parentPageId: string | null;
  title: string;
  slug: string;
  status: PageStatus;
  version: number;
  position: number;
}

interface PageGetJson extends PageJson {
  contentJson: string | null;
  role: ObjectRole;
  // Card U6 meta line: publish/collab maintenance maintains updated_at and
  // updated_by; the read service resolves the updater's display name.
  updatedAt: number;
  updatedByName: string | null;
  breadcrumb: {
    organization: { id: string; title: string };
    project: { id: string; title: string };
    book: { id: string; title: string };
    chapter: { id: string; title: string } | null;
    parents: { id: string; title: string }[];
  };
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

describe('Page services over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('creates pages in each placement, deriving book and chapter', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');
    const chapterId = await seedChapter(db, tenantId, bookId, { title: 'Chapter One' });

    const create = async (payload: object) =>
      await app.inject({ method: 'POST', url: '/api/pages', payload, headers: { cookie } });

    // Placement one: top level in the book — appended on the position grid
    // shared with chapters, so it lands past the seeded chapter (1024).
    const top = (await create({ bookId, title: 'Book Top' })).json() as PageJson;
    expect(top).toEqual({
      id: top.id,
      bookId,
      chapterId: null,
      parentPageId: null,
      title: 'Book Top',
      slug: 'book-top',
      status: 'draft',
      version: 0,
      position: 2048,
    });

    // Placement two: chapter top level — the book is derived from the chapter.
    const inChapter = (await create({ chapterId, title: 'Chapter Top' })).json() as PageJson;
    expect(inChapter.bookId).toBe(bookId);
    expect(inChapter.chapterId).toBe(chapterId);
    expect(inChapter.parentPageId).toBeNull();
    expect(inChapter.position).toBe(1024);

    // Placement three: sub-page — book AND chapter are inherited from the
    // parent (spec 02: a sub-page's chapter equals the parent's).
    const sub = (await create({ parentPageId: inChapter.id, title: 'Sub' })).json() as PageJson;
    expect(sub.bookId).toBe(bookId);
    expect(sub.chapterId).toBe(chapterId);
    expect(sub.parentPageId).toBe(inChapter.id);
    expect(sub.position).toBe(1024);

    // A second book-top page continues the SHARED grid: chapters {1024}
    // plus book-top pages {2048} → 3072, strictly past both sibling sets.
    const second = (await create({ bookId, title: 'Second Top' })).json() as PageJson;
    expect(second.position).toBe(3072);

    // Draft, version 0, empty doc and audit stamps land in the row.
    const row = await scoped(db, tenantId)
      .selectFrom('pages')
      .select(['content_json', 'status', 'version', 'created_by', 'updated_by', 'created_at'])
      .where('id', '=', top.id)
      .executeTakeFirstOrThrow();
    expect(row.content_json).toBe('{"type":"doc","content":[]}');
    expect(row.status).toBe('draft');
    expect(row.version).toBe(0);
    expect(row.created_by).toBe(ada);
    expect(row.updated_by).toBe(ada);

    // Given content is stored verbatim as JSON text.
    const doc = { type: 'doc', content: [{ type: 'paragraph' }] };
    const withContent = (
      await create({ bookId, title: 'With Content', contentJson: doc })
    ).json() as PageJson;
    const contentRow = await scoped(db, tenantId)
      .selectFrom('pages')
      .select('content_json')
      .where('id', '=', withContent.id)
      .executeTakeFirstOrThrow();
    expect(contentRow.content_json).toBe(JSON.stringify(doc));

    // An explicit null contentJson falls back to the empty doc, instead of
    // storing the literal text "null".
    const nullContent = (
      await create({ bookId, title: 'Null Content', contentJson: null })
    ).json() as PageJson;
    const nullRow = await scoped(db, tenantId)
      .selectFrom('pages')
      .select('content_json')
      .where('id', '=', nullContent.id)
      .executeTakeFirstOrThrow();
    expect(nullRow.content_json).toBe('{"type":"doc","content":[]}');
  });

  it('rejects content that fails the shared editor schema with 400 (card 19)', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');

    const create = async (payload: object) =>
      await app.inject({ method: 'POST', url: '/api/pages', payload, headers: { cookie } });

    // A node type no card has introduced is refused before anything is
    // written (mermaid itself joined the schema with card 26).
    const bad = await create({
      bookId,
      title: 'Bad Content',
      contentJson: { type: 'doc', content: [{ type: 'embed' }] },
    });
    expect(bad.statusCode).toBe(400);
    expect(errorCode(bad)).toBe('validation_error');
    const rows = await scoped(db, tenantId)
      .selectFrom('pages')
      .select('id')
      .where('title', '=', 'Bad Content')
      .execute();
    expect(rows).toHaveLength(0);

    // A schema-valid document — including blockId attributes — still passes.
    const good = await create({
      bookId,
      title: 'Good Content',
      contentJson: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            attrs: { blockId: '01987abc-0000-7000-8000-000000000020' },
            content: [{ type: 'text', text: 'hi' }],
          },
        ],
      },
    });
    expect(good.statusCode).toBe(200);
  });

  it('appends book-top pages and chapters strictly past each other on the shared grid', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');

    const create = async (payload: object) =>
      await app.inject({ method: 'POST', url: '/api/pages', payload, headers: { cookie } });
    const createChapter = async (title: string) => {
      const response = await app.inject({
        method: 'POST',
        url: `/api/books/${bookId}/chapters`,
        payload: { title },
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { position: number }).position;
    };
    const createTop = async (title: string) =>
      ((await create({ bookId, title })).json() as PageJson).position;

    // Every grid entry arrives through the services, alternating placement,
    // so each append must clear BOTH sibling sets — chapters and pages.
    const positions = [
      await createChapter('Chapter One'), // 1024 — nothing to clear
      await createTop('Top One'), // 2048 — past the chapter
      await createTop('Top Two'), // 3072 — past the previous page
      await createChapter('Chapter Two'), // 4096 — past both pages
      await createTop('Top Three'), // 5120 — past three chapters
      await createChapter('Chapter Three'), // 6144 — past three pages
    ];
    expect(positions).toEqual([1024, 2048, 3072, 4096, 5120, 6144]);
    // No ties anywhere — the shared grid keeps positionBetween usable (14b).
    expect(new Set(positions).size).toBe(positions.length);
  });

  it('rejects every invalid placement combination with 400', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');
    const chapterId = await seedChapter(db, tenantId, bookId);
    const pageId = await seedPage(db, tenantId, bookId, { chapterId });

    const invalid = [
      { title: 'No placement' },
      { bookId, chapterId, title: 'Book and chapter' },
      { bookId, parentPageId: pageId, title: 'Book and parent' },
      { chapterId, parentPageId: pageId, title: 'Chapter and parent' },
      { bookId, chapterId, parentPageId: pageId, title: 'All three' },
    ];
    for (const payload of invalid) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/pages',
        payload,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(400);
      expect(errorCode(response)).toBe('validation_error');
    }
    // Unknown placement targets behave like missing pages (engine 404) and
    // a soft-deleted chapter like a missing chapter.
    const trashedChapter = await seedChapter(db, tenantId, bookId, { deletedAt: nowMs() });
    for (const payload of [
      { bookId: 'no-such-book', title: 'Unknown book' },
      { chapterId: 'no-such-chapter', title: 'Unknown chapter' },
      { parentPageId: 'no-such-page', title: 'Unknown parent' },
      { chapterId: trashedChapter, title: 'Trashed chapter' },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/pages',
        payload,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(404);
      expect(errorCode(response)).toBe('not_found');
    }
  });

  it('derives slugs: umlauts, accents, special characters, caps, length', () => {
    expect(slugify('Book Top')).toBe('book-top');
    expect(slugify('Grüße, Welt!')).toBe('gruesse-welt');
    expect(slugify('ÄÖÜ äöü ß')).toBe('aeoeue-aeoeue-ss');
    expect(slugify('Café naïve')).toBe('cafe-naive');
    expect(slugify('  --Hello--  World-- ')).toBe('hello-world');
    expect(slugify('A/B\\C?D=E&F')).toBe('a-b-c-d-e-f');
    // Å decomposes to a; Æ and Ø have no ASCII transliteration and drop.
    expect(slugify('ÆØÅ test')).toBe('a-test');
    expect(slugify('!!! ???')).toBe('page');
    expect(slugify('   ')).toBe('page');
    const long = slugify('word '.repeat(40).trim());
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long).not.toMatch(/-$/);
    // The cap never cuts in the middle leaving a dangling hyphen.
    expect(slugify('x'.repeat(79) + '-yz')).toBe('x'.repeat(79));
  });

  it('generates the slug from the title on create', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');

    const response = await app.inject({
      method: 'POST',
      url: '/api/pages',
      payload: { bookId, title: 'Einführung & Überblick 2026!' },
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as PageJson).slug).toBe('einfuehrung-ueberblick-2026');
  });

  it('reads a page with breadcrumb, content and caller role', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, tenantId, bob, 'user');
    const adaCookie = await signIn(app, 'ada@example.com');
    const bobCookie = await signIn(app, 'bob@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');
    await seedGrant(db, tenantId, 'book', bookId, bob, 'reader');
    const chapterId = await seedChapter(db, tenantId, bookId, { title: 'Chapter One' });
    const ancestor = await seedPage(db, tenantId, bookId, {
      chapterId,
      title: 'Middle',
      status: 'published',
    });
    const leaf = await seedPage(db, tenantId, bookId, {
      parentPageId: ancestor,
      // Spec 02 invariant that pages.create enforces: a sub-page's chapter
      // equals the parent's, so the seed carries it too.
      chapterId,
      title: 'Leaf',
      status: 'published',
      contentJson: '{"type":"doc","content":[1]}',
    });

    const get = async (id: string, cookie: string) =>
      await app.inject({ method: 'GET', url: `/api/pages/${id}`, headers: { cookie } });

    const response = await get(leaf, adaCookie);
    expect(response.statusCode).toBe(200);
    const json = response.json() as PageGetJson;
    expect(json.status).toBe('published');
    expect(json.role).toBe('admin');
    expect(json.contentJson).toBe('{"type":"doc","content":[1]}');
    // Card U6 meta line data: the seed leaves updated_by null, so the
    // updater name is null while the timestamp is present.
    expect(json.updatedAt).toBeGreaterThan(0);
    expect(json.updatedByName).toBeNull();
    expect(json.breadcrumb).toEqual({
      organization: { id: orgId, title: 'Organization org-one' },
      project: { id: projectId, title: 'Project p-one' },
      book: { id: bookId, title: 'Book One' },
      chapter: { id: chapterId, title: 'Chapter One' },
      // Root-most first: the immediate parent comes last.
      parents: [{ id: ancestor, title: 'Middle' }],
    });

    // A recorded updater resolves to its display name through the join
    // (card U6 meta line "zuletzt geändert … von <name>").
    await db.updateTable('pages').set({ updated_by: ada }).where('id', '=', leaf).execute();
    const withUpdater = (await get(leaf, adaCookie)).json() as PageGetJson;
    expect(withUpdater.updatedByName).toBe('Ada');

    // A published page is readable by readers; they see role `reader`.
    const asReader = await get(leaf, bobCookie);
    expect(asReader.statusCode).toBe(200);
    expect((asReader.json() as PageGetJson).role).toBe('reader');

    // Drafts stay editor-only: for the reader a draft answers like a
    // missing page (spec 04), while the admin reads it.
    const draft = await seedPage(db, tenantId, bookId, { title: 'Draft page' });
    expect((await get(draft, bobCookie)).statusCode).toBe(404);
    expect((await get(draft, adaCookie)).statusCode).toBe(200);

    // Unknown ids and soft-deleted ancestors stay invisible.
    expect((await get('no-such-page', adaCookie)).statusCode).toBe(404);
    const trashedParent = await seedPage(db, tenantId, bookId, {
      title: 'Trashed parent',
      deletedAt: nowMs(),
    });
    const underTrashed = await seedPage(db, tenantId, bookId, {
      parentPageId: trashedParent,
      title: 'Under trashed',
      status: 'published',
    });
    expect((await get(underTrashed, adaCookie)).statusCode).toBe(404);
    const trashedChapter = await seedChapter(db, tenantId, bookId, { deletedAt: nowMs() });
    const underTrashedChapter = await seedPage(db, tenantId, bookId, {
      chapterId: trashedChapter,
      title: 'Under trashed chapter',
      status: 'published',
    });
    expect((await get(underTrashedChapter, adaCookie)).statusCode).toBe(404);
    // The page itself can be soft-deleted too.
    const deletedPage = await seedPage(db, tenantId, bookId, {
      title: 'Deleted',
      status: 'published',
      deletedAt: nowMs(),
    });
    expect((await get(deletedPage, adaCookie)).statusCode).toBe(404);
  });

  it('enforces edit on the book and the anonymous rules', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    const cara = await seedUser(db, 'cara@example.com', 'Cara');
    await seedMembership(db, tenantId, bob, 'user');
    await seedMembership(db, tenantId, cara, 'user');
    const adaCookie = await signIn(app, 'ada@example.com');
    const bobCookie = await signIn(app, 'bob@example.com');
    const caraCookie = await signIn(app, 'cara@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');
    await seedGrant(db, tenantId, 'book', bookId, bob, 'reader');
    await seedGrant(db, tenantId, 'book', bookId, cara, 'editor');

    const create = async (cookie: string) =>
      await app.inject({
        method: 'POST',
        url: '/api/pages',
        payload: { bookId, title: 'New page' },
        headers: { cookie },
      });

    expect((await create(bobCookie)).statusCode).toBe(403);
    expect((await create(caraCookie)).statusCode).toBe(200);

    // Anonymous callers never reach the engine (pipeline 401 on both routes).
    const anonCreate = await app.inject({
      method: 'POST',
      url: '/api/pages',
      payload: { bookId, title: 'Anon' },
    });
    expect(anonCreate.statusCode).toBe(401);
    expect(errorCode(anonCreate)).toBe('unauthorized');
    const anonGet = await app.inject({ method: 'GET', url: `/api/pages/${bookId}` });
    expect(anonGet.statusCode).toBe(401);

    // A page of another tenant is unreachable: create under it and read it
    // both answer 404.
    const otherTenant = await seedTenant(db, 'other');
    const otherOrg = await seedOrganization(db, otherTenant, 'org-x');
    const otherProject = await seedProject(db, otherTenant, otherOrg, 'p-x');
    const otherBook = await seedBook(db, otherTenant, otherProject, 'Foreign Book');
    const foreignPage = await seedPage(db, otherTenant, otherBook, { title: 'Foreign' });
    const crossCreate = await app.inject({
      method: 'POST',
      url: '/api/pages',
      payload: { parentPageId: foreignPage, title: 'Cross' },
      headers: { cookie: caraCookie },
    });
    expect(crossCreate.statusCode).toBe(404);
    const crossGet = await app.inject({
      method: 'GET',
      url: `/api/pages/${foreignPage}`,
      headers: { cookie: adaCookie },
    });
    expect(crossGet.statusCode).toBe(404);
  });
});

describe('pages.publish (card 20)', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  const world = async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');
    return { app, db, tenantId, ada, cookie, bookId };
  };

  it('bumps the version, writes page_versions and publishes the content', async () => {
    const { app, db, tenantId, ada, cookie, bookId } = await world();
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/pages',
        payload: { bookId, title: 'Draft Page' },
        headers: { cookie },
      })
    ).json() as PageJson;

    const doc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
    };
    const published = await app.inject({
      method: 'POST',
      url: `/api/pages/${created.id}/publish`,
      payload: { contentJson: doc },
      headers: { cookie },
    });
    expect(published.statusCode).toBe(200);
    expect(published.json()).toEqual({ version: 1 });

    const row = await scoped(db, tenantId)
      .selectFrom('pages')
      .select(['content_json', 'status', 'version', 'title', 'slug', 'updated_by'])
      .where('id', '=', created.id)
      .executeTakeFirstOrThrow();
    expect(row.content_json).toBe(JSON.stringify(doc));
    expect(row.status).toBe('published');
    expect(row.version).toBe(1);
    expect(row.title).toBe('Draft Page');
    expect(row.slug).toBe('draft-page');
    expect(row.updated_by).toBe(ada);

    const versions = await scoped(db, tenantId)
      .selectFrom('page_versions')
      .select(['version', 'source', 'author_id', 'title', 'content_json'])
      .where('page_id', '=', created.id)
      .orderBy('version', 'asc')
      .execute();
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({
      version: 1,
      source: 'ui',
      author_id: ada,
      title: 'Draft Page',
      content_json: JSON.stringify(doc),
    });

    // A second publish with a new title bumps again and re-derives the slug.
    const doc2 = {
      type: 'doc',
      content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'H' }] }],
    };
    const again = await app.inject({
      method: 'POST',
      url: `/api/pages/${created.id}/publish`,
      payload: { contentJson: doc2, title: 'Grüne Wiese' },
      headers: { cookie },
    });
    expect(again.json()).toEqual({ version: 2 });
    const renamed = await scoped(db, tenantId)
      .selectFrom('pages')
      .select(['title', 'slug', 'version'])
      .where('id', '=', created.id)
      .executeTakeFirstOrThrow();
    expect(renamed).toEqual({ title: 'Grüne Wiese', slug: 'gruene-wiese', version: 2 });
    const allVersions = await scoped(db, tenantId)
      .selectFrom('page_versions')
      .select('version')
      .where('page_id', '=', created.id)
      .execute();
    expect(
      allVersions
        .map((v) => v.version)
        .sort((a, b) => a - b)
        .join(','),
    ).toBe('1,2');
  });

  it('rejects invalid content with 400 and leaves the page untouched', async () => {
    const { app, db, tenantId, cookie, bookId } = await world();
    const doc = { type: 'doc', content: [{ type: 'paragraph' }] };
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/pages',
        payload: { bookId, title: 'Immutable', contentJson: doc },
        headers: { cookie },
      })
    ).json() as PageJson;

    const bad = await app.inject({
      method: 'POST',
      url: `/api/pages/${created.id}/publish`,
      // 'embed' is no schema node (mermaid became one with card 26).
      payload: { contentJson: { type: 'doc', content: [{ type: 'embed' }] } },
      headers: { cookie },
    });
    expect(bad.statusCode).toBe(400);
    expect(errorCode(bad)).toBe('validation_error');

    const row = await scoped(db, tenantId)
      .selectFrom('pages')
      .select(['content_json', 'status', 'version'])
      .where('id', '=', created.id)
      .executeTakeFirstOrThrow();
    expect(row.content_json).toBe(JSON.stringify(doc));
    expect(row.status).toBe('draft');
    expect(row.version).toBe(0);
    const rows = await scoped(db, tenantId)
      .selectFrom('page_versions')
      .select('id')
      .where('page_id', '=', created.id)
      .execute();
    expect(rows).toHaveLength(0);
  });

  it('requires edit and reaches only live pages of the tenant', async () => {
    const { app, db, tenantId, cookie, bookId } = await world();
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, tenantId, bob, 'user');
    await seedGrant(db, tenantId, 'book', bookId, bob, 'reader');
    const bobCookie = await signIn(app, 'bob@example.com');
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/pages',
        payload: { bookId, title: 'Guarded' },
        headers: { cookie },
      })
    ).json() as PageJson;
    const doc = { type: 'doc', content: [{ type: 'paragraph' }] };

    const denial = await app.inject({
      method: 'POST',
      url: `/api/pages/${created.id}/publish`,
      payload: { contentJson: doc },
      headers: { cookie: bobCookie },
    });
    expect(denial.statusCode).toBe(403);
    expect(errorCode(denial)).toBe('forbidden');

    const anon = await app.inject({
      method: 'POST',
      url: `/api/pages/${created.id}/publish`,
      payload: { contentJson: doc },
    });
    expect(anon.statusCode).toBe(401);

    // A page of another tenant is a 404, not a leak.
    const otherTenant = await seedTenant(db, 'other');
    const otherOrg = await seedOrganization(db, otherTenant, 'org-x');
    const otherProject = await seedProject(db, otherTenant, otherOrg, 'p-x');
    const otherBook = await seedBook(db, otherTenant, otherProject, 'Foreign Book');
    const foreignPage = await seedPage(db, otherTenant, otherBook, { title: 'Foreign' });
    const cross = await app.inject({
      method: 'POST',
      url: `/api/pages/${foreignPage}/publish`,
      payload: { contentJson: doc },
      headers: { cookie },
    });
    expect(cross.statusCode).toBe(404);
  });
});

describe('pages.get hasUnpublishedChanges (card 24)', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  const world = async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');
    return { app, db, tenantId, ada, cookie, bookId };
  };

  /** The collab server persists through the same scoped insert path; after
   * a publish with contentJson the row already exists (replaceContent
   * re-seeds it), so this either rewrites the stored timestamp or creates
   * the state for a never-published page. */
  const putCollabState = async (
    db: Kysely<Database>,
    tenantId: string,
    pageId: string,
    updatedAt: number,
  ): Promise<void> => {
    const scopedDb = scoped(db, tenantId);
    const ydoc = new Uint8Array([1, 2, 3]);
    const existing = await scopedDb
      .selectFrom('page_collab_state')
      .select('page_id')
      .where('page_id', '=', pageId)
      .executeTakeFirst();
    if (existing !== undefined) {
      await scopedDb
        .updateTable('page_collab_state')
        .set({ ydoc, updated_at: updatedAt })
        .where('page_id', '=', pageId)
        .execute();
      return;
    }
    await scopedDb
      .insertInto('page_collab_state', { page_id: pageId, ydoc, updated_at: updatedAt })
      .execute();
  };

  const hasUnpublished = async (app: TestApp, cookie: string, pageId: string): Promise<boolean> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/pages/${pageId}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { hasUnpublishedChanges: boolean }).hasUnpublishedChanges;
  };

  const publishDoc = (text: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  });

  it('follows the collab timestamp against the newest publish', async () => {
    const { app, db, tenantId, ada, cookie, bookId } = await world();
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/pages',
        payload: { bookId, title: 'Live Page' },
        headers: { cookie },
      })
    ).json() as PageJson;

    // No collaboration state at all: nothing unpublished.
    expect(await hasUnpublished(app, cookie, created.id)).toBe(false);

    await app.inject({
      method: 'POST',
      url: `/api/pages/${created.id}/publish`,
      payload: { contentJson: publishDoc('hello') },
      headers: { cookie },
    });
    const v1 = await scoped(db, tenantId)
      .selectFrom('page_versions')
      .select('created_at')
      .where('page_id', '=', created.id)
      .where('version', '=', 1)
      .executeTakeFirstOrThrow();
    const t1 = Number(v1.created_at);

    // Publishing re-seeds the live state with exactly the published content
    // (replaceContent), so a fresh publish never shows the badge.
    expect(await hasUnpublished(app, cookie, created.id)).toBe(false);

    await putCollabState(db, tenantId, created.id, t1 + 60_000);
    expect(await hasUnpublished(app, cookie, created.id)).toBe(true);

    await scoped(db, tenantId)
      .updateTable('page_collab_state')
      .set({ updated_at: t1 - 60_000 })
      .where('page_id', '=', created.id)
      .execute();
    expect(await hasUnpublished(app, cookie, created.id)).toBe(false);

    // A second publish (fixed timestamp, so no wall-clock races): the
    // comparison is against the NEWEST version — state between v1 and v2
    // is covered by v2 and stays published-clean.
    const t2 = t1 + 10_000;
    await scoped(db, tenantId)
      .insertInto('page_versions', {
        id: newId(),
        page_id: created.id,
        version: 2,
        title: 'Live Page',
        content_json: JSON.stringify(publishDoc('hello 2')),
        author_id: ada,
        source: 'ui',
        created_at: t2,
        updated_at: t2,
        created_by: ada,
        updated_by: ada,
      })
      .execute();
    await scoped(db, tenantId)
      .updateTable('page_collab_state')
      .set({ updated_at: t1 + 5_000 })
      .where('page_id', '=', created.id)
      .execute();
    expect(await hasUnpublished(app, cookie, created.id)).toBe(false);

    await scoped(db, tenantId)
      .updateTable('page_collab_state')
      .set({ updated_at: t2 + 1_000 })
      .where('page_id', '=', created.id)
      .execute();
    expect(await hasUnpublished(app, cookie, created.id)).toBe(true);
  });

  it('counts any stored state on a version-less draft, none without', async () => {
    const { app, db, tenantId, cookie, bookId } = await world();
    const draft = await seedPage(db, tenantId, bookId, { title: 'Draft Only' });
    expect(await hasUnpublished(app, cookie, draft)).toBe(false);
    await putCollabState(db, tenantId, draft, nowMs());
    expect(await hasUnpublished(app, cookie, draft)).toBe(true);
  });
});
