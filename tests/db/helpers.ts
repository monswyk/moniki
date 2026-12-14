/**
 * Database harness for `npm run gate` and `npm run test:db` (cards 06, 08d).
 *
 * Database-backed tests run against PostgreSQL only — operation and tests use
 * PostgreSQL (decision of card 08d). `DATABASE_URL` is REQUIRED; without it
 * every database test fails with a message naming /opt/data/secrets/moniki.env
 * (no silent skips). Run the gate as:
 *
 *   set -a; . /opt/data/secrets/moniki.env; set +a; npm run gate
 *
 * The first `testDb()` call of a test file creates a scratch DATABASE
 * `moniki_test_<timestamp>_<random>` (through the maintenance database
 * `postgres`, owned by the connecting role) and points every pooled
 * connection of the code under test at it. A whole database per file is
 * deliberate: Kysely's migrator looks for its bookkeeping tables by NAME
 * across all schemas of the connected database, so scratch SCHEMAS inside one
 * shared database would let concurrently running test files see each other's
 * `kysely_migration` tables and skip creating their own.
 *
 * The scratch database is emptied before every further `testDb()` call (drop
 * and recreate schema `public`) and dropped for good when the file finishes
 * (`afterAll`, also on failure, via `drop database … with (force)`). The
 * target database of `DATABASE_URL` never receives test data and stays empty
 * for productive use.
 *
 * Migrations run by default so each test starts on the current schema;
 * `{ migrate: false }` hands the (still empty) database to tests that drive
 * the migration runner themselves. Handles are used one at a time per file —
 * the next call wipes the scratch database.
 */
import { randomBytes } from 'node:crypto';
import { afterAll } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { Pool } from 'pg';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
import {
  createDb,
  ensurePostgresDatabase,
  type DatabaseHandle,
} from '../../src/server/db/index.js';
import { parseDatabaseUrl } from '../../src/server/db/dialect.js';
import { migrateToLatest } from '../../src/server/db/migrate.js';
import type { Database } from '../../src/server/db/schema.js';

export interface TestDbOptions {
  /** Apply all migrations to the fresh scratch database; default true. */
  migrate?: boolean;
}

/** Scratch database shared by the test file that imported this module. */
interface Scratch {
  /** Connection URL for the code under test, pointing at the scratch database. */
  appUrl: string;
  /** Empties the scratch database so the next testDb() starts clean. */
  reset(): Promise<void>;
  /** Drops it for good and closes the harness connections. */
  dispose(): Promise<void>;
}

let scratch: Promise<Scratch> | undefined;

// Disposing waits for the scratch database to be free of just-closed test
// pool backends, which can take a few seconds over the network — well beyond
// the default 10s hook timeout on big files. 60s is the hard ceiling.
afterAll(async () => {
  if (scratch === undefined) {
    return;
  }
  const active = await scratch;
  scratch = undefined;
  await active.dispose();
}, 60_000);

/**
 * The PostgreSQL `DATABASE_URL` every database-backed test needs. Missing or
 * non-PostgreSQL values fail loudly with the file to load credentials from;
 * the URL itself is never echoed.
 */
export function requiredDatabaseUrl(): string {
  const configured = process.env.DATABASE_URL?.trim() ?? '';
  if (configured === '') {
    throw new Error(
      'DATABASE_URL is not set, but database tests run against PostgreSQL only. ' +
        'Load the credentials first: set -a; . /opt/data/secrets/moniki.env; set +a',
    );
  }
  if (parseDatabaseUrl(configured).kind !== 'postgres') {
    throw new Error(
      'DATABASE_URL must be a PostgreSQL connection string (postgres://… or postgresql://…); ' +
        'operation and tests use PostgreSQL only (card 08d).',
    );
  }
  return configured;
}

/** A test database plus the URL of its scratch database. */
export type TestDatabase = DatabaseHandle & {
  /**
   * Connection URL of the migrated scratch database. A test that builds an
   * app instance without `deps.db` points `DATABASE_URL` at it, so the app
   * opens its own pool on the same scratch database (card 23 needs a second
   * app instance over the same data).
   */
  readonly databaseUrl: string;
};

