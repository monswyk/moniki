import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, TenantRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { testDb } from '../../../db/helpers.js';
import { testEnv } from '../helpers.js';

/**
 * Preference endpoints (card U3): `preferences.get`/`preferences.update`
 * against the caller's own row and `tenantSettings.get`/`update` for the
 * tenant defaults, exercised over HTTP on a migrated PostgreSQL database.
 */

const PASSWORD = 'correct-' + 'horse-22';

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

async function signIn(app: TestApp, email: string): Promise<string> {
  resetLoginRateLimiter();
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
  });
  expect(response.statusCode, `login ${email}`).toBe(200);
  const raw = (response.headers as Record<string, string | string[] | undefined>)['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) {
    throw new Error('expected a set-cookie header');
  }
  return first.split(';')[0]!;
}

interface PreferencesJson {
  preferences: Record<string, unknown>;
  tenantSettings: Record<string, unknown>;
  effective: Record<string, unknown>;
}

describe('preferences endpoints (HTTP, PostgreSQL)', () => {
  it('runs the own-preferences round trip with the effective fallback chain', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'prefs');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    // Layer state: no user row, no tenant settings → built-in defaults.
    const first = await app.inject({
      method: 'GET',
      url: '/api/me/preferences',
      headers: { cookie },
    });
    expect(first.statusCode).toBe(200);
    const initial = first.json() as PreferencesJson;
    expect(initial.preferences).toEqual({});
    expect(initial.tenantSettings).toEqual({});
    expect(initial.effective).toEqual({
      theme: 'monikihell',
      followSystem: true,
      lightTheme: 'monikihell',
      darkTheme: 'moniki',
      fontCombo: 'moniki',
    });

    // PUT writes and returns the merged raw layer plus the effective values.
    const written = await app.inject({
      method: 'PUT',
      url: '/api/me/preferences',
      headers: { cookie },
      payload: { theme: 'fjord', followSystem: false },
    });
    expect(written.statusCode).toBe(200);
    const writeResult = written.json() as PreferencesJson;
    expect(writeResult.preferences).toEqual({ theme: 'fjord', followSystem: false });
    expect(writeResult.effective.theme).toBe('fjord');
    expect(writeResult.effective.followSystem).toBe(false);

    // GET reads the same values back; unset keys keep falling through.
    const again = await app.inject({
      method: 'GET',
      url: '/api/me/preferences',
      headers: { cookie },
    });
    const after = again.json() as PreferencesJson;
    expect(after.preferences).toEqual({ theme: 'fjord', followSystem: false });
    expect(after.effective.lightTheme).toBe('monikihell');
    expect(after.effective.fontCombo).toBe('moniki');

    // A second PUT merges: the earlier keys survive untouched fields.
    const merged = await app.inject({
      method: 'PUT',
      url: '/api/me/preferences',
      headers: { cookie },
      payload: { fontCombo: 'custom:firma-grotesk' },
    });
    expect((merged.json() as PreferencesJson).preferences).toEqual({
      theme: 'fjord',
      followSystem: false,
      fontCombo: 'custom:firma-grotesk',
    });
  });

  it('rejects an invalid theme id and an invalid font combo with 400', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'prefs-bad');
    const userId = await seedUser(db, 'bob@example.com');
    await seedMembership(db, tenantId, userId, 'user');
    const cookie = await signIn(app, 'bob@example.com');

    const badTheme = await app.inject({
      method: 'PUT',
      url: '/api/me/preferences',
      headers: { cookie },
      payload: { theme: 'neonleuchtend' },
    });
    expect(badTheme.statusCode).toBe(400);
    expect((badTheme.json() as { error: { code: string } }).error.code).toBe('validation_error');

    const badFont = await app.inject({
      method: 'PUT',
      url: '/api/me/preferences',
      headers: { cookie },
      payload: { fontCombo: 'fonts-von-einem-cdn' },
    });
    expect(badFont.statusCode).toBe(400);
  });

  it('lets any member read tenant settings but only admins write them', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'tenant-set');
    const adminId = await seedUser(db, 'admin@example.com');
    const userId = await seedUser(db, 'member@example.com');
    await seedMembership(db, tenantId, adminId, 'admin');
    await seedMembership(db, tenantId, userId, 'user');
    const adminCookie = await signIn(app, 'admin@example.com');
    const memberCookie = await signIn(app, 'member@example.com');

    const denied = await app.inject({
      method: 'PUT',
      url: '/api/tenant/settings',
      headers: { cookie: memberCookie },
      payload: { defaultTheme: 'kupfer' },
    });
    expect(denied.statusCode).toBe(403);
    expect((denied.json() as { error: { code: string } }).error.code).toBe('forbidden');

    const written = await app.inject({
      method: 'PUT',
      url: '/api/tenant/settings',
      headers: { cookie: adminCookie },
      payload: { defaultTheme: 'kupfer', defaultFollowSystem: false },
    });
    expect(written.statusCode).toBe(200);
    expect((written.json() as { settings: Record<string, unknown> }).settings).toEqual({
      defaultTheme: 'kupfer',
      defaultFollowSystem: false,
    });

    // Any member may read the defaults.
    const read = await app.inject({
      method: 'GET',
      url: '/api/tenant/settings',
      headers: { cookie: memberCookie },
    });
    expect(read.statusCode).toBe(200);
    expect((read.json() as { settings: Record<string, unknown> }).settings).toEqual({
      defaultTheme: 'kupfer',
      defaultFollowSystem: false,
    });

    // Invalid values are rejected for admins too.
    const bad = await app.inject({
      method: 'PUT',
      url: '/api/tenant/settings',
      headers: { cookie: adminCookie },
      payload: { defaultTheme: 'neonleuchtend' },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('falls back to the tenant default before the built-in default', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'chain');
    const adminId = await seedUser(db, 'boss@example.com');
    const userId = await seedUser(db, 'fresh@example.com');
    await seedMembership(db, tenantId, adminId, 'admin');
    await seedMembership(db, tenantId, userId, 'user');
    const adminCookie = await signIn(app, 'boss@example.com');
    const userCookie = await signIn(app, 'fresh@example.com');

    await app.inject({
      method: 'PUT',
      url: '/api/tenant/settings',
      headers: { cookie: adminCookie },
      payload: { defaultTheme: 'salbei', defaultLightTheme: 'sand', defaultFontCombo: 'buch' },
    });

    // A user without own values sees the tenant defaults where set and the
    // built-ins elsewhere.
    const effectiveOnly = await app.inject({
      method: 'GET',
      url: '/api/me/preferences',
      headers: { cookie: userCookie },
    });
    const result = effectiveOnly.json() as PreferencesJson;
    expect(result.preferences).toEqual({});
    expect(result.tenantSettings).toEqual({
      defaultTheme: 'salbei',
      defaultLightTheme: 'sand',
      defaultFontCombo: 'buch',
    });
    expect(result.effective).toEqual({
      theme: 'salbei',
      followSystem: true,
      lightTheme: 'sand',
      darkTheme: 'moniki',
      fontCombo: 'buch',
    });

    // The user's own choice wins over the tenant default.
    const own = await app.inject({
      method: 'PUT',
      url: '/api/me/preferences',
      headers: { cookie: userCookie },
      payload: { theme: 'mitternacht' },
    });
    const ownResult = own.json() as PreferencesJson;
    expect(ownResult.effective.theme).toBe('mitternacht');
    // ...while the untouched keys keep using the tenant defaults.
    expect(ownResult.effective.lightTheme).toBe('sand');
    expect(ownResult.effective.fontCombo).toBe('buch');
  });

  it('deletes a single stored key with null (card E2 reset)', async () => {
    const { app, db } = await openTest();
    const tenantId = await seedTenant(db, 'prefs');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const written = await app.inject({
      method: 'PUT',
      url: '/api/me/preferences',
      payload: { theme: 'fjord', fontCombo: 'buch' },
      headers: { cookie },
    });
    expect(written.statusCode).toBe(200);
    expect((written.json() as { preferences: Record<string, unknown> }).preferences).toEqual({
      theme: 'fjord',
      fontCombo: 'buch',
    });

    // `null` removes one key while the rest of the personal layer survives.
    const reset = await app.inject({
      method: 'PUT',
      url: '/api/me/preferences',
      payload: { theme: null },
      headers: { cookie },
    });
    expect(reset.statusCode).toBe(200);
    const body = reset.json() as {
      preferences: Record<string, unknown>;
      effective: { theme: string; fontCombo: string };
    };
    expect(body.preferences).toEqual({ fontCombo: 'buch' });
    expect(body.effective.theme).toBe('monikihell');
    expect(body.effective.fontCombo).toBe('buch');

    await app.close();
  }, 30_000);
});
