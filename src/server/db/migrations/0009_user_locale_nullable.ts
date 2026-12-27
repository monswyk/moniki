import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { Database } from '../schema.js';

/**
 * `users.locale` becomes nullable (card E2): NULL means "no personal
 * language choice" so the spec 07 order applies fully — user choice, else
 * the instance default of card E1, else the browser language, else English.
 * Existing `en` values become NULL: the account page did not exist before
 * this card, so an `en` row can only come from the old column default,
 * never from a real user choice.
 */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .alterTable('users')
    .alterColumn('locale', (col) => col.dropNotNull())
    .execute();
  await db.schema
    .alterTable('users')
    .alterColumn('locale', (col) => col.dropDefault())
    .execute();
  await db.updateTable('users').set({ locale: null }).where('locale', '=', 'en').execute();
}

/** Restores the pre-E2 shape: NULL rows fall back to the built-in `en`. */
async function down(db: Kysely<Database>): Promise<void> {
  await db.updateTable('users').set({ locale: 'en' }).where('locale', 'is', null).execute();
  await db.schema
    .alterTable('users')
    .alterColumn('locale', (col) => col.setNotNull())
    .execute();
}

export const migration: Migration = { up, down };
