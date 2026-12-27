import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../src/server/app.js';
import { resetLoginRateLimiter } from '../../../src/server/auth/services.js';
import { hashPassword } from '../../../src/server/auth/password.js';
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  hashSessionId,
  newSessionId,
} from '../../../src/server/auth/sessions.js';
import { loadConfig } from '../../../src/server/config.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import type { Database, TenantRole } from '../../../src/server/db/schema.js';
import type { DatabaseHandle } from '../../../src/server/db/index.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { countRows, testDb } from '../../db/helpers.js';
import { testEnv } from '../services/helpers.js';

const PASSWORD = 'hunter2-hunter2';

/** Opens a migrated database plus an app over it; every test gets its own pair. */
async function openTest(extraEnv: Record<string, string> = {}) {
  const handle: DatabaseHandle = await testDb();
  const app = buildApp(loadConfig({ ...testEnv(), ...extraEnv }), { db: handle, migrate: false });
  return { handle, db: handle.db, app };
}

async function seedTenant(
  db: Kysely<Database>,
  key: string,
  name = `Tenant ${key}`,
  status: 'active' | 'disabled' = 'active',
): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({ id, key, name, status, created_at: nowMs(), updated_at: nowMs() })
    .execute();
  return id;
}

async function seedUser(db: Kysely<Database>, email: string, password: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name: 'Test User',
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

async function seedSession(
  db: Kysely<Database>,
  input: {
    cookieId: string;
    userId: string;
    tenantId: string;
    expiresAt: number;
    selected: boolean;
  },
): Promise<void> {
  await scoped(db, input.tenantId)
    .insertInto('sessions', {
      id: hashSessionId(input.cookieId),
      user_id: input.userId,
      expires_at: input.expiresAt,
      data: JSON.stringify({ selected: input.selected }),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

function firstSetCookie(response: { headers: unknown }): string {
  const headers = response.headers as Record<string, string | string[] | undefined>;
  const raw = headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) {
    throw new Error('expected a set-cookie header');
  }
  return first;
}

function sessionCookieHeader(response: { headers: unknown }): string {
  return firstSetCookie(response).split(';')[0]!;
}

/** Signs in and hands back the ready-to-use Cookie request header. */
async function signIn(
  app: ReturnType<typeof buildApp>,
  email: string,
  password = PASSWORD,
): Promise<{
  cookieHeader: string;
  response: Awaited<ReturnType<ReturnType<typeof buildApp>['inject']>>;
}> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password },
  });
  return { cookieHeader: sessionCookieHeader(response), response };
}

