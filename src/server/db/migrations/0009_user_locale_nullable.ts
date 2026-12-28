import type { Kysely } from 'kysely';
import { sql, SqliteAdapter } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { Database } from '../schema.js';

/**
 * `users.locale` becomes nullable (card E2): NULL means "no personal
 * language choice" so the spec 07 order applies fully — user choice, else
 * the instance default of card E1, else the browser language, else English.
 * Existing `en` values become NULL: the account page did not exist before
 * this card, so an `en` row can only come from the old column default,
 * never from a real user choice.
 *
 * SQLite branch (fixed while testing card S1, which requires running the
 * whole migration chain on SQLite): SQLite has no `ALTER COLUMN ... DROP
 * NOT NULL` or `DROP DEFAULT` — the statement this migration issued there
 * was a syntax error and broke every fresh SQLite install from 0009 on. The
 * documented SQLite way is the create-copy-drop rebuild of the single
 * `users` table. It is safe here: `users` has no outgoing foreign keys, and
 * while the swap runs `PRAGMA foreign_keys = OFF` keeps the incoming keys of
 * child tables (which keep referring to the name `users`) untouched; row
 * data, ids and the stored DDL are carried over verbatim — only the
 * `locale` column definition is rewritten. No SQLite database can have
 * applied the old broken form of this migration (it always failed), so the
 * branch cannot diverge from any existing state; the PostgreSQL/MySQL
 * statements are unchanged.
 */

/** Reads the live CREATE TABLE statement of `users` from the SQLite catalog. */
async function usersDdl(db: Kysely<Database>): Promise<string> {
  const rows = await sql<{ sql: string | null }>`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'
  `.execute(db);
  const ddl = rows.rows[0]?.sql;
  if (typeof ddl !== 'string') {
    throw new Error('users table not found in sqlite_master');
  }
  return ddl;
}

/** Rewrites only the `locale` column definition of the captured DDL. */
function transformLocale(ddl: string, nullable: boolean): string {
  let out = ddl;
  if (nullable) {
    out = out.replace(/("locale"[^,]*?)\s+default\s+'en'/i, '$1');
    out = out.replace(/("locale"[^,]*?)\s+not\s+null/i, '$1');
    if (out === ddl) {
      throw new Error(`locale column not in expected shape: ${ddl}`);
    }
  } else {
    out = out.replace(/("locale"\s+varchar\(10\))(?!\s+not\s+null)/i, "$1 default 'en' not null");
    if (out === ddl) {
      throw new Error(`locale column not in expected shape: ${ddl}`);
    }
  }
  return out.replace(/create table\s+"?users"?/i, 'CREATE TABLE "users__e2"');
}

/** Recreates `users` with `locale` nullable (up) or restored (down). */
async function rebuildUsersSqlite(db: Kysely<Database>, nullable: boolean): Promise<void> {
  const ddl = transformLocale(await usersDdl(db), nullable);
  const columns = (
    await sql<{ name: string }>`SELECT name FROM pragma_table_info('users')`.execute(db)
  ).rows.map((row) => row.name);
  const columnList = sql.join(
    columns.map((name) => sql.ref(name)),
    sql`, `,
  );

  // foreign_keys cannot be toggled inside a transaction; every statement of
  // this migration runs in autocommit anyway (the migrator does not wrap
  // SQLite migrations in a transaction).
  await sql`PRAGMA foreign_keys = OFF`.execute(db);
  try {
    await sql.raw(ddl).execute(db);
    await sql`
      INSERT INTO users__e2 (${columnList}) SELECT ${columnList} FROM users
    `.execute(db);
    await sql`DROP TABLE users`.execute(db);
    await sql`ALTER TABLE users__e2 RENAME TO users`.execute(db);
  } finally {
    await sql`PRAGMA foreign_keys = ON`.execute(db);
  }
}

async function up(db: Kysely<Database>): Promise<void> {
  if (db.getExecutor().adapter instanceof SqliteAdapter) {
    await rebuildUsersSqlite(db, true);
  } else {
    await db.schema
      .alterTable('users')
      .alterColumn('locale', (col) => col.dropNotNull())
      .execute();
    await db.schema
      .alterTable('users')
      .alterColumn('locale', (col) => col.dropDefault())
      .execute();
  }
  await db.updateTable('users').set({ locale: null }).where('locale', '=', 'en').execute();
}

/** Restores the pre-E2 shape: NULL rows fall back to the built-in `en`. */
async function down(db: Kysely<Database>): Promise<void> {
  await db.updateTable('users').set({ locale: 'en' }).where('locale', 'is', null).execute();
  if (db.getExecutor().adapter instanceof SqliteAdapter) {
    await rebuildUsersSqlite(db, false);
  } else {
    await db.schema
      .alterTable('users')
      .alterColumn('locale', (col) => col.setNotNull())
      .execute();
  }
}

export const migration: Migration = { up, down };
