import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, TenantRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { testDb } from '../../../db/helpers.js';
import { testEnv } from '../helpers.js';

const PASSWORD = 'correct-' + 'horse-22';
const NEW_PASSWORD = 'invited-' + 'passphrase-99';

interface ErrorJson {
  error: { code: string; message: string };
}

interface CreateJson {
  id: string;
  email: string;
  role: string;
  url: string;
  expiresAt: string;
}

interface ListJson {
  invitations: Array<{
    id: string;
    email: string;
    role: string;
    createdAt: string;
    expiresAt: string;
  }>;
}

interface AcceptJson {
  user: { id: string; email: string; name: string; isInstanceAdmin: boolean };
  tenant: { key: string; name: string; role: string } | null;
  tenants: Array<{ key: string; name: string; role: string }>;
}

type TestApp = ReturnType<typeof buildApp>;

/** Opens a migrated database plus an app over it with a private DATA_DIR. */
async function openTest() {
  const handle: DatabaseHandle = await testDb();
  const dataDir = await mkdtemp(join(tmpdir(), 'moniki-invitations-'));
  const app = buildApp(loadConfig({ ...testEnv(), DATA_DIR: dataDir }), {
    db: handle,
    migrate: false,
  });
  return { handle, db: handle.db, app, dataDir };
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

async function seedUser(db: Kysely<Database>, email: string, password = PASSWORD): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name: email,
      password_hash: await hashPassword(password),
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

function cookieOf(response: { headers: unknown }): string {
  const raw = (response.headers as Record<string, string | string[] | undefined>)['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) {
    throw new Error('expected a set-cookie header');
  }
  return first.split(';')[0]!;
}

async function signIn(app: TestApp, email: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
  });
  return cookieOf(response);
}

/** The world: admin and member in `alpha`, outsider admin in `beta`,
 * and one account that belongs to no tenant at all. */
async function seedWorld(db: Kysely<Database>) {
  const alpha = await seedTenant(db, 'alpha');
  const beta = await seedTenant(db, 'beta');
  const admin = await seedUser(db, 'admin@alpha.example');
  const member = await seedUser(db, 'member@alpha.example');
  const outsider = await seedUser(db, 'admin@beta.example');
  await seedMembership(db, alpha, admin, 'admin');
  await seedMembership(db, alpha, member, 'user');
  await seedMembership(db, beta, outsider, 'admin');
  return { alpha, beta, admin, member, outsider };
}

/** Creates an invitation as the alpha admin and returns the raw token. */
async function createInvitation(
  app: TestApp,
  cookie: string,
  email: string,
  role: 'admin' | 'user',
): Promise<CreateJson> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/admin/invitations',
    cookies: [{ name: 'moniki_session', value: cookie.split('=')[1]! }],
    payload: { email, role },
  });
  expect(response.statusCode).toBe(200);
  return response.json() as CreateJson;
}

describe('invitations.create', () => {
  it('returns the accept link once and stores only the token hash', async () => {
    const { handle, db, app } = await openTest();
    const world = await seedWorld(db);
    const cookie = await signIn(app, 'admin@alpha.example');

    const body = await createInvitation(app, cookie, 'New.Person@Example.COM', 'user');
    const token = body.url.replace('https://wiki.example.com/invite/', '');
    expect(body.url).toBe(`https://wiki.example.com/invite/${token}`);
    // 32 random bytes as base64url.
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Date(body.expiresAt).getTime() - nowMs()).toBeLessThanOrEqual(
      7 * 24 * 60 * 60 * 1000,
    );
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(nowMs() + 6 * 24 * 60 * 60 * 1000);

    const rows = await db.selectFrom('invitations').selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tenant_id).toBe(world.alpha);
    expect(rows[0]!.email).toBe('new.person@example.com');
    expect(rows[0]!.role).toBe('user');
    expect(rows[0]!.invited_by).toBe(world.admin);
    expect(rows[0]!.accepted_at).toBeNull();
    // Only the SHA-256 hex digest is stored; the raw token appears nowhere.
    expect(rows[0]!.token_hash).toBe(createHash('sha256').update(token, 'utf8').digest('hex'));
    expect(JSON.stringify(rows)).not.toContain(token);

    await handle.destroy();
    await app.close();
  });

  it('rejects a plain member with 403 and an anonymous caller with 401', async () => {
    const { handle, db, app } = await openTest();
    await seedWorld(db);
    const memberCookie = await signIn(app, 'member@alpha.example');

    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/admin/invitations',
      cookies: [{ name: 'moniki_session', value: memberCookie.split('=')[1]! }],
      payload: { email: 'someone@example.com', role: 'user' },
    });
    expect(forbidden.statusCode).toBe(403);
    expect((forbidden.json() as ErrorJson).error.code).toBe('forbidden');

    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/admin/invitations',
      payload: { email: 'someone@example.com', role: 'user' },
    });
    expect(anonymous.statusCode).toBe(401);
    expect((anonymous.json() as ErrorJson).error.code).toBe('unauthorized');

    const count = await db.selectFrom('invitations').select('id').execute();
    expect(count).toHaveLength(0);

    await handle.destroy();
    await app.close();
  });
});

