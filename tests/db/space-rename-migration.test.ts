import { describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { loadConfig } from '../../src/server/config.js';
import { createDb } from '../../src/server/db/index.js';
import { migrateToLatest } from '../../src/server/db/migrate.js';
import { migration as spaceRename } from '../../src/server/db/migrations/0011_space_rename.js';
import type { Database } from '../../src/server/db/schema.js';
import { newId, nowMs } from '../../src/server/db/util.js';
import { countRows, foreignKeyViolation, tableNames, testDb, uniqueViolation } from './helpers.js';

/**
 * Card S1: migration 0011 renames the level Organization to Space. These
 * tests carry real rows: the schema is rewound with `down`, seeded with the
 * old names via raw SQL, migrated `up` again and checked for structure,
 * constraint behaviour, renamed level values and unchanged ids. Rule u:
 * PostgreSQL runs inside the harness' isolated test schema; SQLite runs on a
 * throwaway in-memory database.
 */

interface LegacySeed {
  tenantId: string;
  spaceId: string;
  projectId: string;
  permissionId: string;
  importJobId: string;
  restoreJobId: string;
}

/** Seeds one full legacy chain (organization → project, grant, jobs). */
async function seedLegacy(db: Kysely<Database>): Promise<LegacySeed> {
  const now = nowMs();
  const seed: LegacySeed = {
    tenantId: newId(),
    spaceId: newId(),
    projectId: newId(),
    permissionId: newId(),
    importJobId: newId(),
    restoreJobId: newId(),
  };
  await db
    .insertInto('tenants')
    .values({
      id: seed.tenantId,
      key: `s1-${seed.tenantId.slice(0, 8)}`,
      name: 'Legacy Tenant',
      created_at: now,
      updated_at: now,
    })
    .execute();
  await sql`
    INSERT INTO organizations (id, tenant_id, key, name, description, position, deleted_at,
                               created_at, updated_at, created_by, updated_by)
    VALUES (${seed.spaceId}, ${seed.tenantId}, 'alpha', 'Alpha Org', 'legacy row', 1024, NULL,
            ${now}, ${now}, NULL, NULL)
  `.execute(db);
  await sql`
    INSERT INTO projects (id, tenant_id, organization_id, key, name, description, position,
                          deleted_at, created_at, updated_at, created_by, updated_by)
    VALUES (${seed.projectId}, ${seed.tenantId}, ${seed.spaceId}, 'p1', 'First Project', NULL,
            1024, NULL, ${now}, ${now}, NULL, NULL)
  `.execute(db);
  await sql`
    INSERT INTO permissions (id, tenant_id, object_type, object_id, principal_type, principal_id,
                             role, created_at, updated_at, created_by, updated_by)
    VALUES (${seed.permissionId}, ${seed.tenantId}, 'organization', ${seed.spaceId}, 'user',
            ${seed.tenantId}, 'admin', ${now}, ${now}, NULL, NULL)
  `.execute(db);
  await sql`
    INSERT INTO import_jobs (id, tenant_id, source, target_type, target_id, status, log,
                             created_at, updated_at, created_by, updated_by)
    VALUES (${seed.importJobId}, ${seed.tenantId}, 'confluence', 'organization',
            ${seed.spaceId}, 'pending', NULL, ${now}, ${now}, NULL, NULL)
  `.execute(db);
  await sql`
    INSERT INTO restore_jobs (id, tenant_id, target_type, target_id, status, stage, log,
                              counts_json, pre_restore_backup, created_by, created_at, updated_at)
    VALUES (${seed.restoreJobId}, ${seed.tenantId}, 'organization', ${seed.spaceId}, 'queued',
            'users', NULL, NULL, NULL, NULL, ${now}, ${now})
  `.execute(db);
  return seed;
}

async function legacyLevelValues(db: Kysely<Database>): Promise<string[]> {
  const perms = await sql<{ t: string }>`
    SELECT object_type AS t FROM permissions
  `.execute(db);
  const imports = await sql<{ t: string }>`
    SELECT target_type AS t FROM import_jobs
  `.execute(db);
  const restores = await sql<{ t: string }>`
    SELECT target_type AS t FROM restore_jobs
  `.execute(db);
  return [...perms.rows, ...imports.rows, ...restores.rows].map((row) => row.t);
}

async function columnNames(db: Kysely<Database>, table: string): Promise<string[]> {
  const tables = await db.introspection.getTables();
  const found = tables.find((entry) => entry.name === table);
  return (found?.columns ?? []).map((column) => column.name);
}

async function expectRenamedData(db: Kysely<Database>, seed: LegacySeed) {
  return expectLegacyData(db, seed, 'space');
}

async function expectLegacyData(db: Kysely<Database>, seed: LegacySeed, levelValue: string) {
  const [orgRows, projectRows, levelRows] = await Promise.all([
    sql<{ id: string; name: string }>`SELECT id, name FROM ${sql.table(
      levelValue === 'space' ? 'spaces' : 'organizations',
    )}`.execute(db),
    sql<{ id: string; parent: string }>`
        SELECT id, ${sql.ref(levelValue === 'space' ? 'space_id' : 'organization_id')} AS parent
        FROM projects
      `.execute(db),
    legacyLevelValues(db),
  ] as const);
  expect([orgRows.rows, projectRows.rows, levelRows]).toEqual([
    [{ id: seed.spaceId, name: 'Alpha Org' }],
    [{ id: seed.projectId, parent: seed.spaceId }],
    [levelValue, levelValue, levelValue],
  ]);
}

describe('migration 0011 space_rename (PostgreSQL, with data)', () => {
  it('renames table, column, names and values without touching row data', async () => {
    const t = await testDb();
    const db = t.db;
    await spaceRename.down!(db); // rewind to the 0010 schema
    const seed = await seedLegacy(db);

    await spaceRename.up(db);

    const tables = await tableNames(db);
    expect(tables).toContain('spaces');
    expect(tables).not.toContain('organizations');
    const projectColumns = await columnNames(db, 'projects');
    expect(projectColumns).toContain('space_id');
    expect(projectColumns).not.toContain('organization_id');
    await expectRenamedData(db, seed);

    const names = (
      await sql<{ name: string }>`
        SELECT conname AS name FROM pg_constraint
        WHERE conrelid IN ('spaces'::regclass, 'projects'::regclass)
      `.execute(db)
    ).rows.map((row) => row.name);
    expect(names).toContain('spaces_tenant_key_unique');
    expect(names).toContain('projects_tenant_space_key_unique');
    expect(names).toContain('projects_space_id_fkey');
    const indexes = (
      await sql<{ name: string }>`
        SELECT indexname AS name FROM pg_indexes
        WHERE schemaname = current_schema()
      `.execute(db)
    ).rows.map((row) => row.name);
    expect(indexes).toContain('spaces_tenant_position_idx');
    expect(indexes).toContain('projects_tenant_space_position_idx');

    // Constraints still bite under their new names.
    await expect(
      sql`
        INSERT INTO projects (id, tenant_id, space_id, key, name, position, created_at, updated_at)
        VALUES (${newId()}, ${seed.tenantId}, ${seed.spaceId}, 'p1', 'Dup', 2048, ${nowMs()},
                ${nowMs()})
      `.execute(db),
    ).rejects.toThrow(uniqueViolation());
    await expect(
      sql`
        INSERT INTO projects (id, tenant_id, space_id, key, name, position, created_at, updated_at)
        VALUES (${newId()}, ${seed.tenantId}, 'no-such-space', 'p9', 'Ghost', 2048, ${nowMs()},
                ${nowMs()})
      `.execute(db),
    ).rejects.toThrow(foreignKeyViolation());

    // The renamed foreign key keeps its ON DELETE CASCADE rule (throwaway
    // rows: the seeded chain must survive for the round trip below).
    const tmpSpace = newId();
    const tmpProject = newId();
    await sql`
      INSERT INTO spaces (id, tenant_id, key, name, position, created_at, updated_at)
      VALUES (${tmpSpace}, ${seed.tenantId}, 'tmp', 'Throwaway', 4096, ${nowMs()}, ${nowMs()})
    `.execute(db);
    await sql`
      INSERT INTO projects (id, tenant_id, space_id, key, name, position, created_at, updated_at)
      VALUES (${tmpProject}, ${seed.tenantId}, ${tmpSpace}, 'tmp', 'Throwaway', 4096, ${nowMs()},
              ${nowMs()})
    `.execute(db);
    await sql`DELETE FROM spaces WHERE id = ${tmpSpace}`.execute(db);
    await expect(countRows(db, 'projects')).resolves.toBe(1);

    await spaceRename.down!(db);
    const backTables = await tableNames(db);
    expect(backTables).toContain('organizations');
    expect(backTables).not.toContain('spaces');
    await expectLegacyData(db, seed, 'organization');

    await spaceRename.up(db); // leave the schema at latest
  });
});

describe('migration 0011 space_rename (SQLite, with data)', () => {
  function sqliteDb() {
    return createDb(
      loadConfig({
        DATABASE_URL: 'sqlite::memory:',
        BASE_URL: 'https://wiki.example.com',
        SECRET_KEY: 'a'.repeat(32),
        LOG_LEVEL: 'fatal',
      }),
    );
  }

  async function indexList(db: Kysely<Database>): Promise<string[]> {
    const rows = await sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index'
    `.execute(db);
    return rows.rows.map((row) => row.name);
  }

  it('renames via portable ALTER statements and survives a down/up round trip', async () => {
    const handle = sqliteDb();
    try {
      await migrateToLatest(handle.db, { kind: handle.kind });
      const db = handle.db;
      await spaceRename.down!(db);
      const seed = await seedLegacy(db);

      await spaceRename.up(db);

      const tables = (
        await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`.execute(db)
      ).rows.map((row) => row.name);
      expect(tables).toContain('spaces');
      expect(tables).not.toContain('organizations');
      const projectColumns = await columnNames(db, 'projects');
      expect(projectColumns).toContain('space_id');
      expect(projectColumns).not.toContain('organization_id');
      const indexes = await indexList(db);
      expect(indexes).toContain('spaces_tenant_position_idx');
      expect(indexes).toContain('projects_tenant_space_position_idx');
      expect(indexes).not.toContain('projects_tenant_org_position_idx');
      await expectRenamedData(db, seed);

      await expect(
        sql`
          INSERT INTO projects (id, tenant_id, space_id, key, name, position, created_at,
                                updated_at)
          VALUES (${newId()}, ${seed.tenantId}, ${seed.spaceId}, 'p1', 'Dup', 2048, ${nowMs()},
                  ${nowMs()})
        `.execute(db),
      ).rejects.toThrow(/UNIQUE constraint failed/i);
      await expect(
        sql`
          INSERT INTO projects (id, tenant_id, space_id, key, name, position, created_at,
                                updated_at)
          VALUES (${newId()}, ${seed.tenantId}, 'no-such-space', 'p9', 'Ghost', 2048,
                  ${nowMs()}, ${nowMs()})
        `.execute(db),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/i);

      const tmpSpace = newId();
      const tmpProject = newId();
      await sql`
        INSERT INTO spaces (id, tenant_id, key, name, position, created_at, updated_at)
        VALUES (${tmpSpace}, ${seed.tenantId}, 'tmp', 'Throwaway', 4096, ${nowMs()}, ${nowMs()})
      `.execute(db);
      await sql`
        INSERT INTO projects (id, tenant_id, space_id, key, name, position, created_at,
                              updated_at)
        VALUES (${tmpProject}, ${seed.tenantId}, ${tmpSpace}, 'tmp', 'Throwaway', 4096,
                ${nowMs()}, ${nowMs()})
      `.execute(db);
      await sql`DELETE FROM spaces WHERE id = ${tmpSpace}`.execute(db);
      await expect(countRows(db, 'projects')).resolves.toBe(1);

      await spaceRename.down!(db);
      await expectLegacyData(db, seed, 'organization');
      await spaceRename.up(db);
    } finally {
      await handle.destroy();
    }
  });
});
