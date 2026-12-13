import { describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { NO_MIGRATIONS } from 'kysely/migration';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
import { createDb } from '../../src/server/db/index.js';
import { createMigrator, migrateToLatest } from '../../src/server/db/migrate.js';
import type { Database } from '../../src/server/db/schema.js';
import { newId, nowMs } from '../../src/server/db/util.js';

function makeConfig(): AppConfig {
  return loadConfig({
    DATABASE_URL: 'sqlite::memory:',
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  });
}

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

async function tableNames(db: Kysely<Database>): Promise<string[]> {
  const rows = await sql<{ name: string }>`
    select name from sqlite_master where type = 'table' order by name
  `.execute(db);
  return rows.rows.map((row) => row.name);
}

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
    const handle = createDb(makeConfig());

    const applied = await migrateToLatest(handle.db, { kind: handle.kind });
    expect(applied).toEqual(['0001_identity', '0002_content']);
    const names = await tableNames(handle.db);
    for (const table of IDENTITY_TABLES) {
      expect(names).toContain(table);
    }

    const down = await createMigrator(handle.db).migrateTo(NO_MIGRATIONS);
    expect(down.error).toBeUndefined();
    expect(down.results?.map((result) => result.status)).toEqual(['Success', 'Success']);
    const afterDown = await tableNames(handle.db);
    for (const table of IDENTITY_TABLES) {
      expect(afterDown).not.toContain(table);
    }

    await handle.destroy();
  });

  it('is a no-op when run a second time', async () => {
    const handle = createDb(makeConfig());
    await migrateToLatest(handle.db, { kind: handle.kind });

    const second = await migrateToLatest(handle.db, { kind: handle.kind });
    expect(second).toEqual([]);
    const count = await sql<{ n: number }>`select count(*) as n from kysely_migration`.execute(
      handle.db,
    );
    expect(count.rows[0]?.n).toBe(2);

    await handle.destroy();
  });

  it('logs each applied migration name', async () => {
    const handle = createDb(makeConfig());
    const lines: string[] = [];
    const log = { info: (message: string) => lines.push(message) };

    await migrateToLatest(handle.db, { kind: handle.kind, log });
    expect(lines).toEqual(['applied migration 0001_identity', 'applied migration 0002_content']);

    await migrateToLatest(handle.db, { kind: handle.kind, log });
    expect(lines).toHaveLength(2);

    await handle.destroy();
  });

  it('throws an error naming the migration whose up failed', async () => {
    const handle = createDb(makeConfig());
    // Pre-create a table of 0001 so its up fails with "already exists".
    await sql`create table tenants (id text)`.execute(handle.db);

    const failure = await migrateToLatest(handle.db, { kind: handle.kind }).then(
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
    const handle = createDb(makeConfig());
    const db = handle.db;
    await migrateToLatest(db, { kind: handle.kind });

    const tenant = await insertTenant(db, 'main');
    const user = await insertUser(db, 'a@example.com');

    await expect(insertTenant(db, 'main')).rejects.toThrow(/UNIQUE constraint failed/i);
    await expect(insertUser(db, 'a@example.com')).rejects.toThrow(/UNIQUE constraint failed/i);

    await insertMember(db, tenant, user);
    await expect(insertMember(db, tenant, user)).rejects.toThrow(/UNIQUE constraint failed/i);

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
    await expect(insertGroupMember()).rejects.toThrow(/UNIQUE constraint failed/i);

    const insertToken = (tokenHash: string) =>
      db
        .insertInto('api_tokens')
        .values({
          id: newId(),
          tenant_id: tenant,
          user_id: user,
          name: 'cli',
          token_hash: tokenHash,
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
    await insertToken('a'.repeat(64));
    await expect(insertToken('a'.repeat(64))).rejects.toThrow(/UNIQUE constraint failed/i);

    await handle.destroy();
  });
});

describe('foreign key cascade of migration 0001', () => {
  it('deletes tenant rows when the tenant itself is deleted', async () => {
    const handle = createDb(makeConfig());
    const db = handle.db;
    await migrateToLatest(db, { kind: handle.kind });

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
    const handle = createDb(makeConfig());
    const db = handle.db;
    await migrateToLatest(db, { kind: handle.kind });
    const tenant = await insertTenant(db, 'strict');

    await expect(insertMember(db, tenant, newId())).rejects.toThrow(
      /FOREIGN KEY constraint failed/i,
    );

    await handle.destroy();
  });
});
