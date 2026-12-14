import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { id, ts } from '../columns.js';
import type { Database } from '../schema.js';

/**
 * Preference tables (card U3, docs/spec/02-data-model.md): `user_preferences`
 * holds one JSON blob per user (the user id is the primary key — theme and
 * font choices follow the user across tenants), `tenant_settings` one JSON
 * blob per tenant (tenant id is the primary key).
 *
 * `user_preferences.tenant_id` is provenance only: the tenant the row was
 * last written from. It is nullable and ON DELETE SET NULL so deleting that
 * tenant never destroys the user's own choices; ownership of the row is the
 * user, hence the cascade on `user_id`. `tenant_settings.tenant_id` is the
 * primary key and cascades with the tenant. JSON lives in `text` columns and
 * is parsed in code (no JSON operators anywhere).
 */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('user_preferences')
    .addColumn('user_id', id(), (col) =>
      col.primaryKey().references('users.id').onDelete('cascade'),
    )
    .addColumn('tenant_id', id(), (col) => col.references('tenants.id').onDelete('set null'))
    .addColumn('prefs', 'text', (col) => col.notNull())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .execute();

  await db.schema
    .createTable('tenant_settings')
    .addColumn('tenant_id', id(), (col) =>
      col.primaryKey().references('tenants.id').onDelete('cascade'),
    )
    .addColumn('settings', 'text', (col) => col.notNull())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .execute();
}

const DROP_ORDER = ['tenant_settings', 'user_preferences'] as const;

/** Drops the tables in reverse creation order. */
async function down(db: Kysely<Database>): Promise<void> {
  for (const table of DROP_ORDER) {
    await db.schema.dropTable(table).execute();
  }
}

export const migration: Migration = { up, down };
