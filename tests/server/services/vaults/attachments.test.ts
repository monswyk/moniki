import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { errorCode, jsonOf, openTest, seedWorld, signIn, type TestApp } from './helpers.js';

/**
 * Card V3b point 3: vault attachments — upload (multipart and base64),
 * download with the page attachment headers (card 21), listing, the
 * MAX_UPLOAD_MB limit, safe types and the numbered free name on a clash
 * (docs/spec/13 §3).
 */

/** Minimal real PNG header; `file-type` detects it. */
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0,
  0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
]);
const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
);
const TEXT = Buffer.from('plain text\n');

interface World {
  handle: Awaited<ReturnType<typeof openTest>>['handle'];
  db: Awaited<ReturnType<typeof openTest>>['db'];
  app: TestApp;
  dataDir: string;
  vaultId: string;
  notesId: string;
  contractsId: string;
  editorId: string;
}

let world: World;
let adminCookie: string;
let editorCookie: string;
let readerCookie: string;
let nobodyCookie: string;

async function buildWorld(extraEnv: Record<string, string> = {}) {
  const t = await openTest(extraEnv);
  const seeded = await seedWorld(t.db);
  world = { ...t, ...seeded };
  adminCookie = await signIn(t.app, 'vaultadmin@example.com');
  editorCookie = await signIn(t.app, 'editor@example.com');
  readerCookie = await signIn(t.app, 'reader@example.com');
  nobodyCookie = await signIn(t.app, 'nobody@example.com');
}

beforeEach(async () => {
  await buildWorld();
});

function multipartFile(filename: string, contentType: string, bytes: Buffer) {
  const boundary = '----monikiVaultAttachmentBoundary';
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, bytes, tail]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function uploadMultipart(
  cookie: string,
  parentId: string | null,
  filename: string,
  contentType: string,
  bytes: Buffer,
) {
  const part = multipartFile(filename, contentType, bytes);
  return world.app.inject({
    method: 'POST',
    url:
      `/api/vaults/${world.vaultId}/attachments` +
      (parentId === null ? '' : `?parentId=${parentId}`),
    headers: { ...part.headers, cookie },
    payload: part.payload,
  });
}

interface UploadBody {
  id: string;
  name: string;
  path: string;
  mime: string;
  size: number;
  renamed: boolean;
}

