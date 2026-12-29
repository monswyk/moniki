/**
 * Vault import job bookkeeping (card V5, docs/spec/13 sections 2-5): a ZIP
 * import runs as a background job so the caller can poll progress, mirroring
 * the `restore_jobs` shape (status, stage, log, counts). `vault_id` is the
 * target vault; for a new-vault import it is filled when the job creates the
 * vault. `counts_json` carries the plan counters plus the exact list of
 * written paths (the "what did the job write" report of card V5 task 5).
 *
 * At most one active import per vault at a time — the partial unique index
 * makes that a database constraint (same doctrine as
 * `restore_jobs_single_active`); new-vault imports have no vault to lock on
 * and may run in parallel because they cannot collide.
 */
import { sql, type Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { id, ts } from '../columns.js';
import type { Database } from '../schema.js';

/** Creates the vault import job table. */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('vault_import_jobs')
    .addColumn('id', id(), (col) => col.primaryKey())
    .addColumn('tenant_id', id(), (col) => col.references('tenants.id').onDelete('cascade'))
    // SET NULL, not CASCADE: a failed new-vault import deletes the vault it
    // created, and the job row must survive to report exactly that rollback
    // (card V5 task 5 — the report outlives the vault it removed).
    .addColumn('vault_id', id(), (col) => col.references('vaults.id').onDelete('set null'))
    .addColumn('status', 'varchar(16)', (col) => col.notNull())
    .addColumn('stage', 'varchar(24)', (col) => col.notNull())
    .addColumn('log', 'text')
    .addColumn('counts_json', 'text')
    .addColumn('created_by', id())
    .addColumn('created_at', ts(), (col) => col.notNull())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .execute();
  await db.schema
    .createIndex('vault_import_jobs_created_idx')
    .on('vault_import_jobs')
    .columns(['status', 'created_at'])
    .execute();
  await db.schema
    .createIndex('vault_import_jobs_single_active')
    .unique()
    .on('vault_import_jobs')
    .columns(['vault_id'])
    // Unique on the vault alone while active — `status` must not join the
    // key, or a queued and a running import of the same vault would pass.
    .where(sql<boolean>`status in ('queued', 'running')`)
    .execute();
}

/** Drops the table and its indexes. */
async function down(db: Kysely<Database>): Promise<void> {
  // New table only, so the rollback is a plain drop; the indexes go with the
  // table on all supported dialects.
  await db.schema.dropTable('vault_import_jobs').execute();
}

export const migration: Migration = { up, down };
