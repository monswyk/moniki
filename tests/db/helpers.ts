/**
 * Database harness for `npm run gate` and `npm run test:db` (cards 06, 08d, FIX-DB).
 *
 * Database-backed tests run against the development PostgreSQL server named
 * in /opt/data/secrets/moniki-dev.env — always the same `moniki` database,
 * never any other database and never any other server (rule u). `DATABASE_URL`
 * is REQUIRED; without it every database test fails with a message naming
 * that file (no silent skips). Run the gate as:
 *
 *   set -a; . /opt/data/secrets/moniki-dev.env; set +a; npm run gate
 *
 * SCHEMA ISOLATION: the first `testDb()` call of a test file creates the
 * schema `test_<timestamp>_<random>` inside that database; every connection
 * of the code under test pins its `search_path` to it through the libpq
 * `options` URL parameter. Nothing is ever created in schema `public`, and
 * concurrently running test files never see each other's objects. The schema
 * is dropped (CASCADE) when the file finishes (`afterAll`, also on failure);
 * the vitest global setup sweeps stale schemas and fails the run on leaks.
 * Tests never create or drop databases — `guardTestSql` turns any such
 * statement issued through a harness handle into an immediate error.
 *
 * Kysely looks up its migration bookkeeping tables by NAME across all schemas
 * of the connected database, so the harness hands the test schema to the
 * Migrator as `migrationTableSchema` (the lock table lives in the same
 * schema); see `createMigrator` in src/server/db/migrate.ts.
 *
 * Migrations run by default so each test starts on the current schema;
 * `{ migrate: false }` hands the (still empty) schema to tests that drive the
 * migration runner themselves. Handles are used one at a time per file — the
 * next call wipes the schema.
 */
import { randomBytes } from 'node:crypto';
import { afterAll } from 'vitest';
import {
  sql,
  type Kysely,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryExecutor,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
} from 'kysely';
import { Pool } from 'pg';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
import { createDb, type DatabaseHandle } from '../../src/server/db/index.js';
import { parseDatabaseUrl } from '../../src/server/db/dialect.js';
import { migrateToLatest } from '../../src/server/db/migrate.js';
import type { Database } from '../../src/server/db/schema.js';

/** Statements that test code may never issue (rule u: schema isolation). */
const FORBIDDEN_SQL = /\b(create|drop)\s+database\b/i;

/**
 * Guards every statement issued through the harness: schema isolation uses
 * `test_<timestamp>_<random>` schemas inside the moniki database and never
 * creates or drops databases.
 */
export function guardTestSql(sqlText: string): void {
  if (FORBIDDEN_SQL.test(sqlText)) {
    throw new Error(
      'test code must never create or drop databases — tests use schemas ' +
        'test_<timestamp>_<random> in the moniki database only ' +
        '(docs/rules/hermes-rules.md rule u).',
    );
  }
}

/** Rejects forbidden statements before the driver ever sees them. */
class ForbiddenSqlPlugin implements KyselyPlugin {
  constructor(private readonly executor: QueryExecutor) {}

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    const compiled = this.executor.compileQuery(args.node as RootOperationNode, args.queryId);
    guardTestSql(compiled.sql);
    return args.node as RootOperationNode;
  }

  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return args.result;
  }
}

export interface TestDbOptions {
  /** Apply all migrations to the fresh test schema; default true. */
  migrate?: boolean;
}

/** Test schema shared by the test file that imported this module. */
interface Scratch {
  /** Connection URL for the code under test: moniki with a pinned search_path. */
  appUrl: string;
  /** Name of the test schema (`test_<timestamp>_<random>`). */
  schemaName: string;
  /** Empties the schema so the next testDb() starts clean. */
  reset(): Promise<void>;
  /** Drops it for good and closes the harness connections. */
  dispose(): Promise<void>;
}

let scratch: Promise<Scratch> | undefined;

// Dropping the schema waits for the just-closed test pool backends to
// release their locks, which can take seconds over the network — well beyond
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
 * The PostgreSQL `DATABASE_URL` every database-backed test needs (the
 * development server). Missing or non-PostgreSQL values fail loudly with the
 * file to load credentials from; the URL itself is never echoed.
 */
