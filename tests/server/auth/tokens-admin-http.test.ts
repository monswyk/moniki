import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../src/server/app.js';
import { hashPassword } from '../../../src/server/auth/password.js';
import { hashApiToken } from '../../../src/server/auth/tokens.js';
import { loadConfig } from '../../../src/server/config.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import type { Database, TenantRole } from '../../../src/server/db/schema.js';
import type { DatabaseHandle } from '../../../src/server/db/index.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { testDb } from '../../db/helpers.js';
import { testEnv } from '../services/helpers.js';

const PASSWORD = 'hunter2-hunter2';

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

async function seedUser(
  db: Kysely<Database>,
  email: string,
  options: { name?: string; instanceAdmin?: boolean } = {},
): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name: options.name ?? 'Test User',
      password_hash: await hashPassword(PASSWORD),
      is_instance_admin: options.instanceAdmin ?? false,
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

async function createToken(
  app: TestApp,
  cookieHeader: string,
  name: string,
): Promise<CreatedToken> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/tokens',
    payload: { name },
    headers: { cookie: cookieHeader },
  });
  expect(response.statusCode).toBe(200);
  return response.json() as CreatedToken;
}

interface TokenRow {
  id: string;
  name: string;
  ownerId: string;
  ownerName: string;
}

async function listTokens(app: TestApp, cookieHeader: string): Promise<TokenRow[]> {
  const response = await app.inject({
    method: 'GET',
    url: '/api/tokens',
    headers: { cookie: cookieHeader },
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { tokens: TokenRow[] }).tokens;
}

describe('tokens admin extension over HTTP (card E1)', () => {
  it('lists every tenant token for a tenant admin and only own tokens for a plain user', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'default');
    const adaId = await seedUser(db, 'ada@example.com', { name: 'Ada Admin' });
    const bobId = await seedUser(db, 'bob@example.com', { name: 'Bob User' });
    await seedMembership(db, tenantId, adaId, 'admin');
    await seedMembership(db, tenantId, bobId, 'user');
    const adminCookie = await signIn(app, 'ada@example.com');
    const userCookie = await signIn(app, 'bob@example.com');

    const adaToken = await createToken(app, adminCookie, 'ada-ci');
    const bobToken = await createToken(app, userCookie, 'bob-ci');

    // Tenant admin: all tokens of the tenant, each with its owner.
    const adminList = await listTokens(app, adminCookie);
    expect(adminList.map((token) => token.name).sort()).toEqual(['ada-ci', 'bob-ci']);
    const foreign = adminList.find((token) => token.id === bobToken.id)!;
    expect(foreign.ownerId).toBe(bobId);
    expect(foreign.ownerName).toBe('Bob User');
    const own = adminList.find((token) => token.id === adaToken.id)!;
    expect(own.ownerId).toBe(adaId);
    expect(own.ownerName).toBe('Ada Admin');

    // Plain user: own tokens only — the foreign token is invisible.
    const userList = await listTokens(app, userCookie);
    expect(userList.map((token) => token.id)).toEqual([bobToken.id]);
    expect(userList[0]!.ownerId).toBe(bobId);
    expect(userList[0]!.ownerName).toBe('Bob User');

    // Neither raw tokens nor hashes leak into the admin listing.
    const serialized = JSON.stringify(adminList);
    for (const token of [adaToken.token, bobToken.token]) {
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain(hashApiToken(token));
    }

    await app.close();
  }, 30_000);

  it('lets a tenant admin revoke foreign tokens while plain users still get 404', async () => {
    const { app, db } = await openTest();
    const alphaId = await seedTenant(db, 'alpha');
    const betaId = await seedTenant(db, 'beta');
    const carolId = await seedUser(db, 'carol@example.com', { name: 'Carol Admin' });
    const bobId = await seedUser(db, 'bob@example.com', { name: 'Bob User' });
    const adaId = await seedUser(db, 'ada@example.com', { name: 'Ada User' });
    const ivanId = await seedUser(db, 'ivan@example.com', {
      name: 'Ivan Instance',
      instanceAdmin: true,
    });
    const outsiderId = await seedUser(db, 'outsider@example.com', { name: 'Outsider' });
    await seedMembership(db, alphaId, carolId, 'admin');
    await seedMembership(db, alphaId, bobId, 'user');
    await seedMembership(db, alphaId, adaId, 'user');
    // Instance admin without the tenant role: no special right here.
    await seedMembership(db, alphaId, ivanId, 'user');
    await seedMembership(db, betaId, outsiderId, 'admin');

    const carolCookie = await signIn(app, 'carol@example.com');
    const bobCookie = await signIn(app, 'bob@example.com');
    const adaCookie = await signIn(app, 'ada@example.com');
    const ivanCookie = await signIn(app, 'ivan@example.com');
    const outsiderCookie = await signIn(app, 'outsider@example.com');

    const first = await createToken(app, adaCookie, 'ada-one');
    const second = await createToken(app, adaCookie, 'ada-two');
    const betaToken = await createToken(app, outsiderCookie, 'beta-token');

    // Tenant admin revokes another user's token — success, row gone.
    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${first.id}`,
      headers: { cookie: carolCookie },
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toEqual({});
    const adaList = await listTokens(app, adaCookie);
    expect(adaList.map((token) => token.id)).toEqual([second.id]);

    // Plain user stays 404 on the foreign token and it survives.
    const bobAttempt = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${second.id}`,
      headers: { cookie: bobCookie },
    });
    expect(bobAttempt.statusCode).toBe(404);

    // Instance admin without tenant admin role: same 404, no special right.
    const ivanAttempt = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${second.id}`,
      headers: { cookie: ivanCookie },
    });
    expect(ivanAttempt.statusCode).toBe(404);

    // Tenant admin in another tenant: still 404 — the right is tenant-scoped.
    const crossTenant = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${betaToken.id}`,
      headers: { cookie: carolCookie },
    });
    expect(crossTenant.statusCode).toBe(404);

    // The unrevoked tokens still exist; the tenant admin can clean them up.
    const cleanup = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${second.id}`,
      headers: { cookie: carolCookie },
    });
    expect(cleanup.statusCode).toBe(200);
    const survivor = await listTokens(app, outsiderCookie);
    expect(survivor.map((token) => token.id)).toEqual([betaToken.id]);

    await app.close();
  }, 30_000);
});
