import { describe, expect, it } from 'vitest';
import { setColumnDialect } from '../../../src/server/db/columns.js';
import { createMigrator, migrateToLatest } from '../../../src/server/db/migrate.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { testDb } from '../../db/helpers.js';

/**
 * Card V3: migration 0012 must land on a database that already carries the
 * V2 schema and live rows — the upgrade path of an installed instance. The
 * database is migrated only up to 0011, seeded like a running system, then
 * brought to the latest version; the new vault tables must exist and the
 * old rows must be untouched.
 */

describe('migration 0012_vaults on an existing database', () => {
  it('applies cleanly over a populated 0011 schema', async () => {
    const handle = await testDb({ migrate: false });
    try {
      // createMigrator alone does not set the dialect, migrateToLatest would
      setColumnDialect('postgres');
      // state BEFORE the vault card: everything up to the space rename
      const part = await createMigrator(handle.db, handle.schemaName).migrateTo(
        '0011_space_rename',
      );
      if (part.error !== undefined) {
        throw new Error(`partial migration failed: ${String(part.error)}`, { cause: part.error });
      }
      const tenantId = newId();
      const userId = newId();
      await handle.db
        .insertInto('tenants')
        .values({
          id: tenantId,
          key: 'upgraded',
          name: 'Upgraded',
          status: 'active',
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
      await handle.db
        .insertInto('users')
        .values({
          id: userId,
          email: 'upgraded@example.com',
          name: 'Upgraded User',
          password_hash: 'x',
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
      await handle.db
        .insertInto('tenant_members')
        .values({
          id: newId(),
          tenant_id: tenantId,
          user_id: userId,
          role: 'admin',
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
      await handle.db
        .insertInto('permissions')
        .values({
          id: newId(),
          tenant_id: tenantId,
          object_type: 'space',
          object_id: newId(),
          principal_type: 'user',
          principal_id: userId,
          role: 'admin',
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();

      // the upgrade an installed instance performs at boot
      const applied = await migrateToLatest(handle.db, {
        kind: 'postgres',
        schema: handle.schemaName,
      });
      expect(applied).toContain('0012_vaults');
      expect(
        await migrateToLatest(handle.db, { kind: 'postgres', schema: handle.schemaName }),
      ).toEqual([]);

      // the new tables are usable
      const vaultId = newId();
      const now = nowMs();
      await handle.db
        .insertInto('vaults')
        .values({
          id: vaultId,
          tenant_id: tenantId,
          key: 'wiki',
          name: 'Wiki',
          position: 1024,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await handle.db
        .insertInto('vault_nodes')
        .values({
          id: newId(),
          tenant_id: tenantId,
          vault_id: vaultId,
          parent_id: null,
          kind: 'file',
          name: 'start.md',
          name_key: 'start.md',
          protected: false,
          content: '# Start\n',
          content_hash: 'a'.repeat(64),
          version: 1,
          mime: 'text/markdown',
          size: 7,
          storage_key: null,
          sha256: null,
          position: 1024,
          created_at: now,
          updated_at: now,
        })
        .execute();
      expect(
        await handle.db
          .selectFrom('vault_nodes')
          .select('name')
          .where('tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ name: 'start.md' });

      // the pre-existing rows survived the upgrade untouched
      expect(
        await handle.db
          .selectFrom('tenant_members')
          .select('role')
          .where('tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ role: 'admin' });
      expect(
        await handle.db
          .selectFrom('permissions')
          .select('object_type')
          .where('tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ object_type: 'space' });
    } finally {
      await handle.destroy();
    }
  });
});
