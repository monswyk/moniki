import type { Kysely } from 'kysely';
import { Migrator, type Migration, type MigrationProvider } from 'kysely/migration';
import { type ColumnDialect, setColumnDialect } from './columns.js';
import { migration as identityMigration } from './migrations/0001_identity.js';
import { migration as contentMigration } from './migrations/0002_content.js';
import { migration as sessionTokenMigration } from './migrations/0003_session_token.js';
import { migration as preferencesMigration } from './migrations/0004_preferences.js';
import { migration as customFontsMigration } from './migrations/0005_custom_fonts.js';
import { migration as invitationsMigration } from './migrations/0006_invitations.js';
import { migration as restoreJobsMigration } from './migrations/0007_restore_jobs.js';
import { migration as instanceSettingsMigration } from './migrations/0008_instance_settings.js';
import { migration as userLocaleNullableMigration } from './migrations/0009_user_locale_nullable.js';
import { migration as apiTokenAccessMigration } from './migrations/0010_api_token_access.js';
import { migration as spaceRenameMigration } from './migrations/0011_space_rename.js';
import { migration as vaultsMigration } from './migrations/0012_vaults.js';
import { migration as vaultImportJobsMigration } from './migrations/0013_vault_import_jobs.js';
import { migration as vaultMirrorMigration } from './migrations/0014_vault_mirror.js';
import type { Database } from './schema.js';

/** Minimal logger surface used while migrating (pino satisfies it). */
export interface MigrationLog {
  info(message: string): void;
}

export interface MigrationOptions {
  /** Dialect kind of `db`; selects the dialect-specific column types. */
  kind: ColumnDialect;
  log?: MigrationLog;
  /**
   * Schema holding the migrator's bookkeeping tables (`kysely_migration`,
   * `kysely_migration_lock`) — see `createMigrator`. Undefined keeps Kysely's
   * default behaviour (the connection's default schema), which is what every
   * production URL uses.
   */
  schema?: string;
}

/**
 * All migrations, oldest first. Migrations are imported, never scanned from
 * the file system, so the runner also works inside the built image.
 */
const MIGRATIONS: ReadonlyArray<{ name: string; migration: Migration }> = [
  { name: '0001_identity', migration: identityMigration },
  { name: '0002_content', migration: contentMigration },
  { name: '0003_session_token', migration: sessionTokenMigration },
  { name: '0004_preferences', migration: preferencesMigration },
  { name: '0005_custom_fonts', migration: customFontsMigration },
  { name: '0006_invitations', migration: invitationsMigration },
  { name: '0007_restore_jobs', migration: restoreJobsMigration },
  { name: '0008_instance_settings', migration: instanceSettingsMigration },
  { name: '0009_user_locale_nullable', migration: userLocaleNullableMigration },
  { name: '0010_api_token_access', migration: apiTokenAccessMigration },
  { name: '0011_space_rename', migration: spaceRenameMigration },
  { name: '0012_vaults', migration: vaultsMigration },
  { name: '0013_vault_import_jobs', migration: vaultImportJobsMigration },
  { name: '0014_vault_mirror', migration: vaultMirrorMigration },
];

/** Rethrows failures as `migration "<name>" failed: …`, preserving the cause. */
function nameFailures(name: string, migration: Migration): Migration {
  const wrap =
    (run: (db: Kysely<Database>) => Promise<void>) =>
    async (db: Kysely<Database>): Promise<void> => {
      try {
        await run(db);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`migration "${name}" failed: ${detail}`, { cause: err });
      }
    };
  const up = wrap(migration.up);
  return migration.down === undefined ? { up } : { up, down: wrap(migration.down) };
}

class StaticMigrationProvider implements MigrationProvider {
  async getMigrations(): Promise<Record<string, Migration>> {
    const byName: Record<string, Migration> = {};
    for (const { name, migration } of MIGRATIONS) {
      byName[name] = nameFailures(name, migration);
    }
    return byName;
  }
}

/**
 * Migrator over the static migration list (also used for `down` runs).
 * `schema` sets Kysely's `migrationTableSchema`: the bookkeeping tables and
 * the lock row live in that schema, and the "already migrated?" lookup is
 * schema-qualified. Without it Kysely matches those tables by NAME across all
 * schemas of the database — fine on a single-schema production database, but
 * schema-isolated test connections sharing one database would otherwise see
 * each other's bookkeeping and skip their own migrations.
 */
export function createMigrator(db: Kysely<Database>, schema?: string): Migrator {
  return new Migrator({
    db,
    provider: new StaticMigrationProvider(),
    ...(schema === undefined ? {} : { migrationTableSchema: schema }),
  });
}

/**
 * Applies every pending migration, logging each applied migration name.
 * On failure an Error naming the migration is thrown; already-applied
 * migrations stay applied (Kysely runs one migration per transaction).
 * Returns the names applied by this call — empty when already at latest.
 */
export async function migrateToLatest(
  db: Kysely<Database>,
  options: MigrationOptions,
): Promise<string[]> {
  setColumnDialect(options.kind);

  const { error, results } = await createMigrator(db, options.schema).migrateToLatest();

  const applied: string[] = [];
  for (const result of results ?? []) {
    if (result.status === 'Success' && result.direction === 'Up') {
      applied.push(result.migrationName);
      options.log?.info(`applied migration ${result.migrationName}`);
    }
  }

  if (error !== undefined) {
    if (error instanceof Error && error.message.startsWith('migration "')) {
      throw error;
    }
    throw new Error('migrations failed to run', { cause: error });
  }
  return applied;
}
