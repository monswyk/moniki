import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../../../src/server/app.js';
import { loadConfig } from '../../../src/server/config.js';
import { defineService } from '../../../src/server/services/define.js';
import { ConflictError, NotFoundError } from '../../../src/server/services/errors.js';
import { makeContext, noopDb, testEnv, testUser } from './helpers.js';

const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

/** Test probes; each one exercises one branch of the route pipeline. */
const probes = [
  defineService({
    name: 'probe.create',
    description: 'Needs a title.',
    input: z.object({ title: z.string().min(1) }),
    output: z.object({ id: z.string() }),
    permission: { action: 'public' },
    http: { method: 'POST', path: '/__test/probe' },
    mcp: { tool: 'probe_create' },
    handler: async () => ({ id: 'p-1' }),
  }),
  defineService({
    name: 'probe.whoami',
    description: 'Requires a signed-in user.',
    input: z.object({}),
    output: z.object({ email: z.string() }),
    permission: { action: 'authenticated' },
    http: { method: 'GET', path: '/__test/probe/whoami' },
    mcp: { tool: 'probe_whoami' },
    handler: async (ctx) => ({ email: ctx.user?.email ?? 'anonymous' }),
  }),
  defineService({
    name: 'probe.edit',
    description: 'Requires the edit grant.',
    input: z.object({}),
    output: z.object({ done: z.literal(true) }),
    permission: { action: 'edit', object: () => ({ type: 'page', id: 'p-1' }) },
    http: { method: 'POST', path: '/__test/probe/edit' },
    mcp: { tool: 'probe_edit' },
    handler: async () => ({ done: true as const }),
  }),
  defineService({
    name: 'probe.missing',
    description: 'Reports a missing page.',
    input: z.object({}),
    output: z.object({}),
    permission: { action: 'public' },
    http: { method: 'GET', path: '/__test/probe/missing' },
    mcp: { tool: 'probe_missing' },
    handler: async () => {
      throw new NotFoundError('page is gone');
    },
  }),
  defineService({
    name: 'probe.conflict',
    description: 'Reports a slug conflict.',
    input: z.object({}),
    output: z.object({}),
    permission: { action: 'public' },
    http: { method: 'POST', path: '/__test/probe/conflict' },
    mcp: { tool: 'probe_conflict' },
    handler: async () => {
      throw new ConflictError('slug "home" is already taken', { slug: 'home' });
    },
  }),
  defineService({
    name: 'probe.broken',
    description: 'Violates its own output schema.',
    input: z.object({}),
    output: z.object({ count: z.number() }),
    permission: { action: 'public' },
    http: { method: 'GET', path: '/__test/probe/broken' },
    mcp: { tool: 'probe_broken' },
    handler: async () => ({ count: 'NaN-ish' }) as unknown as { count: number },
  }),
  defineService({
    name: 'probe.echo',
    description: 'Merges route params and query string into the input.',
    input: z.object({ id: z.string(), q: z.string() }),
    output: z.object({ id: z.string(), q: z.string() }),
    permission: { action: 'public' },
    http: { method: 'GET', path: '/__test/probe/:id' },
    mcp: { tool: 'probe_echo' },
    handler: async (_ctx, input) => input,
  }),
];

function appWith(overrides: Parameters<typeof buildApp>[1] = {}) {
  return buildApp(loadConfig(testEnv()), { migrate: false, extraServices: probes, ...overrides });
}

describe('generated REST routes', () => {
  it('serves the sample service system.info over HTTP with version and commit', async () => {
    const app = appWith();
    const response = await app.inject({ method: 'GET', url: '/api/system/info' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      version: pkg.version,
      commit: expect.any(String),
      sourceUrl: 'https://github.com/monswyk/moniki',
    });
    await app.close();
  });

  it('returns 400 with field issues when input validation fails', async () => {
    const app = appWith();
    const response = await app.inject({ method: 'POST', url: '/__test/probe', payload: {} });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: {
        code: 'validation_error',
        message: 'Invalid request',
        details: [{ path: 'title', message: expect.any(String) }],
      },
    });
    await app.close();
  });

  it('merges params, query and body into the service input', async () => {
    const app = appWith();
    const response = await app.inject({ method: 'GET', url: '/__test/probe/p-42?q=search' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: 'p-42', q: 'search' });
    await app.close();
  });

  it('returns 401 when the service requires a user but none is present', async () => {
    const app = appWith();
    const response = await app.inject({ method: 'GET', url: '/__test/probe/whoami' });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: { code: 'unauthorized', message: 'Authentication required' },
    });
    await app.close();
  });

  it('returns 403 when the permission checker denies the action', async () => {
    // Card 11 made buildApp default to the engine checker, which queries the
    // database; this route-mapping test injects an explicit denying checker so
    // it still asserts the 403 mapping of a denial (probe.edit needs `edit`).
    const app = appWith({
      permissionChecker: { can: async () => false },
      buildContext: (request) =>
        makeContext({
          db: noopDb,
          logger: request.log,
          t: request.t,
          user: testUser,
        }),
    });
    const response = await app.inject({ method: 'POST', url: '/__test/probe/edit' });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: { code: 'forbidden', message: 'Not allowed' } });
    await app.close();
  });

  it('serves an authenticated service once the context carries a user', async () => {
    const app = appWith({
      buildContext: (request) =>
        makeContext({
          db: noopDb,
          logger: request.log,
          t: request.t,
          user: testUser,
        }),
    });
    const response = await app.inject({ method: 'GET', url: '/__test/probe/whoami' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ email: testUser.email });
    await app.close();
  });

  it('maps a handler-thrown NotFoundError to 404', async () => {
    const app = appWith();
    const response = await app.inject({ method: 'GET', url: '/__test/probe/missing' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
    await app.close();
  });

  it('maps ConflictError to 409 including its details', async () => {
    const app = appWith();
    const response = await app.inject({ method: 'POST', url: '/__test/probe/conflict' });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: {
        code: 'conflict',
        message: 'Conflicts with the current state',
        details: { slug: 'home' },
      },
    });
    await app.close();
  });

  it('returns 500 with the generic envelope when output validation fails', async () => {
    const app = appWith();
    const response = await app.inject({ method: 'GET', url: '/__test/probe/broken' });

    expect(response.statusCode).toBe(500);
    const body = response.json() as { error: { code: string; message: string } };
    expect(body.error).toEqual({ code: 'internal_error', message: 'Internal server error' });
    expect(response.body).not.toContain('NaN-ish');
    await app.close();
  });
});
