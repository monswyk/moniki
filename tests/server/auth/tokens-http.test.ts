import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../src/server/app.js';
import { hashPassword } from '../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../src/server/auth/services.js';
import { createApiToken, hashApiToken } from '../../../src/server/auth/tokens.js';
import { loadConfig } from '../../../src/server/config.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import type { Database, TenantRole } from '../../../src/server/db/schema.js';
import type { DatabaseHandle } from '../../../src/server/db/index.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { countRows, testDb } from '../../db/helpers.js';
import { testEnv } from '../services/helpers.js';

const PASSWORD = 'hunter2-hunter2';
const INVALID_TOKEN_BODY = {
  error: {
    code: 'invalid_token',
    message: 'The API token is invalid, expired or has been revoked',
  },
};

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

interface CreatedToken {
  id: string;
  name: string;
  token: string;
  expiresAt: string | null;
}

/** POST /api/tokens over the session cookie and asserts the 200 shape. */
async function createToken(
  app: TestApp,
  cookieHeader: string,
  name: string,
  payload: Record<string, unknown> = {},
): Promise<{ status: number; body: CreatedToken }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/tokens',
    payload: { name, ...payload },
    headers: { cookie: cookieHeader },
  });
  if (response.statusCode === 200) {
    const body = response.json() as CreatedToken;
    expect(body.token).toMatch(/^mk_[A-Za-z0-9_-]{43}$/);
    return { status: 200, body };
  }
  return { status: response.statusCode, body: response.json() as CreatedToken };
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

