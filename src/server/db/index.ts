import SqliteDatabase from 'better-sqlite3';
import {
  Kysely,
  MysqlDialect,
  OperationNodeTransformer,
  PostgresAdapter,
  PostgresDialect,
  PostgresDriver,
  PostgresIntrospector,
  PostgresQueryCompiler,
  SqliteDialect,
  type DatabaseIntrospector,
  type Dialect,
  type DialectAdapter,
  type Driver,
  type KyselyPlugin,
  type PostgresDialectConfig,
  type PrimitiveValueListNode,
  type QueryCompiler,
  type QueryId,
  type ValueNode,
} from 'kysely';
import { createPool } from 'mysql2/promise';
import { Pool, types as pgTypes } from 'pg';
import type { AppConfig } from '../config.js';
import { type ParsedDatabaseUrl, parseDatabaseUrl } from './dialect.js';
import type { MigrationLog } from './migrate.js';
import type { Database } from './schema.js';

export type DatabaseKind = ParsedDatabaseUrl['kind'];

/** A live database: the Kysely handle plus the lifecycle that owns it. */
export interface DatabaseHandle {
  readonly db: Kysely<Database>;
  readonly kind: DatabaseKind;
  /**
   * PostgreSQL handles only: creates the database named in the connection URL
   * when it does not exist yet (first start), so migrations can run right
   * after (see {@link ensurePostgresDatabase}). Undefined for other kinds.
   */
  readonly ensureDatabase?: (log?: MigrationLog) => Promise<void>;
  /**
   * PostgreSQL handles only: the schema the connection URL pins via the libpq
   * `options` parameter (e.g. `options=-csearch_path=test_x`). The migrator's
   * bookkeeping tables follow it (see `createMigrator`), so schema-isolated
   * test connections sharing one database never see each other's
   * `kysely_migration`. Undefined for plain URLs — every production URL —
   * where Kysely's default behaviour applies.
   */
  readonly migrationSchema?: string;
  /** Ends the pool or closes the file; safe to call more than once. */
  destroy(): Promise<void>;
}

/** What the `open*` functions produce before `createDb` attaches `destroy`. */
type OpenedDatabase = Omit<DatabaseHandle, 'destroy'>;

type PostgresTarget = Extract<ParsedDatabaseUrl, { kind: 'postgres' }>;
type MysqlTarget = Extract<ParsedDatabaseUrl, { kind: 'mysql' }>;

/** Instance type of the better-sqlite3 constructor export. */
export type SqliteConnection = SqliteDatabase.Database;

/**
 * Opens the database described by `config.databaseUrl`.
 * PostgreSQL and MySQL pools connect lazily; the SQLite file is opened with
 * its pragmas on the first query. PostgreSQL handles additionally offer
 * `ensureDatabase()` for the first-start database creation.
 */
export function createDb(config: AppConfig): DatabaseHandle {
  const target = parseDatabaseUrl(config.databaseUrl);
  let destroyed = false;
  const isDestroyed = () => destroyed;
  const opened: OpenedDatabase =
    target.kind === 'sqlite'
      ? openSqlite(target.path, isDestroyed)
      : target.kind === 'postgres'
        ? openPostgres(target, isDestroyed)
        : openMysql(target, isDestroyed);

  return {
    ...opened,
    destroy: async () => {
      if (destroyed) {
        return;
      }
      destroyed = true;
      await opened.db.destroy();
    },
  };
}

/** Opens a SQLite database and applies the pragmas required by the spec. */
export function openSqliteConnection(path: string): SqliteConnection {
  const sqlite = new SqliteDatabase(path);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  return sqlite;
}

/**
 * Wraps a lazy connection provider for Kysely's factory options.
 * Without the guard, Kysely would re-run the factory after destroy() and
 * reopen a fresh connection, making /readyz report ready on a closed database.
 */
function refuseAfterDestroy<T>(
  open: () => Promise<T>,
  isDestroyed: () => boolean,
): () => Promise<T> {
  return async () => {
    if (isDestroyed()) {
      throw new Error('the database connection was closed by destroy()');
    }
    return open();
  };
}

/**
 * Doubles embedded quotes so the value is safe inside a "…" quoted identifier.
 * The inputs are always parts of the operator-provided DATABASE_URL.
 */
function quotedIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/**
 * Reads the schema that a connection URL pins through the libpq `options`
 * parameter (`-csearch_path=<schema>`); the test harness uses it for schema
 * isolation. Undefined for URLs without that parameter, which covers every
 * production configuration.
 */
function searchPathSchema(url: string): string | undefined {
  let options: string | null;
  try {
    options = new URL(url).searchParams.get('options');
  } catch {
    return undefined;
  }
  return options === null ? undefined : /(?:^|\s)-csearch_path=(\S+)/.exec(options)?.[1];
}

/**
 * First-start step of the PostgreSQL adapter: creates the database named in
 * `url` when it does not exist yet. Connects to the maintenance database
 * `postgres` with the same credentials, checks `pg_database` and, when the
 * database is missing, runs CREATE DATABASE with a quoted identifier — the
 * owner is the connecting role. Idempotent: an existing database (or a
 * concurrent creator) is left alone and the function returns silently.
 * A clear English error names the missing CREATEDB privilege when the role
 * cannot create databases. The caller continues with migrations on `url`.
 */
export async function ensurePostgresDatabase(url: string, log?: MigrationLog): Promise<void> {
  const connection = new URL(url);
  const dbName = decodeURIComponent(connection.pathname).replace(/^\/+/, '');
  if (dbName === '') {
    throw new Error(
      'the PostgreSQL DATABASE_URL names no database; append /<dbname> to the connection string',
    );
  }

  const maintenance = new URL(url);
  maintenance.pathname = '/postgres';
  const pool = new Pool({ connectionString: maintenance.toString(), max: 1 });
  try {
    const present = await pool.query('select 1 from pg_database where datname = $1', [dbName]);
    if ((present.rowCount ?? 0) > 0) {
      return;
    }

    const owner = decodeURIComponent(connection.username);
    log?.info(`database "${dbName}" does not exist, creating it`);
    // CREATE DATABASE has no parameter placeholders; identifiers are quoted
    // and doubled, and the owner is always the connecting role itself.
    const ownerClause = owner === '' ? '' : ` with owner ${quotedIdentifier(owner)}`;
    try {
      await pool.query(`create database ${quotedIdentifier(dbName)}${ownerClause}`);
    } catch (err) {
      // A concurrent creator wins the race often as a duplicate_database
      // (42P04) and often as a unique violation of the catalog index (23505);
      // the decisive question is only whether the database exists now.
      const appeared = await pool.query('select 1 from pg_database where datname = $1', [dbName]);
      if ((appeared.rowCount ?? 0) > 0) {
        log?.info(`database "${dbName}" was created concurrently`);
        return;
      }
      if ((err as { code?: string }).code === '42501') {
        throw new Error(
          `cannot create database "${dbName}": the connecting role "${owner}" lacks CREATEDB. ` +
            'Grant it once (ALTER ROLE <role> CREATEDB) or create the database manually.',
          { cause: err },
        );
      }
      throw err;
    }
    log?.info(`created database "${dbName}"`);
  } finally {
    await pool.end();
  }
}

function openPostgres(
  target: PostgresTarget,
  isDestroyed: () => boolean,
): OpenedDatabase & { kind: 'postgres' } {
  // node-postgres hands bigint (int8) values out as text by default. Every
  // int8 column in Moniki holds epoch milliseconds or a small counter — far
  // below Number.MAX_SAFE_INTEGER — so parse int8 as number here and keep the
  // value shape identical to what the SQLite and MySQL adapters produce.
  pgTypes.setTypeParser(20 /* pg_type oid of int8 */, (value: string) => Number(value));

  const pool = new Pool({ connectionString: target.url, max: target.maxConnections });
  const poolProvider = refuseAfterDestroy(async () => pool, isDestroyed);
  // A pinned schema is set by no deployment — only the schema-isolated test
  // harness puts `-csearch_path=<schema>` into the URL's `options`. Those
  // connections share the database with every other running test process,
  // whose concurrent `drop schema … cascade` races the migrator's catalog
  // scan (see IsolatedSchemaDialect); they get the retrying introspection.
  // Production URLs never pin a schema and keep the stock dialect untouched.
  const dialect: Dialect =
    searchPathSchema(target.url) === undefined
      ? new PostgresDialect({ pool: poolProvider })
      : new IsolatedSchemaDialect(poolProvider);
  return {
    kind: 'postgres',
    db: new Kysely<Database>({ dialect }),
    ensureDatabase: (log?: MigrationLog) => ensurePostgresDatabase(target.url, log),
    migrationSchema: searchPathSchema(target.url),
  };
}

