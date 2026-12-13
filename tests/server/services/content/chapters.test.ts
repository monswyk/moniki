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
import { countRows, testDb } from '../../../db/helpers.js';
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

interface BookSeedOptions {
  isPublic?: boolean;
  deletedAt?: number;
}

async function seedBook(
  db: Kysely<Database>,
  tenantId: string,
  projectId: string,
  name: string,
  options: BookSeedOptions = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id,
      project_id: projectId,
      name,
      position: 1024,
      is_public: options.isPublic ?? false,
      deleted_at: options.deletedAt ?? null,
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

interface ChapterJson {
  id: string;
  bookId: string;
  title: string;
  description: string | null;
  position: number;
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

describe('Chapter services over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('creates, lists, gets and updates chapters with position order', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');

    const create = async (payload: object) =>
      await app.inject({
        method: 'POST',
        url: `/api/books/${bookId}/chapters`,
        payload,
        headers: { cookie },
      });

    const first = await create({ title: 'Chapter One' });
    expect(first.statusCode).toBe(200);
    const c1 = first.json() as ChapterJson;
    expect(c1).toEqual({
      id: c1.id,
      bookId,
      title: 'Chapter One',
      description: null,
      position: 1024,
    });
    expect((await create({ title: 'Chapter Two' })).statusCode).toBe(200);
    const third = await create({ title: 'Chapter Three', description: ' Desc ' });
    expect((third.json() as ChapterJson).position).toBe(3072);
    expect((third.json() as ChapterJson).description).toBe('Desc');
    // Titles may repeat — chapters have no key.
    expect((await create({ title: 'Chapter One' })).statusCode).toBe(200);

    // Writes stamp created_by/updated_by.
    const row = await scoped(db, tenantId)
      .selectFrom('chapters')
      .select(['created_by', 'updated_by', 'created_at', 'updated_at'])
      .where('id', '=', c1.id)
      .executeTakeFirstOrThrow();
    expect(row.created_by).toBe(ada);
    expect(row.updated_by).toBe(ada);
    expect(row.created_at).toBe(row.updated_at);

    // A soft-deleted sibling stays invisible but keeps its position slot.
    const trashed = await seedChapter(db, tenantId, bookId, {
      title: 'Trashed',
      position: 4096,
      deletedAt: nowMs(),
    });

    const list = async (auth: string = cookie): Promise<ChapterJson[]> => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/books/${bookId}/chapters`,
        headers: { cookie: auth },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { chapters: ChapterJson[] }).chapters;
    };
    expect((await list()).map((c) => c.title)).toEqual([
      'Chapter One',
      'Chapter Two',
      'Chapter Three',
      'Chapter One',
    ]);
    expect((await list()).map((c) => c.position)).toEqual([1024, 2048, 3072, 4096]);

    const got = await app.inject({
      method: 'GET',
      url: `/api/chapters/${c1.id}`,
      headers: { cookie },
    });
    expect(got.statusCode).toBe(200);
    expect(got.json()).toEqual(c1);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/chapters/${c1.id}`,
      payload: { title: 'Renamed', description: null },
      headers: { cookie },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toEqual({ ...c1, title: 'Renamed' });
    // Clearing an already-null description is a valid no-op patch.
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/chapters/${c1.id}`,
          payload: { description: null },
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(200);

    // Deleted chapters are invisible to list, get and update.
    expect((await list()).map((c) => c.title)).not.toContain('Trashed');
    expect(
      (await app.inject({ method: 'GET', url: `/api/chapters/${trashed}`, headers: { cookie } }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/chapters/${trashed}`,
          payload: { title: 'Back' },
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404);

    // Validation: empty patches and blank titles.
    for (const payload of [{}, { unknownField: 1 }, { title: '' }]) {
      const response = await app.inject({
        method: 'PATCH',
        url: `/api/chapters/${c1.id}`,
        payload,
        headers: { cookie },
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorCode(response)).toBe('validation_error');
    }
    expect((await create({ title: '' })).statusCode).toBe(400);
    expect((await create({ title: 'x'.repeat(201) })).statusCode).toBe(400);

    // Unknown books answer 404 on create and list.
    const createUnknown = await app.inject({
      method: 'POST',
      url: '/api/books/does-not-exist/chapters',
      payload: { title: 'Nope' },
      headers: { cookie },
    });
    expect(createUnknown.statusCode).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/books/does-not-exist/chapters',
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404);

    // Chapters under a soft-deleted book are gone with it.
    const trashedBook = await seedBook(db, tenantId, projectId, 'Trashed book', {
      deletedAt: nowMs(),
    });
    const ghostChapter = await seedChapter(db, tenantId, trashedBook, { title: 'Ghost' });
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/books/${trashedBook}/chapters`,
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/books/${trashedBook}/chapters`,
          payload: { title: 'Nope' },
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/chapters/${ghostChapter}`,
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/chapters/${ghostChapter}`,
          payload: { title: 'Nope' },
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404);

    await app.close();
  }, 60_000);

  it('appends chapters past existing book-top page positions', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');

    // Two book-top pages arrive through the page service first.
    const createPage = async (title: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/pages',
        payload: { bookId, title },
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { position: number }).position;
    };
    expect([await createPage('Top One'), await createPage('Top Two')]).toEqual([1024, 2048]);

    // A chapter appended into the same book shares that grid: it lands
    // strictly past both pages instead of tying with the first chapter slot.
    const chapter = await app.inject({
      method: 'POST',
      url: `/api/books/${bookId}/chapters`,
      payload: { title: 'Late Chapter' },
      headers: { cookie },
    });
    expect(chapter.statusCode).toBe(200);
    expect((chapter.json() as ChapterJson).position).toBe(3072);

    await app.close();
  }, 60_000);

  it('lets editors create chapters and refuses reader writes', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    const carla = await seedUser(db, 'carla@example.com', 'Carla');
    await seedMembership(db, tenantId, ada, 'admin');
    await seedMembership(db, tenantId, bob, 'user');
    await seedMembership(db, tenantId, carla, 'user');
    await signIn(app, 'ada@example.com');
    const bobCookie = await signIn(app, 'bob@example.com');
    const carlaCookie = await signIn(app, 'carla@example.com');

    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');
    const carlaChapter = await seedChapter(db, tenantId, bookId, { title: 'Reader chapter' });
    await seedGrant(db, tenantId, 'book', bookId, bob, 'editor');
    await seedGrant(db, tenantId, 'book', bookId, carla, 'reader');

    // The editor creates, reads and updates chapters.
    const created = await app.inject({
      method: 'POST',
      url: `/api/books/${bookId}/chapters`,
      payload: { title: 'Editor chapter', description: 'Body' },
      headers: { cookie: bobCookie },
    });
    expect(created.statusCode).toBe(200);
    expect((created.json() as ChapterJson).position).toBe(2048);
    const editorChapter = (created.json() as ChapterJson).id;
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/books/${bookId}/chapters`,
          headers: { cookie: bobCookie },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/chapters/${editorChapter}`,
          payload: { title: 'Renamed' },
          headers: { cookie: bobCookie },
        })
      ).statusCode,
    ).toBe(200);

    // The reader may read but every write is 403.
    const listAsReader = await app.inject({
      method: 'GET',
      url: `/api/books/${bookId}/chapters`,
      headers: { cookie: carlaCookie },
    });
    expect(listAsReader.statusCode).toBe(200);
    expect((listAsReader.json() as { chapters: ChapterJson[] }).chapters).toHaveLength(2);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/chapters/${carlaChapter}`,
          headers: { cookie: carlaCookie },
        })
      ).statusCode,
    ).toBe(200);
    const readerWrites: { method: 'POST' | 'PATCH'; url: string; payload: object }[] = [
      { method: 'POST', url: `/api/books/${bookId}/chapters`, payload: { title: 'X' } },
      { method: 'PATCH', url: `/api/chapters/${carlaChapter}`, payload: { title: 'X' } },
    ];
    for (const write of readerWrites) {
      const response = await app.inject({
        method: write.method,
        url: write.url,
        payload: write.payload,
        headers: { cookie: carlaCookie },
      });
      expect(response.statusCode, `${write.method} ${write.url}`).toBe(403);
      expect(errorCode(response)).toBe('forbidden');
    }
    expect(await countRows(db, 'chapters')).toBe(2);

    await app.close();
  }, 60_000);

  it('answers 404 for foreign-tenant chapters and books', async () => {
    const { app, db } = await openTest();
    const alpha = await seedTenant(db, 'alpha');
    const beta = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, alpha, ada, 'admin');
    await seedMembership(db, beta, bob, 'admin');
    const alphaOrg = await seedOrganization(db, alpha, 'org-one');
    const alphaProject = await seedProject(db, alpha, alphaOrg, 'p-one');
    const alphaBook = await seedBook(db, alpha, alphaProject, 'alpha book');
    const alphaChapter = await seedChapter(db, alpha, alphaBook, { title: 'alpha chapter' });
    await signIn(app, 'ada@example.com');
    const betaCookie = await signIn(app, 'bob@example.com');

    const calls: { method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: object }[] = [
      { method: 'GET', url: `/api/books/${alphaBook}/chapters` },
      { method: 'POST', url: `/api/books/${alphaBook}/chapters`, payload: { title: 'Stolen' } },
      { method: 'GET', url: `/api/chapters/${alphaChapter}` },
      { method: 'PATCH', url: `/api/chapters/${alphaChapter}`, payload: { title: 'Stolen' } },
    ];
    for (const call of calls) {
      const response = await app.inject({
        method: call.method,
        url: call.url,
        ...(call.payload === undefined ? {} : { payload: call.payload }),
        headers: { cookie: betaCookie },
      });
      expect(response.statusCode, `${call.method} ${call.url}`).toBe(404);
    }
    expect(await countRows(db, 'chapters')).toBe(1);

    await app.close();
  }, 60_000);

  it('refuses anonymous callers with 401 on every chapter route', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Public book', { isPublic: true });
    const chapterId = await seedChapter(db, tenantId, bookId);

    // Even inside a public book the chapter API needs an identified caller
    // in this card; anonymous public browsing arrives with the reader pages.
    const calls: { method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: object }[] = [
      { method: 'GET', url: `/api/books/${bookId}/chapters` },
      { method: 'POST', url: `/api/books/${bookId}/chapters`, payload: { title: 'X' } },
      { method: 'GET', url: `/api/chapters/${chapterId}` },
      { method: 'PATCH', url: `/api/chapters/${chapterId}`, payload: { title: 'X' } },
    ];
    for (const call of calls) {
      const response = await app.inject({
        method: call.method,
        url: call.url,
        ...(call.payload === undefined ? {} : { payload: call.payload }),
      });
      expect(response.statusCode, `${call.method} ${call.url}`).toBe(401);
      expect(errorCode(response)).toBe('unauthorized');
    }
    expect(await countRows(db, 'chapters')).toBe(1);

    await app.close();
  }, 60_000);
});
