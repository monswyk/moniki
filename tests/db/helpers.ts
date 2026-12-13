/**
 * Database harness for `npm run test:db` (card 06).
 *
 * `testDb()` opens the database under test:
 * - `TEST_DATABASE_URL` unset or blank (the `npm run gate` default):
 *   SQLite in memory, fresh per call.
 * - PostgreSQL: one scratch SCHEMA per test file with a random name inside
 *   the database the URL points at; MySQL/MariaDB: one scratch DATABASE.
 *   The location is created once per file, emptied again before every
 *   `testDb()` call, and dropped when the file finishes.
 *
 * Migrations run by default so each test starts on the current schema;
 * `{ migrate: false }` hands the (still empty) database to tests that drive
 * the migration runner themselves. Handles are used one at a time per file —
 * the next call wipes the scratch location.
 */
import { randomBytes } from 'node:crypto';
import { afterAll } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { createConnection, type Connection } from 'mysql2/promise';
import { Pool } from 'pg';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
import type { DatabaseKind } from '../../src/server/db/index.js';
import { createDb, type DatabaseHandle } from '../../src/server/db/index.js';
import { parseDatabaseUrl, type ParsedDatabaseUrl } from '../../src/server/db/dialect.js';
import { migrateToLatest } from '../../src/server/db/migrate.js';
import type { Database } from '../../src/server/db/schema.js';

export interface TestDbOptions {
  /** Apply all migrations to the fresh database; default true. */
  migrate?: boolean;
}

type ServerTarget = Extract<ParsedDatabaseUrl, { kind: 'postgres' | 'mysql' }>;

/** Scratch location shared by the test file that imported this module. */
interface Scratch {
  /** Connection URL for the code under test, pointing at the scratch location. */
  appUrl: string;
  /** Empties the scratch location so the next testDb() starts clean. */
  reset(): Promise<void>;
  /** Drops it for good and closes the admin connection. */
  dispose(): Promise<void>;
}

let scratch: Promise<Scratch> | undefined;

afterAll(async () => {
  if (scratch === undefined) {
    return;
  }
  const active = await scratch;
  scratch = undefined;
  await active.dispose();
});

/** Opens a fresh database and migrates it (see the module docstring). */
export async function testDb(options: TestDbOptions = {}): Promise<DatabaseHandle> {
  const configured = process.env.TEST_DATABASE_URL?.trim() ?? '';
  const target = parseDatabaseUrl(configured === '' ? 'sqlite::memory:' : configured);

  if (target.kind === 'sqlite') {
    const handle = createDb(makeDbConfig(configured === '' ? 'sqlite::memory:' : configured));
    if (options.migrate !== false) {
      await migrateToLatest(handle.db, { kind: handle.kind });
    }
    return handle;
  }

  scratch ??= openScratch(target);
  const active = await scratch;
  await active.reset();
  const handle = createDb(makeDbConfig(active.appUrl));
  if (options.migrate !== false) {
    await migrateToLatest(handle.db, { kind: handle.kind });
  }
  return handle;
}

/**
 * Matches a unique-constraint violation in the given dialect. The tests all
 * assert "the second identical insert is rejected"; only the driver wording
 * differs ("UNIQUE constraint failed" / "duplicate key" / "Duplicate entry").
 */
export function uniqueViolation(kind: DatabaseKind): RegExp {
  switch (kind) {
    case 'postgres':
      return /duplicate key/i;
    case 'mysql':
      return /duplicate entry|er_dup_entry/i;
    default:
      return /unique constraint failed/i;
  }
}

/** Matches a foreign-key violation in the given dialect. */
export function foreignKeyViolation(kind: DatabaseKind): RegExp {
  switch (kind) {
    case 'postgres':
      return /violates foreign key constraint/i;
    case 'mysql':
      return /foreign key constraint fails|er_foreign_key/i;
    default:
      return /foreign key constraint failed/i;
  }
}

// Introspection per dialect, all returning the same `name` column the tests
// assert on. These are constant queries over catalog views — no user input.
const TABLE_QUERY: Record<DatabaseKind, string> = {
  sqlite: "select name from sqlite_master where type = 'table' order by name",
  postgres:
    'select table_name as name from information_schema.tables where table_schema = current_schema() order by table_name',
  mysql:
    'select table_name as name from information_schema.tables where table_schema = database() order by table_name',
};

const INDEX_QUERY: Record<DatabaseKind, string> = {
  sqlite: "select name from sqlite_master where type = 'index' order by name",
  postgres:
    'select indexname as name from pg_indexes where schemaname = current_schema() order by indexname',
  mysql:
    'select distinct index_name as name from information_schema.statistics where table_schema = database() order by index_name',
};

/** Names of all user tables of the database under test. */
export async function tableNames(db: Kysely<Database>, kind: DatabaseKind): Promise<string[]> {
  const rows = await sql<{ name: string }>` ${sql.raw(TABLE_QUERY[kind])} `.execute(db);
  return rows.rows.map((row) => row.name);
}

/** Names of all indexes of the database under test. */
export async function indexNames(db: Kysely<Database>, kind: DatabaseKind): Promise<string[]> {
  const rows = await sql<{ name: string }>` ${sql.raw(INDEX_QUERY[kind])} `.execute(db);
  return rows.rows.map((row) => row.name);
}

/** Row count of `table`, normalised (PostgreSQL returns counts as strings). */
export async function countRows(db: Kysely<Database>, table: string): Promise<number> {
  // Table names come from the test files, never from user input.
  const rows = await sql<{
    n: number | string;
  }>`select count(*) as n from ${sql.table(table)}`.execute(db);
  return Number(rows.rows[0]?.n ?? 0);
}

function makeDbConfig(databaseUrl: string): AppConfig {
  return loadConfig({
    DATABASE_URL: databaseUrl,
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  });
}

/** hex-only, lowercase: a valid, collision-safe identifier in both dialects. */
function scratchName(): string {
  return `moniki_test_${randomBytes(4).toString('hex')}`;
}

async function openScratch(target: ServerTarget): Promise<Scratch> {
  return target.kind === 'postgres'
    ? openPostgresScratch(target.url)
    : openMysqlScratch(target.url);
}

// The interpolated names are generated by scratchName() above (hex only),
// never derived from input; dialects have no placeholders for identifiers
// in CREATE/DROP statements.
async function openPostgresScratch(adminUrl: string): Promise<Scratch> {
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  const name = scratchName();
  await admin.query(`create schema ${name}`);

  const app = new URL(adminUrl);
  // options=-csearch_path=… makes every pooled connection use the schema.
  app.searchParams.append('options', `-csearch_path=${name}`);

  return {
    appUrl: app.toString(),
    reset: async () => {
      await admin.query(`drop schema if exists ${name} cascade`);
      await admin.query(`create schema ${name}`);
    },
    dispose: async () => {
      try {
        await admin.query(`drop schema if exists ${name} cascade`);
      } finally {
        await admin.end();
      }
    },
  };
}

async function openMysqlScratch(adminUrl: string): Promise<Scratch> {
  const admin: Connection = await createConnection({ uri: adminUrl });
  const name = scratchName();
  const create = () => admin.query(`create database \`${name}\` character set utf8mb4`);
  await create();

  const app = new URL(adminUrl);
  app.pathname = `/${name}`;

  return {
    appUrl: app.toString(),
    reset: async () => {
      await admin.query(`drop database if exists \`${name}\``);
      await create();
    },
    dispose: async () => {
      try {
        await admin.query(`drop database if exists \`${name}\``);
      } finally {
        await admin.end();
      }
    },
  };
}
