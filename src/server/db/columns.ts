import { sql, type ColumnDataType, type CreateTableBuilder, type Expression } from 'kysely';
import type { ParsedDatabaseUrl } from './dialect.js';

/** Dialect kinds the column helpers can specialise for. */
export type ColumnDialect = ParsedDatabaseUrl['kind'];

/**
 * Migration context: the dialect kind of the database being migrated.
 * `migrateToLatest` (src/server/db/migrate.ts) sets it before running any
 * migration, so `blob()` can pick the right type for the live connection.
 * SQLite is the neutral default because migrations without a set dialect only
 * ever run against SQLite in this codebase (tests).
 */
let columnDialect: ColumnDialect = 'sqlite';

/** Sets the dialect kind used by the helpers below (migration context). */
export function setColumnDialect(kind: ColumnDialect): void {
  columnDialect = kind;
}

/** Data type of dialects currently in the migration context. */
export function getColumnDialect(): ColumnDialect {
  return columnDialect;
}

/** UUIDv7 entity id: varchar(36) (docs/spec/02-data-model.md). */
export function id(): ColumnDataType {
  return 'varchar(36)';
}

/** Epoch milliseconds: bigint (docs/spec/02-data-model.md). */
export function ts(): ColumnDataType {
  return 'bigint';
}

/** Portable boolean (tinyint(1) on MySQL, integer on SQLite). */
export function bool(): ColumnDataType {
  return 'boolean';
}

/** Blob, spelled per dialect: bytea / longblob / blob. */
export function blob(): ColumnDataType | Expression<unknown> {
  switch (columnDialect) {
    case 'postgres':
      return 'bytea';
    case 'mysql':
      // longblob is MySQL-only and outside Kysely's portable type union.
      return sql`longblob`;
    default:
      return 'blob';
  }
}

/** Columns added by {@link commonColumns}. */
export const COMMON_COLUMNS = [
  'id',
  'tenant_id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
] as const;

/** Common-column names, for use in the generics of {@link commonColumns}. */
export type CommonColumnName = (typeof COMMON_COLUMNS)[number];

/**
 * Adds the common columns of every tenant data table
 * (docs/spec/02-data-model.md): id, tenant_id, created_at, updated_at,
 * created_by, updated_by. `tenant_id` is NOT NULL and cascades from
 * `tenants`: a row of another tenant cannot exist without its tenant.
 * `created_by`/`updated_by` stay nullable and without a foreign key, so
 * deleting a user never deletes the rows they once created.
 */
export function commonColumns<TB extends string, C extends string>(
  table: CreateTableBuilder<TB, C>,
): CreateTableBuilder<TB, C | CommonColumnName> {
  return table
    .addColumn('id', id(), (col) => col.primaryKey())
    .addColumn('tenant_id', id(), (col) =>
      col.notNull().references('tenants.id').onDelete('cascade'),
    )
    .addColumn('created_at', ts(), (col) => col.notNull())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .addColumn('created_by', id())
    .addColumn('updated_by', id());
}
