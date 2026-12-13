import { describe, expect, it } from 'vitest';
import { bootstrapAdmin } from '../../../src/server/auth/bootstrap.js';
import { verifyPassword } from '../../../src/server/auth/password.js';
import { nowMs } from '../../../src/server/db/util.js';
import { countRows, testDb } from '../../db/helpers.js';

const admin = { email: 'Admin@Example.com', password: 'initial-admin-password' };

function captureLog(): {
  logger: { info(message: string): void; warn(message: string): void };
  infos: string[];
  warnings: string[];
} {
  const infos: string[] = [];
  const warnings: string[] = [];
  return {
    logger: {
      info: (message) => infos.push(message),
      warn: (message) => warnings.push(message),
    },
    infos,
    warnings,
  };
}

describe('bootstrapAdmin', () => {
  it('creates the default tenant, the instance admin and an admin membership', async () => {
    const handle = await testDb();
    const log = captureLog();
    const outcome = await bootstrapAdmin(handle.db, admin, log.logger);
    expect(outcome).toBe('created');

    const tenant = await handle.db.selectFrom('tenants').selectAll().executeTakeFirstOrThrow();
    expect(tenant.key).toBe('default');
    expect(tenant.name).toBe('Default');

    const user = await handle.db.selectFrom('users').selectAll().executeTakeFirstOrThrow();
    expect(user.email).toBe('admin@example.com');
    expect(user.name).toBe('admin');
    expect(Boolean(user.is_instance_admin)).toBe(true);
    expect(await verifyPassword(user.password_hash, admin.password)).toBe(true);

    const membership = await handle.db
      .selectFrom('tenant_members')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(membership.role).toBe('admin');
    expect(membership.tenant_id).toBe(tenant.id);
    expect(membership.user_id).toBe(user.id);
    expect(log.warnings).toHaveLength(0);
    expect(log.infos).toHaveLength(1);

    await handle.destroy();
  }, 30_000);

  it('is idempotent: the second run does nothing', async () => {
    const handle = await testDb();
    const log = captureLog();
    expect(await bootstrapAdmin(handle.db, admin, log.logger)).toBe('created');
    expect(await bootstrapAdmin(handle.db, admin, log.logger)).toBe('users-exist');
    expect(await bootstrapAdmin(handle.db, admin, log.logger)).toBe('users-exist');
    expect(await countRows(handle.db, 'tenants')).toBe(1);
    expect(await countRows(handle.db, 'users')).toBe(1);
    expect(await countRows(handle.db, 'tenant_members')).toBe(1);
    await handle.destroy();
  }, 30_000);

  it('without users and without admin env it warns and creates nothing', async () => {
    const handle = await testDb();
    const log = captureLog();
    expect(await bootstrapAdmin(handle.db, null, log.logger)).toBe('no-admin-env');
    expect(log.warnings).toHaveLength(1);
    expect(log.warnings[0]).toContain('MONIKI_ADMIN_EMAIL');
    expect(await countRows(handle.db, 'tenants')).toBe(0);
    expect(await countRows(handle.db, 'users')).toBe(0);
    await handle.destroy();
  });

  it('does not create users once any user exists, even with admin env set', async () => {
    const handle = await testDb();
    await handle.db
      .insertInto('tenants')
      .values({
        id: 't-existing',
        key: 'existing',
        name: 'Existing',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    await handle.db
      .insertInto('users')
      .values({
        id: 'u-existing',
        email: 'operator@example.com',
        name: 'Operator',
        password_hash: 'some-hash',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    const log = captureLog();
    expect(await bootstrapAdmin(handle.db, admin, log.logger)).toBe('users-exist');
    expect(await countRows(handle.db, 'tenants')).toBe(1);
    expect(await countRows(handle.db, 'users')).toBe(1);
    expect(await countRows(handle.db, 'tenant_members')).toBe(0);
    await handle.destroy();
  });

  it('attaches to an already present default tenant instead of failing', async () => {
    const handle = await testDb();
    await handle.db
      .insertInto('tenants')
      .values({
        id: 't-default',
        key: 'default',
        name: 'Operator Default',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    const log = captureLog();
    expect(await bootstrapAdmin(handle.db, admin, log.logger)).toBe('created');
    expect(await countRows(handle.db, 'tenants')).toBe(1);
    const membership = await handle.db
      .selectFrom('tenant_members')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(membership.tenant_id).toBe('t-default');
    await handle.destroy();
  }, 30_000);
});
