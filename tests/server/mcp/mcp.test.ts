import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetLoginRateLimiter } from '../../../src/server/auth/services.js';
import { deleteApiToken } from '../../../src/server/auth/tokens.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import { createRegistry } from '../../../src/server/services/registry.js';
import {
  DOC,
  MCP_SERVICES,
  PASSWORD,
  callTool,
  connectClient,
  mintToken,
  openAdminTest,
  openTest,
  rawPost,
  seedMembership,
  seedPlacement,
  seedTenant,
  seedUser,
} from './fixtures.js';

/**
 * End-to-end MCP behaviour over real HTTP with the official SDK client
 * (card D2). Shared fixtures live in ./fixtures.ts; file, resource and
 * tenant-switch coverage of card D3 lives in ./mcp-files.test.ts.
 */

const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

describe('MCP endpoint over Streamable HTTP', () => {
  beforeEach(() => {
    resetLoginRateLimiter();
  });

  it('initializes with serverInfo name moniki and version+commit', async () => {
    const { app, port, token } = await openAdminTest();
    const client = await connectClient(port, token);
    const serverInfo = client.getServerVersion();
    expect(serverInfo?.name).toBe('moniki');
    // serverInfo carries the package version and the commit as build
    // metadata (`MONIKI_COMMIT` unset in tests → `dev`).
    expect(serverInfo?.version).toBe(`${pkg.version}+dev`);
    await client.close();
    await app.close();
  });

  it('tools/list equals the registry tool set with schemas and hints', async () => {
    const { app, port, token } = await openAdminTest();
    const client = await connectClient(port, token);
    const listed = await client.listTools();
    const reference = createRegistry();
    for (const service of MCP_SERVICES) {
      reference.register(service);
    }
    const expected = reference
      .list()
      .filter((service) => service.mcp !== false)
      .map((service) => (service.mcp as { tool: string }).tool)
      .sort();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual(expected);

    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
    const createPage = byName.get('create_page');
    expect(createPage?.description).toBeTruthy();
    expect(createPage?.inputSchema.type).toBe('object');
    // Refined inputs keep the object top level (the input `.refine()` of
    // pages.create must not leak a anyOf/allOf root).
    expect(createPage?.inputSchema.properties).toHaveProperty('title');
    expect(createPage?.annotations?.destructiveHint).toBe(false);
    const getPage = byName.get('get_page_meta');
    expect(getPage?.annotations?.readOnlyHint).toBe(true);
    const deleteTool = byName.get('delete');
    expect(deleteTool?.annotations?.destructiveHint).toBe(true);
    expect(deleteTool?.annotations?.readOnlyHint).toBe(false);
    // Opt-outs stay out of the tool set (account.changePassword is a
    // `mcp: false` service; its dotted name must not appear as a tool).
    expect(byName.has('auth.login')).toBe(false);
    // Card S1: the hierarchy tools carry the Space names; no tool of the
    // old "organization" era remains (pre-1.0, aliases were not kept).
    for (const tool of ['create_space', 'list_spaces', 'get_space', 'update_space']) {
      expect(byName.has(tool), tool).toBe(true);
    }
    expect([...byName.keys()].some((name) => name.includes('organization'))).toBe(false);
    await client.close();
    await app.close();
  });

  it('runs create_page -> get_page_meta -> publish_page with page_versions source mcp', async () => {
    const { app, port, db, tenantId, token, bookId } = await openAdminTest();
    const client = await connectClient(port, token);

    const created = await callTool(client, 'create_page', {
      bookId,
      title: 'MCP Page',
      contentJson: DOC,
    });
    expect(created.result.isError).toBeFalsy();
    const pageId = String(created.payload.id);
    const structured = created.result.structuredContent as Record<string, unknown>;
    expect(structured.id).toBe(pageId);
    expect(structured.title).toBe('MCP Page');
    // Text content carries the same JSON as structuredContent.
    expect(created.payload).toEqual(structured);

    const meta = await callTool(client, 'get_page_meta', { id: pageId });
    expect(meta.result.isError).toBeFalsy();
    expect(meta.payload.title).toBe('MCP Page');

    const published = await callTool(client, 'publish_page', { id: pageId, contentJson: DOC });
    expect(published.result.isError).toBeFalsy();
    expect(published.payload.version).toBe(1);

    const row = await scoped(db, tenantId)
      .selectFrom('page_versions')
      .select(['source', 'version'])
      .where('page_id', '=', pageId)
      .executeTakeFirstOrThrow();
    expect(row.source).toBe('mcp');
    expect(Number(row.version)).toBe(1);

    await client.close();
    await app.close();
  });

  it('answers 401 with WWW-Authenticate for missing, revoked and cookie-only calls', async () => {
    const { app, port, db, token, userId, tenantId, tokenId } = await openAdminTest();

    const noAuth = await rawPost(port);
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('www-authenticate')).toBe('Bearer');
    expect((await noAuth.json()).error.code).toBe('unauthorized');

    await deleteApiToken(db, tenantId, tokenId, userId);
    const revoked = await rawPost(port, { authorization: `Bearer ${token}` });
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get('www-authenticate')).toBe('Bearer');
    expect((await revoked.json()).error.code).toBe('invalid_token');

    // A session cookie alone must not authenticate (CSRF): the endpoint is
    // bearer-only.
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'ada@example.com', password: PASSWORD },
    });
    const rawCookie = (login.headers as Record<string, string | string[]>)['set-cookie'];
    const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)!.split(';')[0]!;
    const cookieOnly = await rawPost(port, { cookie });
    expect(cookieOnly.status).toBe(401);
    expect(cookieOnly.headers.get('www-authenticate')).toBe('Bearer');

    await app.close();
  });

  it('rejects a foreign Origin with 403 even with a valid token', async () => {
    const { app, port, token } = await openAdminTest();
    const foreign = await rawPost(port, {
      authorization: `Bearer ${token}`,
      origin: 'https://evil.example',
    });
    expect(foreign.status).toBe(403);
    expect((await foreign.json()).error.code).toBe('forbidden');
    await app.close();
  });

  it('serves POST only: GET and DELETE answer 405 with Allow: POST', async () => {
    const { app, port, token } = await openAdminTest();
    for (const method of ['GET', 'DELETE'] as const) {
      const response = await rawPost(port, { authorization: `Bearer ${token}` }, method);
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('POST');
    }
    await app.close();
  });

  it('answers 404 on every method when MCP_ENABLED=false', async () => {
    const { app, port, token } = await openAdminTest({ MCP_ENABLED: 'false' });
    expect((await rawPost(port)).status).toBe(404);
    expect((await rawPost(port, { authorization: `Bearer ${token}` })).status).toBe(404);
    expect((await rawPost(port, {}, 'GET')).status).toBe(404);
    expect((await rawPost(port, {}, 'DELETE')).status).toBe(404);
    await app.close();
  });

  it('a reader token gets the forbidden error on writing tools', async () => {
    const test = await openTest();
    const tenantId = await seedTenant(test.db, 'default');
    const userId = await seedUser(test.db, 'reada@example.com');
    await seedMembership(test.db, tenantId, userId, 'user');
    const { token } = await mintToken(test.db, tenantId, userId);
    const bookId = await seedPlacement(test.db, tenantId);

    const client = await connectClient(test.port, token);
    const { result, payload } = await callTool(client, 'create_page', {
      bookId,
      title: 'Nope',
    });
    expect(result.isError).toBe(true);
    expect(payload.code).toBe('forbidden');
    expect(typeof payload.message).toBe('string');

    await client.close();
    await test.app.close();
  });

  it('a token of tenant A cannot read a page of tenant B', async () => {
    const test = await openTest();
    const alphaId = await seedTenant(test.db, 'alpha');
    const betaId = await seedTenant(test.db, 'beta');
    const ada = await seedUser(test.db, 'ada@example.com');
    await seedMembership(test.db, alphaId, ada, 'admin');
    const bob = await seedUser(test.db, 'bob@example.com');
    await seedMembership(test.db, betaId, bob, 'admin');
    const alphaToken = (await mintToken(test.db, alphaId, ada)).token;
    const betaToken = (await mintToken(test.db, betaId, bob)).token;
    const alphaBook = await seedPlacement(test.db, alphaId);

    const alpha = await connectClient(test.port, alphaToken);
    const created = await callTool(alpha, 'create_page', {
      bookId: alphaBook,
      title: 'Alpha page',
    });
    const pageId = String(created.payload.id);
    await alpha.close();

    const beta = await connectClient(test.port, betaToken);
    const peek = await callTool(beta, 'get_page_meta', { id: pageId });
    expect(peek.result.isError).toBe(true);
    expect(peek.payload.code).toBe('not_found');
    await beta.close();
    await test.app.close();
  });

  it('carries the field issues in a validation error', async () => {
    const { app, port, token, bookId } = await openAdminTest();
    const client = await connectClient(port, token);
    // pages.create refines placement fields; publish needs a real page.
    const bad = await callTool(client, 'publish_page', { contentJson: DOC });
    expect(bad.result.isError).toBe(true);
    expect(bad.payload.code).toBe('validation_error');
    const issues = bad.payload.issues as { path: string; message: string }[];
    expect(Array.isArray(issues)).toBe(true);
    expect(issues.some((issue) => issue.path === 'id')).toBe(true);
    // And the placement refine surfaces as a validation_error too.
    const refine = await callTool(client, 'create_page', { bookId: undefined, title: 'X' });
    expect(refine.payload.code).toBe('validation_error');
    await client.close();
    await app.close();
  });

  it('routes stream tools through the invoker instead of refusing them (card D3)', async () => {
    const { app, port, token } = await openAdminTest();
    const client = await connectClient(port, token);
    // The `not_supported` refusal of card D2 is gone: the call now reaches
    // the service, which reports the unknown attachment as `not_found`.
    const { result, payload } = await callTool(client, 'get_attachment', {
      id: 'does-not-matter',
    });
    expect(result.isError).toBe(true);
    expect(payload.code).toBe('not_found');
    await client.close();
    await app.close();
  });
});
