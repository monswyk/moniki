import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { id, ts } from '../columns.js';
import type { Database } from '../schema.js';

/**
 * Restore job bookkeeping (card BR2, docs/spec/11 section 7): a restore runs
 * as a background job so the UI can poll progress, and only one restore runs
 * per instance at a time. Shaped after `import_jobs` (status, log, counts)
 * with one deliberate difference: `tenant_id` is NULL for an instance-scope
 * restore, which spans every tenant. `counts_json` carries the per-entity
 * insert counts and the users/groups the restore created, as JSON text.
 *
 * `target_id` is NULL for the instance scope (no node); like
 * `import_jobs.target_id` it is polymorphic (organization, project, book or
 * tenant id) and therefore has no foreign key — the row must outlive the
 * node it replaced. `pre_restore_backup` records the file name of the
 * automatic pre-restore export so the result message can point at it.
 */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('restore_jobs')
    .addColumn('id', id(), (col) => col.primaryKey())
    .addColumn('tenant_id', id(), (col) => col.references('tenants.id').onDelete('cascade'))
    .addColumn('target_type', 'varchar(20)', (col) => col.notNull())
    .addColumn('target_id', id())
    .addColumn('status', 'varchar(16)', (col) => col.notNull())
    .addColumn('stage', 'varchar(24)', (col) => col.notNull())
    .addColumn('log', 'text')
    .addColumn('counts_json', 'text')
    .addColumn('pre_restore_backup', 'varchar(255)')
    .addColumn('created_by', id())
    .addColumn('created_at', ts(), (col) => col.notNull())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .execute();
  await db.schema
    .createIndex('restore_jobs_created_idx')
    .on('restore_jobs')
    .columns(['status', 'created_at'])
    .execute();
  // Only one restore at a time per instance (spec 11 section 7): the guard
  // must hold under concurrent requests, so it is a database constraint —
  // a second active job fails with a unique violation (SQLSTATE 23505).
  await db.schema
    .createIndex('restore_jobs_single_active')
    .unique()
    .on('restore_jobs')
    .columns(['status'])
    .where((eb) => eb('status', 'in', ['queued', 'running']))
    .execute();
}

/** Drops the table and its index. */
async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('restore_jobs').execute();
}

export const migration: Migration = { up, down };