describe('invitations.accept', () => {
  it('creates the account, the membership and a logged-in session', async () => {
    const { handle, db, app } = await openTest();
    const world = await seedWorld(db);
    const adminCookie = await signIn(app, 'admin@alpha.example');
    const created = await createInvitation(app, adminCookie, 'new.person@example.com', 'user');
    const token = created.url.split('/').pop()!;

    // Anonymous — the route is public.
    const response = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      payload: { token, name: 'New Person', password: NEW_PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as AcceptJson;
    expect(body.user).toEqual({
      id: expect.any(String),
      email: 'new.person@example.com',
      name: 'New Person',
      isInstanceAdmin: false,
    });
    expect(body.tenant).toEqual({ key: 'alpha', name: 'Tenant alpha', role: 'user' });
    expect(body.tenants).toHaveLength(1);

    const user = await db
      .selectFrom('users')
      .select(['id', 'email', 'name', 'password_hash'])
      .where('email', '=', 'new.person@example.com')
      .executeTakeFirstOrThrow();
    expect(user.name).toBe('New Person');
    expect(user.password_hash).not.toBe(NEW_PASSWORD);
    const membership = await scoped(db, world.alpha)
      .selectFrom('tenant_members')
      .select('role')
      .where('user_id', '=', user.id)
      .executeTakeFirstOrThrow();
    expect(membership.role).toBe('user');

    // The response carried a session cookie: the invitee is signed in.
    const sessionCookie = cookieOf(response);
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: [{ name: 'moniki_session', value: sessionCookie.split('=')[1]! }],
    });
    expect(me.statusCode).toBe(200);
    expect((me.json() as AcceptJson).user.email).toBe('new.person@example.com');

    // The invitation is marked accepted.
    const row = await db.selectFrom('invitations').select('accepted_at').executeTakeFirstOrThrow();
    expect(Number(row.accepted_at)).toBeGreaterThan(0);

    await handle.destroy();
    await app.close();
  });

  it('rejects a reused token with the same answer as an unknown one', async () => {
    const { handle, db, app } = await openTest();
    await seedWorld(db);
    const adminCookie = await signIn(app, 'admin@alpha.example');
    const created = await createInvitation(app, adminCookie, 'once@example.com', 'user');
    const token = created.url.split('/').pop()!;

    const first = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      payload: { token, name: 'Once', password: NEW_PASSWORD },
    });
    expect(first.statusCode).toBe(200);

    for (const probe of [token, 'no-such-token-value-at-all-no-such-token-value-at-all-no']) {
      const second = await app.inject({
        method: 'POST',
        url: '/api/invitations/accept',
        payload: { token: probe, name: 'Again', password: NEW_PASSWORD },
      });
      expect(second.statusCode).toBe(400);
      expect((second.json() as ErrorJson).error.code).toBe('invalid_invitation');
    }
    // The second attempt created nothing.
    const users = await db
      .selectFrom('users')
      .select('id')
      .where('email', '=', 'again@example.com')
      .execute();
    expect(users).toHaveLength(0);

    await handle.destroy();
    await app.close();
  });

  it('rejects an expired invitation', async () => {
    const { handle, db, app } = await openTest();
    const world = await seedWorld(db);
    const adminCookie = await signIn(app, 'admin@alpha.example');
    const created = await createInvitation(app, adminCookie, 'late@example.com', 'user');
    const token = created.url.split('/').pop()!;

    await scoped(db, world.alpha)
      .updateTable('invitations')
      .set({ expires_at: nowMs() - 1000 })
      .execute();

    const response = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      payload: { token, name: 'Late', password: NEW_PASSWORD },
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as ErrorJson).error.code).toBe('invalid_invitation');
    const users = await db
      .selectFrom('users')
      .select('id')
      .where('email', '=', 'late@example.com')
      .execute();
    expect(users).toHaveLength(0);

    await handle.destroy();
    await app.close();
  });

  it('adds an existing account as member without touching its password', async () => {
    const { handle, db, app } = await openTest();
    const world = await seedWorld(db);
    const adminCookie = await signIn(app, 'admin@alpha.example');
    const created = await createInvitation(app, adminCookie, 'outsider@example.com', 'admin');
    const token = created.url.split('/').pop()!;
    const existing = await seedUser(db, 'outsider@example.com');
    const before = await db
      .selectFrom('users')
      .select(['password_hash', 'name'])
      .where('id', '=', existing)
      .executeTakeFirstOrThrow();

    const response = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      payload: { token, name: 'Ignored Name', password: 'a-brand-new-secret-1' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as AcceptJson;
    expect(body.user.id).toBe(existing);
    expect(body.user.name).toBe('outsider@example.com'); // kept, not overwritten
    expect(body.tenant).toEqual({ key: 'alpha', name: 'Tenant alpha', role: 'admin' });

    const after = await db
      .selectFrom('users')
      .select(['password_hash', 'name'])
      .where('id', '=', existing)
      .executeTakeFirstOrThrow();
    expect(after).toEqual(before);
    const count = await db
      .selectFrom('users')
      .select('id')
      .where('email', '=', 'outsider@example.com')
      .execute();
    expect(count).toHaveLength(1);
    const membership = await scoped(db, world.alpha)
      .selectFrom('tenant_members')
      .select('role')
      .where('user_id', '=', existing)
      .executeTakeFirstOrThrow();
    expect(membership.role).toBe('admin');

    await handle.destroy();
    await app.close();
  });

  it('rejects an already-member email and a too short password', async () => {
    const { handle, db, app } = await openTest();
    await seedWorld(db);
    const adminCookie = await signIn(app, 'admin@alpha.example');

    const memberInvitation = await createInvitation(
      app,
      adminCookie,
      'member@alpha.example',
      'user',
    );
    const response = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      payload: {
        token: memberInvitation.url.split('/').pop()!,
        name: 'Member',
        password: NEW_PASSWORD,
      },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as ErrorJson).error.code).toBe('already_member');

    const short = await createInvitation(app, adminCookie, 'short@example.com', 'user');
    const shortResponse = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      payload: { token: short.url.split('/').pop()!, name: 'Short', password: 'short123' },
    });
    expect(shortResponse.statusCode).toBe(400);
    expect((shortResponse.json() as { error: { code: string } }).error.code).toBe(
      'validation_error',
    );

    // The short attempt consumed nothing: the token stays usable.
    const retry = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      payload: { token: short.url.split('/').pop()!, name: 'Short', password: NEW_PASSWORD },
    });
    expect(retry.statusCode).toBe(200);

    await handle.destroy();
    await app.close();
  });
});

