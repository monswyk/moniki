import type { Kysely } from 'kysely';
import { MysqlAdapter, sql, SqliteAdapter } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { Database } from '../schema.js';

/**
 * Card S1: the hierarchy level `organization` is renamed to `Space` (the
 * tenant already is the organization). The table `organizations` becomes
 * `spaces`, `projects.organization_id` becomes `space_id`, the derived
 * constraint and index names follow, and the stored level values
 * (`permissions.object_type`, `import_jobs.target_type`,
 * `restore_jobs.target_type`) change from `'organization'` to `'space'`.
 * Row data and ids stay untouched.
 *
 * The core renames are one portable statement each: `ALTER TABLE ... RENAME
 * TO` and `ALTER TABLE ... RENAME COLUMN` work identically on PostgreSQL,
 * MySQL/MariaDB and SQLite (SQLite >= 3.25, MySQL >= 8.0.3, MariaDB >=
 * 10.5.2) and automatically rewrite dependent definitions (foreign keys and
 * indexes pointing at the renamed table or column). Create-copy-drop is
 * deliberately NOT used: dropping `projects` would cascade through the
 * `ON DELETE CASCADE` edges of every child table on SQLite (data loss) and
 * PostgreSQL would refuse to drop a referenced parent at all.
 *
 * Naming the derived objects is the only part the dialects spell
 * differently:
 * - PostgreSQL renames constraints and indexes directly; the foreign key
 *   created without an explicit name in 0002 is deterministically named
 *   `projects_organization_id_fkey` there and is renamed with the rest.
 * - MySQL exposes that foreign key under a generated name (`projects_ibfk_N`)
 *   and cannot rename it, so it is dropped (name looked up in
 *   information_schema) and recreated as `projects_space_id_fkey` with the
 *   same `ON DELETE CASCADE` rule. Unique constraints are unique indexes
 *   there and rename via `RENAME INDEX`.
 * - SQLite can neither rename nor drop a constraint without rebuilding the
 *   table, so the two plain indexes are recreated under their new names
 *   (dropping or creating an index never touches row data) while the UNIQUE
 *   constraint LABELS stay as stored in the table DDL
 *   (`organizations_tenant_key_unique`, `projects_tenant_org_key_unique`).
 *   This is a deliberate, documented dialect boundary (card S1 review
 *   round 1): a safe rebuild via the 0009 pattern (`PRAGMA
 *   foreign_keys=OFF`, copy, drop, rename, `foreign_key_check`) would be
 *   technically possible, but rebuilding the two parent tables of the
 *   whole hierarchy mid-migration only to change inert label strings —
 *   no dialect, query or behaviour ever reads them; the enforced columns
 *   ARE renamed — adds data-integrity risk for zero behavioural gain.
 *   Behaviour stays identical on every dialect.
 */

interface IndexRename {
  readonly oldName: string;
  readonly newName: string;
  readonly oldTable: string;
  readonly newTable: string;
  readonly oldColumns: readonly string[];
  readonly newColumns: readonly string[];
}

const INDEX_RENAMES: readonly IndexRename[] = [
  {
    oldName: 'organizations_tenant_position_idx',
    newName: 'spaces_tenant_position_idx',
    oldTable: 'organizations',
    newTable: 'spaces',
    oldColumns: ['tenant_id', 'position'],
    newColumns: ['tenant_id', 'position'],
  },
  {
    oldName: 'projects_tenant_org_position_idx',
    newName: 'projects_tenant_space_position_idx',
    oldTable: 'projects',
    newTable: 'projects',
    oldColumns: ['tenant_id', 'organization_id', 'position'],
    newColumns: ['tenant_id', 'space_id', 'position'],
  },
];

/** Columns holding the hierarchy level as a value (polymorphic, no FK). */
const LEVEL_VALUE_COLUMNS: ReadonlyArray<{ table: string; column: string }> = [
  { table: 'permissions', column: 'object_type' },
  { table: 'import_jobs', column: 'target_type' },
  { table: 'restore_jobs', column: 'target_type' },
];

