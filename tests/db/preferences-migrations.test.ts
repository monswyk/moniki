import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import type { Database } from '../../src/server/db/schema.js';
import { newId, nowMs } from '../../src/server/db/util.js';
import { countRows, tableNames, testDb, uniqueViolation } from './helpers.js';

/**
 * Migration 0004 (card U3) on PostgreSQL in the per-run scratch database:
 * the two preference tables exist after `migrateToLatest`, the primary keys
 * hold, and the foreign-key actions are as specified — `user_preferences`
 * cascades with its user but survives its provenance tenant as NULL, while
 * `tenant_settings` is the tenant's own row and cascades with it.
 */

async function insertTenant(db: Kysely<Database>, key: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({ id, key, name: `Tenant ${key}`, created_at: nowMs(), updated_at: nowMs() })
    .execute();
  return id;
}

async function insertUser(db: Kysely<Database>, email: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email,
      name: 'Test User',
      password_hash: 'argon2id-placeholder',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function insertPrefs(
  db: Kysely<Database>,
  userId: string,
  tenantId: string | null,
  prefs: string,
): Promise<void> {
  await db
    .insertInto('user_preferences')
    .values({ user_id: userId, tenant_id: tenantId, prefs, updated_at: nowMs() })
    .execute();
}

async function insertSettings(
  db: Kysely<Database>,
  tenantId: string,
  settings: string,
): Promise<void> {
  await db
    .insertInto('tenant_settings')
    .values({ tenant_id: tenantId, settings, updated_at: nowMs() })
    .execute();
}

describe('migration 0004_preferences (PostgreSQL)', () => {
  it('creates user_preferences and tenant_settings on the migrated schema', async () => {
    const handle = await testDb();
    const tables = await tableNames(handle.db);
    expect(tables).toContain('user_preferences');
    expect(tables).toContain('tenant_settings');
  });

  it('stores and reads back JSON text rows', async () => {
    const handle = await testDb();
    const tenantId = await insertTenant(handle.db, 'prefs-a');
    const userId = await insertUser(handle.db, 'prefs-a@example.com');
    await insertPrefs(handle.db, userId, tenantId, '{"theme":"fjord"}');
    await insertSettings(handle.db, tenantId, '{"defaultTheme":"salbei"}');

    const prefs = await handle.db
      .selectFrom('user_preferences')
      .select(['prefs', 'tenant_id'])
      .where('user_id', '=', userId)
      .executeTakeFirstOrThrow();
    expect(prefs.prefs).toBe('{"theme":"fjord"}');
    expect(prefs.tenant_id).toBe(tenantId);

    const settings = await handle.db
      .selectFrom('tenant_settings')
      .select('settings')
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();
    expect(settings.settings).toBe('{"defaultTheme":"salbei"}');
  });

  it('enforces the primary keys: one row per user and per tenant', async () => {
    const handle = await testDb();
    const tenantId = await insertTenant(handle.db, 'prefs-b');
    const userId = await insertUser(handle.db, 'prefs-b@example.com');
    await insertPrefs(handle.db, userId, tenantId, '{}');
    await expect(insertPrefs(handle.db, userId, tenantId, '{"theme":"sand"}')).rejects.toThrow(
      uniqueViolation(),
    );
    await insertSettings(handle.db, tenantId, '{}');
    await expect(insertSettings(handle.db, tenantId, '{"x":1}')).rejects.toThrow(uniqueViolation());
  });

  it('cascades the prefs row with the user but nulls a deleted provenance tenant', async () => {
    const handle = await testDb();
    const tenantId = await insertTenant(handle.db, 'prefs-c');
    const userId = await insertUser(handle.db, 'prefs-c@example.com');
    await insertPrefs(handle.db, userId, tenantId, '{}');

    // The provenance tenant vanishes; the user keeps their preferences.
    await handle.db.deleteFrom('tenants').where('id', '=', tenantId).execute();
    const afterTenant = await handle.db
      .selectFrom('user_preferences')
      .select('tenant_id')
      .where('user_id', '=', userId)
      .executeTakeFirstOrThrow();
    expect(afterTenant.tenant_id).toBeNull();

    // The user vanishes; the preferences row cannot exist without it.
    await handle.db.deleteFrom('users').where('id', '=', userId).execute();
    expect(await countRows(handle.db, 'user_preferences')).toBe(0);
  });

  it('cascades tenant_settings with the tenant', async () => {
    const handle = await testDb();
    const tenantId = await insertTenant(handle.db, 'prefs-d');
    await insertSettings(handle.db, tenantId, '{"defaultTheme":"moniki"}');
    await handle.db.deleteFrom('tenants').where('id', '=', tenantId).execute();
    expect(await countRows(handle.db, 'tenant_settings')).toBe(0);
  });
});
