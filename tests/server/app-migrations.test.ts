import { describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../../src/server/app.js';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
import { createDb, type DatabaseHandle } from '../../src/server/db/index.js';
import type { Database } from '../../src/server/db/schema.js';

function makeConfig(): AppConfig {
  return loadConfig({
    DATABASE_URL: 'sqlite::memory:',
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  });
}

async function expectMigrated(db: Kysely<Database>): Promise<void> {
  const count = await sql<{ n: number }>`select count(*) as n from kysely_migration`.execute(db);
  expect(count.rows[0]?.n).toBe(2);
  const tables = await sql<{ name: string }>`
    select name from sqlite_master where type = 'table' and name = 'users'
  `.execute(db);
  expect(tables.rows).toHaveLength(1);
}

// Default deps path of buildApp: without deps.migrate the onReady hook must
// have created the schema before the first request (card 04 review round 1).
// The handle is passed in so the test can inspect the very database the app
// migrated; app.close() would destroy it.
describe('buildApp migrates the database on startup by default', () => {
  async function openApp(): Promise<{ handle: DatabaseHandle; app: ReturnType<typeof buildApp> }> {
    const config = makeConfig();
    const handle = createDb(config);
    const app = buildApp(config, { db: handle });
    return { handle, app };
  }

  it('runs migrations before the first injected request', async () => {
    const { handle, app } = await openApp();

    const response = await app.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);

    await expectMigrated(handle.db);
    await app.close();
  });

  it('runs migrations when the app is only readied', async () => {
    const { handle, app } = await openApp();

    await app.ready();

    await expectMigrated(handle.db);
    await app.close();
  });
});