async function renameTable(db: Kysely<Database>, from: string, to: string): Promise<void> {
  await sql`ALTER TABLE ${sql.table(from)} RENAME TO ${sql.table(to)}`.execute(db);
}

async function renameColumn(
  db: Kysely<Database>,
  table: string,
  from: string,
  to: string,
): Promise<void> {
  await sql`ALTER TABLE ${sql.table(table)} RENAME COLUMN ${sql.ref(from)} TO ${sql.ref(
    to,
  )}`.execute(db);
}

/** Drops the projects foreign key on `column`; MySQL cannot rename a
 *  column while such a key exists and has no rename for the key itself. */
async function dropProjectsForeignKey(db: Kysely<Database>, column: string): Promise<void> {
  const found = await sql<{ name: string }>`
    SELECT tc.CONSTRAINT_NAME AS name
    FROM information_schema.TABLE_CONSTRAINTS tc
    JOIN information_schema.KEY_COLUMN_USAGE kcu
      ON  kcu.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
      AND kcu.TABLE_SCHEMA = tc.TABLE_SCHEMA
      AND kcu.TABLE_NAME = tc.TABLE_NAME
    WHERE tc.TABLE_SCHEMA = DATABASE()
      AND tc.TABLE_NAME = 'projects'
      AND tc.CONSTRAINT_TYPE = 'FOREIGN KEY'
      AND kcu.COLUMN_NAME = ${column}
  `.execute(db);
  const name = found.rows[0]?.name;
  if (name !== undefined) {
    await sql`ALTER TABLE ${sql.table('projects')} DROP FOREIGN KEY ${sql.ref(name)}`.execute(db);
  }
}

/** Recreates the projects parent key with the explicit target name. */
async function addProjectsForeignKey(
  db: Kysely<Database>,
  column: string,
  parentTable: string,
  constraintName: string,
): Promise<void> {
  await sql`ALTER TABLE ${sql.table('projects')} ADD CONSTRAINT ${sql.id(
    constraintName,
  )} FOREIGN KEY (${sql.ref(column)}) REFERENCES ${sql.table(parentTable)} (${sql.ref(
    'id',
  )}) ON DELETE CASCADE`.execute(db);
}

/** SQLite: index objects are droppable and creatable — the only portable
 *  way to change their names there. */
async function recreateIndexes(
  db: Kysely<Database>,
  renames: readonly IndexRename[],
  forward: boolean,
): Promise<void> {
  for (const index of renames) {
    const dropName = forward ? index.oldName : index.newName;
    const createName = forward ? index.newName : index.oldName;
    const table = forward ? index.newTable : index.oldTable;
    const columns = forward ? index.newColumns : index.oldColumns;
    await sql`DROP INDEX IF EXISTS ${sql.ref(dropName)}`.execute(db);
    await sql`CREATE INDEX ${sql.id(createName)} ON ${sql.table(table)} (${sql.join(
      columns.map((c) => sql.ref(c)),
    )})`.execute(db);
  }
}

async function updateLevelValues(db: Kysely<Database>, from: string, to: string): Promise<void> {
  for (const { table, column } of LEVEL_VALUE_COLUMNS) {
    await sql`UPDATE ${sql.table(table)} SET ${sql.ref(column)} = ${to} WHERE ${sql.ref(
      column,
    )} = ${from}`.execute(db);
  }
}

