import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { Database } from '../schema.js';

/**
 * `api_tokens.access` (card F4): the access level of an API token, `read` or
 * `full`. The column default is `full`, so every token that existed before
 * this migration keeps its previous unrestricted behaviour; only tokens
 * created with an explicit `read` are restricted. Portable SQL only (rule g):
 * one ADD COLUMN with a constant default, which PostgreSQL and SQLite both
 * apply to all existing rows.
 */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .alterTable('api_tokens')
    .addColumn('access', 'varchar(8)', (col) => col.notNull().defaultTo(sql`'full'`))
    .execute();
}

/** Drops the column; the distinction it encoded disappears with it. */
async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.alterTable('api_tokens').dropColumn('access').execute();
}

export const migration: Migration = { up, down };
