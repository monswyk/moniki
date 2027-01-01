/**
 * Vault folder mirror bookkeeping (card V12, docs/spec/13 section 9 generalized
 * to `VAULT_MIRROR_DIR`): one switch-and-state row per vault plus one index
 * row per mirrored relative path. The index is what makes deletion safe —
 * Moniki deletes only files its own index lists, never foreign content
 * (card V12 task 4). `folder_rel` remembers the directory currently in use so
 * a vault rename can rename the mirror folder atomically, `replaced_json`
 * lists names that had to be replaced for common file systems (task 6), and
 * `next_retry_at`/`consecutive_failures` drive the growing-distance retry of
 * an unreachable share (task 5).
 */
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { bool, id, ts } from '../columns.js';
import type { Database } from '../schema.js';

/** Creates the mirror state and mirror file index tables. */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('vault_mirror_state')
    .addColumn('vault_id', id(), (col) =>
      col.primaryKey().references('vaults.id').onDelete('cascade'),
    )
    .addColumn('enabled', bool(), (col) => col.notNull().defaultTo(false))
    // 'ok' | 'error' | 'unreachable' — the visible switch state (task 5)
    .addColumn('status', 'varchar(16)', (col) => col.notNull().defaultTo('ok'))
    .addColumn('last_copy_at', ts())
    .addColumn('last_error', 'text')
    .addColumn('foreign_changes', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('consecutive_failures', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('replaced_json', 'text')
    .addColumn('folder_rel', 'varchar(255)')
    .addColumn('next_retry_at', ts())
    .addColumn('last_full_compare_at', ts())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .execute();
  await db.schema
    .createTable('vault_mirror_files')
    .addColumn('vault_id', id(), (col) => col.notNull().references('vaults.id').onDelete('cascade'))
    // path relative to the mirror folder, always with '/' separators
    .addColumn('rel_path', 'varchar(1024)', (col) => col.notNull())
    .addColumn('sha256', 'varchar(64)', (col) => col.notNull())
    .addPrimaryKeyConstraint('vault_mirror_files_pk', ['vault_id', 'rel_path'])
    .execute();
}

/** Drops both tables; the state rows hold no data worth keeping. */
async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('vault_mirror_files').execute();
  await db.schema.dropTable('vault_mirror_state').execute();
}

export const migration: Migration = { up, down };
