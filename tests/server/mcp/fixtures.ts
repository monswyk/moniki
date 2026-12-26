import type { AddressInfo } from 'node:net';
import type { Kysely } from 'kysely';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { buildApp } from '../../../src/server/app.js';
import { hashPassword } from '../../../src/server/auth/password.js';
import { createApiToken } from '../../../src/server/auth/tokens.js';
import { loadConfig } from '../../../src/server/config.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import type { Database, TenantRole } from '../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { attachmentServices } from '../../../src/server/services/attachments/attachments.js';
import { backupServices } from '../../../src/server/services/backup/backup.js';
import { backupAccessServices } from '../../../src/server/services/backup/access.js';
import { backupRestoreServices } from '../../../src/server/services/backup/restore.js';
import { fontServices } from '../../../src/server/services/fonts/fonts.js';
import { coreServices } from '../../../src/server/services/system.js';
import { testDb } from '../../db/helpers.js';
import { testEnv } from '../services/helpers.js';

/**
 * Shared fixtures for the MCP integration suites (t_7f1a7a57/D2 and
 * t_7293fad6/D3): a migrated schema, a listening app on a random port,
 * seeded tenants/users/tokens and a connected SDK client. Extracted from
 * mcp.test.ts so the card-D3 file/Ressource/Tenant tests use the identical
 * real-HTTP setup.
 */

export const PASSWORD = 'hunter2-hunter2';
export const DOC = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
};

/** The service groups `buildApp` registers without `extraServices`. */
export const MCP_SERVICES = [
  ...coreServices,
  ...attachmentServices,
  ...fontServices,
  ...backupServices,
  ...backupAccessServices,
  ...backupRestoreServices,
];

/** Migrated schema + listening app; every test gets its own pair. */
export async function openTest(configOverrides: Record<string, string> = {}) {
  const handle = await testDb();
  const app = buildApp(loadConfig({ ...testEnv(), ...configOverrides }), {
    db: handle,
    migrate: false,
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  return { db: handle.db, app, port };
}

export async function seedTenant(db: Kysely<Database>, key: string): Promise<string> {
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

export async function seedUser(db: Kysely<Database>, email: string): Promise<string> {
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

export async function seedMembership(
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

export async function seedPlacement(db: Kysely<Database>, tenantId: string): Promise<string> {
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

export async function mintToken(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
): Promise<{ id: string; token: string }> {
  return createApiToken(db, { userId, tenantId, name: 'mcp-test', expiresAt: null });
}

/** Admin user with membership, token and a fresh book, ready for tool calls. */
export async function openAdminTest(configOverrides: Record<string, string> = {}) {
  const test = await openTest(configOverrides);
  const tenantId = await seedTenant(test.db, 'default');
  const userId = await seedUser(test.db, 'ada@example.com');
  await seedMembership(test.db, tenantId, userId, 'admin');
  const { id: tokenId, token } = await mintToken(test.db, tenantId, userId);
  const bookId = await seedPlacement(test.db, tenantId);
  return { ...test, tenantId, userId, tokenId, token, bookId };
}

export async function connectClient(port: number, token: string): Promise<Client> {
  const client = new Client({ name: 'mcp-test-client', version: '0.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

/** Calls a tool and JSON-parses its first text part (payload). */
export async function callTool(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = (result.content as { type: string; text?: string }[]).find(
    (part) => part.type === 'text',
  )?.text;
  return { result, payload: JSON.parse(text ?? 'null') as Record<string, unknown> };
}

/** The embedded MCP resource part of a tool result (card D3 point 3). */
export function resourcePart(result: CallToolResult): {
  uri: string;
  mimeType: string;
  blob: string;
} {
  const part = (result.content as Record<string, unknown>[]).find((p) => p.type === 'resource') as
    { resource?: Record<string, unknown> } | undefined;
  const resource = part?.resource as { uri: string; mimeType: string; blob: string } | undefined;
  if (resource === undefined) {
    throw new Error('no embedded resource part in tool result');
  }
  return resource;
}

/** Raw POST /mcp bypassing the SDK client (for pre-transport answers). */
export async function rawPost(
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