describe('invitations.list and invitations.revoke', () => {
  it('lists open invitations without any token and hides accepted ones', async () => {
    const { handle, db, app } = await openTest();
    await seedWorld(db);
    const adminCookie = await signIn(app, 'admin@alpha.example');
    const open = await createInvitation(app, adminCookie, 'open@example.com', 'user');
    const used = await createInvitation(app, adminCookie, 'used@example.com', 'user');
    await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      payload: { token: used.url.split('/').pop()!, name: 'Used', password: NEW_PASSWORD },
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/invitations',
      cookies: [{ name: 'moniki_session', value: adminCookie.split('=')[1]! }],
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as ListJson;
    expect(body.invitations).toHaveLength(1);
    expect(body.invitations[0]).toEqual({
      id: open.id,
      email: 'open@example.com',
      role: 'user',
      createdAt: expect.any(String),
      expiresAt: expect.any(String),
    });
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(open.url.split('/').pop()!);
    expect(raw).not.toContain('token');

    // Revoke stops the link and empties the list.
    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/admin/invitations/${open.id}`,
      cookies: [{ name: 'moniki_session', value: adminCookie.split('=')[1]! }],
    });
    expect(revoked.statusCode).toBe(200);
    const after = await app.inject({
      method: 'POST',
      url: '/api/invitations/accept',
      payload: { token: open.url.split('/').pop()!, name: 'Gone', password: NEW_PASSWORD },
    });
    expect(after.statusCode).toBe(400);
    expect((after.json() as ErrorJson).error.code).toBe('invalid_invitation');

    // A foreign tenant cannot revoke alpha's invitations either.
    const outsiderCookie = await signIn(app, 'admin@beta.example');
    const foreign = await app.inject({
      method: 'DELETE',
      url: `/api/admin/invitations/${used.id}`,
      cookies: [{ name: 'moniki_session', value: outsiderCookie.split('=')[1]! }],
    });
    expect(foreign.statusCode).toBe(404);

    await handle.destroy();
    await app.close();
  });
});