describe('auth HTTP flow', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('logs in, auto-selects the only tenant and sets the session cookie', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default', 'Default');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, tenantId, userId, 'admin');

    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'Ada@Example.com ', password: PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      user: { id: userId, email: 'ada@example.com', name: 'Test User', isInstanceAdmin: false },
      tenant: { key: 'default', name: 'Default', role: 'admin' },
      tenants: [{ key: 'default', name: 'Default', role: 'admin' }],
    });

    const setCookie = firstSetCookie(response);
    expect(setCookie.startsWith(`${SESSION_COOKIE_NAME}=`)).toBe(true);
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain(`Max-Age=${SESSION_TTL_SECONDS}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    // testEnv BASE_URL is https -> Secure.
    expect(setCookie).toContain('Secure');

    await app.close();
  }, 30_000);

  it('omits the Secure flag when BASE_URL is not https', async () => {
    const { app, db } = await openTest({ BASE_URL: 'http://wiki.example.com' });
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, tenantId, userId, 'user');

    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ada@example.com', password: PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    const setCookie = firstSetCookie(response);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).not.toContain('Secure');

    await app.close();
  }, 30_000);

  it('answers wrong password and unknown email identically', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, tenantId, userId, 'user');

    const wrongPassword = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ada@example.com', password: 'nope-nope-nope' },
    });
    const unknownEmail = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ghost@example.com', password: 'nope-nope-nope' },
    });

    expect(wrongPassword.statusCode).toBe(401);
    expect(unknownEmail.statusCode).toBe(401);
    expect(unknownEmail.body).toBe(wrongPassword.body);
    expect(wrongPassword.json()).toEqual({
      error: { code: 'invalid_credentials', message: 'Invalid email or password' },
    });
    expect(wrongPassword.headers['set-cookie']).toBeUndefined();

    await app.close();
  }, 30_000);

  it('me returns user, current tenant and choices — and 401 without a cookie', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default', 'Default');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, tenantId, userId, 'admin');

    const { cookieHeader } = await signIn(app, 'ada@example.com');
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieHeader },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({
      user: {
        id: userId,
        email: 'ada@example.com',
        name: 'Test User',
        isInstanceAdmin: false,
        // Card E2: no personal choice is NULL, not a stored 'en'.
        locale: null,
      },
      tenant: { key: 'default', name: 'Default', role: 'admin' },
      tenants: [{ key: 'default', name: 'Default', role: 'admin' }],
      // Card E1: admins can store an instance-wide UI language default.
      instanceUiLanguage: null,
    });

    const anonymous = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toEqual({
      error: { code: 'unauthorized', message: 'Authentication required' },
    });

    await app.close();
  }, 30_000);

  it('waits for a tenant choice when the user has two tenants', async () => {
    const { app, db } = await openTest();
    const alphaId = await seedTenant(db, 'alpha', 'Alpha');
    const betaId = await seedTenant(db, 'beta', 'Beta');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, alphaId, userId, 'admin');
    await seedMembership(db, betaId, userId, 'user');

    const { cookieHeader, response } = await signIn(app, 'ada@example.com');
    expect(response.statusCode).toBe(200);
    const body = response.json() as { tenant: unknown; tenants: unknown };
    expect(body.tenant).toBeNull();
    expect(body.tenants).toEqual([
      { key: 'alpha', name: 'Alpha', role: 'admin' },
      { key: 'beta', name: 'Beta', role: 'user' },
    ]);

    // Unselected session: me works but reports no current tenant.
    const beforeSelect = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieHeader },
    });
    expect(beforeSelect.statusCode).toBe(200);
    expect((beforeSelect.json() as { tenant: unknown }).tenant).toBeNull();

    const select = await app.inject({
      method: 'POST',
      url: '/api/auth/tenant',
      payload: { tenantKey: 'beta' },
      headers: { cookie: cookieHeader },
    });
    expect(select.statusCode).toBe(200);
    expect(select.json()).toEqual({ key: 'beta', name: 'Beta', role: 'user' });

    const afterSelect = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieHeader },
    });
    expect((afterSelect.json() as { tenant: { key: string } }).tenant.key).toBe('beta');

    // Switching back works as well.
    const back = await app.inject({
      method: 'POST',
      url: '/api/auth/tenant',
      payload: { tenantKey: 'alpha' },
      headers: { cookie: cookieHeader },
    });
    expect(back.statusCode).toBe(200);
    expect((back.json() as { role: string }).role).toBe('admin');

    await app.close();
  }, 30_000);

  it('refuses a tenant the user is not a member of with 403', async () => {
    const { app, db } = await openTest();
    const alphaId = await seedTenant(db, 'alpha');
    await seedTenant(db, 'gamma');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, alphaId, userId, 'user');

    const { cookieHeader } = await signIn(app, 'ada@example.com');
    const refused = await app.inject({
      method: 'POST',
      url: '/api/auth/tenant',
      payload: { tenantKey: 'gamma' },
      headers: { cookie: cookieHeader },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ error: { code: 'forbidden', message: 'Not allowed' } });

    // The session stayed on alpha.
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieHeader },
    });
    expect((me.json() as { tenant: { key: string } }).tenant.key).toBe('alpha');

    await app.close();
  }, 30_000);

  it('treats a disabled tenant as no tenant and never lets one be selected', async () => {
    const { app, db } = await openTest();
    const alphaId = await seedTenant(db, 'alpha', 'Alpha');
    const omegaId = await seedTenant(db, 'omega', 'Omega', 'disabled');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, alphaId, userId, 'user');
    await seedMembership(db, omegaId, userId, 'user');

    const { cookieHeader } = await signIn(app, 'ada@example.com');
    // The disabled tenant is not offered and cannot be selected.
    const refused = await app.inject({
      method: 'POST',
      url: '/api/auth/tenant',
      payload: { tenantKey: 'omega' },
      headers: { cookie: cookieHeader },
    });
    expect(refused.statusCode).toBe(403);

    // A session anchored on the disabled tenant runs without a tenant.
    const strandedCookie = newSessionId();
    await seedSession(db, {
      cookieId: strandedCookie,
      userId,
      tenantId: omegaId,
      expiresAt: nowMs() + 60_000,
      selected: true,
    });
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${strandedCookie}` },
    });
    expect(me.statusCode).toBe(200);
    const body = me.json() as { user: { email: string }; tenant: unknown; tenants: unknown };
    expect(body.user.email).toBe('ada@example.com');
    expect(body.tenant).toBeNull();
    // The stranded session shows no current tenant, but the still-active
    // membership stays selectable.
    expect(body.tenants).toEqual([{ key: 'alpha', name: 'Alpha', role: 'user' }]);

    await app.close();
  }, 30_000);

  it('rejects login for a user without any active tenant', async () => {
    const { app, db } = await openTest();
    const omegaId = await seedTenant(db, 'omega', 'Omega', 'disabled');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, omegaId, userId, 'user');

    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ada@example.com', password: PASSWORD },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: { code: 'invalid_credentials', message: 'Invalid email or password' },
    });

    await app.close();
  }, 30_000);

  it('logout invalidates the session and clears the cookie', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, tenantId, userId, 'user');

    const { cookieHeader } = await signIn(app, 'ada@example.com');
    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: cookieHeader },
    });
    expect(logout.statusCode).toBe(200);
    expect(logout.json()).toEqual({});
    const clearCookie = firstSetCookie(logout);
    expect(clearCookie).toContain(`${SESSION_COOKIE_NAME}=;`);
    expect(clearCookie).toContain('Max-Age=0');

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieHeader },
    });
    expect(me.statusCode).toBe(401);
    expect(await countRows(db, 'sessions')).toBe(0);

    // Logging out again without a session is not an error.
    const again = await app.inject({ method: 'POST', url: '/api/auth/logout' });
    expect(again.statusCode).toBe(200);

    await app.close();
  }, 30_000);

  it('rejects an expired session with 401 and deletes the row', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, tenantId, userId, 'user');

    const cookieId = newSessionId();
    await seedSession(db, {
      cookieId,
      userId,
      tenantId,
      expiresAt: nowMs() - 1000,
      selected: true,
    });

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookieId}` },
    });
    expect(me.statusCode).toBe(401);
    expect(await countRows(db, 'sessions')).toBe(0);

    await app.close();
  }, 30_000);

  it('blocks an IP with 429 after 10 failed attempts within 15 minutes', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com', PASSWORD);
    await seedMembership(db, tenantId, userId, 'user');

    // Failures of both kinds add up: 5 wrong passwords, 5 unknown emails.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'ada@example.com', password: 'nope-nope-nope' },
      });
      expect(wrong.statusCode).toBe(401);
      const unknown = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: `ghost-${attempt}@example.com`, password: 'nope-nope-nope' },
      });
      expect(unknown.statusCode).toBe(401);
    }

    // The 11th attempt is refused even with the correct password.
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ada@example.com', password: PASSWORD },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({
      error: { code: 'too_many_requests', message: 'Too many failed attempts. Try again later.' },
    });

    await app.close();
  }, 60_000);
});
