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

/** Direct organization row for cases the services cannot produce yet
 * (soft-deleted rows; delete itself is card 14b). */
async function seedOrganization(
  db: Kysely<Database>,
  tenantId: string,
  key: string,
  options: { name?: string; position?: number; deletedAt?: number } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('organizations', {
      id,
      key,
      name: options.name ?? `Organization ${key}`,
      position: options.position ?? 1024,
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

interface OrganizationJson {
  id: string;
  key: string;
  name: string;
  description: string | null;
  position: number;
  role?: ObjectRole;
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

describe('Organization services over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('creates, lists, gets and updates organizations with position order', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');

    const created = await app.inject({
      method: 'POST',
      url: '/api/organizations',
      payload: { key: 'alpha-org', name: 'Alpha' },
      headers: { cookie },
    });
    expect(created.statusCode).toBe(200);
    const alpha = created.json() as OrganizationJson;
    expect(alpha).toEqual({
      id: alpha.id,
      key: 'alpha-org',
      name: 'Alpha',
      description: null,
      position: 1024,
    });

    // Appended at the end; description is trimmed.
    const second = await app.inject({
      method: 'POST',
      url: '/api/organizations',
      payload: { key: 'beta', name: 'Beta', description: '  Second  ' },
      headers: { cookie },
    });
    expect(second.statusCode).toBe(200);
    const beta = second.json() as OrganizationJson;
    expect(beta.position).toBe(2048);
    expect(beta.description).toBe('Second');

    // Writes stamp created_by/updated_by (card point 4).
    const row = await scoped(db, tenantId)
      .selectFrom('organizations')
      .select(['created_by', 'updated_by', 'created_at', 'updated_at'])
      .where('id', '=', alpha.id)
      .executeTakeFirstOrThrow();
    expect(row.created_by).toBe(ada);
    expect(row.updated_by).toBe(ada);
    expect(row.created_at).toBe(row.updated_at);

    // List ordered by position.
    const list = async (): Promise<OrganizationJson[]> => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/organizations',
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { organizations: OrganizationJson[] }).organizations;
    };
    expect((await list()).map((o) => o.key)).toEqual(['alpha-org', 'beta']);

    // Third create lands after the current maximum.
    const third = await app.inject({
      method: 'POST',
      url: '/api/organizations',
      payload: { key: 'gamma', name: 'Gamma' },
      headers: { cookie },
    });
    expect((third.json() as OrganizationJson).position).toBe(3072);
    expect((await list()).map((o) => o.position)).toEqual([1024, 2048, 3072]);

    // Get includes the caller's role (tenant admin: admin).
    const got = await app.inject({
      method: 'GET',
      url: `/api/organizations/${alpha.id}`,
      headers: { cookie },
    });
    expect(got.statusCode).toBe(200);
    expect(got.json()).toEqual({ ...alpha, role: 'admin' });

    // Update name; key stays untouched.
    const renamed = await app.inject({
      method: 'PATCH',
      url: `/api/organizations/${alpha.id}`,
      payload: { name: 'Alpha One' },
      headers: { cookie },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toEqual({ ...alpha, name: 'Alpha One' });
    const afterRename = await list();
    expect(afterRename.find((o) => o.id === alpha.id)?.name).toBe('Alpha One');
    expect(afterRename.find((o) => o.id === alpha.id)?.key).toBe('alpha-org');

    // Explicit null clears the description.
    const cleared = await app.inject({
      method: 'PATCH',
      url: `/api/organizations/${beta.id}`,
      payload: { description: null },
      headers: { cookie },
    });
    expect(cleared.statusCode).toBe(200);
    expect((cleared.json() as OrganizationJson).description).toBeNull();

    // Empty patch and body-only-key patches are validation errors: the key
    // is immutable and at least one field is required.
    for (const payload of [{}, { key: 'other-key' }]) {
      const empty = await app.inject({
        method: 'PATCH',
        url: `/api/organizations/${alpha.id}`,
        payload,
        headers: { cookie },
      });
      expect(empty.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorCode(empty)).toBe('validation_error');
    }
    const stillAlpha = await app.inject({
      method: 'GET',
      url: `/api/organizations/${alpha.id}`,
      headers: { cookie },
    });
    expect((stillAlpha.json() as OrganizationJson).key).toBe('alpha-org');

    await app.close();
  }, 60_000);

  it('validates keys and refuses duplicates with 409 key_taken', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');

    const post = async (payload: object) =>
      await app.inject({
        method: 'POST',
        url: '/api/organizations',
        payload,
        headers: { cookie },
      });

    for (const key of ['', 'a', 'AB-cd', 'ab_c', 'a b', 'x'.repeat(33)]) {
      const response = await post({ key, name: 'Valid Name' });
      expect(response.statusCode, key).toBe(400);
      expect(errorCode(response)).toBe('validation_error');
    }
    for (const payload of [
      { key: 'valid-key' },
      { key: 'valid-key', name: '' },
      { key: 'valid-key', name: 'x'.repeat(201) },
    ]) {
      const response = await post(payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorCode(response)).toBe('validation_error');
    }

    // Boundaries of the key pattern pass.
    expect((await post({ key: 'ab', name: 'Two' })).statusCode).toBe(200);
    expect((await post({ key: 'x'.repeat(32), name: 'Long' })).statusCode).toBe(200);
    expect((await post({ key: 'a-9', name: 'Mixed' })).statusCode).toBe(200);

    const duplicate = await post({ key: 'ab', name: 'Again' });
    expect(duplicate.statusCode).toBe(409);
    expect(errorCode(duplicate)).toBe('key_taken');
    expect(await countRows(db, 'organizations')).toBe(3);

    await app.close();
  }, 60_000);

  it('generates keys from the name when the input omits the key', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');

    const post = async (payload: object) =>
      await app.inject({
        method: 'POST',
        url: '/api/organizations',
        payload,
        headers: { cookie },
      });
    const createdKey = async (name: string) => {
      const response = await post({ name });
      expect(response.statusCode, name).toBe(200);
      return response.json() as OrganizationJson;
    };

    // Generated from the slugified name; everything else behaves like a
    // regular create (name kept, description null, appended position).
    const first = await createdKey('Acme Corp');
    expect(first).toEqual({
      id: first.id,
      key: 'acme-corp',
      name: 'Acme Corp',
      description: null,
      position: 1024,
    });
    // Conflicts inside the tenant get -2, -3, … suffixes.
    expect((await createdKey('Acme Corp')).key).toBe('acme-corp-2');
    expect((await createdKey('Acme Corp')).key).toBe('acme-corp-3');

    // Explicit keys are untouched: validation and the 409 stay as they are.
    expect((await post({ key: 'acme-corp', name: 'Explicit' })).statusCode).toBe(409);
    expect(errorCode(await post({ key: 'acme-corp', name: 'Explicit' }))).toBe('key_taken');
    expect((await post({ key: 'AB', name: 'Explicit' })).statusCode).toBe(400);
    expect(errorCode(await post({ key: 'AB', name: 'Explicit' }))).toBe('validation_error');
    // The suffix chain skips keys taken by explicit creates too.
    expect((await post({ key: 'acme-corp-4', name: 'Explicit' })).statusCode).toBe(200);
    expect((await createdKey('Acme Corp')).key).toBe('acme-corp-5');

    // Slugs shorter than two characters fall back to the type name.
    expect((await createdKey('Ä')).key).toBe('org');
    expect((await createdKey('§')).key).toBe('org-2');

    // Soft-deleted rows hold their keys for generated names as well (the
    // unique constraint covers them).
    await seedOrganization(db, tenantId, 'ghost-org', { deletedAt: nowMs() });
    expect((await createdKey('Ghost Org')).key).toBe('ghost-org-2');

    // Long names are capped at 32 characters, suffixes included.
    const long = 'x'.repeat(40);
    expect((await createdKey(long)).key).toBe('x'.repeat(32));
    const capped = await createdKey(long);
    expect(capped.key).toBe('x'.repeat(30) + '-2');
    expect(capped.key.length).toBe(32);

    // The name stays required — dropping the key does not drop it.
    expect((await post({})).statusCode).toBe(400);
    expect(errorCode(await post({}))).toBe('validation_error');

    await app.close();
  }, 60_000);

  it('shows organizations only where the caller has reader somewhere inside', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, tenantId, ada, 'admin');
    await seedMembership(db, tenantId, bob, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    // Two organizations, each with a project and a book (books arrive with
    // card 13, rows are seeded directly here).
    const oneId = await seedOrganization(db, tenantId, 'one', { position: 1024 });
    const twoId = await seedOrganization(db, tenantId, 'two', { position: 2048 });
    const projOne = await seedProject(db, tenantId, oneId, 'p-one');
    const projTwo = await seedProject(db, tenantId, twoId, 'p-two');
    const bookOne = await seedBook(db, tenantId, projOne);
    await seedBook(db, tenantId, projTwo);

    const listKeys = async (auth: string): Promise<string[]> => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/organizations',
        headers: { cookie: auth },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { organizations: OrganizationJson[] }).organizations.map(
        (o) => o.key,
      );
    };
    const projectKeys = async (auth: string, orgId: string): Promise<string[]> => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/organizations/${orgId}/projects`,
        headers: { cookie: auth },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { projects: { key: string }[] }).projects.map((p) => p.key);
    };

    const bobCookie = await signIn(app, 'bob@example.com');
    // Without any grant bob sees nothing; tenant admin ada sees everything.
    expect(await listKeys(bobCookie)).toEqual([]);
    expect(await projectKeys(bobCookie, oneId)).toEqual([]);
    expect(await listKeys(cookie)).toEqual(['one', 'two']);

    // A grant only on a book below makes the organization and its project
    // visible through it (card case).
    await seedGrant(db, tenantId, 'book', bookOne, bob, 'reader');
    expect(await listKeys(bobCookie)).toEqual(['one']);
    expect(await projectKeys(bobCookie, oneId)).toEqual(['p-one']);
    expect(await projectKeys(bobCookie, twoId)).toEqual([]);

    // Roles inherit downwards only (spec 03): on the containers above the
    // grant bob has no role of his own, so get and update answer 403/403.
    const getOrg = await app.inject({
      method: 'GET',
      url: `/api/organizations/${oneId}`,
      headers: { cookie: bobCookie },
    });
    expect(getOrg.statusCode).toBe(403);
    const updateOrg = await app.inject({
      method: 'PATCH',
      url: `/api/organizations/${oneId}`,
      payload: { name: 'Mine' },
      headers: { cookie: bobCookie },
    });
    expect(updateOrg.statusCode).toBe(403);
    expect(errorCode(updateOrg)).toBe('forbidden');

    // A reader grant on the organization itself opens `get` with that role,
    // but `update` still requires manage → 403 (card case).
    await seedGrant(db, tenantId, 'organization', twoId, bob, 'reader');
    const getTwo = await app.inject({
      method: 'GET',
      url: `/api/organizations/${twoId}`,
      headers: { cookie: bobCookie },
    });
    expect(getTwo.statusCode).toBe(200);
    expect((getTwo.json() as OrganizationJson).role).toBe('reader');
    const updateTwo = await app.inject({
      method: 'PATCH',
      url: `/api/organizations/${twoId}`,
      payload: { name: 'Mine' },
      headers: { cookie: bobCookie },
    });
    expect(updateTwo.statusCode).toBe(403);

    // A public book below is readable without any grant of its own and
    // makes its containers visible too.
    const anon = await app.inject({ method: 'GET', url: '/api/organizations' });
    expect(anon.statusCode).toBe(401); // no tenant context without a session
    await seedBook(db, tenantId, projTwo, { isPublic: true });
    expect(await listKeys(bobCookie)).toEqual(['one', 'two']);
    // A `none` grant on the organization restricts below it…
    await seedGrant(db, tenantId, 'organization', oneId, bob, 'none');
    // …but bob keeps reader on bookOne: the book grant is more specific
    // than the organization restriction (spec 03 scoring).
    expect(await listKeys(bobCookie)).toEqual(['one', 'two']);

    await app.close();
  }, 60_000);

  it('keeps foreign tenants and soft-deleted organizations invisible', async () => {
    const { app, db } = await openTest();
    const alpha = await seedTenant(db, 'alpha');
    const beta = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, alpha, ada, 'admin');
    await seedMembership(db, beta, bob, 'admin');
    const alphaOrg = await seedOrganization(db, alpha, 'shared');
    const cookie = await signIn(app, 'ada@example.com');
    const betaCookie = await signIn(app, 'bob@example.com');

    // Keys are unique per tenant: the same key in beta is fine.
    const sameKey = await app.inject({
      method: 'POST',
      url: '/api/organizations',
      payload: { key: 'shared', name: 'Beta Shared' },
      headers: { cookie: betaCookie },
    });
    expect(sameKey.statusCode).toBe(200);
    const betaOrg = sameKey.json() as OrganizationJson;

    // alpha cannot see or touch beta's organization; one 404 each.
    const list = await app.inject({
      method: 'GET',
      url: '/api/organizations',
      headers: { cookie },
    });
    expect(
      (list.json() as { organizations: OrganizationJson[] }).organizations.map((o) => o.id),
    ).toEqual([alphaOrg]);
    const getForeign = await app.inject({
      method: 'GET',
      url: `/api/organizations/${betaOrg.id}`,
      headers: { cookie },
    });
    expect(getForeign.statusCode).toBe(404);
    const patchForeign = await app.inject({
      method: 'PATCH',
      url: `/api/organizations/${betaOrg.id}`,
      payload: { name: 'Stolen' },
      headers: { cookie },
    });
    expect(patchForeign.statusCode).toBe(404);

    // Soft-deleted rows are invisible everywhere (card point 4).
    const trashed = await seedOrganization(db, alpha, 'trashed', { deletedAt: nowMs() });
    const afterTrash = await app.inject({
      method: 'GET',
      url: '/api/organizations',
      headers: { cookie },
    });
    expect(
      (afterTrash.json() as { organizations: OrganizationJson[] }).organizations.map((o) => o.id),
    ).toEqual([alphaOrg]);
    const getTrashed = await app.inject({
      method: 'GET',
      url: `/api/organizations/${trashed}`,
      headers: { cookie },
    });
    expect(getTrashed.statusCode).toBe(404);
    // `manage` passes on deleted rows in the engine (restore support), so
    // the service-level 404 is what keeps them invisible.
    const patchTrashed = await app.inject({
      method: 'PATCH',
      url: `/api/organizations/${trashed}`,
      payload: { name: 'Back' },
      headers: { cookie },
    });
    expect(patchTrashed.statusCode).toBe(404);
    // The deleted organization keeps its key occupied (unique constraint
    // spans deleted rows; restore/rename arrive with card 14b).
    const reuseKey = await app.inject({
      method: 'POST',
      url: '/api/organizations',
      payload: { key: 'trashed', name: 'Reused' },
      headers: { cookie },
    });
    expect(reuseKey.statusCode).toBe(409);
    expect(errorCode(reuseKey)).toBe('key_taken');

    await app.close();
  }, 60_000);

  it('refuses anonymous callers with 401 on every organization route', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const orgId = await seedOrganization(db, tenantId, 'one');

    const calls: { method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: object }[] = [
      { method: 'GET', url: '/api/organizations' },
      { method: 'POST', url: '/api/organizations', payload: { key: 'x1', name: 'X' } },
      { method: 'GET', url: `/api/organizations/${orgId}` },
      { method: 'PATCH', url: `/api/organizations/${orgId}`, payload: { name: 'X' } },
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
    expect(await countRows(db, 'organizations')).toBe(1);

    await app.close();
  }, 60_000);
});