async function storagePathOf(nodeId: string): Promise<string> {
  const row = await world.db
    .selectFrom('vault_nodes')
    .select('storage_key')
    .where('id', '=', nodeId)
    .executeTakeFirstOrThrow();
  return join(world.dataDir, 'files', row.storage_key!);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe('vault attachments (card V3b)', () => {
  it('uploads a PNG, sniffs the real type and stores it under files/', async () => {
    const response = await uploadMultipart(
      editorCookie,
      world.notesId,
      'pic.png',
      'application/octet-stream',
      PNG,
    );
    expect(response.statusCode).toBe(200);
    const body = jsonOf<UploadBody>(response);
    expect(body.name).toBe('pic.png');
    expect(body.path).toBe('notes/pic.png');
    expect(body.mime).toBe('image/png'); // sniff wins over the declared type
    expect(body.size).toBe(PNG.length);
    expect(body.renamed).toBe(false);
    const row = await world.db
      .selectFrom('vault_nodes')
      .select(['kind', 'storage_key', 'sha256'])
      .where('id', '=', body.id)
      .executeTakeFirstOrThrow();
    expect(row.kind).toBe('attachment');
    expect(row.storage_key).toMatch(/^[0-9a-f-]+\/[0-9a-f]{2}\//);
    expect(await exists(await storagePathOf(body.id))).toBe(true);
  });

  it('a name clash gets a numbered free name and says so', async () => {
    const first = await uploadMultipart(editorCookie, world.notesId, 'pic.png', 'image/png', PNG);
    expect(jsonOf<UploadBody>(first).renamed).toBe(false);
    const second = await uploadMultipart(editorCookie, world.notesId, 'pic.png', 'image/png', PNG);
    const body = jsonOf<UploadBody>(second);
    expect(body.renamed).toBe(true);
    expect(body.name).toBe('pic (1).png');
    const third = await uploadMultipart(editorCookie, world.notesId, 'pic.png', 'image/png', PNG);
    expect(jsonOf<UploadBody>(third).name).toBe('pic (2).png');
  });

  it('a typeless upload falls back and lands at the vault root', async () => {
    const response = await uploadMultipart(
      editorCookie,
      null,
      'note.txt',
      'application/octet-stream',
      TEXT,
    );
    expect(response.statusCode).toBe(200);
    const body = jsonOf<UploadBody>(response);
    expect(body.name).toBe('note.txt');
    expect(body.mime).toBe('application/octet-stream'); // no magic bytes, opaque declared type
    expect(body.path).toBe('note.txt');
  });

  it('serves files with the page attachment headers (card 21)', async () => {
    const uploaded = jsonOf<UploadBody>(
      await uploadMultipart(editorCookie, null, 'pic.png', 'image/png', PNG),
    );
    const svg = jsonOf<UploadBody>(
      await uploadMultipart(editorCookie, null, 'icon.svg', 'image/svg+xml', SVG),
    );
    const pngGet = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/attachments/${uploaded.id}`,
      headers: { cookie: readerCookie },
    });
    expect(pngGet.statusCode).toBe(200);
    expect(pngGet.headers['content-type']).toBe('image/png');
    expect(pngGet.headers['content-disposition']).toContain('inline');
    expect(pngGet.headers['x-content-type-options']).toBe('nosniff');
    expect(pngGet.headers['cache-control']).toContain('immutable');
    expect(Buffer.compare(pngGet.rawPayload, PNG)).toBe(0);
    const svgGet = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/attachments/${svg.id}`,
      headers: { cookie: readerCookie },
    });
    // SVG never renders inline
    expect(svgGet.headers['content-disposition']).toContain('attachment');
  });

  it('enforces MAX_UPLOAD_MB', async () => {
    await buildWorld({ MAX_UPLOAD_MB: '1' });
    const big = Buffer.alloc(1024 * 1024 + 16, 7);
    const multipart = await uploadMultipart(
      editorCookie,
      null,
      'big.bin',
      'application/octet-stream',
      big,
    );
    expect(multipart.statusCode).toBe(413);
    expect(errorCode(multipart)).toBe('file_too_large');
    const small = await uploadMultipart(
      editorCookie,
      null,
      'fit.bin',
      'application/octet-stream',
      Buffer.alloc(1024, 7),
    );
    expect(small.statusCode).toBe(200);
  });

  it('lists attachments with paths; reader may read, nobody may not', async () => {
    await uploadMultipart(editorCookie, world.notesId, 'pic.png', 'image/png', PNG);
    await uploadMultipart(editorCookie, null, 'note.txt', 'application/octet-stream', TEXT);
    const list = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/attachments`,
      headers: { cookie: readerCookie },
    });
    expect(list.statusCode).toBe(200);
    const body = jsonOf<{
      attachments: { name: string; path: string; mime: string; size: number }[];
    }>(list);
    expect(body.attachments.map((a) => a.path).sort()).toEqual(['note.txt', 'notes/pic.png']);
    expect(body.attachments.find((a) => a.name === 'pic.png')?.mime).toBe('image/png');
    const filtered = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/attachments?parentId=${world.notesId}`,
      headers: { cookie: readerCookie },
    });
    expect(jsonOf<{ attachments: unknown[] }>(filtered).attachments.length).toBe(1);
    const nobody = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/attachments`,
      headers: { cookie: nobodyCookie },
    });
    expect(nobody.statusCode).toBe(403);
    const nobodyGet = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/attachments/whatever`,
      headers: { cookie: nobodyCookie },
    });
    expect(nobodyGet.statusCode).toBe(403);
  });

  it('roles: editor uploads freely, protected folders need admin', async () => {
    const editorDenied = await uploadMultipart(
      editorCookie,
      world.contractsId,
      'p.png',
      'image/png',
      PNG,
    );
    expect(editorDenied.statusCode).toBe(403);
    const readerDenied = await uploadMultipart(readerCookie, null, 'p.png', 'image/png', PNG);
    expect(readerDenied.statusCode).toBe(403);
    const nobodyDenied = await uploadMultipart(nobodyCookie, null, 'p.png', 'image/png', PNG);
    expect(nobodyDenied.statusCode).toBe(403);
    const adminOk = await uploadMultipart(
      adminCookie,
      world.contractsId,
      'p.png',
      'image/png',
      PNG,
    );
    expect(adminOk.statusCode).toBe(200);
    expect(jsonOf<UploadBody>(adminOk).path).toBe('contracts/p.png');
  });

  it('an uploaded file resolves links that waited for it', async () => {
    await write(editorCookie, { parentId: null, name: 'gallery.md', content: '![p](pic.png)\n' });
    const brokenBefore = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/broken-links`,
      headers: { cookie: editorCookie },
    });
    expect(
      jsonOf<{ links: { targetPath: string }[] }>(brokenBefore).links.map((l) => l.targetPath),
    ).toContain('pic.png');
    await uploadMultipart(editorCookie, null, 'pic.png', 'image/png', PNG);
    const brokenAfter = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/broken-links`,
      headers: { cookie: editorCookie },
    });
    expect(jsonOf<{ links: unknown[] }>(brokenAfter).links).toEqual([]);
  });

  it('a .md upload is a normal attachment name; a file node is not downloadable here', async () => {
    const response = await uploadMultipart(
      editorCookie,
      null,
      'data.md',
      'text/markdown',
      Buffer.from('# data\n'),
    );
    expect(response.statusCode).toBe(200);
    const body = jsonOf<UploadBody>(response);
    expect(body.name).toBe('data.md');
    // a real markdown FILE is not an attachment — the endpoint 404s on it
    const fileGet = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/attachments/${world.notesId}`,
      headers: { cookie: editorCookie },
    });
    expect(fileGet.statusCode).toBe(404);
  });
});

/** Small write_file helper (the upload test needs real files linking). */
async function write(cookie: string, body: Record<string, unknown>) {
  return world.app.inject({
    method: 'POST',
    url: `/api/vaults/${world.vaultId}/files`,
    headers: { cookie },
    payload: body,
  });
}