/** Opens a fresh scratch database and migrates it (see the module docstring). */
export async function testDb(options: TestDbOptions = {}): Promise<TestDatabase> {
  scratch ??= openScratch(requiredDatabaseUrl());
  const active = await scratch;
  await active.reset();
  const handle = createDb(makeDbConfig(active.appUrl));
  if (options.migrate !== false) {
    await migrateToLatest(handle.db, { kind: handle.kind });
  }
  return Object.assign(handle, { databaseUrl: active.appUrl });
}

/**
 * Matches a unique-constraint violation. Tests run against PostgreSQL only
 * (card 08d), so this is the PostgreSQL driver wording ("duplicate key").
 */
export function uniqueViolation(): RegExp {
  return /duplicate key/i;
}

/** Matches a foreign-key violation (PostgreSQL driver wording). */
export function foreignKeyViolation(): RegExp {
  return /violates foreign key constraint/i;
}

// Introspection over catalog views scoped to the connection's schema.
// These are constant queries over catalog views — no user input.
const TABLE_QUERY =
  'select table_name as name from information_schema.tables ' +
  'where table_schema = current_schema() order by table_name';

const INDEX_QUERY =
  'select indexname as name from pg_indexes where schemaname = current_schema() order by indexname';

/** Names of all user tables of the scratch database under test. */
export async function tableNames(db: Kysely<Database>): Promise<string[]> {
  const rows = await sql<{ name: string }>` ${sql.raw(TABLE_QUERY)} `.execute(db);
  return rows.rows.map((row) => row.name);
}

/** Names of all indexes of the scratch database under test. */
export async function indexNames(db: Kysely<Database>): Promise<string[]> {
  const rows = await sql<{ name: string }>` ${sql.raw(INDEX_QUERY)} `.execute(db);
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

/** Lowercase letters, digits and underscores only: a valid, collision-safe name. */
function scratchName(): string {
  return `moniki_test_${Date.now()}_${randomBytes(3).toString('hex')}`;
}

function quotedIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Creates the scratch database. The target database of `DATABASE_URL` is
 * ensured first through the production code path (ensurePostgresDatabase), so
 * the first gate run against a fresh server works without manual setup.
 */
async function openScratch(adminUrl: string): Promise<Scratch> {
  await ensurePostgresDatabase(adminUrl);

  const maintenance = new URL(adminUrl);
  maintenance.pathname = '/postgres';
  const ddl = new Pool({ connectionString: maintenance.toString(), max: 1 });

  const ownerRow = await ddl.query('select current_user as me');
  const owner = String(ownerRow.rows[0]?.me ?? '');
  const name = scratchName();
  try {
    await ddl.query(
      `create database ${quotedIdentifier(name)} with owner ${quotedIdentifier(owner)}`,
    );
  } catch (err) {
    await ddl.end();
    throw new Error(
      `test harness could not create scratch database "${name}": ${(err as Error).message}`,
    );
  }

  const app = new URL(adminUrl);
  app.pathname = `/${name}`;
  const appUrl = app.toString();

  // A dedicated single connection inside the scratch database; a terminated
  // backend (drop database … with (force)) must not crash the test process.
  const work = new Pool({ connectionString: appUrl, max: 1 });
  work.on('error', () => undefined);

  return {
    appUrl,
    reset: async () => {
      await work.query('drop schema if exists public cascade');
      await work.query('create schema public');
    },
    dispose: async () => {
      // Close the harness's own connection into the scratch database first.
      await work.end().catch(() => undefined);
      try {
        // Over the network the backends of just-destroyed test pools can
        // linger for a moment; retry the plain drop until all have left and
        // only force-drop on genuinely leaked handles after the retry budget.
        for (let attempt = 1; ; attempt += 1) {
          try {
            await ddl.query(`drop database ${quotedIdentifier(name)}`);
            break;
          } catch (err) {
            const inUse = (err as { code?: string }).code === '55006';
            if (!inUse || attempt >= 60) {
              await ddl.query(`drop database if exists ${quotedIdentifier(name)} with (force)`);
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
      } finally {
        await ddl.end().catch(() => undefined);
      }
    },
  };
}
