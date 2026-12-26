import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  callTool,
  connectClient,
  mintToken,
  openAdminTest,
  seedMembership,
  seedUser,
} from './fixtures.js';

/**
 * Card D4 over real HTTP with the official SDK client on a process WITHOUT a
 * collab server: the tools and the page resource speak GitHub-flavoured
 * Markdown, and the version/hash guards answer `version_conflict`. The live
 * transaction behaviour with connected editors is covered with a running
 * collab server in tests/server/services/content/page-content.test.ts.
 */

describe('MCP page content tools (card D4)', () => {
  it('get_page -> update_page -> get_page, edit_section and the resource all speak Markdown', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d4-mcp-'));
    const { app, port, token, bookId, db, tenantId } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      // create_page accepts markdown instead of contentJson (card point 5).
      const created = await callTool(client, 'create_page', {
        bookId,
        title: 'D4 page',
        markdown: '# Start\n\nFirst paragraph.\n\n- one\n- two\n',
      });
      expect(created.result.isError).toBeFalsy();
      const pageId = created.payload.id as string;
      const published = await callTool(client, 'publish_page', { id: pageId });
      expect(published.payload.version).toBe(1);

      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      for (const tool of ['get_page', 'update_page', 'edit_section']) {
        expect(names).toContain(tool);
      }
      const readTool = tools.tools.find((t) => t.name === 'get_page');
      expect(readTool?.annotations?.readOnlyHint).toBe(true);
      const writeTool = tools.tools.find((t) => t.name === 'update_page');
      expect(writeTool?.annotations?.destructiveHint).toBe(false);
      expect(writeTool?.annotations?.readOnlyHint).toBe(false);

      // get_page: Markdown plus the guards an update must present.
      let read = await callTool(client, 'get_page', { id: pageId });
      expect(read.result.isError).toBeFalsy();
      expect(read.payload.markdown).toContain('# Start');
      expect(read.payload.markdown).toContain('- one');
      expect(read.payload.status).toBe('published');
      expect(read.payload.hasUnpublishedChanges).toBe(false);
      const pathTitles = (read.payload.path as { title: string }[]).map((p) => p.title);
      expect(pathTitles.at(-1)).toBe('D4 page');
      expect(pathTitles.length).toBeGreaterThanOrEqual(4); // org, project, book, page
      const version = read.payload.version as number;
      const baseHash = read.payload.contentHash as string;
      expect(baseHash).toMatch(/^[0-9a-f]{64}$/);

      // update_page with matching guards: published and clean -> new version.
      const updated = await callTool(client, 'update_page', {
        id: pageId,
        markdown: '# Start\n\nSecond paragraph.\n',
        base_version: version,
        base_hash: baseHash,
      });
      expect(updated.payload).toEqual({ version: version + 1, published: true });

      read = await callTool(client, 'get_page', { id: pageId });
      expect(read.payload.markdown).toContain('Second paragraph.');
      expect(read.payload.markdown).not.toContain('First paragraph.');
      expect(read.payload.contentHash).not.toBe(baseHash);

      // Stale version: nothing is written, current version travels along.
      const stale = await callTool(client, 'update_page', {
        id: pageId,
        markdown: '# overwritten\n',
        base_version: version,
        base_hash: baseHash,
      });
      expect(stale.result.isError).toBe(true);
      expect(stale.payload.code).toBe('version_conflict');
      expect((stale.payload.details as { current_version: number }).current_version).toBe(
        version + 1,
      );
      read = await callTool(client, 'get_page', { id: pageId });
      expect(read.payload.markdown).toContain('Second paragraph.');

      // edit_section appends below the heading without resending the page.
      const appended = await callTool(client, 'edit_section', {
        id: pageId,
        base_version: version + 1,
        target: 'Start',
        mode: 'append',
        markdown: 'Appended line.\n',
      });
      expect(appended.payload.published).toBe(true);
      read = await callTool(client, 'get_page', { id: pageId });
      expect(read.payload.markdown).toContain('Second paragraph.');
      expect(read.payload.markdown).toContain('Appended line.');

      // Unknown heading: validation error listing the candidates.
      const badTarget = await callTool(client, 'edit_section', {
        id: pageId,
        base_version: read.payload.version as number,
        target: 'Nope',
        mode: 'append',
        markdown: 'x\n',
      });
      expect(badTarget.result.isError).toBe(true);
      const targetIssues = (badTarget.payload.issues ?? []) as { message: string }[];
      expect(targetIssues[0]!.message).toMatch(/"Start" \(blockId: [0-9a-f-]{36}\)/);

      // The page resource answers Markdown, not JSON (card point 7).
      const resource = await client.readResource({ uri: `moniki://page/${pageId}` });
      expect(resource.contents[0]!.mimeType).toBe('text/markdown');
      expect(String((resource.contents[0] as { text?: string }).text)).toContain('Appended line.');

      // A plain tenant user may read but never write through these tools.
      const readerId = await seedUser(db, 'reader@d4.example');
      await seedMembership(db, tenantId, readerId, 'user');
      const { token: readerToken } = await mintToken(db, tenantId, readerId);
      const reader = await connectClient(port, readerToken);
      try {
        const denied = await callTool(reader, 'update_page', {
          id: pageId,
          markdown: 'nope\n',
          base_version: 1,
          base_hash: baseHash,
        });
        expect(denied.result.isError).toBe(true);
        expect(denied.payload.code).toBe('forbidden');
      } finally {
        await reader.close();
      }
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('create_page rejects contentJson and markdown together', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d4-both-'));
    const { app, port, token, bookId } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      const both = await callTool(client, 'create_page', {
        bookId,
        title: 'Both',
        markdown: '# md\n',
        contentJson: { type: 'doc', content: [] },
      });
      expect(both.result.isError).toBe(true);
      expect(JSON.stringify(both.payload)).toContain('at most one');
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
