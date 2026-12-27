import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import type { FastifyBaseLogger } from 'fastify';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { createApiToken } from '../../../../src/server/auth/tokens.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, TenantRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import {
  accountSignOutOthersService,
  accountUpdateService,
} from '../../../../src/server/services/account/account.js';
import type { ServiceContext } from '../../../../src/server/services/define.js';
import { countRows, testDb } from '../../../db/helpers.js';
import { makeContext, testEnv } from '../helpers.js';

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
    expect(row).toEqual({ name: 'Test User', locale: null });

    await app.close();
  }, 30_000);

  it('reads the own profile through account.get', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, ada, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const mine = await app.inject({ method: 'GET', url: '/api/account', headers: { cookie } });
    expect(mine.statusCode).toBe(200);
    // A fresh account has no personal language (card E2): NULL, not 'en'.
    expect(mine.json()).toEqual({
      id: ada,
      email: 'ada@example.com',
      name: 'Test User',
      locale: null,
      isInstanceAdmin: false,
    });

    const anonymous = await app.inject({ method: 'GET', url: '/api/account' });
    expect(anonymous.statusCode).toBe(401);

    await app.close();
  }, 30_000);

  it('lower-cases the own e-mail and refuses taken addresses', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com');
    await seedUser(db, 'bob@example.com');
    await seedMembership(db, tenantId, ada, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    // Another user's address — taken, instance-wide (docs/spec/03 identity).
    const taken = await app.inject({
      method: 'PUT',
      url: '/api/account',
      payload: { email: 'BOB@Example.COM' },
      headers: { cookie },
    });
    expect(taken.statusCode).toBe(409);
    expect(errorCode(taken)).toBe('email_taken');

    // Own address in another case: allowed and stored normalised.
    const self = await app.inject({
      method: 'PUT',
      url: '/api/account',
      payload: { email: 'ADA@example.com' },
      headers: { cookie },
    });
    expect(self.statusCode).toBe(200);
    expect(self.json()).toMatchObject({ email: 'ada@example.com' });

    // A fresh address works and signs in under its lower-case form.
    const moved = await app.inject({
      method: 'PUT',
      url: '/api/account',
      payload: { email: 'Ada.New@Example.com' },
      headers: { cookie },
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ email: 'ada.new@example.com' });
    const row = await db
      .selectFrom('users')
      .select('email')
      .where('id', '=', ada)
      .executeTakeFirstOrThrow();
    expect(row.email).toBe('ada.new@example.com');
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ada.new@example.com', password: PASSWORD },
    });
    expect(login.statusCode).toBe(200);

    await app.close();
  }, 30_000);

  it('clears a personal locale with null (card E2 reset)', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, ada, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const chosen = await app.inject({
      method: 'PUT',
      url: '/api/account',
      payload: { locale: 'en' },
      headers: { cookie },
    });
    expect(chosen.json()).toMatchObject({ locale: 'en' });

    const cleared = await app.inject({
      method: 'PUT',
      url: '/api/account',
      payload: { locale: null },
      headers: { cookie },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ locale: null });
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect((me.json() as { user: { locale: string | null } }).user.locale).toBeNull();

    await app.close();
  }, 30_000);

  it('lists own sessions across tenants and marks only the answering one', async () => {
    const { app, db } = await openTest();
    const alpha = await seedTenant(db, 'alpha');
    const beta = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com');
    const bob = await seedUser(db, 'bob@example.com');
    await seedMembership(db, alpha, ada, 'user');
    await seedMembership(db, beta, ada, 'user');
    await seedMembership(db, alpha, bob, 'user');
    const cookieA = await signIn(app, 'ada@example.com');
    await selectTenant(app, cookieA, 'alpha');
    const cookieB = await signIn(app, 'ada@example.com');
    await selectTenant(app, cookieB, 'beta');
    const cookieBob = await signIn(app, 'bob@example.com');

    const list = await app.inject({
      method: 'GET',
      url: '/api/account/sessions',
      headers: { cookie: cookieA },
    });
    expect(list.statusCode).toBe(200);
    const body = list.json() as {
      sessions: {
        tenant: string;
        current: boolean;
        createdAt: string;
        lastActivityAt: string;
        expiresAt: string;
      }[];
    };
    expect(body.sessions).toHaveLength(2);
    expect(body.sessions.filter((s) => s.current)).toHaveLength(1);
    expect(body.sessions.map((s) => s.tenant).sort()).toEqual(['Tenant alpha', 'Tenant beta']);
    // Timestamps are ISO strings on the API (card E1 convention).
    for (const s of body.sessions) {
      expect(Number.isNaN(Date.parse(s.createdAt))).toBe(false);
      expect(Number.isNaN(Date.parse(s.expiresAt))).toBe(false);
    }
    // Bob sees only his own — the where clause is the owner check.
    const own = await app.inject({
      method: 'GET',
      url: '/api/account/sessions',
      headers: { cookie: cookieBob },
    });
    expect((own.json() as { sessions: unknown[] }).sessions).toHaveLength(1);

    const anonymous = await app.inject({ method: 'GET', url: '/api/account/sessions' });
    expect(anonymous.statusCode).toBe(401);

    await app.close();
  }, 30_000);

  it('signs out other sessions and refuses the call through an API token', async () => {
    const { app, db } = await openTest();
    const alpha = await seedTenant(db, 'alpha');
    const beta = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com');
    await seedMembership(db, alpha, ada, 'user');
    await seedMembership(db, beta, ada, 'user');
    const cookieA = await signIn(app, 'ada@example.com');
    await selectTenant(app, cookieA, 'alpha');
    const cookieB = await signIn(app, 'ada@example.com');
    await selectTenant(app, cookieB, 'beta');

    const signedOut = await app.inject({
      method: 'POST',
      url: '/api/account/sessions/sign-out-others',
      payload: {},
      headers: { cookie: cookieA },
    });
    expect(signedOut.statusCode).toBe(200);
    expect(signedOut.json()).toEqual({ signedOut: 1 });
    const gone = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieB },
    });
    expect(gone.statusCode).toBe(401);
    const keeper = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieA },
    });
    expect(keeper.statusCode).toBe(200);

    // A tenant-bound token must not log the whole account out of the web.
    const token = await createApiToken(db, {
      userId: ada,
      tenantId: alpha,
      name: 'ci',
      expiresAt: null,
    });
    const viaToken = await app.inject({
      method: 'POST',
      url: '/api/account/sessions/sign-out-others',
      payload: {},
      headers: { authorization: `Bearer ${token.token}` },
    });
    expect(viaToken.statusCode).toBe(403);
    expect(errorCode(viaToken)).toBe('session_required');
    const still = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieA },
    });
    expect(still.statusCode).toBe(200);

    await app.close();
  }, 30_000);

  it('audits account changes by field name without leaking values', async () => {
    const handle: DatabaseHandle = await testDb();
    const db = handle.db;
    const alpha = await seedTenant(db, 'alpha');
    const ada = await seedUser(db, 'ada@example.com');
    const now = nowMs();
    for (const [id, tenantId] of [
      ['session-keep', alpha],
      ['session-other', alpha],
    ] as const) {
      await db
        .insertInto('sessions')
        .values({
          id,
          tenant_id: tenantId,
          user_id: ada,
          expires_at: now + 60_000,
          data: '{}',
          created_at: now,
          updated_at: now,
        })
        .execute();
    }

    const infos: unknown[][] = [];
    const logger = {
      level: 'silent',
      error: () => {},
      warn: () => {},
      info: (...args: unknown[]) => infos.push(args),
      debug: () => {},
      trace: () => {},
      fatal: () => {},
      silent: () => {},
      child: () => logger,
    } as unknown as FastifyBaseLogger;
    const ctx: ServiceContext = makeContext({
      db,
      logger,
      tenantId: null,
      source: 'ui',
      sessionId: 'session-keep',
      user: {
        id: ada,
        email: 'ada@example.com',
        name: 'Test User',
        isInstanceAdmin: false,
        tenantRole: 'user',
      },
    });

    await accountUpdateService.handler(ctx, { name: 'Ada Lovelace', locale: 'en' });
    await accountSignOutOthersService.handler(ctx, {});

    const audits = infos.filter((args) => String(args[1]).startsWith('account.audit'));
    expect(audits).toHaveLength(2);
    expect(audits[0]?.[0]).toMatchObject({
      userId: ada,
      source: 'ui',
      changed: ['name', 'locale'],
    });
    expect(audits[1]?.[0]).toMatchObject({ changed: ['sessions'] });
    // The line names fields only — never the new name or the locale value.
    expect(JSON.stringify(audits[0]?.[0] ?? {})).not.toContain('Ada Lovelace');
    expect(await countRows(db, 'sessions')).toBe(1);

    await handle.db.destroy();
  }, 30_000);
});
