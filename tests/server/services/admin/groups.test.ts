import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, TenantRole } from '../../../../src/server/db/schema.js';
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

/** Direct group row, for cases where the test needs a group without going
 * through the services (here: a foreign-tenant group). */
async function seedGroup(db: Kysely<Database>, tenantId: string, name: string): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('groups', { id, name, created_at: nowMs(), updated_at: nowMs() })
    .execute();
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

interface GroupJson {
  id: string;
  name: string;
  memberCount: number;
}

interface MemberJson {
  id: string;
  email: string;
  name: string;
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

describe('Admin group services over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('runs the full group lifecycle with member counts and unique names', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    const carol = await seedUser(db, 'carol@example.com', 'Carol');
    await seedMembership(db, tenantId, ada, 'admin');
    await seedMembership(db, tenantId, bob, 'user');
    await seedMembership(db, tenantId, carol, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    // create
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      payload: { name: 'Editors' },
      headers: { cookie },
    });
    expect(created.statusCode).toBe(200);
    const group = created.json() as GroupJson;
    expect(group).toEqual({ id: group.id, name: 'Editors', memberCount: 0 });

    const second = await app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      payload: { name: 'Auditors' },
      headers: { cookie },
    });
    expect(second.statusCode).toBe(200);

    // duplicate name → 409 (card case)
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      payload: { name: 'Editors' },
      headers: { cookie },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(errorCode(duplicate)).toBe('group_name_taken');

    // list ordered by name with member counts
    const list = async (): Promise<GroupJson[]> => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/admin/groups',
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      return (response.json() as { groups: GroupJson[] }).groups;
    };
    expect((await list()).map((g) => g.name)).toEqual(['Auditors', 'Editors']);

    // members of the tenant can be added; counts follow
    const addBob = await app.inject({
      method: 'POST',
      url: `/api/admin/groups/${group.id}/members`,
      payload: { userId: bob },
      headers: { cookie },
    });
    expect(addBob.statusCode).toBe(200);
    const addCarol = await app.inject({
      method: 'POST',
      url: `/api/admin/groups/${group.id}/members`,
      payload: { userId: carol },
      headers: { cookie },
    });
    expect(addCarol.statusCode).toBe(200);

    const members = await app.inject({
      method: 'GET',
      url: `/api/admin/groups/${group.id}/members`,
      headers: { cookie },
    });
    expect(members.statusCode).toBe(200);
    const memberList = (members.json() as { members: MemberJson[] }).members;
    expect(memberList.map((m) => m.email)).toEqual(['bob@example.com', 'carol@example.com']);
    expect(memberList.map((m) => m.id)).toEqual([bob, carol]);

    // adding the same user twice conflicts (unique tenant/group/user)
    const again = await app.inject({
      method: 'POST',
      url: `/api/admin/groups/${group.id}/members`,
      payload: { userId: bob },
      headers: { cookie },
    });
    expect(again.statusCode).toBe(409);
    expect(errorCode(again)).toBe('conflict');

    // rename keeps members, duplicate name is refused
    const renamed = await app.inject({
      method: 'PUT',
      url: `/api/admin/groups/${group.id}`,
      payload: { name: 'Senior Editors' },
      headers: { cookie },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toEqual({ id: group.id, name: 'Senior Editors', memberCount: 2 });

    const renameDuplicate = await app.inject({
      method: 'PUT',
      url: `/api/admin/groups/${group.id}`,
      payload: { name: 'Auditors' },
      headers: { cookie },
    });
    expect(renameDuplicate.statusCode).toBe(409);
    expect(errorCode(renameDuplicate)).toBe('group_name_taken');

    const editorGroups = await list();
    expect(editorGroups.find((g) => g.id === group.id)!.memberCount).toBe(2);
    expect(editorGroups.find((g) => g.id === group.id)!.name).toBe('Senior Editors');

    // removeMember, then double-removal is 404
    const removeBob = await app.inject({
      method: 'DELETE',
      url: `/api/admin/groups/${group.id}/members/${bob}`,
      headers: { cookie },
    });
    expect(removeBob.statusCode).toBe(200);
    const removeBobAgain = await app.inject({
      method: 'DELETE',
      url: `/api/admin/groups/${group.id}/members/${bob}`,
      headers: { cookie },
    });
    expect(removeBobAgain.statusCode).toBe(404);
    expect((await list()).find((g) => g.id === group.id)!.memberCount).toBe(1);

    await app.close();
  }, 60_000);

  it('deletes a group with its memberships and its permission grants', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, tenantId, ada, 'admin');
    await seedMembership(db, tenantId, bob, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      payload: { name: 'Ops' },
      headers: { cookie },
    });
    const groupId = (created.json() as GroupJson).id;
    await app.inject({
      method: 'POST',
      url: `/api/admin/groups/${groupId}/members`,
      payload: { userId: bob },
      headers: { cookie },
    });
    // A grant that addresses the group (polymorphic object_id: a seeded
    // marker id is enough, permissions has no FK).
    await scoped(db, tenantId)
      .insertInto('permissions', {
        id: newId(),
        object_type: 'organization',
        object_id: 'org-marker',
        principal_type: 'group',
        principal_id: groupId,
        role: 'reader',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    // A grant of a user on the same marker object must survive the cascade.
    await scoped(db, tenantId)
      .insertInto('permissions', {
        id: newId(),
        object_type: 'organization',
        object_id: 'org-marker',
        principal_type: 'user',
        principal_id: bob,
        role: 'editor',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/admin/groups/${groupId}`,
      headers: { cookie },
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({});

    expect(await countRows(db, 'groups')).toBe(0);
    expect(await countRows(db, 'group_members')).toBe(0);
    // Only the group's own grant is gone; the user grant survives.
    expect(await countRows(db, 'permissions')).toBe(1);
    const survivor = await scoped(db, tenantId)
      .selectFrom('permissions')
      .select(['principal_type', 'principal_id'])
      .execute();
    expect(survivor).toEqual([{ principal_type: 'user', principal_id: bob }]);

    // The group is gone: further calls answer 404.
    const gone = await app.inject({
      method: 'GET',
      url: `/api/admin/groups/${groupId}/members`,
      headers: { cookie },
    });
    expect(gone.statusCode).toBe(404);

    await app.close();
  }, 60_000);

  it('rejects users of another tenant and hides foreign groups', async () => {
    const { app, db } = await openTest();
    const alpha = await seedTenant(db, 'alpha');
    const beta = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, alpha, ada, 'admin');
    await seedMembership(db, beta, bob, 'user');
    const betaGroup = await seedGroup(db, beta, 'Beta Only');
    const cookie = await signIn(app, 'ada@example.com');

    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      payload: { name: 'Editors' },
      headers: { cookie },
    });
    const groupId = (created.json() as GroupJson).id;

    // bob belongs to beta only — one 404, membership list untouched (card case).
    const addForeign = await app.inject({
      method: 'POST',
      url: `/api/admin/groups/${groupId}/members`,
      payload: { userId: bob },
      headers: { cookie },
    });
    expect(addForeign.statusCode).toBe(404);
    expect(errorCode(addForeign)).toBe('not_found');
    expect(await countRows(db, 'group_members')).toBe(0);

    // An unknown user id answers the same 404.
    const addUnknown = await app.inject({
      method: 'POST',
      url: `/api/admin/groups/${groupId}/members`,
      payload: { userId: 'user-does-not-exist' },
      headers: { cookie },
    });
    expect(addUnknown.statusCode).toBe(404);

    // beta's group is invisible to alpha: list, rename, members, delete all
    // answer 404 and touch nothing.
    const list = await app.inject({
      method: 'GET',
      url: '/api/admin/groups',
      headers: { cookie },
    });
    const groups = (list.json() as { groups: GroupJson[] }).groups;
    expect(groups.map((g) => g.name)).toEqual(['Editors']);

    const renameForeign = await app.inject({
      method: 'PUT',
      url: `/api/admin/groups/${betaGroup}`,
      payload: { name: 'Stolen' },
      headers: { cookie },
    });
    expect(renameForeign.statusCode).toBe(404);

    const membersForeign = await app.inject({
      method: 'GET',
      url: `/api/admin/groups/${betaGroup}/members`,
      headers: { cookie },
    });
    expect(membersForeign.statusCode).toBe(404);

    const deleteForeign = await app.inject({
      method: 'DELETE',
      url: `/api/admin/groups/${betaGroup}`,
      headers: { cookie },
    });
    expect(deleteForeign.statusCode).toBe(404);
    expect(await countRows(db, 'groups')).toBe(2); // alpha's Editors + beta's Beta Only

    await app.close();
  }, 60_000);

  it('refuses all group services for a normal user and anonymous callers', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    const bob = await seedUser(db, 'bob@example.com', 'Bob');
    await seedMembership(db, tenantId, ada, 'admin');
    await seedMembership(db, tenantId, bob, 'user');
    const groupId = await seedGroup(db, tenantId, 'Ops');
    const cookie = await signIn(app, 'bob@example.com');

    const calls: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; payload?: object }[] = [
      { method: 'GET', url: '/api/admin/groups' },
      { method: 'POST', url: '/api/admin/groups', payload: { name: 'X' } },
      { method: 'PUT', url: `/api/admin/groups/${groupId}`, payload: { name: 'X' } },
      { method: 'DELETE', url: `/api/admin/groups/${groupId}` },
      { method: 'POST', url: `/api/admin/groups/${groupId}/members`, payload: { userId: bob } },
      { method: 'DELETE', url: `/api/admin/groups/${groupId}/members/${bob}` },
      { method: 'GET', url: `/api/admin/groups/${groupId}/members` },
    ];
    for (const call of calls) {
      const response = await app.inject({
        method: call.method,
        url: call.url,
        ...(call.payload === undefined ? {} : { payload: call.payload }),
        headers: { cookie },
      });
      expect(response.statusCode, `${call.method} ${call.url}`).toBe(403);
      expect(errorCode(response)).toBe('forbidden');
    }

    expect(await countRows(db, 'groups')).toBe(1);
    expect(await countRows(db, 'group_members')).toBe(0);

    const anonymous = await app.inject({ method: 'GET', url: '/api/admin/groups' });
    expect(anonymous.statusCode).toBe(401);

    await app.close();
  }, 60_000);

  it('validates group payloads and member ids with 400', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com', 'Ada');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');

    const badCreates = [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(201) }, {}];
    for (const payload of badCreates) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/admin/groups',
        payload,
        headers: { cookie },
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorCode(response)).toBe('validation_error');
    }

    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      payload: { name: ' Trimmed ' },
      headers: { cookie },
    });
    expect(created.statusCode).toBe(200);
    expect((created.json() as GroupJson).name).toBe('Trimmed');

    // A name of 200 characters is at the schema limit and passes.
    const atLimit = await app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      payload: { name: 'y'.repeat(200) },
      headers: { cookie },
    });
    expect(atLimit.statusCode).toBe(200);

    // An over-long member id is a validation error, not a 404 lookup.
    const longId = await app.inject({
      method: 'POST',
      url: `/api/admin/groups/${(created.json() as GroupJson).id}/members`,
      payload: { userId: 'z'.repeat(65) },
      headers: { cookie },
    });
    expect(longId.statusCode).toBe(400);
    expect(errorCode(longId)).toBe('validation_error');

    expect(await countRows(db, 'groups')).toBe(2);
    expect(await countRows(db, 'group_members')).toBe(0);

    await app.close();
  }, 60_000);
});
