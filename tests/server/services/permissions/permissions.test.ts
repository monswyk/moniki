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
import { effectiveRole, type RoleObjectType } from '../../../../src/server/permissions/engine.js';
import type { ServiceUser } from '../../../../src/server/services/define.js';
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

interface World {
  app: TestApp;
  db: Kysely<Database>;
  tenantId: string;
  orgId: string;
  projectId: string;
  bookId: string;
  ada: string; // tenant admin
  bob: string; // plain member
  cookie: string; // ada's session
}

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

async function addOrg(db: Kysely<Database>, tenantId: string): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('organizations', {
      id,
      key: `org-${id.slice(0, 8)}`,
      name: 'Organization',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function addProject(
  db: Kysely<Database>,
  tenantId: string,
  organizationId: string,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id,
      organization_id: organizationId,
      key: `prj-${id.slice(0, 8)}`,
      name: 'Project',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function addBook(db: Kysely<Database>, tenantId: string, projectId: string): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id,
      project_id: projectId,
      name: 'Book',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedGroup(
  db: Kysely<Database>,
  tenantId: string,
  name: string,
  memberIds: readonly string[],
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('groups', { id, name, created_at: nowMs(), updated_at: nowMs() })
    .execute();
  for (const memberId of memberIds) {
    await scoped(db, tenantId)
      .insertInto('group_members', {
        id: newId(),
        group_id: id,
        user_id: memberId,
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
  }
  return id;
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

/** A tenant-member user as the engine's context needs it. */
function engineUser(id: string, email: string, tenantRole: TenantRole): ServiceUser {
  return { id, email, name: 'Test User', isInstanceAdmin: false, tenantRole };
}

/** Effective role of one user straight from the engine (no HTTP involved). */
function roleFor(
  world: World,
  user: ServiceUser,
  type: RoleObjectType,
  id: string,
): Promise<ObjectRole> {
  const ctx = makeContext({ db: world.db, tenantId: world.tenantId, user });
  return effectiveRole(ctx, { type, id });
}

interface GrantJson {
  principalType: string;
  principalId: string;
  principalName: string;
  role: string;
}

interface ListJson {
  grants: GrantJson[];
  effectiveRole: string;
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

/** Error code of an already-parsed body (for the `setGrant` helper). */
function errorCodeOf(body: unknown): string {
  return (body as { error: { code: string } }).error.code;
}

async function setGrant(
  world: World,
  objectType: string,
  objectId: string,
  payload: { principalType: string; principalId: string; role: string },
): Promise<{ statusCode: number; body: unknown }> {
  const response = await world.app.inject({
    method: 'PUT',
    url: `/api/permissions/${objectType}/${objectId}`,
    payload,
    headers: { cookie: world.cookie },
  });
  return { statusCode: response.statusCode, body: response.json() };
}

/** Fresh tenant with admin ada, member bob and an org → project → book chain. */
async function openWorld(): Promise<World> {
  const { app, db } = await openTest();
  const tenantId = await seedTenant(db, 'default');
  const ada = await seedUser(db, 'ada@example.com', 'Ada');
  const bob = await seedUser(db, 'bob@example.com', 'Bob');
  await seedMembership(db, tenantId, ada, 'admin');
  await seedMembership(db, tenantId, bob, 'user');
  const orgId = await addOrg(db, tenantId);
  const projectId = await addProject(db, tenantId, orgId);
  const bookId = await addBook(db, tenantId, projectId);
  const cookie = await signIn(app, 'ada@example.com');
  return { app, db, tenantId, orgId, projectId, bookId, ada, bob, cookie };
}

describe('Permission grant services over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('stores a grant on set, reflects it in the engine and removes it again', async () => {
    const world = await openWorld();

    // Set a user grant on the book.
    const set = await setGrant(world, 'book', world.bookId, {
      principalType: 'user',
      principalId: world.bob,
      role: 'editor',
    });
    expect(set.statusCode).toBe(200);
    expect(set.body).toEqual({
      principalType: 'user',
      principalId: world.bob,
      principalName: 'Bob',
      role: 'editor',
    });

    // The engine's effective role reflects the grant (card case).
    expect(
      await roleFor(world, engineUser(world.bob, 'bob@example.com', 'user'), 'book', world.bookId),
    ).toBe('editor');
    // Inherited through the chain: the page's book grant reaches the book level.
    expect(
      await roleFor(
        world,
        engineUser(world.bob, 'bob@example.com', 'user'),
        'project',
        world.projectId,
      ),
    ).toBe('none');

    // permissions.list shows the grant with names and the caller's role.
    const list = await world.app.inject({
      method: 'GET',
      url: `/api/permissions/book/${world.bookId}`,
      headers: { cookie: world.cookie },
    });
    expect(list.statusCode).toBe(200);
    const body = list.json() as ListJson;
    expect(body.effectiveRole).toBe('admin'); // ada is tenant admin
    expect(body.grants).toEqual([
      { principalType: 'user', principalId: world.bob, principalName: 'Bob', role: 'editor' },
    ]);

    // Upsert: a second set replaces the role, still exactly one row.
    const reset = await setGrant(world, 'book', world.bookId, {
      principalType: 'user',
      principalId: world.bob,
      role: 'reader',
    });
    expect(reset.statusCode).toBe(200);
    expect(await countRows(world.db, 'permissions')).toBe(1);
    expect(
      await roleFor(world, engineUser(world.bob, 'bob@example.com', 'user'), 'book', world.bookId),
    ).toBe('reader');

    // 'none' stores a restriction.
    const restricted = await setGrant(world, 'book', world.bookId, {
      principalType: 'user',
      principalId: world.bob,
      role: 'none',
    });
    expect(restricted.statusCode).toBe(200);
    expect(await countRows(world.db, 'permissions')).toBe(1);
    expect(
      await roleFor(world, engineUser(world.bob, 'bob@example.com', 'user'), 'book', world.bookId),
    ).toBe('none');

    // Remove: gone from the list, gone from the engine, second remove is 404.
    const remove = await world.app.inject({
      method: 'DELETE',
      url: `/api/permissions/book/${world.bookId}/user/${world.bob}`,
      headers: { cookie: world.cookie },
    });
    expect(remove.statusCode).toBe(200);
    expect(remove.json()).toEqual({});
    expect(await countRows(world.db, 'permissions')).toBe(0);
    expect(
      await roleFor(world, engineUser(world.bob, 'bob@example.com', 'user'), 'book', world.bookId),
    ).toBe('none');

    const removeAgain = await world.app.inject({
      method: 'DELETE',
      url: `/api/permissions/book/${world.bookId}/user/${world.bob}`,
      headers: { cookie: world.cookie },
    });
    expect(removeAgain.statusCode).toBe(404);

    await world.app.close();
  }, 60_000);

  it('grants through a group and follows membership changes', async () => {
    const world = await openWorld();
    const groupId = await seedGroup(world.db, world.tenantId, 'Writers', [world.bob]);

    // Group grant on the project — bob inherits it on the book below.
    const set = await setGrant(world, 'project', world.projectId, {
      principalType: 'group',
      principalId: groupId,
      role: 'reader',
    });
    expect(set.statusCode).toBe(200);
    expect((set.body as GrantJson).principalName).toBe('Writers');
    expect(
      await roleFor(world, engineUser(world.bob, 'bob@example.com', 'user'), 'book', world.bookId),
    ).toBe('reader');

    // The list resolves group names as principals too.
    const list = await world.app.inject({
      method: 'GET',
      url: `/api/permissions/project/${world.projectId}`,
      headers: { cookie: world.cookie },
    });
    const grants = (list.json() as ListJson).grants;
    expect(grants).toEqual([
      { principalType: 'group', principalId: groupId, principalName: 'Writers', role: 'reader' },
    ]);

    // Take bob out of the group: the group grant no longer reaches him.
    await scoped(world.db, world.tenantId)
      .deleteFrom('group_members')
      .where('group_id', '=', groupId)
      .where('user_id', '=', world.bob)
      .execute();
    expect(
      await roleFor(world, engineUser(world.bob, 'bob@example.com', 'user'), 'book', world.bookId),
    ).toBe('none');

    await world.app.close();
  }, 60_000);

  it('refuses callers without manage on the object with 403', async () => {
    const world = await openWorld();
    // bob gets only `editor` on the book — enough to edit, not to manage.
    await setGrant(world, 'book', world.bookId, {
      principalType: 'user',
      principalId: world.bob,
      role: 'editor',
    });
    const bobCookie = await signIn(world.app, 'bob@example.com');

    const set = await world.app.inject({
      method: 'PUT',
      url: `/api/permissions/book/${world.bookId}`,
      payload: { principalType: 'user', principalId: world.ada, role: 'reader' },
      headers: { cookie: bobCookie },
    });
    expect(set.statusCode).toBe(403);
    expect(errorCode(set)).toBe('forbidden');

    const list = await world.app.inject({
      method: 'GET',
      url: `/api/permissions/book/${world.bookId}`,
      headers: { cookie: bobCookie },
    });
    expect(list.statusCode).toBe(403);

    const remove = await world.app.inject({
      method: 'DELETE',
      url: `/api/permissions/book/${world.bookId}/user/${world.bob}`,
      headers: { cookie: bobCookie },
    });
    expect(remove.statusCode).toBe(403);

    // The grant survives — nothing was written.
    expect(await countRows(world.db, 'permissions')).toBe(1);

    // A user without any grant is refused the same way; anonymous gets 401.
    const carol = await seedUser(world.db, 'carol@example.com', 'Carol');
    await seedMembership(world.db, world.tenantId, carol, 'user');
    const carolCookie = await signIn(world.app, 'carol@example.com');
    const asCarol = await world.app.inject({
      method: 'GET',
      url: `/api/permissions/book/${world.bookId}`,
      headers: { cookie: carolCookie },
    });
    expect(asCarol.statusCode).toBe(403);

    const anonymous = await world.app.inject({
      method: 'GET',
      url: `/api/permissions/book/${world.bookId}`,
    });
    expect(anonymous.statusCode).toBe(401);

    await world.app.close();
  }, 60_000);

  it('answers 400 for object types that carry no grants', async () => {
    const world = await openWorld();

    // Chapters and pages inherit (spec 03) — they are not grantable.
    for (const type of ['chapter', 'page', 'widget', 'tenants']) {
      const get = await world.app.inject({
        method: 'GET',
        url: `/api/permissions/${type}/some-id`,
        headers: { cookie: world.cookie },
      });
      expect(get.statusCode, type).toBe(400);
      expect(errorCode(get)).toBe('validation_error');

      const put = await world.app.inject({
        method: 'PUT',
        url: `/api/permissions/${type}/some-id`,
        payload: { principalType: 'user', principalId: world.bob, role: 'reader' },
        headers: { cookie: world.cookie },
      });
      expect(put.statusCode, type).toBe(400);
      expect(errorCode(put)).toBe('validation_error');
    }

    const del = await world.app.inject({
      method: 'DELETE',
      url: `/api/permissions/chapter/some-id/user/${world.bob}`,
      headers: { cookie: world.cookie },
    });
    expect(del.statusCode).toBe(400);
    expect(await countRows(world.db, 'permissions')).toBe(0);

    await world.app.close();
  }, 60_000);

  it('rejects principals outside the tenant with 400 and foreign objects with 404', async () => {
    const world = await openWorld();
    const beta = await seedTenant(world.db, 'beta');
    const betaBook = await addBook(
      world.db,
      beta,
      await addProject(world.db, beta, await addOrg(world.db, beta)),
    );

    // Unknown user, non-member and unknown group all answer 400 (card case).
    const unknownUser = await setGrant(world, 'book', world.bookId, {
      principalType: 'user',
      principalId: 'user-does-not-exist',
      role: 'reader',
    });
    expect(unknownUser.statusCode).toBe(400);
    expect(errorCodeOf(unknownUser.body)).toBe('invalid_principal');

    const outsider = await seedUser(world.db, 'outside@example.com', 'Outside');
    const nonMember = await setGrant(world, 'book', world.bookId, {
      principalType: 'user',
      principalId: outsider,
      role: 'reader',
    });
    expect(nonMember.statusCode).toBe(400);
    expect(errorCodeOf(nonMember.body)).toBe('invalid_principal');

    const unknownGroup = await setGrant(world, 'book', world.bookId, {
      principalType: 'group',
      principalId: 'group-does-not-exist',
      role: 'reader',
    });
    expect(unknownGroup.statusCode).toBe(400);
    expect(errorCodeOf(unknownGroup.body)).toBe('invalid_principal');
    expect(await countRows(world.db, 'permissions')).toBe(0);

    // An invalid role value is a schema error, checked before the handler.
    const badRole = await setGrant(world, 'book', world.bookId, {
      principalType: 'user',
      principalId: world.bob,
      role: 'owner',
    });
    expect(badRole.statusCode).toBe(400);
    expect(errorCodeOf(badRole.body)).toBe('validation_error');

    // A book of another tenant is 404 like an unknown one (engine semantics),
    // for read and write alike.
    const foreign = await world.app.inject({
      method: 'GET',
      url: `/api/permissions/book/${betaBook}`,
      headers: { cookie: world.cookie },
    });
    expect(foreign.statusCode).toBe(404);

    const foreignSet = await setGrant(world, 'book', betaBook, {
      principalType: 'user',
      principalId: world.bob,
      role: 'reader',
    });
    expect(foreignSet.statusCode).toBe(404);

    const unknown = await world.app.inject({
      method: 'GET',
      url: '/api/permissions/book/book-does-not-exist',
      headers: { cookie: world.cookie },
    });
    expect(unknown.statusCode).toBe(404);

    await world.app.close();
  }, 60_000);
});