describe('API tokens over HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('creates a token that authenticates /api/auth/me and validates its input', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'admin');
    const cookie = await signIn(app, 'ada@example.com');

    const created = await createToken(app, cookie, 'ci');
    expect(created.body.name).toBe('ci');
    expect(created.body.expiresAt).toBeNull();
    expect(typeof created.body.id).toBe('string');

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(created.body.token),
    });
    expect(me.statusCode).toBe(200);
    const meBody = me.json() as {
      user: { id: string; email: string };
      tenant: { key: string };
    };
    expect(meBody.user).toEqual({
      id: userId,
      email: 'ada@example.com',
      name: 'Test User',
      isInstanceAdmin: false,
      // Card E2: seeded users have no personal locale (NULL).
      locale: null,
    });
    expect(meBody.tenant.key).toBe('default');

    // expiresInDays produces an ISO expiry about seven days out.
    const scopedToken = await createToken(app, cookie, 'week', { expiresInDays: 7 });
    const delta = Date.parse(scopedToken.body.expiresAt!) - Date.now();
    expect(delta).toBeGreaterThan(7 * 86_400_000 - 120_000);
    expect(delta).toBeLessThan(7 * 86_400_000 + 120_000);

    // Validation: name bounds and day bounds answer 400 with field issues.
    for (const payload of [
      { name: '' },
      { name: 'x'.repeat(81) },
      { name: 'ok', expiresInDays: 0 },
      { name: 'ok', expiresInDays: 3651 },
      { name: 'ok', expiresInDays: 1.5 },
    ]) {
      const bad = await app.inject({
        method: 'POST',
        url: '/api/tokens',
        payload,
        headers: { cookie },
      });
      expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
      expect((bad.json() as { error: { code: string } }).error.code).toBe('validation_error');
    }

    // Without any credentials the service answers 401, not 403.
    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/tokens',
      payload: { name: 'x' },
    });
    expect(anonymous.statusCode).toBe(401);

    await app.close();
  }, 30_000);

  it('stores only the SHA-256 hash in api_tokens', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const created = await createToken(app, cookie, 'ci');
    const rows = await db.selectFrom('api_tokens').selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]!.token_hash).toBe(
      createHash('sha256').update(created.body.token, 'utf8').digest('hex'),
    );
    expect(rows[0]!.token_hash).toBe(hashApiToken(created.body.token));
    // The raw token appears nowhere in the table.
    expect(JSON.stringify(rows)).not.toContain(created.body.token);
    expect(await countRows(db, 'api_tokens')).toBe(1);

    await app.close();
  }, 30_000);

  it('binds the token to its tenant and refuses tenant switching with it', async () => {
    const { app, db } = await openTest();
    const alphaId = await seedTenant(db, 'alpha');
    const betaId = await seedTenant(db, 'beta');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, alphaId, userId, 'admin');
    await seedMembership(db, betaId, userId, 'user');

    const cookie = await signIn(app, 'ada@example.com');
    await app.inject({
      method: 'POST',
      url: '/api/auth/tenant',
      payload: { tenantKey: 'alpha' },
      headers: { cookie },
    });
    const created = await createToken(app, cookie, 'alpha-only');

    // The token runs in alpha regardless of what the client wants.
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(created.body.token),
    });
    expect((me.json() as { tenant: { key: string } }).tenant.key).toBe('alpha');

    const switchAttempt = await app.inject({
      method: 'POST',
      url: '/api/auth/tenant',
      payload: { tenantKey: 'beta' },
      headers: bearer(created.body.token),
    });
    expect(switchAttempt.statusCode).toBe(403);

    const stillAlpha = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(created.body.token),
    });
    expect((stillAlpha.json() as { tenant: { key: string } }).tenant.key).toBe('alpha');

    await app.close();
  }, 30_000);

  it('revokes a token and answers 401 for it afterwards', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const created = await createToken(app, cookie, 'doomed');
    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${created.body.id}`,
      headers: { cookie },
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toEqual({});

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(created.body.token),
    });
    expect(me.statusCode).toBe(401);
    expect(me.json()).toEqual(INVALID_TOKEN_BODY);
    expect(await countRows(db, 'api_tokens')).toBe(0);

    // Revoking a second time is a 404, not a silent success.
    const again = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${created.body.id}`,
      headers: { cookie },
    });
    expect(again.statusCode).toBe(404);

    await app.close();
  }, 30_000);

  it('rejects an expired token with 401', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');

    const expired = await createApiToken(db, {
      userId,
      tenantId,
      name: 'yesterday',
      expiresAt: nowMs() - 1000,
    });
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(expired.token),
    });
    expect(me.statusCode).toBe(401);
    expect(me.json()).toEqual(INVALID_TOKEN_BODY);
    // Expired rows stay for auditing; cleanup is not part of this card.
    expect(await countRows(db, 'api_tokens')).toBe(1);

    await app.close();
  }, 30_000);

  it('rejects unknown tokens and tokens whose tenant got disabled', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const unknown = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(`mk_${'x'.repeat(43)}`),
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toEqual(INVALID_TOKEN_BODY);

    const created = await createToken(app, cookie, 'tenant-will-vanish');
    await db
      .updateTable('tenants')
      .set({ status: 'disabled' })
      .where('id', '=', tenantId)
      .execute();
    const disabled = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: bearer(created.body.token),
    });
    expect(disabled.statusCode).toBe(401);
    expect(disabled.json()).toEqual(INVALID_TOKEN_BODY);

    await app.close();
  }, 30_000);

  it('lists own tokens without ever exposing hash or token', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const first = await createToken(app, cookie, 'idle');
    const second = await createToken(app, cookie, 'busy', { expiresInDays: 30 });

    // Using the second token records its usage (throttled touch on sight).
    await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(second.body.token) });

    const list = await app.inject({ method: 'GET', url: '/api/tokens', headers: { cookie } });
    expect(list.statusCode).toBe(200);
    const body = list.json() as {
      tokens: {
        id: string;
        name: string;
        ownerId: string;
        ownerName: string;
        createdAt: string;
        lastUsedAt: string | null;
        access: 'read' | 'full';
        expiresAt: string | null;
      }[];
    };
    expect(body.tokens.map((t) => t.name).sort()).toEqual(['busy', 'idle']);
    for (const item of body.tokens) {
      expect(Object.keys(item).sort()).toEqual([
        'access',
        'createdAt',
        'expiresAt',
        'id',
        'lastUsedAt',
        'name',
        'ownerId',
        'ownerName',
      ]);
      // Card F4: every summary carries its access level.
      expect(item.access).toBe('full');
      // Card E1: the join names the owner — here always the caller herself.
      expect(item.ownerId).toBe(userId);
      expect(item.ownerName).toBe('Test User');
      expect(Date.parse(item.createdAt)).not.toBeNaN();
    }
    const byId = new Map(body.tokens.map((t) => [t.id, t]));
    expect(byId.get(first.body.id)!.lastUsedAt).toBeNull();
    expect(byId.get(first.body.id)!.expiresAt).toBeNull();
    expect(byId.get(second.body.id)!.lastUsedAt).not.toBeNull();
    expect(byId.get(second.body.id)!.expiresAt).not.toBeNull();

    // Neither raw tokens nor their hashes leak into the listing.
    const serialized = JSON.stringify(body);
    for (const token of [first.body.token, second.body.token]) {
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain(hashApiToken(token));
    }

    await app.close();
  }, 30_000);

  it('refuses token creation through a bearer token but allows list and revoke', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');
    const cookie = await signIn(app, 'ada@example.com');
    const created = await createToken(app, cookie, 'root');

    const escalation = await app.inject({
      method: 'POST',
      url: '/api/tokens',
      payload: { name: 'child' },
      headers: bearer(created.body.token),
    });
    expect(escalation.statusCode).toBe(403);
    expect(escalation.json()).toEqual({
      error: {
        code: 'session_required',
        message: 'This action requires a signed-in session, not an API token',
      },
    });
    expect(await countRows(db, 'api_tokens')).toBe(1);

    // The token may still see and manage its own kind.
    const list = await app.inject({
      method: 'GET',
      url: '/api/tokens',
      headers: bearer(created.body.token),
    });
    expect(list.statusCode).toBe(200);
    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${created.body.id}`,
      headers: bearer(created.body.token),
    });
    expect(revoked.statusCode).toBe(200);

    await app.close();
  }, 30_000);

  it('answers 404 for another user or tenant token and keeps it alive', async () => {
    const { app, db } = await openTest();
    const alphaId = await seedTenant(db, 'alpha');
    const betaId = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com');
    const bob = await seedUser(db, 'bob@example.com');
    await seedMembership(db, alphaId, ada, 'user');
    await seedMembership(db, alphaId, bob, 'user');
    await seedMembership(db, betaId, ada, 'user');

    const adaCookie = await signIn(app, 'ada@example.com');
    // Ada has two tenants: pick alpha so the token binds to it.
    await app.inject({
      method: 'POST',
      url: '/api/auth/tenant',
      payload: { tenantKey: 'alpha' },
      headers: { cookie: adaCookie },
    });
    const adaToken = await createToken(app, adaCookie, 'ada-ci');
    expect(adaToken.status).toBe(200);

    // Bob in the same tenant cannot revoke ada's token.
    const bobCookie = await signIn(app, 'bob@example.com');
    const bobAttempt = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${adaToken.body.id}`,
      headers: { cookie: bobCookie },
    });
    expect(bobAttempt.statusCode).toBe(404);
    expect((bobAttempt.json() as { error: { code: string } }).error.code).toBe('not_found');

    // A token from ada's other tenant is equally invisible.
    await app.inject({
      method: 'POST',
      url: '/api/auth/tenant',
      payload: { tenantKey: 'beta' },
      headers: { cookie: adaCookie },
    });
    const betaToken = await createToken(app, adaCookie, 'beta-ci');
    await app.inject({
      method: 'POST',
      url: '/api/auth/tenant',
      payload: { tenantKey: 'alpha' },
      headers: { cookie: adaCookie },
    });
    const crossTenant = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${betaToken.body.id}`,
      headers: { cookie: adaCookie },
    });
    expect(crossTenant.statusCode).toBe(404);

    // Both tokens survived every failed revocation.
    expect(await countRows(db, 'api_tokens')).toBe(2);

    await app.close();
  }, 30_000);

  it('lets a bearer token win over a session cookie and never falls back to it', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const ada = await seedUser(db, 'ada@example.com');
    const bob = await seedUser(db, 'bob@example.com');
    await seedMembership(db, tenantId, ada, 'user');
    await seedMembership(db, tenantId, bob, 'user');

    const bobCookie = await signIn(app, 'bob@example.com');
    const bobToken = await createToken(app, bobCookie, 'bob-ci');
    const adaCookie = await signIn(app, 'ada@example.com');

    // Both credentials present: the token identifies the caller.
    const both = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: adaCookie, ...bearer(bobToken.body.token) },
    });
    expect(both.statusCode).toBe(200);
    expect((both.json() as { user: { email: string } }).user.email).toBe('bob@example.com');

    // An invalid bearer fails hard — the valid cookie is not consulted.
    const hardFail = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: adaCookie, ...bearer(`mk_${'y'.repeat(43)}`) },
    });
    expect(hardFail.statusCode).toBe(401);
    expect(hardFail.json()).toEqual(INVALID_TOKEN_BODY);

    // Without the bearer header the very same cookie still works.
    const cookieOnly = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: adaCookie },
    });
    expect(cookieOnly.statusCode).toBe(200);
    expect((cookieOnly.json() as { user: { email: string } }).user.email).toBe('ada@example.com');

    await app.close();
  }, 30_000);
});
