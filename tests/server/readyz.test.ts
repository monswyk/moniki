import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app.js';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
import { createDb } from '../../src/server/db/index.js';

function makeConfig(databaseUrl: string): AppConfig {
  return loadConfig({
    DATABASE_URL: databaseUrl,
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  });
}

describe('GET /readyz', () => {
  it('returns 200 ready against an in-memory sqlite database', async () => {
    const app = buildApp(makeConfig('sqlite::memory:'));

    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready' });

    await app.close();
  });

  it('returns 503 without error details after the database was destroyed', async () => {
    const db = createDb(makeConfig('sqlite::memory:'));
    // migrate: false — the handle is destroyed below, so the onReady hook
    // must not try to run migrations on it (card 04 requires this skip).
    const app = buildApp(makeConfig('sqlite::memory:'), { db, migrate: false });
    await db.destroy();

    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable' });
    expect(response.body).not.toMatch(/destroyed|sqlite|database/i);

    // onClose destroys the same handle again; that must be a no-op.
    await app.close();
  });
});
