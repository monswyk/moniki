import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { buildApp } from '../../../src/server/app.js';
import { hashPassword } from '../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../src/server/auth/services.js';
import { createApiToken, deleteApiToken } from '../../../src/server/auth/tokens.js';
import { loadConfig } from '../../../src/server/config.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import type { Database, TenantRole } from '../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { createRegistry } from '../../../src/server/services/registry.js';
import { attachmentServices } from '../../../src/server/services/attachments/attachments.js';
import { backupServices } from '../../../src/server/services/backup/backup.js';
import { backupAccessServices } from '../../../src/server/services/backup/access.js';
import { backupRestoreServices } from '../../../src/server/services/backup/restore.js';
import { fontServices } from '../../../src/server/services/fonts/fonts.js';
import { coreServices } from '../../../src/server/services/system.js';
import { testDb } from '../../db/helpers.js';
import { testEnv } from '../services/helpers.js';

const PASSWORD = 'hunter2-hunter2';
const DOC = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
};

const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

/** Migrated schema + listening app; every test gets its own pair. */
async function openTest(configOverrides: Record<string, string> = {}) {
  const handle = await testDb();
  const app = buildApp(loadConfig({ ...testEnv(), ...configOverrides }), {
    db: handle,
    migrate: false,
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  return { db: handle.db, app, port };
}

async function seedTenant(db: Kysely<Database>, key: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({
      id,
      key,
      name: `Tenant ${key}`,
      status: 'active',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedUser(db: Kysely<Database>, email: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name: 'Test User',
      password_hash: await hashPassword(PASSWORD),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedMembership(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
  role: TenantRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

async function seedPlacement(db: Kysely<Database>, tenantId: string): Promise<string> {
  // A fresh book to write into: organization → project → book, seeded
  // directly so the tool flow below starts at create_page.
  const organizationId = newId();
  await scoped(db, tenantId)
    .insertInto('organizations', {
      id: organizationId,
      key: `org-${organizationId.slice(0, 6)}`,
      name: 'Org',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  const projectId = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id: projectId,
      organization_id: organizationId,
      key: `proj-${projectId.slice(0, 6)}`,
      name: 'Project',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  const bookId = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id: bookId,
      project_id: projectId,
      name: 'Book',
      position: 1024,
      is_public: false,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return bookId;
}

async function mintToken(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
): Promise<{ id: string; token: string }> {
  return createApiToken(db, { userId, tenantId, name: 'mcp-test', expiresAt: null });
}

/** Admin user with membership, token and a fresh book, ready for tool calls. */
async function openAdminTest(configOverrides: Record<string, string> = {}) {
  const test = await openTest(configOverrides);
  const tenantId = await seedTenant(test.db, 'default');
  const userId = await seedUser(test.db, 'ada@example.com');
  await seedMembership(test.db, tenantId, userId, 'admin');
  const { id: tokenId, token } = await mintToken(test.db, tenantId, userId);
  const bookId = await seedPlacement(test.db, tenantId);
  return { ...test, tenantId, userId, tokenId, token, bookId };
}

async function connectClient(port: number, token: string): Promise<Client> {
  const client = new Client({ name: 'mcp-test-client', version: '0.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

async function callTool(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = (result.content as { type: string; text?: string }[]).find(
    (part) => part.type === 'text',
  )?.text;
  return { result, payload: JSON.parse(text ?? 'null') as Record<string, unknown> };
}

/** Raw POST /mcp bypassing the SDK client (for pre-transport answers). */
async function rawPost(
  port: number,
  headers: Record<string, string> = {},
  method: 'POST' | 'GET' | 'DELETE' = 'POST',
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method,
    headers: {
      accept: 'application/json, text/event-stream',
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(method === 'POST' ? { body: '{}' } : {}),
  });
}

const MCP_SERVICES = [
  ...coreServices,
  ...attachmentServices,
  ...fontServices,
  ...backupServices,
  ...backupAccessServices,
  ...backupRestoreServices,
];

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

  it('answers not_supported for stream services until card D3', async () => {
    const { app, port, token } = await openAdminTest();
    const client = await connectClient(port, token);
    const { result, payload } = await callTool(client, 'get_attachment', {
      id: 'does-not-matter',
      filename: 'x.bin',
    });
    expect(result.isError).toBe(true);
    expect(payload.code).toBe('not_supported');
    expect(String(payload.message)).toMatch(/stream/i);
    await client.close();
    await app.close();
  });
});
