import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { createApiToken } from '../../../../src/server/auth/tokens.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, TenantRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { countRows, testDb } from '../../../db/helpers.js';
import { testEnv } from '../helpers.js';

const PASSWORD = 'correct-' + 'horse-22';
const NEW_PASSWORD = 'brand-new-' + 'passphrase';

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
    .values({ id, key, name: `Tenant ${key}`, created_at: nowMs(), updated_at: nowMs() })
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

/** Selects a tenant for the session (needed once a user has several). */
async function selectTenant(app: TestApp, cookie: string, tenantKey: string): Promise<void> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/tenant',
    payload: { tenantKey },
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
}

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

describe('Own-account services over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('changes the password, keeps the current session and invalidates others', async () => {
    const { app, db } = await openTest();
    const alpha = await seedTenant(db, 'alpha');
    const beta = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com');
    await seedMembership(db, alpha, ada, 'user');
    await seedMembership(db, beta, ada, 'user');

    // Two live sessions, deliberately on different tenants: a password
    // change must invalidate the OTHER tenants' sessions too.
    const cookieA = await signIn(app, 'ada@example.com');
    await selectTenant(app, cookieA, 'alpha');
    const cookieB = await signIn(app, 'ada@example.com');
    await selectTenant(app, cookieB, 'beta');
    expect(await countRows(db, 'sessions')).toBe(2);

    // Wrong current password: 400 with its own code, nothing changes.
    const wrong = await app.inject({
      method: 'POST',
      url: '/api/account/password',
      payload: { current: 'not-the-password-123', next: NEW_PASSWORD },
      headers: { cookie: cookieA },
    });
    expect(wrong.statusCode).toBe(400);
    expect(errorCode(wrong)).toBe('password_mismatch');
    expect((wrong.json() as { error: { message: string } }).error.message).toBe(
      'The current password is not correct',
    );
    expect(await countRows(db, 'sessions')).toBe(2);

    // Next password below the minimum length: plain validation error.
    const short = await app.inject({
      method: 'POST',
      url: '/api/account/password',
      payload: { current: PASSWORD, next: 'a'.repeat(11) },
      headers: { cookie: cookieA },
    });
    expect(short.statusCode).toBe(400);
    expect(errorCode(short)).toBe('validation_error');

    const changed = await app.inject({
      method: 'POST',
      url: '/api/account/password',
      payload: { current: PASSWORD, next: NEW_PASSWORD },
      headers: { cookie: cookieA },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({});

    // The session that made the change survives; the other one is gone.
    const stillValid = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieA },
    });
    expect(stillValid.statusCode).toBe(200);
    const invalidated = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieB },
    });
    expect(invalidated.statusCode).toBe(401);
    expect(await countRows(db, 'sessions')).toBe(1);

    // The old password no longer signs in; the new one does.
    const old = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ada@example.com', password: PASSWORD },
    });
    expect(old.statusCode).toBe(401);
    const fresh = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ada@example.com', password: NEW_PASSWORD },
    });
    expect(fresh.statusCode).toBe(200);

    await app.close();
  }, 30_000);

  it('refuses password changes through an API token', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, ada, 'user');
    const cookie = await signIn(app, 'ada@example.com');
    // A tenant-bound token must not change the instance-wide password.
    const token = await createApiToken(db, { userId: ada, tenantId, name: 'ci', expiresAt: null });

    const attempt = await app.inject({
      method: 'POST',
      url: '/api/account/password',
      payload: { current: PASSWORD, next: NEW_PASSWORD },
      headers: { authorization: `Bearer ${token.token}` },
    });
    expect(attempt.statusCode).toBe(403);
    expect(errorCode(attempt)).toBe('session_required');

    // Password and sessions untouched.
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ada@example.com', password: PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);

    await app.close();
  }, 30_000);

  it('updates own name and locale and returns the fresh row', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, ada, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/account',
      payload: { name: 'Ada Lovelace', locale: 'en' },
      headers: { cookie },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({
      id: ada,
      email: 'ada@example.com',
      name: 'Ada Lovelace',
      locale: 'en',
    });

    // Name only: the locale from the previous update stays.
    const nameOnly = await app.inject({
      method: 'PUT',
      url: '/api/account',
      payload: { name: 'Ada L.' },
      headers: { cookie },
    });
    expect(nameOnly.statusCode).toBe(200);
    expect(nameOnly.json()).toEqual({
      id: ada,
      email: 'ada@example.com',
      name: 'Ada L.',
      locale: 'en',
    });
    const row = await db
      .selectFrom('users')
      .select(['name', 'locale'])
      .where('id', '=', ada)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ name: 'Ada L.', locale: 'en' });

    await app.close();
  }, 30_000);

  it('rejects unsupported locales, empty names and anonymous callers', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, ada, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    // 'de' is not a loaded language (only the core language exists today).
    const badLocale = await app.inject({
      method: 'PUT',
      url: '/api/account',
      payload: { locale: 'de' },
      headers: { cookie },
    });
    expect(badLocale.statusCode).toBe(400);
    expect(errorCode(badLocale)).toBe('validation_error');

    const emptyName = await app.inject({
      method: 'PUT',
      url: '/api/account',
      payload: { name: '' },
      headers: { cookie },
    });
    expect(emptyName.statusCode).toBe(400);

    const anonymous = await app.inject({ method: 'PUT', url: '/api/account', payload: {} });
    expect(anonymous.statusCode).toBe(401);
    const anonymousPassword = await app.inject({
      method: 'POST',
      url: '/api/account/password',
      payload: { current: PASSWORD, next: NEW_PASSWORD },
    });
    expect(anonymousPassword.statusCode).toBe(401);

    // The rejected writes changed nothing.
    const row = await db
      .selectFrom('users')
      .select(['name', 'locale'])
      .where('id', '=', ada)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ name: 'Test User', locale: 'en' });

    await app.close();
  }, 30_000);
});
