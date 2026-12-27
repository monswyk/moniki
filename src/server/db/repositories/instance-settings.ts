import type { Kysely } from 'kysely';
import type { Database } from '../schema.js';
import { nowMs } from '../util.js';

/**
 * Key/value store over `instance_settings` (card E1). The table is
 * instance-wide like `tenants` and `users` (docs/spec/02-data-model.md), so
 * no `scoped()` filter exists or applies here; handlers address settings by
 * their key, never by a tenant.
 */

/** Instance default interface language of the settings page (card E1). */
export const UI_LANGUAGE_SETTING_KEY = 'uiLanguage';

/** Stored value of one instance setting; null when the key was never set. */
export async function readInstanceSetting(
  db: Kysely<Database>,
  key: string,
): Promise<string | null> {
  const row = await db
    .selectFrom('instance_settings')
    .select('value')
    .where('key', '=', key)
    .executeTakeFirst();
  return row?.value ?? null;
}

/** Stores (or replaces) one instance setting. The update-then-insert dance
 * mirrors `services/preferences` so the SQL stays portable. */
export async function writeInstanceSetting(
  db: Kysely<Database>,
  key: string,
  value: string,
): Promise<void> {
  const now = nowMs();
  const updated = await db
    .updateTable('instance_settings')
    .set({ value, updated_at: now })
    .where('key', '=', key)
    .executeTakeFirst();
  if (Number(updated.numUpdatedRows) === 0) {
    await db
      .insertInto('instance_settings')
      .values({ key, value, created_at: now, updated_at: now })
      .execute();
  }
}

/** Removes one instance setting; a missing key is not an error. */
export async function deleteInstanceSetting(db: Kysely<Database>, key: string): Promise<void> {
  await db.deleteFrom('instance_settings').where('key', '=', key).execute();
}
