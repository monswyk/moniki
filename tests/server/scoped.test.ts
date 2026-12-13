import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
import { createDb, type DatabaseHandle } from '../../src/server/db/index.js';
import { migrateToLatest } from '../../src/server/db/migrate.js';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../src/server/db/util.js';

function makeConfig(): AppConfig {
  return loadConfig({
    DATABASE_URL: 'sqlite::memory:',
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  });
}

const TENANT_KEYS = ['tenant-a', 'tenant-b', 'tenant-c'] as const;

const tenantIds: Record<(typeof TENANT_KEYS)[number], string> = {
  'tenant-a': newId(),
  'tenant-b': newId(),
  'tenant-c': newId(),
};

let handle: DatabaseHandle;

beforeAll(async () => {
  handle = createDb(makeConfig());
  await migrateToLatest(handle.db, { kind: handle.kind });
  for (const key of TENANT_KEYS) {
    await handle.db
      .insertInto('tenants')
      .values({ id: tenantIds[key], key, name: key, created_at: nowMs(), updated_at: nowMs() })
      .execute();
  }
});

afterAll(async () => {
  await handle.destroy();
});

async function insertGroup(tenantId: string, name: string): Promise<string> {
  const id = newId();
  await handle.db
    .insertInto('groups')
    .values({ id, tenant_id: tenantId, name, created_at: nowMs(), updated_at: nowMs() })
    .execute();
  return id;
}

async function countGroups(): Promise<number> {
  const row = await handle.db
    .selectFrom('groups')
    .select((eb) => eb.fn.countAll().as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

describe('scoped()', () => {
  it('selectFrom never returns rows of another tenant', async () => {
    const groupA1 = await insertGroup(tenantIds['tenant-a'], 'A editors');
    const groupA2 = await insertGroup(tenantIds['tenant-a'], 'A readers');
    const groupB = await insertGroup(tenantIds['tenant-b'], 'B devs');

    const rows = await scoped(handle.db, tenantIds['tenant-a'])
      .selectFrom('groups')
      .select(['id', 'tenant_id'])
      .execute();
    expect(rows.map((row) => row.id).sort()).toEqual([groupA1, groupA2].sort());
    expect(rows.every((row) => row.tenant_id === tenantIds['tenant-a'])).toBe(true);

    // A tenant without any rows sees nothing, not the rows of A and B.
    const empty = await scoped(handle.db, tenantIds['tenant-c'])
      .selectFrom('groups')
      .selectAll()
      .execute();
    expect(empty).toEqual([]);

    const bRows = await scoped(handle.db, tenantIds['tenant-b'])
      .selectFrom('groups')
      .select('id')
      .execute();
    expect(bRows.map((row) => row.id)).toEqual([groupB]);
  });

  it('insertInto adds the bound tenant_id when omitted', async () => {
    const id = newId();
    await scoped(handle.db, tenantIds['tenant-a'])
      .insertInto('groups', {
        id,
        name: 'Implicit tenant',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();

    const row = await handle.db
      .selectFrom('groups')
      .select('tenant_id')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row.tenant_id).toBe(tenantIds['tenant-a']);
  });

  it('insertInto throws on a foreign tenant_id before touching the database', async () => {
    const before = await countGroups();

    expect(() =>
      scoped(handle.db, tenantIds['tenant-a']).insertInto('groups', {
        id: newId(),
        tenant_id: tenantIds['tenant-b'],
        name: 'Smuggled',
        created_at: nowMs(),
        updated_at: nowMs(),
      }),
    ).toThrow(/tenant mismatch/);

    expect(await countGroups()).toBe(before);
  });

  it('updateTable and deleteFrom cannot touch another tenant rows', async () => {
    const groupA = await insertGroup(tenantIds['tenant-a'], 'A keep');
    const groupB = await insertGroup(tenantIds['tenant-b'], 'B keep');

    const updateResult = await scoped(handle.db, tenantIds['tenant-a'])
      .updateTable('groups')
      .set({ name: 'Hijacked' })
      .where('id', '=', groupB)
      .executeTakeFirst();
    expect(Number(updateResult.numUpdatedRows)).toBe(0);
    const bRow = await handle.db
      .selectFrom('groups')
      .select('name')
      .where('id', '=', groupB)
      .executeTakeFirstOrThrow();
    expect(bRow.name).toBe('B keep');

    const foreignDelete = await scoped(handle.db, tenantIds['tenant-a'])
      .deleteFrom('groups')
      .where('id', '=', groupB)
      .executeTakeFirst();
    expect(Number(foreignDelete.numDeletedRows)).toBe(0);

    const ownDelete = await scoped(handle.db, tenantIds['tenant-a'])
      .deleteFrom('groups')
      .where('id', '=', groupA)
      .executeTakeFirst();
    expect(Number(ownDelete.numDeletedRows)).toBe(1);
  });
});
