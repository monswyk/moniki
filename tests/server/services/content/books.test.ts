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
import { engineChecker } from '../../../../src/server/permissions/engine.js';
import { bookServices } from '../../../../src/server/services/content/books.js';
import type { AnyServiceDefinition } from '../../../../src/server/services/define.js';
import { createInvoker } from '../../../../src/server/services/invoke.js';
import { createRegistry } from '../../../../src/server/services/registry.js';
import { countRows, testDb } from '../../../db/helpers.js';
import { makeContext, testEnv } from '../helpers.js';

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
  options: { deletedAt?: number } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id,
      organization_id: organizationId,
      key,
      name: `Project ${key}`,
      position: 1024,
      deleted_at: options.deletedAt ?? null,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

interface BookSeedOptions {
  isPublic?: boolean;
  position?: number;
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
      position: options.position ?? 1024,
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
  options: { position?: number; deletedAt?: number } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('chapters', {
      id,
      book_id: bookId,
      title: 'Seeded chapter',
      position: options.position ?? 1024,
      deleted_at: options.deletedAt ?? null,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedPage(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  options: { deletedAt?: number } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('pages', {
      id,
      book_id: bookId,
      title: 'Seeded page',
      slug: `page-${id.slice(-8)}`,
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

interface BookJson {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  coverAttachmentId: string | null;
  isPublic: boolean;
  position: number;
  role?: ObjectRole;
  chapterCount?: number;
  pageCount?: number;
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

describe('Book services over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('creates, lists, gets and updates books with position, role and counts', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');

    const create = async (payload: object) =>
      await app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/books`,
        payload,
        headers: { cookie },
      });

    const first = await create({ name: 'Book One' });
    expect(first.statusCode).toBe(200);
    const b1 = first.json() as BookJson;
    expect(b1).toEqual({
      id: b1.id,
      projectId,
      name: 'Book One',
      description: null,
      coverAttachmentId: null,
      isPublic: false,
      position: 1024,
    });
    expect((await create({ name: 'Book Two' })).statusCode).toBe(200);
    const third = await create({ name: 'Book Three', description: ' Desc ', isPublic: true });
    expect((third.json() as BookJson).position).toBe(3072);
    expect((third.json() as BookJson).description).toBe('Desc');
    expect((third.json() as BookJson).isPublic).toBe(true);
    // Books have no key: repeated names are fine, unlike org/project keys.
    expect((await create({ name: 'Book One' })).statusCode).toBe(200);

    // Writes stamp created_by/updated_by.
    const row = await scoped(db, tenantId)
      .selectFrom('books')
      .select(['created_by', 'updated_by', 'created_at', 'updated_at'])
      .where('id', '=', b1.id)
      .executeTakeFirstOrThrow();
    expect(row.created_by).toBe(ada);
    expect(row.updated_by).toBe(ada);
    expect(row.created_at).toBe(row.updated_at);

    const list = async (auth: string = cookie): Promise<BookJson[]> => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/books`,
        headers: { cookie: auth },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { books: BookJson[] }).books;
    };
    expect((await list()).map((b) => b.name)).toEqual([
      'Book One',
      'Book Two',
      'Book Three',
      'Book One',
    ]);
    expect((await list()).map((b) => b.position)).toEqual([1024, 2048, 3072, 4096]);

    // get reports the caller role and live chapter/page counts.
    await seedChapter(db, tenantId, b1.id, { position: 1024 });
    await seedChapter(db, tenantId, b1.id, { position: 2048, deletedAt: nowMs() });
    await seedPage(db, tenantId, b1.id);
    await seedPage(db, tenantId, b1.id, { deletedAt: nowMs() });
    const got = await app.inject({
      method: 'GET',
      url: `/api/books/${b1.id}`,
      headers: { cookie },
    });
    expect(got.statusCode).toBe(200);
    expect(got.json()).toEqual({ ...b1, role: 'admin', chapterCount: 1, pageCount: 1 });

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/books/${b1.id}`,
      payload: { name: 'Renamed', isPublic: true, coverAttachmentId: 'att-1' },
      headers: { cookie },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toEqual({
      id: b1.id,
      projectId,
      name: 'Renamed',
      description: null,
      coverAttachmentId: 'att-1',
      isPublic: true,
      position: 1024,
    });
    // Explicit null clears the cover again.
    const cleared = await app.inject({
      method: 'PATCH',
      url: `/api/books/${b1.id}`,
      payload: { coverAttachmentId: null },
      headers: { cookie },
    });
    expect((cleared.json() as BookJson).coverAttachmentId).toBeNull();

    // Validation: empty patches, blank names, oversized name.
    for (const payload of [{}, { unknownField: 1 }, { name: '' }, { name: 'x'.repeat(201) }]) {
      const response = await app.inject({
        method: 'PATCH',
        url: `/api/books/${b1.id}`,
        payload,
        headers: { cookie },
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorCode(response)).toBe('validation_error');
    }
    expect((await create({ name: '' })).statusCode).toBe(400);

    // Unknown and soft-deleted projects cannot hold books.
    const unknownProject = await app.inject({
      method: 'POST',
      url: '/api/projects/does-not-exist/books',
      payload: { name: 'Nope' },
      headers: { cookie },
    });
    expect(unknownProject.statusCode).toBe(404);
    const listUnknown = await app.inject({
      method: 'GET',
      url: '/api/projects/does-not-exist/books',
      headers: { cookie },
    });
    expect(listUnknown.statusCode).toBe(404);
    const trashedProject = await seedProject(db, tenantId, orgId, 'p-trash', {
      deletedAt: nowMs(),
    });
    const underTrashed = await app.inject({
      method: 'POST',
      url: `/api/projects/${trashedProject}/books`,
      payload: { name: 'Nope' },
      headers: { cookie },
    });
    expect(underTrashed.statusCode).toBe(404);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/projects/${trashedProject}/books`,
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404);

    await app.close();
  }, 60_000);

  it('lets editors create chapters but not books and refuses reader writes', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    const carla = await seedUser(db, 'carla@example.com', 'Carla');
    await seedMembership(db, tenantId, ada, 'admin');
    await seedMembership(db, tenantId, bob, 'user');
    await seedMembership(db, tenantId, carla, 'user');
    const adaCookie = await signIn(app, 'ada@example.com');
    const bobCookie = await signIn(app, 'bob@example.com');
    const carlaCookie = await signIn(app, 'carla@example.com');

    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const bookId = await seedBook(db, tenantId, projectId, 'Book One');
    await seedGrant(db, tenantId, 'book', bookId, bob, 'editor');
    await seedGrant(db, tenantId, 'book', bookId, carla, 'reader');

    // The editor may write inside the book…
    const chapter = await app.inject({
      method: 'POST',
      url: `/api/books/${bookId}/chapters`,
      payload: { title: 'Editor chapter' },
      headers: { cookie: bobCookie },
    });
    expect(chapter.statusCode).toBe(200);
    const chapterId = (chapter.json() as { id: string }).id;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/chapters/${chapterId}`,
          payload: { title: 'Renamed' },
          headers: { cookie: bobCookie },
        })
      ).statusCode,
    ).toBe(200);
    // …but creating books needs manage on the PROJECT, not edit on a book.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/projects/${projectId}/books`,
          payload: { name: 'Nope' },
          headers: { cookie: bobCookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/books/${bookId}`,
          payload: { name: 'Hijacked' },
          headers: { cookie: bobCookie },
        })
      ).statusCode,
    ).toBe(403);

    // The reader reads but never writes.
    const getBook = await app.inject({
      method: 'GET',
      url: `/api/books/${bookId}`,
      headers: { cookie: carlaCookie },
    });
    expect(getBook.statusCode).toBe(200);
    expect((getBook.json() as BookJson).role).toBe('reader');
    const writes: { method: 'POST' | 'PATCH'; url: string; payload: object }[] = [
      { method: 'POST', url: `/api/projects/${projectId}/books`, payload: { name: 'X' } },
      { method: 'PATCH', url: `/api/books/${bookId}`, payload: { name: 'X' } },
      { method: 'POST', url: `/api/books/${bookId}/chapters`, payload: { title: 'X' } },
      { method: 'PATCH', url: `/api/chapters/${chapterId}`, payload: { title: 'X' } },
    ];
    for (const write of writes) {
      const response = await app.inject({
        method: write.method,
        url: write.url,
        payload: write.payload,
        headers: { cookie: carlaCookie },
      });
      expect(response.statusCode, `${write.method} ${write.url}`).toBe(403);
      expect(errorCode(response)).toBe('forbidden');
    }

    // Ada is unaffected by the grants and keeps admin roles in her tenant.
    const adminGet = await app.inject({
      method: 'GET',
      url: `/api/books/${bookId}`,
      headers: { cookie: adaCookie },
    });
    expect((adminGet.json() as BookJson).role).toBe('admin');

    await app.close();
  }, 60_000);

  it('lists only readable books and hides deleted ones', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, tenantId, ada, 'admin');
    await seedMembership(db, tenantId, bob, 'user');
    const cookie = await signIn(app, 'ada@example.com');
    const bobCookie = await signIn(app, 'bob@example.com');

    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const b1 = await seedBook(db, tenantId, projectId, 'b-one', { position: 1024 });
    const b2 = await seedBook(db, tenantId, projectId, 'b-two', { position: 2048 });
    const b3 = await seedBook(db, tenantId, projectId, 'b-three', { position: 3072 });

    const listNames = async (auth: string): Promise<string[]> => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/books`,
        headers: { cookie: auth },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { books: BookJson[] }).books.map((b) => b.name);
    };

    // Tenant admin sees every live book; a user without grants sees none.
    expect(await listNames(cookie)).toEqual(['b-one', 'b-two', 'b-three']);
    expect(await listNames(bobCookie)).toEqual([]);
    const getHidden = await app.inject({
      method: 'GET',
      url: `/api/books/${b1}`,
      headers: { cookie: bobCookie },
    });
    expect(getHidden.statusCode).toBe(403);

    // A reader grant on b2 opens exactly that book.
    await seedGrant(db, tenantId, 'book', b2, bob, 'reader');
    expect(await listNames(bobCookie)).toEqual(['b-two']);
    const getReadable = await app.inject({
      method: 'GET',
      url: `/api/books/${b2}`,
      headers: { cookie: bobCookie },
    });
    expect(getReadable.statusCode).toBe(200);
    expect((getReadable.json() as BookJson).role).toBe('reader');

    // An org grant widens the view; `none` on b3 restricts it back.
    await seedGrant(db, tenantId, 'organization', orgId, bob, 'reader');
    expect(await listNames(bobCookie)).toEqual(['b-one', 'b-two', 'b-three']);
    await seedGrant(db, tenantId, 'book', b3, bob, 'none');
    expect(await listNames(bobCookie)).toEqual(['b-one', 'b-two']);

    // Deleted books are invisible to list, get and update.
    await scoped(db, tenantId)
      .updateTable('books')
      .set({ deleted_at: nowMs() })
      .where('id', '=', b1)
      .execute();
    expect(await listNames(cookie)).toEqual(['b-two', 'b-three']);
    const getTrashed = await app.inject({
      method: 'GET',
      url: `/api/books/${b1}`,
      headers: { cookie },
    });
    expect(getTrashed.statusCode).toBe(404);
    const patchTrashed = await app.inject({
      method: 'PATCH',
      url: `/api/books/${b1}`,
      payload: { name: 'Back' },
      headers: { cookie },
    });
    expect(patchTrashed.statusCode).toBe(404);

    // A book under a soft-deleted project is gone as well.
    const trashedProject = await seedProject(db, tenantId, orgId, 'p-gone', {
      deletedAt: nowMs(),
    });
    const orphanBook = await seedBook(db, tenantId, trashedProject, 'orphan');
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/api/projects/${trashedProject}/books`,
          headers: { cookie },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/api/books/${orphanBook}`, headers: { cookie } }))
        .statusCode,
    ).toBe(404);

    await app.close();
  }, 60_000);

  it('answers 404 for foreign-tenant books and projects', async () => {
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
    const cookie = await signIn(app, 'ada@example.com');
    const betaCookie = await signIn(app, 'bob@example.com');

    // bob (beta admin) cannot reach into alpha through any of the routes.
    const getList = await app.inject({
      method: 'GET',
      url: `/api/projects/${alphaProject}/books`,
      headers: { cookie: betaCookie },
    });
    expect(getList.statusCode).toBe(404);
    const createForeign = await app.inject({
      method: 'POST',
      url: `/api/projects/${alphaProject}/books`,
      payload: { name: 'Stolen' },
      headers: { cookie: betaCookie },
    });
    expect(createForeign.statusCode).toBe(404);
    const getForeign = await app.inject({
      method: 'GET',
      url: `/api/books/${alphaBook}`,
      headers: { cookie: betaCookie },
    });
    expect(getForeign.statusCode).toBe(404);
    const patchForeign = await app.inject({
      method: 'PATCH',
      url: `/api/books/${alphaBook}`,
      payload: { name: 'Stolen' },
      headers: { cookie: betaCookie },
    });
    expect(patchForeign.statusCode).toBe(404);
    expect(await countRows(db, 'books')).toBe(1);

    // alpha still sees its own book fine.
    const got = await app.inject({
      method: 'GET',
      url: `/api/books/${alphaBook}`,
      headers: { cookie },
    });
    expect(got.statusCode).toBe(200);
    expect((got.json() as BookJson).role).toBe('admin');

    await app.close();
  }, 60_000);

  it('serves public books without a user and keeps private ones closed', async () => {
    const handle: DatabaseHandle = await testDb();
    const db = handle.db;
    const tenantId = await seedTenant(db, 'default');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');
    const publicBook = await seedBook(db, tenantId, projectId, 'Public', { isPublic: true });
    const privateBook = await seedBook(db, tenantId, projectId, 'Private');
    await seedChapter(db, tenantId, publicBook);
    await seedPage(db, tenantId, publicBook);

    // Direct pipeline call: anonymous context WITH a tenant (the card's
    // "tenant given via ctx") — the engine floors public books to reader.
    const registry = createRegistry();
    // Widen like `coreServices` does: the registry stores erased generics.
    const services: readonly AnyServiceDefinition[] = bookServices;
    for (const service of services) {
      registry.register(service);
    }
    const invoke = createInvoker(registry, { checker: engineChecker });
    const anonymous = makeContext({ db, tenantId, user: null });

    const out = (await invoke('books.get', anonymous, { id: publicBook })) as BookJson;
    expect(out.role).toBe('reader');
    expect(out.isPublic).toBe(true);
    expect(out.chapterCount).toBe(1);
    expect(out.pageCount).toBe(1);

    // A private book stays closed for anonymous callers (401, not 404).
    await expect(invoke('books.get', anonymous, { id: privateBook })).rejects.toMatchObject({
      statusCode: 401,
      code: 'unauthorized',
    });

    // Anonymous over HTTP has no tenant context at all: every book route
    // answers 401, public books included (web public browsing arrives with
    // the /t/<key> routes in a later card).
    const app = buildApp(loadConfig(testEnv()), { db: handle, migrate: false });
    const anonymousCalls: { method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: object }[] = [
      { method: 'GET', url: `/api/books/${publicBook}` },
      { method: 'GET', url: `/api/projects/${projectId}/books` },
      { method: 'POST', url: `/api/projects/${projectId}/books`, payload: { name: 'X' } },
      { method: 'PATCH', url: `/api/books/${publicBook}`, payload: { name: 'X' } },
    ];
    for (const call of anonymousCalls) {
      const response = await app.inject({
        method: call.method,
        url: call.url,
        ...(call.payload === undefined ? {} : { payload: call.payload }),
      });
      expect(response.statusCode, `${call.method} ${call.url}`).toBe(401);
      expect(errorCode(response)).toBe('unauthorized');
    }

    // A logged-in user WITHOUT grants also reads the public book (reader
    // floor wins over the missing grant); the private one stays 403.
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, tenantId, bob, 'user');
    resetLoginRateLimiter();
    const bobCookie = await signIn(app, 'bob@example.com');
    const publicAsBob = await app.inject({
      method: 'GET',
      url: `/api/books/${publicBook}`,
      headers: { cookie: bobCookie },
    });
    expect(publicAsBob.statusCode).toBe(200);
    expect((publicAsBob.json() as BookJson).role).toBe('reader');
    const privateAsBob = await app.inject({
      method: 'GET',
      url: `/api/books/${privateBook}`,
      headers: { cookie: bobCookie },
    });
    expect(privateAsBob.statusCode).toBe(403);
    // The public book appears in the list for the grant-free user as well.
    const list = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/books`,
      headers: { cookie: bobCookie },
    });
    expect((list.json() as { books: BookJson[] }).books.map((b) => b.name)).toEqual(['Public']);

    await app.close();
  }, 60_000);
});
