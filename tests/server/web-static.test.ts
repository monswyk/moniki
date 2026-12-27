import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app.js';
import { loadConfig } from '../../src/server/config.js';
import { testEnv } from './services/helpers.js';

interface PackageJson {
  version: string;
}

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as PackageJson;

const webDist = fileURLToPath(new URL('../fixtures/web-dist', import.meta.url));

function makeWebApp() {
  return buildApp(loadConfig(testEnv()), { migrate: false, webDist });
}

describe('web static serving with SPA fallback', () => {
  it('serves index.html for /t/x/anything with no-cache', async () => {
    const app = makeWebApp();
    const response = await app.inject({ method: 'GET', url: '/t/x/anything' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.body).toContain('web fixture marker');
    expect(response.headers['cache-control']).toBe('no-cache');

    await app.close();
  });

  it('serves index.html at the root', async () => {
    const app = makeWebApp();
    const response = await app.inject({ method: 'GET', url: '/' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('web fixture marker');

    await app.close();
  });

  it('serves index.html for the /login deep link on a hard reload', async () => {
    const app = makeWebApp();
    const response = await app.inject({ method: 'GET', url: '/login' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.body).toContain('web fixture marker');
    expect(response.headers['cache-control']).toBe('no-cache');

    await app.close();
  });

  it('caches hashed assets for a year but index.html never', async () => {
    const app = makeWebApp();
    const asset = await app.inject({ method: 'GET', url: '/assets/app-DEADBEEF.js' });
    const index = await app.inject({ method: 'GET', url: '/index.html' });

    expect(asset.statusCode).toBe(200);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(index.headers['cache-control']).toBe('no-cache');

    await app.close();
  });

  it('keeps API routes and infrastructure routes intact', async () => {
    const app = makeWebApp();
    const info = await app.inject({ method: 'GET', url: '/api/system/info' });
    const health = await app.inject({ method: 'GET', url: '/healthz' });

    expect(info.statusCode).toBe(200);
    expect(info.json()).toEqual({
      version: pkg.version,
      commit: expect.any(String),
      // Card L1: the footer link needs the source address even without SOURCE_URL.
      sourceUrl: 'https://github.com/monswyk/moniki',
    });
    expect(health.statusCode).toBe(200);

    await app.close();
  });

  it('serves the generated license list at /licenses.txt without login (card L1)', async () => {
    const app = makeWebApp();
    const response = await app.inject({ method: 'GET', url: '/licenses.txt' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.body).toContain('Moniki third-party license list');

    await app.close();
  });

  it('answers unknown /api paths with the JSON 404, not the SPA', async () => {
    const app = makeWebApp();
    const response = await app.inject({ method: 'GET', url: '/api/does-not-exist' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: 'not_found', message: expect.any(String) },
    });

    await app.close();
  });

  it('keeps the JSON 404 when no web dist is configured', async () => {
    // Tests run outside NODE_ENV=production, so the default dist/web
    // resolution stays off and API-only behaviour is unchanged.
    const app = buildApp(loadConfig(testEnv()), { migrate: false });
    const response = await app.inject({ method: 'GET', url: '/t/x/anything' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: 'not_found', message: expect.any(String) },
    });

    await app.close();
  });
});
