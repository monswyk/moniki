import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DOC,
  callTool,
  connectClient,
  mintToken,
  openAdminTest,
  rawPost,
  resourcePart,
  seedMembership,
  seedTenant,
  seedUser,
} from './fixtures.js';

/**
 * Card D3 coverage over real HTTP with the official SDK client: file
 * results (embedded resources), file inputs (base64 forms), MCP resources,
 * the per-tenant `mcpEnabled` switch and a smoke test across every
 * read-only tool. Basic auth/schema behaviour stays in mcp.test.ts.
 */

/** A real minimal PNG (signature + IHDR header) so `file-type` sniffs it. */
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0,
  0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
]);
/** A woff2 magic prefix plus filler, matching the fonts suite fixture. */
const WOFF2 = Buffer.concat([Buffer.from('wOF2', 'latin1'), Buffer.alloc(64, 0x2a)]);

/** Page created and published through tools, ready for file/resource flows. */
async function seedPage(client: Awaited<ReturnType<typeof connectClient>>, bookId: string) {
  const created = await callTool(client, 'create_page', { bookId, title: 'D3 page' });
  const pageId = created.payload.id as string;
  await callTool(client, 'publish_page', { id: pageId, contentJson: DOC });
  return pageId;
}

/** First text content of a resource read (throws instead of asserting on undefined). */
function textContent(read: { contents: Record<string, unknown>[] }): string {
  const text = read.contents[0]?.text as string | undefined;
  if (text === undefined) {
    throw new Error('resource read returned no text content');
  }
  return text;
}

