/**
 * The harness must fail database tests loudly when DATABASE_URL is missing —
 * a clear message naming the secrets file beats a silent skip (card 08d).
 * The missing environment is simulated by deleting it inside this file only.
 */
import { expect, it } from 'vitest';
import { requiredDatabaseUrl, testDb } from './helpers.js';

it('fails with a clear message naming /opt/data/secrets/moniki.env', async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    await expect(testDb()).rejects.toThrow(
      /DATABASE_URL is not set[\s\S]*\/opt\/data\/secrets\/moniki\.env/,
    );
    expect(() => requiredDatabaseUrl()).toThrow(/moniki\.env/);
  } finally {
    if (saved !== undefined) {
      process.env.DATABASE_URL = saved;
    }
  }
});
