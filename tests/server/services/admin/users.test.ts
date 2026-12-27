import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword, verifyPassword } from '../../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, TenantRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { countRows, testDb } from '../../../db/helpers.js';
import { testEnv } from '../helpers.js';

const PASSWORD = 'correct-' + 'horse-22';
const INVITE_PASSWORD = 'invited-' + 'passphrase';

/** Opens a migrated database plus an app over it; every test gets its own pair. */
async function openTest() {
  const handle: DatabaseHandle = await testDb();
  const app = buildApp(loadConfig(testEnv()), { db: handle, migrate: false });
  return { handle, db: handle.db, app };
}

type TestApp = Awaited<ReturnType<typeof openTest>>['app'];

async function seedTenant(
  db: Kysely<Database>,
  key: string,
  status: 'active' | 'disabled' = 'active',
): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({ id, key, name: `Tenant ${key}`, status, created_at: nowMs(), updated_at: nowMs() })
    .execute();
  return id;
}

async function seedUser(db: Kysely<Database>, email: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name: 'Test User',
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

/** Signs in and hands back the ready-to-use Cookie request header. */
async function signIn(app: TestApp, email: string, password = PASSWORD): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password },
  });
  const raw = (response.headers as Record<string, string | string[] | undefined>)['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) {
    throw new Error('expected a set-cookie header');
  }
  return first.split(';')[0]!;
}