/** How many times a racing catalog scan may be re-run before giving up. */
const INTROSPECTION_RETRIES = 4;

/**
 * PostgreSQL's `pg_get_serial_sequence(schema||'.'||table, column)` re-resolves
 * the schema name outside the running query's snapshot. Kysely's migrator
 * introspection calls it for every column row of its pg_catalog scan — so when
 * a parallel test file drops its schema (`cascade`) while such a scan is
 * mid-flight, the scan aborts naming the *other* file's objects even though it
 * never referenced them: `3F000 schema "…"` when the schema is already gone,
 * `42P01 relation "…"."table"` when the schema still resolves but the table
 * row is gone. The drop is over in milliseconds; retrying the introspection
 * with a short backoff waits both variants out. Everything else runs on the
 * stock PostgreSQL components.
 */
class IsolatedSchemaDialect implements Dialect {
  readonly #pool: PostgresDialectConfig['pool'];

  constructor(pool: PostgresDialectConfig['pool']) {
    this.#pool = pool;
  }

  createDriver(): Driver {
    return new PostgresDriver({ pool: this.#pool });
  }

  createQueryCompiler(): QueryCompiler {
    return new PostgresQueryCompiler();
  }

  createAdapter(): DialectAdapter {
    return new PostgresAdapter();
  }

  createIntrospector(db: Kysely<Database>): DatabaseIntrospector {
    const inner = new PostgresIntrospector(db);
    const retry = async <T>(run: () => Promise<T>): Promise<T> => {
      let lastError: unknown;
      for (let attempt = 0; attempt <= INTROSPECTION_RETRIES; attempt += 1) {
        try {
          return await run();
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code !== '3F000' && code !== '42P01') {
            throw error;
          }
          lastError = error;
          await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
        }
      }
      throw lastError;
    };
    return {
      getSchemas: () => retry(() => inner.getSchemas()),
      getTables: (options) => retry(() => inner.getTables(options)),
    };
  }
}

function openMysql(
  target: MysqlTarget,
  isDestroyed: () => boolean,
): OpenedDatabase & { kind: 'mysql' } {
  const pool = createPool({
    uri: target.url,
    connectionLimit: target.maxConnections,
    charset: 'utf8mb4',
    timezone: 'Z',
  });
  const dialect = new MysqlDialect({ pool: refuseAfterDestroy(async () => pool, isDestroyed) });
  return { kind: 'mysql', db: new Kysely<Database>({ dialect }) };
}

/**
 * better-sqlite3 binds only numbers, strings, bigints, buffers and null, so a
 * JS boolean in a query fails at bind time. SQLite stores booleans as 0/1
 * (docs/spec/02), which is exactly what this transformer rewrites boolean
 * query values into. It is attached to the SQLite handle only: PostgreSQL and
 * MySQL speak booleans natively and are deliberately untouched.
 */
class SqliteBooleanValueTransformer extends OperationNodeTransformer {
  protected override transformValue(node: ValueNode, queryId?: QueryId): ValueNode {
    const transformed = super.transformValue(node, queryId);
    return typeof transformed.value === 'boolean'
      ? { ...transformed, value: transformed.value ? 1 : 0 }
      : transformed;
  }

  protected override transformPrimitiveValueList(
    node: PrimitiveValueListNode,
    queryId?: QueryId,
  ): PrimitiveValueListNode {
    const transformed = super.transformPrimitiveValueList(node, queryId);
    if (!transformed.values.some((value) => typeof value === 'boolean')) {
      return transformed;
    }
    return {
      ...transformed,
      values: transformed.values.map((value) =>
        typeof value === 'boolean' ? (value ? 1 : 0) : value,
      ),
    };
  }
}

const sqliteBooleanPlugin: KyselyPlugin = {
  transformQuery: (args) =>
    new SqliteBooleanValueTransformer().transformNode(args.node, args.queryId),
  transformResult: async (args) => args.result,
};

function openSqlite(
  path: string,
  isDestroyed: () => boolean,
): { db: Kysely<Database>; kind: 'sqlite' } {
  const dialect = new SqliteDialect({
    database: refuseAfterDestroy(async () => openSqliteConnection(path), isDestroyed),
  });
  return { kind: 'sqlite', db: new Kysely<Database>({ dialect }).withPlugin(sqliteBooleanPlugin) };
}
