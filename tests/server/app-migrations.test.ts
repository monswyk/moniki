import { describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../../src/server/app.js';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
import type { DatabaseHandle } from '../../src/server/db/index.js';
import type { Database } from '../../src/server/db/schema.js';
import { testDb } from '../db/helpers.js';

/** buildApp always receives the injected handle below; this URL is only parsed. */
const PLACEHOLDER_DATABASE_URL = 'postgres://placeholder@127.0.0.1:1/placeholder';

function makeConfig(): AppConfig {
  return loadConfig({
    DATABASE_URL: PLACEHOLDER_DATABASE_URL,
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  });
}

async function expectMigrated(db: Kysely<Database>): Promise<void> {
  const count = await sql<{ n: number }>`select count(*)::int as n from kysely_migration`.execute(
    db,
  );
  expect(count.rows[0]?.n).toBe(10);
  const tables = await sql<{ name: string }>`
    select table_name as name from information_schema.tables
    where table_schema = current_schema() and table_name = 'users'
  `.execute(db);
  expect(tables.rows).toHaveLength(1);
}

// Default deps path of buildApp: without deps.migrate the onReady hook must
// have created the schema before the first request (card 04 review round 1).
// The handle is passed in so the test can inspect the very database the app
// migrated; app.close() would destroy it. The handle comes from the test
// harness, so migrations land in the scratch schema, never in `public`.
describe('buildApp migrates the database on startup by default', () => {
  async function openApp(): Promise<{ handle: DatabaseHandle; app: ReturnType<typeof buildApp> }> {
    const handle = await testDb({ migrate: false });
    const app = buildApp(makeConfig(), { db: handle });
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
