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
  options: { deletedAt?: number } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('organizations', {
      id,
      key,
      name: `Organization ${key}`,
      position: 1024,
      deleted_at: options.deletedAt ?? null,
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
  options: { position?: number; deletedAt?: number } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id,
      organization_id: organizationId,
      key,
      name: `Project ${key}`,
      position: options.position ?? 1024,
      deleted_at: options.deletedAt ?? null,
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
  options: { isPublic?: boolean } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id,
      project_id: projectId,
      name: 'Book',
      position: 1024,
      is_public: options.isPublic ?? false,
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

interface ProjectJson {
  id: string;
  organizationId: string;
  key: string;
  name: string;
  description: string | null;
  position: number;
  role?: ObjectRole;
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

describe('Project services over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('creates, lists, gets and updates projects with position order', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');

    const orgCreated = await app.inject({
      method: 'POST',
      url: '/api/organizations',
      payload: { key: 'org-one', name: 'Org One' },
      headers: { cookie },
    });
    const orgId = (orgCreated.json() as { id: string }).id;

    const create = async (payload: object) =>
      await app.inject({
        method: 'POST',
        url: `/api/organizations/${orgId}/projects`,
        payload,
        headers: { cookie },
      });

    const first = await create({ key: 'p-one', name: 'P One' });
    expect(first.statusCode).toBe(200);
    const p1 = first.json() as ProjectJson;
    expect(p1).toEqual({
      id: p1.id,
      organizationId: orgId,
      key: 'p-one',
      name: 'P One',
      description: null,
      position: 1024,
    });
    expect((await create({ key: 'p-two', name: 'P Two' })).statusCode).toBe(200);
    expect((await create({ key: 'p-two', name: 'Dup' })).statusCode).toBe(409);
    expect(errorCode(await create({ key: 'p-two', name: 'Dup' }))).toBe('key_taken');

    // Key uniqueness is per organization, not per tenant.
    const otherOrg = await app.inject({
      method: 'POST',
      url: '/api/organizations',
      payload: { key: 'org-two', name: 'Org Two' },
      headers: { cookie },
    });
    const otherOrgId = (otherOrg.json() as { id: string }).id;
    expect((await create({ key: 'p-two', name: 'Elsewhere' })).statusCode).toBe(409); // same org
    const elsewhere = await app.inject({
      method: 'POST',
      url: `/api/organizations/${otherOrgId}/projects`,
      payload: { key: 'p-two', name: 'Elsewhere' },
      headers: { cookie },
    });
    expect(elsewhere.statusCode).toBe(200);
    expect((elsewhere.json() as ProjectJson).organizationId).toBe(otherOrgId);

    // Appending continues past the current maximum of THIS organization.
    const third = await create({ key: 'p-three', name: 'P Three', description: ' Desc ' });
    expect((third.json() as ProjectJson).position).toBe(3072);
    expect((third.json() as ProjectJson).description).toBe('Desc');

    // Writes stamp created_by/updated_by (card point 4).
    const row = await scoped(db, tenantId)
      .selectFrom('projects')
      .select(['created_by', 'updated_by', 'created_at', 'updated_at'])
      .where('id', '=', p1.id)
      .executeTakeFirstOrThrow();
    expect(row.created_by).toBe(ada);
    expect(row.updated_by).toBe(ada);
    expect(row.created_at).toBe(row.updated_at);

    const list = async (auth: string = cookie): Promise<ProjectJson[]> => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/organizations/${orgId}/projects`,
        headers: { cookie: auth },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { projects: ProjectJson[] }).projects;
    };
    expect((await list()).map((p) => p.key)).toEqual(['p-one', 'p-two', 'p-three']);
    expect((await list()).map((p) => p.position)).toEqual([1024, 2048, 3072]);

    const got = await app.inject({
      method: 'GET',
      url: `/api/projects/${p1.id}`,
      headers: { cookie },
    });
    expect(got.statusCode).toBe(200);
    expect(got.json()).toEqual({ ...p1, role: 'admin' });

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${p1.id}`,
      payload: { name: 'Renamed', description: null },
      headers: { cookie },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toEqual({
      id: p1.id,
      organizationId: orgId,
      key: 'p-one',
      name: 'Renamed',
      description: null,
      position: 1024,
    });

    // Validation: bad keys, empty patches; the key stays immutable. An absent
    // key is no longer a validation error — the server generates one from the
    // name instead (card L3; see the key-generation test below).
    for (const payload of [
      { key: 'A_b', name: 'X' },
      { key: 'ok', name: '' },
    ]) {
      const response = await create(payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorCode(response)).toBe('validation_error');
    }
    const emptyPatch = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${p1.id}`,
      payload: { key: 'immutable' },
      headers: { cookie },
    });
    expect(emptyPatch.statusCode).toBe(400);
    const stillP1 = await app.inject({
      method: 'GET',
      url: `/api/projects/${p1.id}`,
      headers: { cookie },
    });
    expect((stillP1.json() as ProjectJson).key).toBe('p-one');

    // Unknown and soft-deleted organizations cannot receive projects.
    const unknownOrg = await app.inject({
      method: 'POST',
      url: '/api/organizations/does-not-exist/projects',
      payload: { key: 'nope', name: 'Nope' },
      headers: { cookie },
    });
    expect(unknownOrg.statusCode).toBe(404);
    const trashedOrg = await seedOrganization(db, tenantId, 'trashed-org', { deletedAt: nowMs() });
    const underTrashed = await app.inject({
      method: 'POST',
      url: `/api/organizations/${trashedOrg}/projects`,
      payload: { key: 'nope', name: 'Nope' },
      headers: { cookie },
    });
    expect(underTrashed.statusCode).toBe(404);
    const listTrashed = await app.inject({
      method: 'GET',
      url: `/api/organizations/${trashedOrg}/projects`,
      headers: { cookie },
    });
    expect(listTrashed.statusCode).toBe(404);

    await app.close();
  }, 60_000);

  it('generates keys from the name when the input omits the key', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');

    const createOrg = async (payload: object) =>
      await app.inject({
        method: 'POST',
        url: '/api/organizations',
        payload,
        headers: { cookie },
      });
    const orgId = ((await createOrg({ key: 'org-one', name: 'Org One' })).json() as { id: string })
      .id;
    const otherOrgId = (
      (await createOrg({ key: 'org-two', name: 'Org Two' })).json() as { id: string }
    ).id;

    const create = async (payload: object, org = orgId) =>
      await app.inject({
        method: 'POST',
        url: `/api/organizations/${org}/projects`,
        payload,
        headers: { cookie },
      });
    const createdKey = async (name: string, org = orgId) => {
      const response = await create({ name }, org);
      expect(response.statusCode, name).toBe(200);
      return response.json() as ProjectJson;
    };

    // Generated from the slugified name; the rest of the create is unchanged.
    const first = await createdKey('Alpha Docs');
    expect(first).toEqual({
      id: first.id,
      organizationId: orgId,
      key: 'alpha-docs',
      name: 'Alpha Docs',
      description: null,
      position: 1024,
    });
    // Conflicts inside the organization get -2, -3, … suffixes.
    expect((await createdKey('Alpha Docs')).key).toBe('alpha-docs-2');
    expect((await createdKey('Alpha Docs')).key).toBe('alpha-docs-3');
    // The scope is the organization: the same name elsewhere stays clean.
    expect((await createdKey('Alpha Docs', otherOrgId)).key).toBe('alpha-docs');

    // Explicit keys are untouched: validation and the 409 stay as they are.
    expect((await create({ key: 'alpha-docs', name: 'Explicit' })).statusCode).toBe(409);
    expect(errorCode(await create({ key: 'alpha-docs', name: 'Explicit' }))).toBe('key_taken');
    expect((await create({ key: 'no good', name: 'Explicit' })).statusCode).toBe(400);
    expect(errorCode(await create({ key: 'no good', name: 'Explicit' }))).toBe('validation_error');
    // The suffix chain skips keys taken by explicit creates too.
    expect((await create({ key: 'alpha-docs-4', name: 'Explicit' })).statusCode).toBe(200);
    expect((await createdKey('Alpha Docs')).key).toBe('alpha-docs-5');

    // Slugs shorter than two characters fall back to the type name.
    expect((await createdKey('Ä')).key).toBe('project');
    expect((await createdKey('§')).key).toBe('project-2');

    // The name stays required — dropping the key does not drop it.
    expect((await create({})).statusCode).toBe(400);
    expect(errorCode(await create({}))).toBe('validation_error');

    await app.close();
  }, 60_000);

  it('requires manage on the organization to create and on the project to update', async () => {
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

    const createProject = (auth: string) =>
      app.inject({
        method: 'POST',
        url: `/api/organizations/${orgId}/projects`,
        payload: { key: 'new-key', name: 'New' },
        headers: { cookie: auth },
      });
    const updateProject = (auth: string) =>
      app.inject({
        method: 'PATCH',
        url: `/api/projects/${projectId}`,
        payload: { name: 'Mine' },
        headers: { cookie: auth },
      });

    // No grant at all: everything is refused.
    expect((await createProject(bobCookie)).statusCode).toBe(403);
    expect((await updateProject(bobCookie)).statusCode).toBe(403);
    const unknownGet = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}`,
      headers: { cookie: bobCookie },
    });
    expect(unknownGet.statusCode).toBe(403);

    // A reader grant on the organization: read works, writes do not.
    await seedGrant(db, tenantId, 'organization', orgId, bob, 'reader');
    const getAsReader = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}`,
      headers: { cookie: bobCookie },
    });
    expect(getAsReader.statusCode).toBe(200);
    expect((getAsReader.json() as ProjectJson).role).toBe('reader');
    expect((await createProject(bobCookie)).statusCode).toBe(403);
    expect((await updateProject(bobCookie)).statusCode).toBe(403);
    expect(errorCode(await updateProject(bobCookie))).toBe('forbidden');

    // An editor grant still cannot manage.
    await seedGrant(db, tenantId, 'organization', orgId, bob, 'editor');
    expect((await createProject(bobCookie)).statusCode).toBe(403);
    expect((await updateProject(bobCookie)).statusCode).toBe(403);

    // An admin grant on the organization opens create (inherited down) and
    // update (inherited down to the project).
    await seedGrant(db, tenantId, 'organization', orgId, bob, 'admin');
    const created = await createProject(bobCookie);
    expect(created.statusCode).toBe(200);
    expect((created.json() as ProjectJson).position).toBe(2048);
    const patched = await updateProject(bobCookie);
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as ProjectJson).name).toBe('Mine');

    expect(await countRows(db, 'projects')).toBe(2);
    await app.close();
  }, 60_000);

  it('lists only readable projects and hides deleted ones', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, tenantId, ada, 'admin');
    await seedMembership(db, tenantId, bob, 'user');
    const cookie = await signIn(app, 'ada@example.com');
    const bobCookie = await signIn(app, 'bob@example.com');

    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const p1 = await seedProject(db, tenantId, orgId, 'p-one', { position: 1024 });
    const p2 = await seedProject(db, tenantId, orgId, 'p-two', { position: 2048 });
    const hidden = await seedProject(db, tenantId, orgId, 'p-hidden', { position: 3072 });
    await seedBook(db, tenantId, p2); // not public, no grant
    const book1 = await seedBook(db, tenantId, p1);

    const listKeys = async (auth: string): Promise<string[]> => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/organizations/${orgId}/projects`,
        headers: { cookie: auth },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { projects: { key: string }[] }).projects.map((p) => p.key);
    };

    // Tenant admin sees every live project; a user without grants none.
    expect(await listKeys(cookie)).toEqual(['p-one', 'p-two', 'p-hidden']);
    expect(await listKeys(bobCookie)).toEqual([]);

    // A grant on a book below makes its project readable (card case).
    await seedGrant(db, tenantId, 'book', book1, bob, 'reader');
    expect(await listKeys(bobCookie)).toEqual(['p-one']);

    // A project grant on p-two extends the view; `none` on the hidden
    // project keeps it out even though the org grant would cover it.
    await seedGrant(db, tenantId, 'organization', orgId, bob, 'reader');
    expect(await listKeys(bobCookie)).toEqual(['p-one', 'p-two', 'p-hidden']);
    await seedGrant(db, tenantId, 'project', hidden, bob, 'none');
    expect(await listKeys(bobCookie)).toEqual(['p-one', 'p-two']);

    // Deleted rows are invisible to list, get and update; their key stays
    // taken inside the organization.
    const trashed = await seedProject(db, tenantId, orgId, 'p-trash', {
      position: 4096,
      deletedAt: nowMs(),
    });
    expect(await listKeys(cookie)).not.toContain('p-trash');
    const getTrashed = await app.inject({
      method: 'GET',
      url: `/api/projects/${trashed}`,
      headers: { cookie },
    });
    expect(getTrashed.statusCode).toBe(404);
    const patchTrashed = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${trashed}`,
      payload: { name: 'Back' },
      headers: { cookie },
    });
    expect(patchTrashed.statusCode).toBe(404);
    const reuseKey = await app.inject({
      method: 'POST',
      url: `/api/organizations/${orgId}/projects`,
      payload: { key: 'p-trash', name: 'Reused' },
      headers: { cookie },
    });
    expect(reuseKey.statusCode).toBe(409);
    expect(errorCode(reuseKey)).toBe('key_taken');

    await app.close();
  }, 60_000);

  it('answers 404 for foreign-tenant projects and organizations', async () => {
    const { app, db } = await openTest();
    const alpha = await seedTenant(db, 'alpha');
    const beta = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, alpha, ada, 'admin');
    await seedMembership(db, beta, bob, 'admin');
    const alphaOrg = await seedOrganization(db, alpha, 'org-one');
    const alphaProject = await seedProject(db, alpha, alphaOrg, 'p-one');
    const cookie = await signIn(app, 'ada@example.com');
    const betaCookie = await signIn(app, 'bob@example.com');

    // bob (beta admin) cannot reach into alpha through any of the routes.
    const getList = await app.inject({
      method: 'GET',
      url: `/api/organizations/${alphaOrg}/projects`,
      headers: { cookie: betaCookie },
    });
    expect(getList.statusCode).toBe(404);
    const createForeign = await app.inject({
      method: 'POST',
      url: `/api/organizations/${alphaOrg}/projects`,
      payload: { key: 'stolen', name: 'Stolen' },
      headers: { cookie: betaCookie },
    });
    expect(createForeign.statusCode).toBe(404);
    const getForeign = await app.inject({
      method: 'GET',
      url: `/api/projects/${alphaProject}`,
      headers: { cookie: betaCookie },
    });
    expect(getForeign.statusCode).toBe(404);
    const patchForeign = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${alphaProject}`,
      payload: { name: 'Stolen' },
      headers: { cookie: betaCookie },
    });
    expect(patchForeign.statusCode).toBe(404);
    expect(await countRows(db, 'projects')).toBe(1);

    // alpha still sees its own project fine.
    const got = await app.inject({
      method: 'GET',
      url: `/api/projects/${alphaProject}`,
      headers: { cookie },
    });
    expect(got.statusCode).toBe(200);
    expect((got.json() as ProjectJson).role).toBe('admin');

    await app.close();
  }, 60_000);

  it('refuses anonymous callers with 401 on every project route', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const orgId = await seedOrganization(db, tenantId, 'org-one');
    const projectId = await seedProject(db, tenantId, orgId, 'p-one');

    const calls: { method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: object }[] = [
      { method: 'GET', url: `/api/organizations/${orgId}/projects` },
      {
        method: 'POST',
        url: `/api/organizations/${orgId}/projects`,
        payload: { key: 'x1', name: 'X' },
      },
      { method: 'GET', url: `/api/projects/${projectId}` },
      { method: 'PATCH', url: `/api/projects/${projectId}`, payload: { name: 'X' } },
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
    expect(await countRows(db, 'projects')).toBe(1);

    await app.close();
  }, 60_000);
});
