/**
 * MCP behaviour of read tokens (card F4): `tools/list` only advertises
 * reading tools, a direct call of a changing tool still answers the
 * `token_read_only` error payload, and a non-GET service explicitly marked
 * read-only (validate_diagram) stays callable. Full tokens see and can call
 * the whole tool set as before.
 */
import { describe, expect, it } from 'vitest';
import { createApiToken } from '../../../src/server/auth/tokens.js';
import { buildToolDefinitions } from '../../../src/server/mcp/tools.js';
import { createRegistry } from '../../../src/server/services/registry.js';
import { appServices } from '../../../src/server/app.js';
import { callTool, connectClient, openAdminTest } from './fixtures.js';

describe('MCP with a read-only token (card F4)', () => {
  it('lists only reading tools, calls changing ones with token_read_only', async () => {
    const world = await openAdminTest();
    const { token } = await createApiToken(world.db, {
      userId: world.userId,
      tenantId: world.tenantId,
      name: 'mcp-read',
      expiresAt: null,
      access: 'read',
    });
    const client = await connectClient(world.port, token);

    const listed = await client.listTools();
    const names = new Set(listed.tools.map((tool) => tool.name));
    // Reading tools stay visible, changing tools disappear from the listing.
    expect(names.has('get_page_meta')).toBe(true);
    expect(names.has('validate_diagram')).toBe(true);
    // The MCP-only readers without HTTP binding are explicitly classified
    // read-only (card F4), so they stay visible for a read token.
    expect(names.has('get_page')).toBe(true);
    expect(names.has('list_diagrams')).toBe(true);
    expect(names.has('create_page')).toBe(false);
    expect(names.has('update_page')).toBe(false);
    expect(names.has('publish_page')).toBe(false);
    expect(names.has('delete')).toBe(false);
    // Everything that is listed must also be annotated read-only.
    for (const tool of listed.tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }

    // Hiding is not the enforcement: a direct call still reaches the invoker.
    const denied = await callTool(client, 'create_page', {
      bookId: world.bookId,
      title: 'Never',
      contentJson: { type: 'doc', content: [] },
    });
    expect(denied.result.isError).toBe(true);
    expect(denied.payload.code).toBe('token_read_only');

    // The explicitly marked read-only POST stays usable for a read token.
    const validated = await callTool(client, 'validate_diagram', {
      type: 'mermaid',
      source: 'graph TD; A-->B;',
    });
    expect(validated.result.isError).toBeFalsy();
    expect(validated.payload.valid).toBe(true);

    await client.close();
    await world.app.close();
    // openAdminTest builds and migrates a whole app; under the full parallel
    // gate this sits past the 5 s default (repo convention: 30 s there).
  }, 30_000);

  it('a full token lists the complete tool set (unchanged behaviour)', async () => {
    const world = await openAdminTest();
    const client = await connectClient(world.port, world.token);

    const listed = await client.listTools();
    const names = new Set(listed.tools.map((tool) => tool.name));
    const expectedChanging = buildToolDefinitions(
      (() => {
        const registry = createRegistry();
        for (const service of appServices) {
          registry.register(service);
        }
        return registry;
      })(),
    ).filter((tool) => tool.changesData);
    for (const tool of expectedChanging) {
      expect(names.has(tool.name), tool.name).toBe(true);
    }
    expect(expectedChanging.length).toBeGreaterThan(30);

    await client.close();
    await world.app.close();
  });
});
