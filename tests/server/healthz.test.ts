import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app.js';
import { loadConfig } from '../../src/server/config.js';

interface PackageJson {
  version: string;
}

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as PackageJson;

describe('GET /healthz', () => {
  it('returns 200 with status, version and commit', async () => {
    const app = buildApp(
      loadConfig({
        DATABASE_URL: 'postgres://placeholder@127.0.0.1:1/placeholder',
        BASE_URL: 'https://wiki.example.com',
        SECRET_KEY: 'a'.repeat(32),
        LOG_LEVEL: 'fatal',
      }),
      // The health route must not touch the database; migration is skipped so
      // the lazily opened placeholder URL stays unopened.
      { migrate: false },
    );
    const response = await app.inject({ method: 'GET', url: '/healthz' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: string; version: string; commit: string };
    expect(body.status).toBe('ok');
    expect(body.version).toBe(pkg.version);
    expect(typeof body.commit).toBe('string');

    await app.close();
  });
});