interface MemberJson {
  id: string;
  email: string;
  name: string;
  role: string;
  locale: string;
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

describe('Admin user services over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('invites a new member with a lower-cased email and lists the tenant members', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const adminId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, adminId, 'admin');
    const cookie = await signIn(app, 'ada@example.com');

    const invited = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      payload: {
        email: 'New.User@Example.COM',
        name: 'New User',
        role: 'user',
        initialPassword: INVITE_PASSWORD,
      },
      headers: { cookie },
    });
    expect(invited.statusCode).toBe(200);
    const member = invited.json() as MemberJson;
    expect(member).toEqual({
      id: member.id,
      email: 'new.user@example.com',
      name: 'New User',
      role: 'user',
      locale: 'en',
    });

    // The stored credential is an argon2 hash of initialPassword, and the
    // invitee can actually sign in with it.
    const userRow = await db
      .selectFrom('users')
      .select('password_hash')
      .where('email', '=', 'new.user@example.com')
      .executeTakeFirstOrThrow();
    expect(userRow.password_hash).not.toBe(INVITE_PASSWORD);
    expect(await verifyPassword(userRow.password_hash, INVITE_PASSWORD)).toBe(true);
    const asInvitee = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'new.user@example.com', password: INVITE_PASSWORD },
    });
    expect(asInvitee.statusCode).toBe(200);

    const list = await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie } });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { users: MemberJson[] };
    expect(body.users.map((m) => m.email)).toEqual(['ada@example.com', 'new.user@example.com']);
    expect(body.users.map((m) => m.role)).toEqual(['admin', 'user']);
    expect(Object.keys(body.users[0]!).sort()).toEqual(['email', 'id', 'locale', 'name', 'role']);
    expect(body.users.find((m) => m.id === adminId)!.role).toBe('admin');

    await app.close();
  }, 30_000);

  it('adds an existing email as member, ignores initialPassword and refuses duplicates', async () => {
    const { app, db } = await openTest();
    const alpha = await seedTenant(db, 'alpha');
    const beta = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com');
    const bob = await seedUser(db, 'bob@example.com');
    await seedMembership(db, alpha, ada, 'admin');
    await seedMembership(db, beta, bob, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const invited = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      payload: {
        email: 'bob@example.com',
        name: 'Bob Should Stay Unchanged',
        role: 'user',
        initialPassword: INVITE_PASSWORD,
      },
      headers: { cookie },
    });
    expect(invited.statusCode).toBe(200);
    const member = invited.json() as MemberJson;
    expect(member.id).toBe(bob);
    // The existing account keeps its own name and password; only the
    // membership is added (initialPassword ignored).
    expect(member.email).toBe('bob@example.com');
    expect(member.name).toBe('Test User');
    expect(member.role).toBe('user');
    const memberships = await scoped(db, alpha)
      .selectFrom('tenant_members')
      .select('user_id')
      .where('user_id', '=', bob)
      .execute();
    expect(memberships).toHaveLength(1);

    // Password untouched: the seed password still works, the invite one does not.
    const oldPassword = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'bob@example.com', password: PASSWORD },
    });
    expect(oldPassword.statusCode).toBe(200);
    const invitePassword = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'bob@example.com', password: INVITE_PASSWORD },
    });
    expect(invitePassword.statusCode).toBe(401);

    // Inviting the same email into the same tenant a second time conflicts.
    const again = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      payload: {
        email: 'bob@example.com',
        name: 'Bob',
        role: 'user',
        initialPassword: INVITE_PASSWORD,
      },
      headers: { cookie },
    });
    expect(again.statusCode).toBe(409);
    expect(errorCode(again)).toBe('already_member');
    expect(await countRows(db, 'tenant_members')).toBe(3); // alpha: ada+bob, beta: bob
    expect(beta).not.toBe(alpha);

    await app.close();
  }, 30_000);

  it('refuses all admin services for a normal user', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const adminId = await seedUser(db, 'ada@example.com');
    const bob = await seedUser(db, 'bob@example.com');
    await seedMembership(db, tenantId, adminId, 'admin');
    await seedMembership(db, tenantId, bob, 'user');
    const cookie = await signIn(app, 'bob@example.com');

    const list = await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie } });
    expect(list.statusCode).toBe(403);
    expect(errorCode(list)).toBe('forbidden');

    const invite = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      payload: {
        email: 'carol@example.com',
        name: 'Carol',
        role: 'admin',
        initialPassword: INVITE_PASSWORD,
      },
      headers: { cookie },
    });
    expect(invite.statusCode).toBe(403);

    const setRole = await app.inject({
      method: 'PUT',
      url: `/api/admin/users/${adminId}/role`,
      payload: { role: 'user' },
      headers: { cookie },
    });
    expect(setRole.statusCode).toBe(403);

    const remove = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${adminId}`,
      headers: { cookie },
    });
    expect(remove.statusCode).toBe(403);

    // Nothing moved.
    expect(await countRows(db, 'tenant_members')).toBe(2);
    expect(await countRows(db, 'users')).toBe(2);

    // Anonymous callers get 401, not 403.
    const anonymous = await app.inject({ method: 'GET', url: '/api/admin/users' });
    expect(anonymous.statusCode).toBe(401);

    await app.close();
  }, 30_000);

  it('promotes and demotes members through setRole', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com');
    const bob = await seedUser(db, 'bob@example.com');
    await seedMembership(db, tenantId, ada, 'admin');
    await seedMembership(db, tenantId, bob, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const promoted = await app.inject({
      method: 'PUT',
      url: `/api/admin/users/${bob}/role`,
      payload: { role: 'admin' },
      headers: { cookie },
    });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json()).toEqual({
      id: bob,
      email: 'bob@example.com',
      name: 'Test User',
      role: 'admin',
      // Card E2: bob was seeded without a personal locale — NULL now projects as null.
      locale: null,
    });

    const list = await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie } });
    const users = (list.json() as { users: MemberJson[] }).users;
    expect(users.find((m) => m.id === bob)!.role).toBe('admin');

    const demoted = await app.inject({
      method: 'PUT',
      url: `/api/admin/users/${bob}/role`,
      payload: { role: 'user' },
      headers: { cookie },
    });
    expect(demoted.statusCode).toBe(200);
    expect((demoted.json() as MemberJson).role).toBe('user');

    await app.close();
  }, 30_000);

  it('protects the last admin from removal and demotion with 409', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');

    const demote = await app.inject({
      method: 'PUT',
      url: `/api/admin/users/${ada}/role`,
      payload: { role: 'user' },
      headers: { cookie },
    });
    expect(demote.statusCode).toBe(409);
    expect(errorCode(demote)).toBe('last_admin');

    const removeSelf = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${ada}`,
      headers: { cookie },
    });
    expect(removeSelf.statusCode).toBe(409);
    expect(errorCode(removeSelf)).toBe('last_admin');
    expect(await countRows(db, 'tenant_members')).toBe(1);

    // With a second admin in place, removing the first one succeeds — and
    // removes the membership only, the user row stays.
    const second = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      payload: {
        email: 'carol@example.com',
        name: 'Carol',
        role: 'admin',
        initialPassword: INVITE_PASSWORD,
      },
      headers: { cookie },
    });
    expect(second.statusCode).toBe(200);

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${ada}`,
      headers: { cookie },
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({});
    expect(await countRows(db, 'tenant_members')).toBe(1);
    expect(await countRows(db, 'users')).toBe(2);

    // Ada is no longer a member: without a tenant the admin services are 403.
    const afterRemoval = await app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: { cookie },
    });
    expect(afterRemoval.statusCode).toBe(403);

    await app.close();
  }, 30_000);

  it('answers 404 for users of another tenant and unknown ids', async () => {
    const { app, db } = await openTest();
    const alpha = await seedTenant(db, 'alpha');
    const beta = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com');
    const bob = await seedUser(db, 'bob@example.com');
    await seedMembership(db, alpha, ada, 'admin');
    await seedMembership(db, beta, bob, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const setRole = await app.inject({
      method: 'PUT',
      url: `/api/admin/users/${bob}/role`,
      payload: { role: 'admin' },
      headers: { cookie },
    });
    expect(setRole.statusCode).toBe(404);
    expect(errorCode(setRole)).toBe('not_found');

    const remove = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${bob}`,
      headers: { cookie },
    });
    expect(remove.statusCode).toBe(404);

    const unknown = await app.inject({
      method: 'DELETE',
      url: '/api/admin/users/user-does-not-exist',
      headers: { cookie },
    });
    expect(unknown.statusCode).toBe(404);

    // Nothing of beta moved, and bob never appears in the listing.
    expect(await countRows(db, 'tenant_members')).toBe(2);
    const list = await app.inject({ method: 'GET', url: '/api/admin/users', headers: { cookie } });
    const users = (list.json() as { users: MemberJson[] }).users;
    expect(users.map((m) => m.email)).toEqual(['ada@example.com']);

    await app.close();
  }, 30_000);

  it('rejects invalid invite payloads with 400', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, ada, 'admin');
    const cookie = await signIn(app, 'ada@example.com');

    const badPayloads = [
      { email: 'x@example.com', name: 'X', role: 'user', initialPassword: 'a'.repeat(11) },
      { email: 'x@example.com', name: 'X', role: 'editor', initialPassword: INVITE_PASSWORD },
      { email: 'not-an-email', name: 'X', role: 'user', initialPassword: INVITE_PASSWORD },
      { email: 'x@example.com', role: 'user', initialPassword: INVITE_PASSWORD },
      { email: 'x@example.com', name: '', role: 'user', initialPassword: INVITE_PASSWORD },
    ];
    for (const payload of badPayloads) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/admin/users',
        payload,
        headers: { cookie },
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorCode(response)).toBe('validation_error');
    }
    expect(await countRows(db, 'users')).toBe(1);

    await app.close();
  }, 30_000);
});
