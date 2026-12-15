import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { bool, id, ts } from '../columns.js';
import type { Database } from '../schema.js';

/**
 * Custom font combinations (card U10): one row per uploaded or imported
 * heading/body pair. The file columns carry the stored file names under
 * `fonts/<id>/` (manifest `fonts/<id>/manifest.json` lists every file of
 * the combination, e.g. the per-subset woff2 faces of a Google import).
 * The family columns hold the generated unique CSS family names used by
 * the @font-face rules, so a custom combination can never shadow a built-in
 * face. `shared` makes a combination visible to the whole tenant.
 *
 * `owner_user_id` has no foreign key on purpose (docs/spec/02 doctrine for
 * author references): a combination outlives its author's user row; tenant
 * admins manage shared state and deletion in that case.
 */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('custom_fonts')
    .addColumn('id', id(), (col) => col.primaryKey())
    .addColumn('tenant_id', id(), (col) =>
      col.notNull().references('tenants.id').onDelete('cascade'),
    )
    .addColumn('owner_user_id', id())
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .addColumn('shared', bool(), (col) => col.notNull().defaultTo(false))
    .addColumn('heading_file', 'varchar(120)', (col) => col.notNull())
    .addColumn('body_file', 'varchar(120)', (col) => col.notNull())
    .addColumn('code_file', 'varchar(120)')
    .addColumn('heading_family', 'varchar(120)', (col) => col.notNull())
    .addColumn('body_family', 'varchar(120)', (col) => col.notNull())
    .addColumn('code_family', 'varchar(120)')
    .addColumn('created_at', ts(), (col) => col.notNull())
    .execute();
  await db.schema
    .createIndex('custom_fonts_tenant_idx')
    .on('custom_fonts')
    .column('tenant_id')
    .execute();
}

/** Drops the table and its index (stored files are removed by `fonts.delete`,
 * never by a migration — a schema rollback must not destroy user data on
 * disk). */
async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('custom_fonts').execute();
}

export const migration: Migration = { up, down };