describe('MCP files over the wire (card D3)', () => {
  it('round-trips an attachment: upload -> list -> get with identical bytes', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d3-att-'));
    const { app, port, token, bookId } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      const pageId = await seedPage(client, bookId);
      const uploaded = await callTool(client, 'upload_attachment', {
        pageId,
        filename: 'd3.png',
        contentBase64: PNG.toString('base64'),
      });
      expect(uploaded.payload).toMatchObject({ filename: 'd3.png', mime: 'image/png' });
      const attachmentId = uploaded.payload.id as string;

      const listed = await callTool(client, 'list_attachments', { pageId });
      expect((listed.payload.attachments as { id: string }[]).map((a) => a.id)).toEqual([
        attachmentId,
      ]);

      const fetched = await callTool(client, 'get_attachment', { id: attachmentId });
      expect(fetched.result.isError).toBeFalsy();
      const resource = resourcePart(fetched.result);
      expect(resource.mimeType).toBe('image/png');
      expect(resource.uri).toBe(`moniki://file/d3.png`);
      expect(Buffer.from(resource.blob, 'base64').equals(PNG)).toBe(true);
      // Metadata stays readable without decoding the blob.
      expect(fetched.payload).toMatchObject({ id: attachmentId, size: PNG.length });
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects oversize uploads with file_too_large naming the cap', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d3-big-'));
    // 1 MB cap: the 2 MB payload is refused on the encoded length, before
    // any decode happens (card D3 point 4).
    const { app, port, token, bookId } = await openAdminTest({
      DATA_DIR: dataDir,
      MAX_UPLOAD_MB: '1',
    });
    const client = await connectClient(port, token);
    try {
      const pageId = await seedPage(client, bookId);
      const big = await callTool(client, 'upload_attachment', {
        pageId,
        filename: 'too-big.bin',
        contentBase64: Buffer.alloc(2 * 1024 * 1024, 7).toString('base64'),
      });
      expect(big.result.isError).toBe(true);
      expect(big.payload.code).toBe('file_too_large');
      expect(String(big.payload.message)).toContain(String(1024 * 1024));
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('uploads a custom font as base64 parts and fetches its files back', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d3-font-'));
    const { app, port, token } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      const uploaded = await callTool(client, 'upload_custom_font', {
        heading: { filename: 'head.woff2', contentBase64: WOFF2.toString('base64') },
        body: { filename: 'body.woff2', contentBase64: WOFF2.toString('base64') },
        rightsConfirmed: true,
      });
      expect(uploaded.result.isError).toBeFalsy();
      const fontId = uploaded.payload.id as string;

      const listed = await callTool(client, 'list_custom_fonts', {});
      const entry = (listed.payload.fonts as { id: string; files: { name: string }[] }[]).find(
        (f) => f.id === fontId,
      );
      if (entry === undefined) {
        throw new Error(`uploaded font ${fontId} missing from list_custom_fonts`);
      }
      expect(entry.files.length).toBe(2);

      const file = await callTool(client, 'get_font_file', {
        id: fontId,
        file: entry.files[0]!.name,
      });
      expect(file.result.isError).toBeFalsy();
      const resource = resourcePart(file.result);
      expect(resource.mimeType).toContain('font');
      expect(Buffer.from(resource.blob, 'base64').equals(WOFF2)).toBe(true);
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('MCP resources (card D3)', () => {
  it('lists the page/chapter/book templates and reads through the services', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d3-res-'));
    const { app, port, token, bookId } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      const pageId = await seedPage(client, bookId);

      const templates = await client.listResourceTemplates();
      expect(templates.resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual([
        'moniki://book/{id}',
        'moniki://chapter/{id}',
        'moniki://page/{id}',
        // card V4: one Markdown file of a vault, addressed by path
        'moniki://vault/{vaultId}/{path}',
      ]);

      const page = await client.readResource({ uri: `moniki://page/${pageId}` });
      // Card D4: the page resource crosses as GitHub-flavoured Markdown.
      expect(page.contents[0]!.mimeType).toBe('text/markdown');
      const markdown = textContent(page as never);
      expect(markdown).toContain('hello'); // published content (spec 06: Markdown, not JSON)

      const book = await client.readResource({ uri: `moniki://book/${bookId}` });
      expect((JSON.parse(textContent(book as never)) as { id: string }).id).toBe(bookId);

      // Malformed URIs answer InvalidParams, never an internal crash.
      await expect(client.readResource({ uri: 'moniki://widget/abc' })).rejects.toThrow(
        /page, chapter, book or vault/,
      );
      await expect(client.readResource({ uri: 'https://example.com/x' })).rejects.toThrow(
        /Unsupported URI scheme/,
      );
      // A malformed percent-escape must not escape as URIError/internal error.
      await expect(client.readResource({ uri: 'moniki://page/%ZZ' })).rejects.toThrow(
        /Not a valid URI/,
      );
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('denies resource reads to tokens of other tenants', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d3-perm-'));
    const world = await openAdminTest({ DATA_DIR: dataDir });
    // A second tenant with its own admin token.
    const otherTenantId = await seedTenant(world.db, 'other');
    const otherUserId = await seedUser(world.db, 'else@example.com');
    await seedMembership(world.db, otherTenantId, otherUserId, 'admin');
    const { token: otherToken } = await mintToken(world.db, otherTenantId, otherUserId);

    const client = await connectClient(world.port, world.token);
    const outsider = await connectClient(world.port, otherToken);
    try {
      const pageId = await seedPage(client, world.bookId);
      // The outsider's read crosses no tenant boundary: same 404 the REST
      // engine answers for foreign objects.
      await expect(outsider.readResource({ uri: `moniki://page/${pageId}` })).rejects.toThrow(
        /not_found/,
      );
    } finally {
      await client.close();
      await outsider.close();
      await world.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('MCP per-tenant switch (card D3)', () => {
  it('answers 403 for tokens of a tenant with mcpEnabled=false', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d3-off-'));
    const world = await openAdminTest({ DATA_DIR: dataDir });
    const otherTenantId = await seedTenant(world.db, 'other');
    const otherUserId = await seedUser(world.db, 'else@example.com');
    await seedMembership(world.db, otherTenantId, otherUserId, 'admin');
    const { token: otherToken } = await mintToken(world.db, otherTenantId, otherUserId);

    const client = await connectClient(world.port, world.token);
    try {
      const off = await callTool(client, 'update_tenant_settings', { mcpEnabled: false });
      expect(off.result.isError).toBeFalsy();
      expect(off.payload.settings).toMatchObject({ mcpEnabled: false });

      // Same tenant's token: fully authenticated, but the endpoint is shut.
      const shut = await rawPost(world.port, { authorization: `Bearer ${world.token}` });
      expect(shut.status).toBe(403);
      const body = (await shut.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('forbidden');
      expect(body.error.message).toMatch(/disabled/i);

      // Other tenants are unaffected: their token reaches the transport,
      // which answers the (empty) JSON-RPC body with its own 400 — the MCP
      // envelope stays a JSON-RPC error, never our `forbidden` code.
      const unaffected = await rawPost(world.port, { authorization: `Bearer ${otherToken}` });
      expect(unaffected.status).toBe(400);
      expect(((await unaffected.json()) as { jsonrpc?: string }).jsonrpc).toBe('2.0');

      // Re-enable through the same stored JSON the service writes, proving
      // the switch is the stored flag and not a cached decision.
      await world.db
        .updateTable('tenant_settings')
        .set({ settings: JSON.stringify({ mcpEnabled: true }) })
        .where('tenant_id', '=', world.tenantId)
        .execute();
      const open = await rawPost(world.port, { authorization: `Bearer ${world.token}` });
      expect(open.status).toBe(400); // JSON-RPC 400 again, not 403
    } finally {
      await client.close();
      await world.app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('MCP backup files (card D3)', () => {
  it('materialises, downloads, validates and refuses an unknown restore cleanly', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d3-backup-'));
    const { app, port, token, tenantId } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      const created = await callTool(client, 'create_backup', {
        scope_type: 'tenant',
        scope_id: tenantId,
      });
      expect(created.result.isError).toBeFalsy();
      const filename = created.payload.filename as string;
      const downloadUrl = created.payload.downloadUrl as string;
      const dlToken = downloadUrl.slice(downloadUrl.lastIndexOf('/') + 1);
      expect(dlToken).toMatch(/^[0-9a-f]{64}$/);

      // download_backup over MCP embeds the archive bytes (card D3 point 3).
      const downloaded = await callTool(client, 'download_backup', { token: dlToken });
      expect(downloaded.result.isError).toBeFalsy();
      const bytes = Buffer.from(resourcePart(downloaded.result).blob, 'base64');
      expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK'); // zip magic

      // File input via the materialised archive (card D3 point 4, existing
      // MCP path under DATA_DIR/backups).
      const viaName = await callTool(client, 'validate_restore', {
        file: { backupFile: filename },
        scope_type: 'tenant',
        scope_id: tenantId,
      });
      expect(viaName.result.isError).toBeFalsy();
      expect(viaName.payload.upload_id).toBeTruthy();

      // File input via base64 of the very same archive.
      const viaBase64 = await callTool(client, 'validate_restore', {
        file: { filename, mimeType: 'application/zip', dataBase64: bytes.toString('base64') },
        scope_type: 'tenant',
        scope_id: tenantId,
      });
      expect(viaBase64.result.isError).toBeFalsy();
      expect(viaBase64.payload.upload_id).toBeTruthy();

      // Path traversal stays a clean validation error.
      const traversal = await callTool(client, 'validate_restore', {
        file: { backupFile: '../../etc/passwd' },
        scope_type: 'tenant',
        scope_id: tenantId,
      });
      expect(traversal.payload.code).toBe('validation_error');

      // restore_backup is now a tool: the confirmation phrase passes
      // ('Tenant default' is the tenant's name), the unknown staged upload
      // then answers the service's clean machine-readable rejection for a
      // vanished archive — never an internal error.
      const restore = await callTool(client, 'restore_backup', {
        upload_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        scope_type: 'tenant',
        scope_id: tenantId,
        confirm: 'Tenant default',
      });
      expect(restore.result.isError).toBe(true);
      expect(restore.payload.code).toBe('validation_error');
      expect(JSON.stringify(restore.payload.issues)).toContain('no longer available');
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('enforces MONIKI_RESTORE_MAX_MB before decoding base64 archives', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d3-cap-'));
    const { app, port, token, tenantId } = await openAdminTest({
      DATA_DIR: dataDir,
      MONIKI_RESTORE_MAX_MB: '1',
    });
    const client = await connectClient(port, token);
    try {
      const tooBig = await callTool(client, 'validate_restore', {
        file: {
          filename: 'huge.zip',
          dataBase64: Buffer.alloc(2 * 1024 * 1024, 3).toString('base64'),
        },
        scope_type: 'tenant',
        scope_id: tenantId,
      });
      expect(tooBig.result.isError).toBe(true);
      expect(tooBig.payload.code).toBe('file_too_large');
      expect(String(tooBig.payload.message)).toContain(String(1024 * 1024));
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('MCP read-only smoke (card D3)', () => {
  it('every read-only tool answers success or a clean service error', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d3-smoke-'));
    const { app, port, token, bookId } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      await seedPage(client, bookId);
      const { tools } = await client.listTools();
      const readOnly = tools.filter(
        (tool) =>
          tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true,
      );
      expect(readOnly.length).toBeGreaterThan(20);
      const failures: Record<string, unknown>[] = [];
      for (const tool of readOnly) {
        const { payload } = await callTool(client, tool.name, {});
        // `{}` is valid only for a few tools; everything else must answer a
        // machine-readable service error. `internal_error` and the D2-era
        // `not_supported` refusal are the two failures this smoke forbids.
        if (
          payload === null ||
          payload.code === 'internal_error' ||
          payload.code === 'not_supported'
        ) {
          failures.push({ tool: tool.name, payload });
        }
      }
      expect(failures).toEqual([]);
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