export function requiredDatabaseUrl(): string {
  const configured = process.env.DATABASE_URL?.trim() ?? '';
  if (configured === '') {
    throw new Error(
      'DATABASE_URL is not set, but database tests run against the development ' +
        'PostgreSQL server only. Load the credentials first: ' +
        'set -a; . /opt/data/secrets/moniki-dev.env; set +a',
    );
  }
  if (parseDatabaseUrl(configured).kind !== 'postgres') {
    throw new Error(
      'DATABASE_URL must be a PostgreSQL connection string (postgres://… or postgresql://…); ' +
        'operation and tests use the development PostgreSQL server only (rule u).',
    );
  }
  return configured;
}

/** A migrated test schema plus the URL of a connection pinned to it. */
export type TestDatabase = DatabaseHandle & {
  /**
   * Connection URL of the migrated test schema (the moniki database with a
   * pinned `search_path`). A test that builds an app instance without
   * `deps.db` points `DATABASE_URL` at it, so the app opens its own pool on
   * the very same schema (card 23 needs a second app instance over the same
   * data).
   */
  readonly databaseUrl: string;
  /** Name of this file's `test_<timestamp>_<random>` schema. */
  readonly schemaName: string;
};

/** Opens a fresh test schema and migrates it (see the module docstring). */
export async function testDb(options: TestDbOptions = {}): Promise<TestDatabase> {
  scratch ??= openScratch(requiredDatabaseUrl());
  const active = await scratch;
  await active.reset();
  const handle = createDb(makeDbConfig(active.appUrl));
  const guarded = handle.db.withPlugin(new ForbiddenSqlPlugin(handle.db.getExecutor()));
  if (options.migrate !== false) {
    await migrateToLatest(guarded, { kind: handle.kind, schema: active.schemaName });
  }
  return Object.assign(handle, {
    db: guarded,
    databaseUrl: active.appUrl,
    schemaName: active.schemaName,
  });
}

/**
 * Matches a unique-constraint violation. Tests run against PostgreSQL only,
 * so this is the PostgreSQL driver wording ("duplicate key").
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

/** Names of all user tables of the test schema under test. */
export async function tableNames(db: Kysely<Database>): Promise<string[]> {
  const rows = await sql<{ name: string }>` ${sql.raw(TABLE_QUERY)} `.execute(db);
  return rows.rows.map((row) => row.name);
}

/** Names of all indexes of the test schema under test. */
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
function scratchSchemaName(): string {
  return `test_${Date.now()}_${randomBytes(3).toString('hex')}`;
}

function quotedIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Copy of `baseUrl` whose every connection pins its search_path to `schemaName`. */
function withSearchPath(baseUrl: string, schemaName: string): string {
  const url = new URL(baseUrl);
  url.searchParams.set('options', `-csearch_path=${schemaName}`);
  return url.toString();
}

/**
 * Creates the test schema inside the database that `databaseUrl` names — the
 * only objects tests may ever create (rule u; CREATE/DROP DATABASE appears
 * nowhere in the harness). The harness pool carries a short `lock_timeout` so
 * dropping the schema fails fast behind lingering connections instead of
 * blocking the afterAll hook; `dispose` retries it.
 */
async function openScratch(databaseUrl: string): Promise<Scratch> {
  const ddlUrl = new URL(databaseUrl);
  ddlUrl.searchParams.set('options', '-clock_timeout=250');
  const ddl = new Pool({ connectionString: ddlUrl.toString(), max: 1 });

  const schemaName = scratchSchemaName();
  const createSchema = `create schema ${quotedIdentifier(schemaName)}`;
  const dropSchema = `drop schema if exists ${quotedIdentifier(schemaName)} cascade`;
  guardTestSql(createSchema);
  try {
    await ddl.query(createSchema);
  } catch (err) {
    await ddl.end();
    throw new Error(
      `test harness could not create schema "${schemaName}": ${(err as Error).message}`,
    );
  }

  const appUrl = withSearchPath(databaseUrl, schemaName);

  // A dedicated single connection inside the test schema; a terminated
  // backend must not crash the test process.
  const work = new Pool({ connectionString: appUrl, max: 1 });
  work.on('error', () => undefined);

  return {
    appUrl,
    schemaName,
    reset: async () => {
      await work.query(dropSchema);
      await work.query(createSchema);
    },
    dispose: async () => {
      // Close the harness's own connection into the schema first.
      await work.end().catch(() => undefined);
      try {
        // Over the network the backends of just-destroyed test pools can
        // linger for a moment and hold locks; the ddl pool's lock_timeout
        // fails each attempt quickly, so retry until the locks are gone.
        for (let attempt = 1; ; attempt += 1) {
          try {
            await ddl.query(dropSchema);
            break;
          } catch (err) {
            if (attempt >= 60) {
              throw err;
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
