import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { ts } from '../columns.js';
import type { Database } from '../schema.js';

/**
 * Instance settings (card E1, docs/spec/02-data-model.md): one key/value row
 * per instance-wide setting in `instance_settings`. Like `tenants` and
 * `users` the table is instance-wide — it has no `tenant_id`, its values
 * apply to the whole instance (the key in use today is `uiLanguage`, the
 * instance default interface language of the settings page). Values are
 * plain strings; anything structured is stored as JSON text and parsed in
 * code (no JSON operators anywhere).
 */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('instance_settings')
    .addColumn('key', 'text', (col) => col.primaryKey())
    .addColumn('value', 'text', (col) => col.notNull())
    .addColumn('created_at', ts(), (col) => col.notNull())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .execute();
}

/** Drops the table again. */
async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('instance_settings').execute();
}

export const migration: Migration = { up, down };
