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
import { hashInvitationToken } from '../../../../src/server/services/invitations/invitations.js';
import { testDb } from '../../../db/helpers.js';
import { testEnv } from '../helpers.js';

const PASSWORD = 'correct-' + 'horse-22';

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

async function seedUser(
  db: Kysely<Database>,
  email: string,
  isInstanceAdmin = false,
): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name: 'Test User',
      password_hash: await hashPassword(PASSWORD),
      is_instance_admin: isInstanceAdmin,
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

function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

interface TenantJson {
  id: string;
  name: string;
  slug: string;
  memberCount: number;
  status: string;
  createdAt: string;
}

interface CreateJson {
  tenant: TenantJson;
  invitation: { id: string; email: string; role: string; url: string; expiresAt: string };
}

/** Instance admin of `default` plus her session cookie. */
async function instanceAdminFixture() {
  const test = await openTest();
  const tenantId = await seedTenant(test.db, 'default');
  const adminId = await seedUser(test.db, 'root@example.com', true);
  await seedMembership(test.db, tenantId, adminId, 'admin');
  const cookie = await signIn(test.app, 'root@example.com');
  return { ...test, tenantId, adminId, cookie };
}

describe('Tenant services over HTTP (card U13)', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('rejects anonymous callers with 401 and everyone below instance admin with 403', async () => {
    const { app, db, cookie } = await instanceAdminFixture();
    const memberId = await seedUser(db, 'member@example.com');
    await seedMembership(db, await seedTenant(db, 'other'), memberId, 'admin');
    const memberCookie = await signIn(app, 'member@example.com');

    // Anonymous: authentication is required before any tenant surface.
    expect(errorCode(await app.inject({ method: 'GET', url: '/api/admin/tenants' }))).toBe(
      'unauthorized',
    );
    // A tenant admin of another tenant is still no instance admin.
    const requests: Array<{
      method: 'GET' | 'POST';
      url: string;
      payload?: Record<string, string>;
    }> = [
      { method: 'GET', url: '/api/admin/tenants' },
      {
        method: 'POST',
        url: '/api/admin/tenants',
        // Valid payload: the answer must come from the permission layer.
        payload: { name: 'Dreiviertel', slug: 'drei', adminEmail: 'admin@example.com' },
      },
      { method: 'POST', url: '/api/admin/tenants/other/disable' },
      { method: 'POST', url: '/api/admin/tenants/other/enable' },
    ];
    for (const request of requests) {
      const response = await app.inject({ ...request, headers: { cookie: memberCookie } });
      expect(errorCode(response)).toBe('forbidden');
    }
    // Sanity: the instance admin reaches the same routes.
    const list = await app.inject({
      method: 'GET',
      url: '/api/admin/tenants',
      headers: { cookie },
    });
    expect(list.statusCode).toBe(200);
  });

  it('lists every tenant with member count and status, ordered by slug', async () => {
    const { app, db, cookie } = await instanceAdminFixture();
    const otherId = await seedTenant(db, 'archiv', 'disabled');
    await seedMembership(db, otherId, await seedUser(db, 'vera@example.com'), 'user');
    await seedMembership(db, otherId, await seedUser(db, 'yuri@example.com'), 'user');
    await seedMembership(
      db,
      await seedTenant(db, 'beta'),
      await seedUser(db, 'zoe@example.com'),
      'admin',
    );

    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/tenants',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { tenants: TenantJson[] };
    expect(body.tenants.map((tenant) => tenant.slug)).toEqual(['archiv', 'beta', 'default']);
    expect(body.tenants.map((tenant) => tenant.memberCount)).toEqual([2, 1, 1]);
    expect(body.tenants.map((tenant) => tenant.status)).toEqual(['disabled', 'active', 'active']);
    expect(body.tenants[0]!.name).toBe('Tenant archiv');
    expect(body.tenants[0]!.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('creates a tenant plus a first-admin invitation and returns the one-time link', async () => {
    const { app, db, cookie } = await instanceAdminFixture();
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants',
      headers: { cookie },
      payload: { name: 'Zweitmandant', slug: 'zweit', adminEmail: 'NEA@Example.COM' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as CreateJson;
    expect(body.tenant).toMatchObject({
      name: 'Zweitmandant',
      slug: 'zweit',
      status: 'active',
      memberCount: 0,
    });
    expect(body.invitation.email).toBe('nea@example.com');
    expect(body.invitation.role).toBe('admin');
    expect(body.invitation.url).toMatch(/^https:\/\/wiki\.example\.com\/invite\/[A-Za-z0-9_-]+$/);
    expect(body.invitation.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // The invitation exists for the new tenant with the tenant-admin role and
    // the hash of exactly the token from the returned link.
    const token = body.invitation.url.split('/').pop()!;
    const row = await db
      .selectFrom('invitations')
      .select(['email', 'role', 'token_hash', 'tenant_id'])
      .where('id', '=', body.invitation.id)
      .executeTakeFirstOrThrow();
    expect(row.role).toBe('admin');
    expect(row.email).toBe('nea@example.com');
    expect(row.tenant_id).toBe(body.tenant.id);
    expect(row.token_hash).toBe(hashInvitationToken(token));
    // The tenant row itself.
    const tenant = await db
      .selectFrom('tenants')
      .select(['key', 'status'])
      .where('id', '=', body.tenant.id)
      .executeTakeFirstOrThrow();
    expect(tenant).toEqual({ key: 'zweit', status: 'active' });
  });

  it('rejects slugs outside ^[a-z0-9-]{2,40}$ with a validation error', async () => {
    const { app, cookie } = await instanceAdminFixture();
    for (const slug of ['a', 'AB', 'has space', 'x'.repeat(41), 'Ärger', '_under']) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/admin/tenants',
        headers: { cookie },
        payload: { name: 'Slugged', slug, adminEmail: 'admin@example.com' },
      });
      expect(response.statusCode, `slug ${slug}`).toBe(400);
      expect(errorCode(response)).toBe('validation_error');
    }
    // Edge values of the pattern are accepted.
    const edge = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants',
      headers: { cookie },
      payload: { name: 'Edge', slug: 'ab', adminEmail: 'admin@example.com' },
    });
    expect(edge.statusCode).toBe(200);
  });

  it('rejects a slug that another tenant already uses', async () => {
    const { app, cookie } = await instanceAdminFixture();
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants',
      headers: { cookie },
      payload: { name: 'Duplikat', slug: 'default', adminEmail: 'admin@example.com' },
    });
    expect(response.statusCode).toBe(409);
    expect(errorCode(response)).toBe('key_taken');
  });

  it('blocks member access on disable, keeps the data and restores it on enable', async () => {
    const { app, db, cookie } = await instanceAdminFixture();
    const testId = await seedTenant(db, 'test');
    const soloId = await seedUser(db, 'solo@example.com');
    await seedMembership(db, testId, soloId, 'admin');
    const dualId = await seedUser(db, 'dual@example.com');
    await seedMembership(db, testId, dualId, 'user');
    await seedMembership(db, await seedTenant(db, 'zwei'), dualId, 'user');

    // Baseline: the solo member can log in to `test`.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { email: 'solo@example.com', password: PASSWORD },
        })
      ).statusCode,
    ).toBe(200);

    const disable = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants/test/disable',
      headers: { cookie },
    });
    expect(disable.statusCode).toBe(200);
    expect((disable.json() as { status: string }).status).toBe('disabled');

    // Data kept: membership rows survive the disable.
    const members = await db
      .selectFrom('tenant_members')
      .select('id')
      .where('tenant_id', '=', testId)
      .execute();
    expect(members).toHaveLength(2);

    // The solo member now has no reachable tenant left -> login refused.
    const refused = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'solo@example.com', password: PASSWORD },
    });
    expect(refused.statusCode).toBe(401);
    expect(errorCode(refused)).toBe('invalid_credentials');

    // A member of a second tenant can still log in, but `test` is gone from
    // the reachable list and selecting it fails.
    const dualCookie = await signIn(app, 'dual@example.com');
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: dualCookie },
    });
    const keys = (me.json() as { tenants: Array<{ key: string }> }).tenants.map((t) => t.key);
    expect(keys).toEqual(['zwei']);
    const select = await app.inject({
      method: 'POST',
      url: '/api/auth/tenant',
      headers: { cookie: dualCookie },
      payload: { tenantKey: 'test' },
    });
    expect(select.statusCode).toBe(403);

    // Re-enabling restores the tenant for everyone.
    const enable = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants/test/enable',
      headers: { cookie },
    });
    expect(enable.statusCode).toBe(200);
    expect((enable.json() as { status: string }).status).toBe('active');
    const listAfter = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: dualCookie },
    });
    const keysAfter = (listAfter.json() as { tenants: Array<{ key: string }> }).tenants.map(
      (t) => t.key,
    );
    expect(keysAfter).toEqual(['test', 'zwei']);
  });

  it('never lets the default tenant be disabled', async () => {
    const { app, db, cookie } = await instanceAdminFixture();
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/tenants/default/disable',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(409);
    expect(errorCode(response)).toBe('conflict');
    const tenant = await db
      .selectFrom('tenants')
      .select('status')
      .where('key', '=', 'default')
      .executeTakeFirstOrThrow();
    expect(tenant.status).toBe('active');
  });

  it('answers 404 for unknown slugs on disable and enable', async () => {
    const { app, cookie } = await instanceAdminFixture();
    for (const path of ['/api/admin/tenants/ghost/disable', '/api/admin/tenants/ghost/enable']) {
      const response = await app.inject({ method: 'POST', url: path, headers: { cookie } });
      expect(response.statusCode).toBe(404);
      expect(errorCode(response)).toBe('not_found');
    }
  });
});
