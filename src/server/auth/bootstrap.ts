import type { Kysely } from 'kysely';
import type { AdminConfig } from '../config.js';
import { scoped } from '../db/repositories/scoped.js';
import type { Database } from '../db/schema.js';
import { newId, nowMs } from '../db/util.js';
import { hashPassword } from './password.js';

/** Classification of one bootstrap run (tests and startup logging). */
export type BootstrapOutcome = 'created' | 'users-exist' | 'no-admin-env';

/** Minimal logger surface; pino and the Fastify logger satisfy it. */
export interface BootstrapLogger {
  info(message: string): void;
  warn(message: string): void;
}

/** The bootstrap tenant of docs/spec/03 — the only tenant that can never be
 * disabled (card U13, `tenants.disable`). */
export const DEFAULT_TENANT_KEY = 'default';
const DEFAULT_TENANT_NAME = 'Default';

/**
 * First-start bootstrap (docs/spec/03, Tenants): when no user exists and
 * `MONIKI_ADMIN_EMAIL`/`MONIKI_ADMIN_PASSWORD` are configured, create the
 * `default` tenant, an instance-admin user and the admin membership inside
 * that tenant. Idempotent — once any user exists the whole step is skipped,
 * so it runs safely on every start, including a second container sharing the
 * same database. Without users and without the admin environment the operator
 * is warned that the instance has no way in yet.
 */
export async function bootstrapAdmin(
  db: Kysely<Database>,
  admin: AdminConfig | null,
  log: BootstrapLogger,
): Promise<BootstrapOutcome> {
  // `users` is instance-wide (docs/spec/03), so this existence probe needs no
  // tenant filter; everything tenant-scoped below goes through `scoped()`.
  const existingUser = await db.selectFrom('users').select('id').limit(1).executeTakeFirst();
  if (existingUser !== undefined) {
    return 'users-exist';
  }
  if (admin === null) {
    log.warn(
      'No users exist and MONIKI_ADMIN_EMAIL/MONIKI_ADMIN_PASSWORD are not set — this instance has no administrator yet.',
    );
    return 'no-admin-env';
  }

  const email = admin.email.trim().toLowerCase();
  const created = nowMs();

  // Tenants is instance-wide too. Accept an already present `default` tenant
  // (e.g. created by an operator) and attach to it instead of failing.
  let tenantId: string;
  const existingTenant = await db
    .selectFrom('tenants')
    .select('id')
    .where('key', '=', DEFAULT_TENANT_KEY)
    .executeTakeFirst();
  if (existingTenant !== undefined) {
    tenantId = existingTenant.id;
  } else {
    tenantId = newId();
    await db
      .insertInto('tenants')
      .values({
        id: tenantId,
        key: DEFAULT_TENANT_KEY,
        name: DEFAULT_TENANT_NAME,
        created_at: created,
        updated_at: created,
      })
      .execute();
  }

  const userId = newId();
  const at = email.indexOf('@');
  await db
    .insertInto('users')
    .values({
      id: userId,
      email,
      // Display name: the local part of the admin email (spec is silent;
      // simplest deterministic choice).
      name: at > 0 ? email.slice(0, at) : 'admin',
      password_hash: await hashPassword(admin.password),
      is_instance_admin: true,
      created_at: created,
      updated_at: created,
    })
    .execute();

  await scoped(db, tenantId)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: userId,
      role: 'admin',
      created_at: created,
      updated_at: created,
    })
    .execute();

  log.info(
    `Created initial instance admin "${email}" with tenant-admin role in "${DEFAULT_TENANT_KEY}".`,
  );
  return 'created';
}
