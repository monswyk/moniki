import { describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { NO_MIGRATIONS } from 'kysely/migration';
import { createMigrator, migrateToLatest } from '../../src/server/db/migrate.js';
import type { Database } from '../../src/server/db/schema.js';
import { newId, nowMs } from '../../src/server/db/util.js';
import { countRows, foreignKeyViolation, tableNames, testDb, uniqueViolation } from './helpers.js';
import { createApiToken, findApiTokenByHash, hashApiToken } from '../../src/server/auth/tokens.js';

const IDENTITY_TABLES = [
  'tenants',
  'users',
  'tenant_members',
  'sessions',
  'groups',
  'group_members',
  'permissions',
  'api_tokens',
];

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

async function insertMember(db: Kysely<Database>, tenantId: string, userId: string): Promise<void> {
  await db
    .insertInto('tenant_members')
    .values({
      id: newId(),
      tenant_id: tenantId,
      user_id: userId,
      role: 'user',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

describe('migrateToLatest', () => {
  it('creates the identity tables and drops them again on down', async () => {
    const handle = await testDb({ migrate: false });
    const db = handle.db;

    const applied = await migrateToLatest(db, { kind: handle.kind, schema: handle.schemaName });
    expect(applied).toEqual([
      '0001_identity',
      '0002_content',
      '0003_session_token',
      '0004_preferences',
      '0005_custom_fonts',
      '0006_invitations',
      '0007_restore_jobs',
      '0008_instance_settings',
      '0009_user_locale_nullable',
      '0010_api_token_access',
      '0011_space_rename',
      '0012_vaults',
      '0013_vault_import_jobs',
      '0014_vault_mirror',
    ]);
    const names = await tableNames(db);
    for (const table of IDENTITY_TABLES) {
      expect(names).toContain(table);
    }

    const down = await createMigrator(db, handle.schemaName).migrateTo(NO_MIGRATIONS);
    expect(down.error).toBeUndefined();
    expect(down.results?.map((r) => r.status)).toEqual([
      'Success',
      'Success',
      'Success',
      'Success',
      'Success',
      'Success',
      'Success',
      'Success',
      'Success',
      'Success',
      'Success',
      'Success',
      'Success',
      'Success',
    ]);
    const afterDown = await tableNames(db);
    for (const table of IDENTITY_TABLES) {
      expect(afterDown).not.toContain(table);
    }

    await handle.destroy();
  });

  it('is a no-op when run a second time', async () => {
    const handle = await testDb({ migrate: false });
    await migrateToLatest(handle.db, { kind: handle.kind, schema: handle.schemaName });

    const second = await migrateToLatest(handle.db, {
      kind: handle.kind,
      schema: handle.schemaName,
    });
    expect(second).toEqual([]);
    expect(await countRows(handle.db, 'kysely_migration')).toBe(14);

    await handle.destroy();
  });

  it('logs each applied migration name', async () => {
    const handle = await testDb({ migrate: false });
    const lines: string[] = [];
    const log = { info: (message: string) => lines.push(message) };

    await migrateToLatest(handle.db, { kind: handle.kind, log, schema: handle.schemaName });
    expect(lines).toEqual([
      'applied migration 0001_identity',
      'applied migration 0002_content',
      'applied migration 0003_session_token',
      'applied migration 0004_preferences',
      'applied migration 0005_custom_fonts',
      'applied migration 0006_invitations',
      'applied migration 0007_restore_jobs',
      'applied migration 0008_instance_settings',
      'applied migration 0009_user_locale_nullable',
      'applied migration 0010_api_token_access',
      'applied migration 0011_space_rename',
      'applied migration 0012_vaults',
      'applied migration 0013_vault_import_jobs',
      'applied migration 0014_vault_mirror',
    ]);

    await migrateToLatest(handle.db, { kind: handle.kind, log, schema: handle.schemaName });
    expect(lines).toHaveLength(14);

    await handle.destroy();
  });

  it('throws an error naming the migration whose up failed', async () => {
    const handle = await testDb({ migrate: false });
    // Pre-create a table of 0001 so its up fails with "already exists".
    await sql`create table tenants (id text)`.execute(handle.db);

    const failure = await migrateToLatest(handle.db, {
      kind: handle.kind,
      schema: handle.schemaName,
    }).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(failure).toBeInstanceOf(Error);
    if (failure instanceof Error) {
      expect(failure.message).toMatch(/^migration "0001_identity" failed: /);
      expect(failure.cause).toBeInstanceOf(Error);
    }

    await handle.destroy();
  });
});

describe('unique constraints of migration 0001', () => {
  it('rejects duplicate keys, emails, memberships and token hashes', async () => {
    const handle = await testDb();
    const db = handle.db;
    const unique = uniqueViolation();

    const tenant = await insertTenant(db, 'main');
    const user = await insertUser(db, 'a@example.com');

    await expect(insertTenant(db, 'main')).rejects.toThrow(unique);
    await expect(insertUser(db, 'a@example.com')).rejects.toThrow(unique);

    await insertMember(db, tenant, user);
    await expect(insertMember(db, tenant, user)).rejects.toThrow(unique);

    await db
      .insertInto('groups')
      .values({
        id: newId(),
        tenant_id: tenant,
        name: 'Devs',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    const group = await db.selectFrom('groups').select('id').executeTakeFirstOrThrow();
    const insertGroupMember = () =>
      db
        .insertInto('group_members')
        .values({
          id: newId(),
          tenant_id: tenant,
          group_id: group.id,
          user_id: user,
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
    await insertGroupMember();
    await expect(insertGroupMember()).rejects.toThrow(unique);

    const insertToken = (tokenHash: string) =>
      db
        .insertInto('api_tokens')
        .values({
          id: newId(),
          tenant_id: tenant,
          user_id: user,
          name: 'cli',
          token_hash: tokenHash,
          access: 'full',
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
    await insertToken('a'.repeat(64));
    await expect(insertToken('a'.repeat(64))).rejects.toThrow(unique);

    await handle.destroy();
  });
});

describe('foreign key cascade of migration 0001', () => {
  it('deletes tenant rows when the tenant itself is deleted', async () => {
    const handle = await testDb();
    const db = handle.db;

    const tenant = await insertTenant(db, 'doomed');
    const user = await insertUser(db, 'gone@example.com');
    await insertMember(db, tenant, user);
    await db
      .insertInto('sessions')
      .values({
        id: newId(),
        tenant_id: tenant,
        user_id: user,
        expires_at: nowMs() + 3_600_000,
        data: '{}',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();

    await db.deleteFrom('tenants').where('id', '=', tenant).execute();

    const members = await db
      .selectFrom('tenant_members')
      .select('id')
      .where('tenant_id', '=', tenant)
      .execute();
    expect(members).toEqual([]);
    const sessions = await db
      .selectFrom('sessions')
      .select('id')
      .where('tenant_id', '=', tenant)
      .execute();
    expect(sessions).toEqual([]);
    // The user survives: users are instance-wide, not owned by a tenant.
    const users = await db.selectFrom('users').select('id').execute();
    expect(users).toHaveLength(1);

    await handle.destroy();
  });

  it('refuses memberships pointing at an unknown user', async () => {
    const handle = await testDb();
    const db = handle.db;
    const tenant = await insertTenant(db, 'strict');

    await expect(insertMember(db, tenant, newId())).rejects.toThrow(foreignKeyViolation());

    await handle.destroy();
  });
});

describe('migration 0010 on a database with existing tokens', () => {
  it('backfills full and keeps later read tokens distinct', async () => {
    const handle = await testDb({ migrate: false });
    const db = handle.db;

    // Walk to the latest schema, then undo 0010: the database is now in its
    // pre-F4 state, and a token row can be inserted without the column.
    await migrateToLatest(db, { kind: handle.kind, schema: handle.schemaName });
    const rolled = await createMigrator(db, handle.schemaName).migrateTo(
      '0009_user_locale_nullable',
    );
    expect(rolled.error).toBeUndefined();

    const tenant = await insertTenant(db, 'legacy');
    const user = await insertUser(db, 'legacy@example.com');
    const legacyHash = 'b'.repeat(64);
    await sql`
      INSERT INTO api_tokens (id, tenant_id, user_id, name, token_hash, created_at, updated_at)
      VALUES (${newId()}, ${tenant}, ${user}, 'legacy', ${legacyHash}, ${nowMs()}, ${nowMs()})
    `.execute(db);

    // Re-applying 0010 must give the existing token the `full` default.
    const applied = await migrateToLatest(db, { kind: handle.kind, schema: handle.schemaName });
    expect(applied).toEqual([
      '0010_api_token_access',
      '0011_space_rename',
      '0012_vaults',
      '0013_vault_import_jobs',
      '0014_vault_mirror',
    ]);
    const legacy = await db
      .selectFrom('api_tokens')
      .select('access')
      .where('token_hash', '=', legacyHash)
      .executeTakeFirstOrThrow();
    expect(legacy.access).toBe('full');

    // New tokens carry their level; read stays distinguishable from full.
    const read = await createApiToken(db, {
      userId: user,
      tenantId: tenant,
      name: 'ro',
      expiresAt: null,
      access: 'read',
    });
    const record = await findApiTokenByHash(db, hashApiToken(read.token));
    expect(record?.access).toBe('read');

    await handle.destroy();
  });
});