async function up(db: Kysely<Database>): Promise<void> {
  const adapter = db.getExecutor().adapter;
  const isSqlite = adapter instanceof SqliteAdapter;
  const isMysql = adapter instanceof MysqlAdapter;

  if (isMysql) {
    await dropProjectsForeignKey(db, 'organization_id');
  }
  await renameTable(db, 'organizations', 'spaces');
  await renameColumn(db, 'projects', 'organization_id', 'space_id');

  if (isSqlite) {
    await recreateIndexes(db, INDEX_RENAMES, true);
  } else {
    if (isMysql) {
      await sql`ALTER TABLE ${sql.table('spaces')} RENAME INDEX organizations_tenant_key_unique TO spaces_tenant_key_unique`.execute(
        db,
      );
      await sql`ALTER TABLE ${sql.table('projects')} RENAME INDEX projects_tenant_org_key_unique TO projects_tenant_space_key_unique`.execute(
        db,
      );
      await addProjectsForeignKey(db, 'space_id', 'spaces', 'projects_space_id_fkey');
    } else {
      await sql`ALTER TABLE ${sql.table('spaces')} RENAME CONSTRAINT organizations_tenant_key_unique TO spaces_tenant_key_unique`.execute(
        db,
      );
      await sql`ALTER TABLE ${sql.table('projects')} RENAME CONSTRAINT projects_tenant_org_key_unique TO projects_tenant_space_key_unique`.execute(
        db,
      );
      await sql`ALTER TABLE ${sql.table('projects')} RENAME CONSTRAINT projects_organization_id_fkey TO projects_space_id_fkey`.execute(
        db,
      );
      for (const index of INDEX_RENAMES) {
        await sql`ALTER INDEX ${sql.ref(index.oldName)} RENAME TO ${sql.id(index.newName)}`.execute(
          db,
        );
      }
    }
  }

  await updateLevelValues(db, 'organization', 'space');
}

async function down(db: Kysely<Database>): Promise<void> {
  const adapter = db.getExecutor().adapter;
  const isSqlite = adapter instanceof SqliteAdapter;
  const isMysql = adapter instanceof MysqlAdapter;

  await updateLevelValues(db, 'space', 'organization');
  if (isMysql) {
    await sql`ALTER TABLE ${sql.table('projects')} DROP FOREIGN KEY projects_space_id_fkey`.execute(
      db,
    );
  }
  if (!isSqlite) {
    for (const index of INDEX_RENAMES) {
      if (isMysql) {
        await sql`ALTER TABLE ${sql.table(index.newTable)} RENAME INDEX ${sql.ref(
          index.newName,
        )} TO ${sql.id(index.oldName)}`.execute(db);
      } else {
        await sql`ALTER INDEX ${sql.ref(index.newName)} RENAME TO ${sql.id(index.oldName)}`.execute(
          db,
        );
      }
    }
    if (isMysql) {
      await sql`ALTER TABLE ${sql.table('spaces')} RENAME INDEX spaces_tenant_key_unique TO organizations_tenant_key_unique`.execute(
        db,
      );
      await sql`ALTER TABLE ${sql.table('projects')} RENAME INDEX projects_tenant_space_key_unique TO projects_tenant_org_key_unique`.execute(
        db,
      );
    } else {
      await sql`ALTER TABLE ${sql.table('projects')} RENAME CONSTRAINT projects_space_id_fkey TO projects_organization_id_fkey`.execute(
        db,
      );
      await sql`ALTER TABLE ${sql.table('projects')} RENAME CONSTRAINT projects_tenant_space_key_unique TO projects_tenant_org_key_unique`.execute(
        db,
      );
      await sql`ALTER TABLE ${sql.table('spaces')} RENAME CONSTRAINT spaces_tenant_key_unique TO organizations_tenant_key_unique`.execute(
        db,
      );
    }
  }

  await renameColumn(db, 'projects', 'space_id', 'organization_id');
  await renameTable(db, 'spaces', 'organizations');

  if (isSqlite) {
    await recreateIndexes(db, INDEX_RENAMES, false);
  } else if (isMysql) {
    // MySQL regenerates the key name here; the rule (CASCADE) is preserved.
    await sql`ALTER TABLE ${sql.table('projects')} ADD FOREIGN KEY (${sql.ref(
      'organization_id',
    )}) REFERENCES ${sql.table('organizations')} (${sql.ref('id')}) ON DELETE CASCADE`.execute(db);
  }
}

export const migration: Migration = { up, down };
