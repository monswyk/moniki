/**
 * The harness must fail database tests loudly when DATABASE_URL is missing —
 * a clear message naming the credentials file of the development server beats
 * a silent skip (cards 08d, FIX-DB). The missing environment is simulated by
 * deleting it inside this file only.
 */
import { expect, it } from 'vitest';
import { requiredDatabaseUrl, testDb } from './helpers.js';

it('fails with a clear message naming /opt/data/secrets/moniki-dev.env', async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    await expect(testDb()).rejects.toThrow(
      /DATABASE_URL is not set[\s\S]*\/opt\/data\/secrets\/moniki-dev\.env/,
    );
    expect(() => requiredDatabaseUrl()).toThrow(/moniki-dev\.env/);
  } finally {
    if (saved !== undefined) {
      process.env.DATABASE_URL = saved;
    }
  }
});

it('names the credentials file when the global setup runs without DATABASE_URL', async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const setup = (await import('../global-setup.js')).default;
    await expect(setup()).rejects.toThrow(/moniki-dev\.env/);
  } finally {
    if (saved !== undefined) {
      process.env.DATABASE_URL = saved;
    }
  }
});
