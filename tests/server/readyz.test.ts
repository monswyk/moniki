import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app.js';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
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

describe('GET /readyz', () => {
  it('returns 200 ready against the PostgreSQL test database', async () => {
    const handle = await testDb();
    const app = buildApp(makeConfig(), { db: handle });

    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready' });

    await app.close();
  });

  it('returns 503 without error details after the database was destroyed', async () => {
    const handle = await testDb();
    // migrate: false — the handle is destroyed below, so the onReady hook
    // must not try to run migrations on it (card 04 requires this skip).
    const app = buildApp(makeConfig(), { db: handle, migrate: false });
    await handle.destroy();

    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable' });
    expect(response.body).not.toMatch(/destroyed|sqlite|database/i);

    // onClose destroys the same handle again; that must be a no-op.
    await app.close();
  });
});
