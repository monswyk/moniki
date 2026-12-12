import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app.js';

interface PackageJson {
  version: string;
}

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as PackageJson;

describe('GET /healthz', () => {
  it('returns 200 with status, version and commit', async () => {
    const app = buildApp();
    const response = await app.inject({ method: 'GET', url: '/healthz' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: string; version: string; commit: string };
    expect(body.status).toBe('ok');
    expect(body.version).toBe(pkg.version);
    expect(typeof body.commit).toBe('string');

    await app.close();
  });
});
