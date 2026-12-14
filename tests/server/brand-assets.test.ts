// Brand files reach the browser twice (docs/spec/design README §Brand): the
// web bundle root (Vite copies public/ -> dist/web, links in index.html) and
// the /public/ URL prefix served from the repo-root public/ with a long cache.
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app.js';
import { loadConfig } from '../../src/server/config.js';
import { testEnv } from './services/helpers.js';

const fixtureDist = new URL('../fixtures/web-dist/', import.meta.url);

// A dist like the real build output: index.html plus the copied brand files.
const dist = mkdtempSync(join(tmpdir(), 'moniki-brand-dist-'));
copyFileSync(new URL('index.html', fixtureDist), join(dist, 'index.html'));
copyFileSync(new URL('../../public/favicon.svg', import.meta.url), join(dist, 'favicon.svg'));

afterAll(() => {
  rmSync(dist, { recursive: true, force: true });
});

function makeBrandApp() {
  return buildApp(loadConfig(testEnv()), { migrate: false, webDist: dist });
}

describe('brand asset serving', () => {
  it('serves /favicon.svg from the web bundle with the SVG content type', async () => {
    const app = makeBrandApp();
    const response = await app.inject({ method: 'GET', url: '/favicon.svg' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('image/svg+xml');
    expect(response.body).toContain('<svg');

    await app.close();
  });

  it('serves /public/icon-512.png with the PNG content type and a long cache', async () => {
    const app = makeBrandApp();
    const response = await app.inject({ method: 'GET', url: '/public/icon-512.png' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('image/png');
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    // IHDR says 512x512 (byte check lives in tests/scripts/build-icons.test.ts).
    expect(response.rawPayload.readUInt32BE(16)).toBe(512);

    await app.close();
  });

  it('serves the whole public/ directory, not just one file', async () => {
    const app = makeBrandApp();
    const apple = await app.inject({ method: 'GET', url: '/public/apple-touch-icon.png' });
    const favicon = await app.inject({ method: 'GET', url: '/public/favicon.svg' });

    expect(apple.statusCode).toBe(200);
    expect(apple.headers['content-type']).toContain('image/png');
    expect(favicon.statusCode).toBe(200);
    expect(favicon.headers['content-type']).toContain('image/svg+xml');

    await app.close();
  });
});
