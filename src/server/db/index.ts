import SqliteDatabase from 'better-sqlite3';
import {
  Kysely,
  MysqlDialect,
  OperationNodeTransformer,
  PostgresDialect,
  SqliteDialect,
  type KyselyPlugin,
  type PrimitiveValueListNode,
  type QueryId,
  type ValueNode,
} from 'kysely';
import { createPool } from 'mysql2/promise';
import { Pool } from 'pg';
import type { AppConfig } from '../config.js';
import { type ParsedDatabaseUrl, parseDatabaseUrl } from './dialect.js';
import type { Database } from './schema.js';

export type DatabaseKind = ParsedDatabaseUrl['kind'];

/** A live database: the Kysely handle plus the lifecycle that owns it. */
export interface DatabaseHandle {
  readonly db: Kysely<Database>;
  readonly kind: DatabaseKind;
  /** Ends the pool or closes the file; safe to call more than once. */
  destroy(): Promise<void>;
}

type PostgresTarget = Extract<ParsedDatabaseUrl, { kind: 'postgres' }>;
type MysqlTarget = Extract<ParsedDatabaseUrl, { kind: 'mysql' }>;

/** Instance type of the better-sqlite3 constructor export. */
export type SqliteConnection = SqliteDatabase.Database;

/**
 * Opens the database described by `config.databaseUrl`.
 * PostgreSQL and MySQL pools connect lazily; the SQLite file is opened with
 * its pragmas on the first query.
 */
export function createDb(config: AppConfig): DatabaseHandle {
  const target = parseDatabaseUrl(config.databaseUrl);
  let destroyed = false;
  const isDestroyed = () => destroyed;
  const { db, kind } =
    target.kind === 'sqlite'
      ? openSqlite(target.path, isDestroyed)
      : target.kind === 'postgres'
        ? openPostgres(target, isDestroyed)
        : openMysql(target, isDestroyed);

  return {
    db,
    kind,
    destroy: async () => {
      if (destroyed) {
        return;
      }
      destroyed = true;
      await db.destroy();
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

function openPostgres(
  target: PostgresTarget,
  isDestroyed: () => boolean,
): { db: Kysely<Database>; kind: 'postgres' } {
  const pool = new Pool({ connectionString: target.url, max: target.maxConnections });
  const dialect = new PostgresDialect({ pool: refuseAfterDestroy(async () => pool, isDestroyed) });
  return { kind: 'postgres', db: new Kysely<Database>({ dialect }) };
}

function openMysql(
  target: MysqlTarget,
  isDestroyed: () => boolean,
): { db: Kysely<Database>; kind: 'mysql' } {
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
