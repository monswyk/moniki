import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../../src/server/app.js';
import { loadConfig } from '../../src/server/config.js';

/** The errors namespace of the core language, typed by the keys the tests assert on. */
interface ErrorStrings {
  internal: string;
  notFound: string;
  validation: string;
  unauthorized: string;
  forbidden: string;
}

const enErrors = JSON.parse(
  readFileSync(new URL('../../locales/en/errors.json', import.meta.url), 'utf8'),
) as ErrorStrings;

interface ErrorBody {
  error: { code: string; message: string };
}

function buildTestApp() {
  const app = buildApp(
    loadConfig({
      DATABASE_URL: 'postgres://placeholder@127.0.0.1:1/placeholder',
      BASE_URL: 'https://wiki.example.com',
      SECRET_KEY: 'a'.repeat(32),
      LOG_LEVEL: 'fatal',
    }),
    // No route below touches the database; the placeholder stays unopened.
    { migrate: false },
  );
  app.get('/throws-400', () => {
    throw Object.assign(new Error('secret validation detail'), { statusCode: 400 });
  });
  app.get('/throws-401', () => {
    throw Object.assign(new Error('secret auth detail'), { statusCode: 401 });
  });
  app.get('/throws-403', () => {
    throw Object.assign(new Error('secret acl detail'), { statusCode: 403 });
  });
  app.get('/throws-boom', () => {
    throw new Error('kaboom');
  });
  app.get('/translated', (request) => ({ message: request.t('errors:forbidden') }));
  return app;
}

describe('i18n request wiring', () => {
  it('answers unknown routes with the translated notFound message', async () => {
    const app = buildTestApp();
    const response = await app.inject({ method: 'GET', url: '/nope' });

    expect(response.statusCode).toBe(404);
    expect(response.json<ErrorBody>()).toEqual({
      error: { code: 'not_found', message: enErrors.notFound },
    });

    await app.close();
  });

  it('maps client error statuses to translated error keys without leaking details', async () => {
    const app = buildTestApp();

    const cases: { url: string; status: number; code: string; message: string }[] = [
      { url: '/throws-400', status: 400, code: 'validation_error', message: enErrors.validation },
      { url: '/throws-401', status: 401, code: 'unauthorized', message: enErrors.unauthorized },
      { url: '/throws-403', status: 403, code: 'forbidden', message: enErrors.forbidden },
    ];
    for (const testCase of cases) {
      const response = await app.inject({ method: 'GET', url: testCase.url });
      expect(response.statusCode).toBe(testCase.status);
      expect(response.json<ErrorBody>()).toEqual({
        error: { code: testCase.code, message: testCase.message },
      });
    }

    await app.close();
  });

  it('answers unexpected errors with 500 and the translated internal message', async () => {
    const app = buildTestApp();
    const response = await app.inject({ method: 'GET', url: '/throws-boom' });

    expect(response.statusCode).toBe(500);
    expect(response.json<ErrorBody>()).toEqual({
      error: { code: 'internal_error', message: enErrors.internal },
    });
    expect(response.body).not.toContain('kaboom');

    await app.close();
  });

  it('decorates the request with t and serves the core language while only en is loaded', async () => {
    const app = buildTestApp();
    const response = await app.inject({
      method: 'GET',
      url: '/translated',
      headers: { 'accept-language': 'de-CH,de;q=0.9' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ message: string }>()).toEqual({ message: enErrors.forbidden });

    await app.close();
  });

  it('accepts a malformed Accept-Language header without failing', async () => {
    const app = buildTestApp();
    const response = await app.inject({
      method: 'GET',
      url: '/translated',
      headers: { 'accept-language': '???' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ message: string }>()).toEqual({ message: enErrors.forbidden });

    await app.close();
  });
});
