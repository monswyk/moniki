import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { crc32, deflateRawSync } from 'node:zlib';
import { sql } from 'kysely';
import { openZipArchive, scanZipEntry } from '../../../../src/server/backup/zip-reader.js';
import { streamZip, type ZipFileInput } from '../../../../src/server/backup/zip-writer.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import {
  IMPORT_JOB_STALE_MS,
  sweepStaleImportJobs,
} from '../../../../src/server/services/vaults/archive-import.js';
import { errorCode, jsonOf, openTest, seedWorld, signIn, type TestApp } from './helpers.js';

/**
 * Card V5: vault ZIP import and export at the REST layer. The sample vault
 * exercises the full fixture list of the card: nested folders, an image,
 * umlauts written NFD by macOS, names that collide case-insensitively,
 * links of all three forms, a non-UTF-8 file, `.obsidian`/.trash/.DS_Store/
 * __MACOSX skips and per-entry archive dates. Round-trip identity, the
 * three conflict policies and the interrupted job follow below.
 */

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const MTIME = 1707004800000; // 2024-02-04T00:00:00Z — DOS representable
const NFD_NAME = 'Ångström'.normalize('NFD');

function asyncSource(bytes: Buffer): AsyncGenerator<Buffer> {
  return (async function* gen() {
    yield bytes;
  })();
}

function f(name: string, body: string | Buffer, mtimeMs?: number): ZipFileInput {
  return {
    name,
    source: asyncSource(Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')),
    mtimeMs,
  };
}

async function zipToBuffer(files: ZipFileInput[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  async function* all(): AsyncGenerator<ZipFileInput> {
    for (const file of files) {
      yield file;
    }
  }
  for await (const chunk of streamZip(all(), Date.now())) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The sample Obsidian-style archive (entry order is the import order). */
async function sampleZip(): Promise<Buffer> {
  return zipToBuffer([
    f('Notes/', ''),
    f(
      'Notes/index.md',
      `# Index\nsee [Ünicode](./notes/${NFD_NAME.normalize('NFC')}.md) and [[dead]]\n`,
    ),
    f('Notes/notes/', ''),
    f(`Notes/notes/${NFD_NAME}.md`, '# Ångström\nUmlaut name in NFD\n'),
    f('Notes/notes/pic.png', PNG, MTIME),
    f('Notes/dup.md', 'dup one\n'),
    f('Notes/DUP.md', 'DUP two\n'),
    f('Notes/board.canvas', '{"nodes":[]}\n'),
    f('Notes/sub/page.html', '<html><body>x</body></html>\n'),
    f('Notes/empty/', ''),
    f('Notes/.obsidian/workspace.json', '{}'),
    f('Notes/.DS_Store', 'junk'),
    f('__MACOSX/._x.md', 'junk'),
    f('.trash/gone.md', 'gone\n'),
    f('bad.md', Buffer.from([0xff, 0xfe, 0x41, 0xff])),
    f('dead.md', '[gone](nowhere.md)\n'),
  ]);
}

/** Corrupts the deflate payload of the second-to-last local entry so the
 * job breaks mid-way with everything before it already written. */
function corruptPenultimateEntry(zip: Buffer): Buffer {
  const out = Buffer.from(zip);
  const sig = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  const last = out.lastIndexOf(sig);
  const idx = out.subarray(0, last).lastIndexOf(sig);
  const nameLen = out.readUInt16LE(idx + 26);
  const extraLen = out.readUInt16LE(idx + 28);
  const pos = idx + 30 + nameLen + extraLen + 3;
  out.writeUInt8(out.readUInt8(pos) ^ 0xff, pos);
  return out;
}

/** Reads a ZIP buffer back into a name -> bytes map (names NFC). */
async function readZip(zip: Buffer): Promise<Map<string, Buffer>> {
  const dir = await mkdtemp(join(tmpdir(), 'moniki-v5-zip-'));
  const path = join(dir, 'read.zip');
  try {
    await writeFile(path, zip);
    const archive = await openZipArchive(path, { allowDirectoryEntries: true });
    const map = new Map<string, Buffer>();
    for (const entry of archive.entries.values()) {
      const chunks: Buffer[] = [];
      await scanZipEntry(archive, entry.name, {
        maxUncompressed: 20_000_000,
        onChunk: (c) => void chunks.push(c),
      });
      map.set(entry.name.normalize('NFC'), Buffer.concat(chunks));
    }
    return map;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Reads a ZIP buffer back into a name -> entry mtimeMs map (names NFC). */
async function readZipEntryTimes(zip: Buffer): Promise<Map<string, number | null>> {
  const dir = await mkdtemp(join(tmpdir(), 'moniki-v5-times-'));
  const path = join(dir, 'times.zip');
  try {
    await writeFile(path, zip);
    const archive = await openZipArchive(path, { allowDirectoryEntries: true });
    const times = new Map<string, number | null>();
    for (const entry of archive.entries.values()) {
      times.set(entry.name.normalize('NFC'), entry.mtimeMs ?? null);
    }
    return times;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Builds a two-entry ZIP whose first entry forges its sizes: the central
 * directory promises `forgedSize` bytes while the deflate payload really
 * unpacks to `payload.length` (adversarial archive — a declared-size
 * pre-check cannot see it, only reading can; card V5 review round 1). */
function forgedSizeZip(payload: string, forgedSize: number, okName: string): Buffer {
  const evilData = deflateRawSync(Buffer.from(payload, 'utf8'));
  const evilPayload = Buffer.from(payload, 'utf8');
  const okData = deflateRawSync(Buffer.from('fine\n', 'utf8'));
  const evilCrc = crc32(evilPayload) >>> 0;
  const okCrc = crc32(Buffer.from('fine\n', 'utf8')) >>> 0;
  const local = (name: string, crc: number, cSize: number, uSize: number): Buffer => {
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // UTF-8 name flag
    head.writeUInt16LE(8, 8); // deflate
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(cSize, 18);
    head.writeUInt32LE(uSize, 22);
    head.writeUInt16LE(name.length, 26);
    return Buffer.concat([head, Buffer.from(name, 'utf8')]);
  };
  const central = (
    name: string,
    crc: number,
    cSize: number,
    uSize: number,
    offset: number,
  ): Buffer => {
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(cSize, 20);
    head.writeUInt32LE(uSize, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE(offset, 42);
    return Buffer.concat([head, Buffer.from(name, 'utf8')]);
  };
  const evilLocal = Buffer.concat([
    local('evil.md', evilCrc, evilData.length, forgedSize),
    evilData,
  ]);
  const okLocal = Buffer.concat([local(okName, okCrc, okData.length, 5), okData]);
  const evilCentral = central('evil.md', evilCrc, evilData.length, forgedSize, 0);
  const okCentral = central(okName, okCrc, okData.length, 5, evilLocal.length);
  const directory = Buffer.concat([evilCentral, okCentral]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(2, 8);
  eocd.writeUInt16LE(2, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(evilLocal.length + okLocal.length, 16);
  return Buffer.concat([evilLocal, okLocal, directory, eocd]);
}

/** Every physically stored object under `${dataDir}/files`, as sorted
 * storage keys (FsStorage layout: `files/<storage key>`). */
async function storageObjects(dataDir: string): Promise<string[]> {
  const root = join(dataDir, 'files');
  let found: string[];
  try {
    found = (await readdir(root, { recursive: true })).map(String);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const rel of found) {
    if ((await stat(join(root, rel))).isFile()) {
      files.push(rel);
    }
  }
  return files.sort();
}

function multipartFile(
  filename: string,
  contentType: string,
  bytes: Buffer,
): {
  payload: Buffer;
  boundary: string;
} {
  const boundary = '----monikiVaultArchiveBoundary';
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { payload: Buffer.concat([head, bytes, tail]), boundary };
}

interface CheckPlan {
  entries: number;
  files: number;
  folders: number;
  attachments: number;
  skipped: { meta: number; invalid: number; duplicate: number };
  totalBytes: number;
  conflicts: { count: number; sample: string[] };
  kindMismatch: { count: number; sample: string[] };
  brokenLinks: { count: number; sample: string[] };
  nonUtf8: { count: number; sample: string[] };
  tooLarge: { count: number; sample: string[] };
  datesPresent: boolean;
}

let world: Awaited<ReturnType<typeof seedWorld>> & Awaited<ReturnType<typeof openTest>>;
let adminCookie: string;

async function buildWorld(extraEnv: Record<string, string> = {}) {
  const t = await openTest(extraEnv);
  const seeded = await seedWorld(t.db);
  world = { ...t, ...seeded };
  adminCookie = await signIn(t.app, 'admin@example.com');
  return world;
}

async function closeWorld(): Promise<void> {
  await world.app.close();
  await world.handle.destroy();
  await rm(world.dataDir, { recursive: true, force: true });
}

async function importCheck(app: TestApp, cookie: string, zip: Buffer, fields = '') {
  const { payload, boundary } = multipartFile('sample.zip', 'application/zip', zip);
  return app.inject({
    method: 'POST',
    url: `/api/vaults/import-check${fields}`,
    headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload,
  });
}

async function startImport(
  app: TestApp,
  cookie: string,
  zip: Buffer,
  fields: Record<string, unknown> = {},
) {
  const { payload, boundary } = multipartFile('sample.zip', 'application/zip', zip);
  const query = new URLSearchParams(
    Object.entries(fields).map(([key, value]) => [key, String(value)]),
  ).toString();
  return app.inject({
    method: 'POST',
    url: `/api/vaults/import${query === '' ? '' : `?${query}`}`,
    headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload,
  });
}

async function pollImport(app: TestApp, cookie: string, jobId: string) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/vaults/import/${jobId}`,
      headers: { cookie },
    });
    const status = jsonOf<Record<string, never>>(response);
    if (status.status === 'succeeded' || status.status === 'failed') {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('import job did not finish');
}

interface StatusReport {
  status: string;
  vault_id: string | null;
  files: number;
  folders: number;
  attachments: number;
  conflicts: number;
  replaced: number;
  kept_both: number;
  non_utf8: number;
  too_large: number;
  skipped: number;
  written_paths: string[];
  rolled_back: boolean;
  error: string | null;
}

async function exportVault(app: TestApp, cookie: string, body: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/api/vaults/export',
    headers: { cookie },
    payload: body,
  });
}

describe('vault archive (card V5)', { timeout: 60_000 }, () => {
  it('checks a sample archive without writing anything', async () => {
    await buildWorld();
    try {
      const zip = await sampleZip();
      const before = await world.db.selectFrom('vaults').select('id').execute();
      const response = await importCheck(world.app, adminCookie, zip);
      expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
      const plan = jsonOf<CheckPlan>(response);
      expect(plan.files).toBe(6);
      expect(plan.folders).toBe(3);
      expect(plan.attachments).toBe(3);
      expect(plan.skipped).toEqual({ meta: 4, invalid: 0, duplicate: 1 });
      expect(plan.totalBytes).toBeGreaterThan(0);
      expect(plan.conflicts.count).toBe(0);
      expect(plan.brokenLinks.count).toBe(1); // nowhere.md from dead.md
      expect(plan.brokenLinks.sample[0]).toContain('dead.md');
      expect(plan.nonUtf8.count).toBe(1);
      expect(plan.datesPresent).toBe(true);
      const after = await world.db.selectFrom('vaults').select('id').execute();
      expect(after).toHaveLength(before.length); // nothing written
    } finally {
      await closeWorld();
    }
  });

  it('checks against an existing vault and reports conflicts', async () => {
    await buildWorld();
    try {
      const zip = await zipToBuffer([
        f('readme.md', 'overwritten? no\n'),
        f('notes/new.md', 'new file\n'),
        f('contracts/archive/keep.md', 'protected too\n'),
      ]);
      const response = await importCheck(world.app, adminCookie, zip, `?vaultId=${world.vaultId}`);
      expect(response.statusCode).toBe(200);
      const plan = jsonOf<CheckPlan>(response);
      expect(plan.conflicts.count).toBe(2); // readme.md, contracts/archive/keep.md
      expect(plan.files).toBe(3);
      expect(plan.brokenLinks.count).toBe(0);
    } finally {
      await closeWorld();
    }
  });

  it('imports into a new vault, keeps bytes and dates, and exports identically', async () => {
    await buildWorld();
    try {
      const zip = await sampleZip();
      const start = await startImport(world.app, adminCookie, zip, { name: 'Wiki Test' });
      expect(start.statusCode, JSON.stringify(start.json())).toBe(200);
      const jobId = jsonOf<{ job_id: string }>(start).job_id;
      const status = (await pollImport(world.app, adminCookie, jobId)) as unknown as StatusReport;
      expect(status.error, status.error ?? '').toBeNull();
      expect(status.status).toBe('succeeded');
      expect(status.rolled_back).toBe(false);
      expect(status.files).toBe(4); // index, NFD note, dup, dead (DUP is a case duplicate)
      expect(status.folders).toBe(4); // Notes, notes, empty + auto-created sub
      expect(status.attachments).toBe(4); // pic.png, board.canvas, page.html + bad.md
      expect(status.conflicts).toBe(1);
      expect(status.skipped).toBe(5); // 4 meta + 1 case duplicate
      expect(status.non_utf8).toBe(1);

      const vault = await scoped(world.db, world.tenantId)
        .selectFrom('vaults')
        .select(['id', 'name'])
        .where('name', '=', 'Wiki Test')
        .executeTakeFirstOrThrow();
      expect(status.vault_id).toBe(vault.id);

      // Node facts: NFC stored names, ZIP dates applied, byte-for-byte text.
      const nodes = await scoped(world.db, world.tenantId)
        .selectFrom('vault_nodes')
        .select(['id', 'kind', 'name', 'content', 'created_at', 'updated_at', 'storage_key'])
        .where('vault_id', '=', vault.id)
        .execute();
      const nfd = nodes.find((row) => row.name === 'Ångström.md'); // stored NFC
      expect(nfd, 'NFD archive name stored NFC').toBeDefined();
      expect(nfd!.content).toBe('# Ångström\nUmlaut name in NFD\n');
      const pic = nodes.find((row) => row.name === 'pic.png')!;
      expect(Number(pic.created_at)).toBe(MTIME);
      expect(Number(pic.updated_at)).toBe(MTIME);
      const bad = nodes.find((row) => row.name === 'bad.md')!;
      expect(bad.kind).toBe('attachment');
      expect(bad.content).toBeNull();
      const html = nodes.find((row) => row.name === 'page.html')!;
      expect(html.kind).toBe('attachment'); // never rendered inline
      expect(nodes.some((row) => row.name === 'DUP.md')).toBe(false);
      expect(nodes.some((row) => row.name === 'workspace.json')).toBe(false);

      // Links resolved after all files arrived (card V5 task 4).
      const links = await scoped(world.db, world.tenantId)
        .selectFrom('vault_links')
        .select(['from_node_id', 'target_node_id'])
        .execute();
      const indexId = nodes.find((row) => row.name === 'index.md')!.id;
      const deadId = nodes.find((row) => row.name === 'dead.md')!.id;
      expect(
        links.some((row) => row.from_node_id === indexId && row.target_node_id === nfd!.id),
      ).toBe(true);
      expect(
        links.some((row) => row.from_node_id === indexId && row.target_node_id === deadId),
      ).toBe(true); // [[dead]]
      const nowhere = links.filter((row) => row.from_node_id === deadId);
      expect(nowhere.length).toBe(1);
      expect(nowhere[0]!.target_node_id).toBeNull(); // nowhere.md stays broken

      // Export the whole vault and compare every sample byte.
      const exported = await exportVault(world.app, adminCookie, { vault: vault.id });
      expect(exported.statusCode, JSON.stringify(exported.json())).toBe(200);
      const payload = jsonOf<{
        filename: string;
        bytes: number;
        files: number;
        attachments: number;
        folders: number;
        downloadUrl: string;
        expiresAt: number;
      }>(exported);
      expect(payload.files).toBe(4);
      expect(payload.attachments).toBe(4);
      expect(payload.folders).toBe(4);
      const { readFile } = await import('node:fs/promises');
      const zipBytes = await readFile(join(world.dataDir, 'backups', payload.filename));
      const round = await readZip(zipBytes);
      // the archive names for the sample content after the NFC rule
      const wanted: [string, string | Buffer][] = [
        [
          'Notes/index.md',
          `# Index\nsee [Ünicode](./notes/${NFD_NAME.normalize('NFC')}.md) and [[dead]]\n`,
        ],
        [`Notes/notes/${'Ångström'.normalize('NFC')}.md`, '# Ångström\nUmlaut name in NFD\n'],
        ['Notes/notes/pic.png', PNG],
        ['Notes/dup.md', 'dup one\n'],
        ['Notes/board.canvas', '{"nodes":[]}\n'],
        ['Notes/sub/page.html', '<html><body>x</body></html>\n'],
        ['bad.md', Buffer.from([0xff, 0xfe, 0x41, 0xff])],
        ['dead.md', '[gone](nowhere.md)\n'],
      ];
      for (const [name, bytes] of wanted) {
        const want = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
        expect(round.get(name)?.equals(want), `round-trip bytes for ${name}`).toBe(true);
      }
      expect(round.has('Notes/empty/'), 'empty folder keeps its directory entry').toBe(true);
      // Review round 1: the export answer hands out a live one-shot ticket —
      // the download is byte-identical and cannot be claimed twice.
      expect(payload.expiresAt).toBeGreaterThan(Date.now());
      const downloadPath = new URL(payload.downloadUrl).pathname;
      const download = await world.app.inject({
        method: 'GET',
        url: downloadPath,
        headers: { cookie: adminCookie },
      });
      expect(download.statusCode).toBe(200);
      expect(download.rawPayload.length).toBe(payload.bytes);
      const claimed = await world.app.inject({
        method: 'GET',
        url: downloadPath,
        headers: { cookie: adminCookie },
      });
      expect(claimed.statusCode).not.toBe(200);
      // Review round 1: the node dates come back as ZIP entry dates (2 s DOS
      // grid is exact for this fixture value).
      const times = await readZipEntryTimes(zipBytes);
      expect(times.get('Notes/notes/pic.png')).toBe(MTIME);
      // Review round 1: a second export must never overwrite the archive
      // whose ticket may still be live — distinct file names, old bytes kept.
      const second = await exportVault(world.app, adminCookie, { vault: vault.id });
      expect(second.statusCode).toBe(200);
      const secondPayload = jsonOf<{ filename: string }>(second);
      expect(secondPayload.filename).not.toBe(payload.filename);
      const still = await readFile(join(world.dataDir, 'backups', payload.filename));
      expect(still.equals(zipBytes)).toBe(true);
    } finally {
      await closeWorld();
    }
  });

  it('applies the three conflict policies on a repeat import', async () => {
    await buildWorld();
    try {
      const zip = await zipToBuffer([
        f('readme.md', 'second content\n'),
        f('notes/alpha.md', 'alpha two\n'),
      ]);
      const first = await startImport(world.app, adminCookie, zip, { vaultId: world.vaultId });
      const firstStatus = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(first).job_id,
      )) as unknown as StatusReport;
      expect(firstStatus.status).toBe('succeeded');
      expect(firstStatus.conflicts).toBe(2);
      expect(firstStatus.files).toBe(0); // default skip
      const readme = await scoped(world.db, world.tenantId)
        .selectFrom('vault_nodes')
        .select(['id', 'content', 'version'])
        .where('vault_id', '=', world.vaultId)
        .where('name', '=', 'readme.md')
        .executeTakeFirstOrThrow();
      expect(readme.content).toBe('# Readme\n'); // untouched
      expect(readme.version).toBe(1);

      const replace = await startImport(world.app, adminCookie, zip, {
        vaultId: world.vaultId,
        conflict: 'replace',
      });
      const replaceStatus = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(replace).job_id,
      )) as unknown as StatusReport;
      expect(replaceStatus.replaced).toBe(2);
      const replacedRow = await scoped(world.db, world.tenantId)
        .selectFrom('vault_nodes')
        .select(['content', 'version'])
        .where('id', '=', readme.id)
        .executeTakeFirstOrThrow();
      expect(replacedRow.content).toBe('second content\n');
      expect(replacedRow.version).toBe(2);
      const version = await scoped(world.db, world.tenantId)
        .selectFrom('vault_file_versions')
        .select(['version', 'source'])
        .where('node_id', '=', readme.id)
        .where('version', '=', 2)
        .executeTakeFirstOrThrow();
      expect(version.source).toBe('import');

      const keep = await startImport(world.app, adminCookie, zip, {
        vaultId: world.vaultId,
        conflict: 'keep-both',
      });
      const keepStatus = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(keep).job_id,
      )) as unknown as StatusReport;
      expect(keepStatus.status).toBe('succeeded');
      expect(keepStatus.kept_both).toBe(2);
      const both = await scoped(world.db, world.tenantId)
        .selectFrom('vault_nodes')
        .select('name')
        .where('vault_id', '=', world.vaultId)
        .where('kind', '=', 'file')
        .execute();
      expect(both.map((row) => row.name)).toContain('readme (1).md');
      expect(both.map((row) => row.name)).toContain('alpha (1).md');
      // The replace content survives untouched by the keep-both round.
      const after = await scoped(world.db, world.tenantId)
        .selectFrom('vault_nodes')
        .select(['content', 'version'])
        .where('id', '=', readme.id)
        .executeTakeFirstOrThrow();
      expect(after.content).toBe('second content\n');
      expect(after.version).toBe(2);
    } finally {
      await closeWorld();
    }
  });

  it('rejects ZIP slip entries in the check and refuses oversized archives', async () => {
    await buildWorld({ MONIKI_RESTORE_MAX_MB: '1' });
    try {
      const slip = await zipToBuffer([f('../escape.md', 'nope\n')]);
      const slipCheck = await importCheck(world.app, adminCookie, slip);
      expect(slipCheck.statusCode).toBe(400);
      expect(errorCode(slipCheck)).toBe('validation_error');
      const big = await zipToBuffer([f('big.md', 'x'.repeat(1_500_000))]);
      const bigCheck = await importCheck(world.app, adminCookie, big);
      expect(bigCheck.statusCode).toBe(400);
      expect(errorCode(bigCheck)).toBe('validation_error');
      const start = await startImport(world.app, adminCookie, big, { name: 'Too Big' });
      expect(start.statusCode).toBe(200);
      const status = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(start).job_id,
      )) as unknown as StatusReport;
      expect(status.status).toBe('failed');
      // The cap trips before any vault is created — nothing to roll back.
      expect(status.rolled_back).toBe(false);
      const vaults = await world.db.selectFrom('vaults').select('id').execute();
      expect(vaults).toHaveLength(1); // only the seeded vault survives
    } finally {
      await closeWorld();
    }
  });

  it('rolls a failed new-vault import back completely', async () => {
    await buildWorld();
    try {
      const broken = corruptPenultimateEntry(await sampleZip());
      const start = await startImport(world.app, adminCookie, broken, { name: 'Broken' });
      const jobId = jsonOf<{ job_id: string }>(start).job_id;
      const status = (await pollImport(world.app, adminCookie, jobId)) as unknown as StatusReport;
      expect(status.status).toBe('failed');
      expect(status.rolled_back).toBe(true);
      expect(status.error).toBeTruthy();
      const vaults = await world.db.selectFrom('vaults').select('id').execute();
      expect(vaults).toHaveLength(1); // no half state in a new vault
      const nodes = await world.db.selectFrom('vault_nodes').select('id').execute();
      expect(nodes).toHaveLength(6); // only the seeded world nodes remain
    } finally {
      await closeWorld();
    }
  });

  it('keeps what was written in an existing vault and reports it exactly', async () => {
    await buildWorld();
    try {
      const zip = await zipToBuffer([
        f('fresh.md', 'written first\n'),
        f('second.md', 'this one breaks\n'),
        f('third.md', 'never reached\n'),
      ]);
      const start = await startImport(world.app, adminCookie, corruptPenultimateEntry(zip), {
        vaultId: world.vaultId,
      });
      const status = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(start).job_id,
      )) as unknown as StatusReport;
      expect(status.status).toBe('failed');
      expect(status.rolled_back).toBe(false); // existing vault keeps its content
      expect(status.written_paths).toEqual(['fresh.md']); // second.md breaks mid-write
      const names = await scoped(world.db, world.tenantId)
        .selectFrom('vault_nodes')
        .select('name')
        .where('vault_id', '=', world.vaultId)
        .execute();
      expect(names.map((row) => row.name)).toContain('fresh.md');
      expect(names.map((row) => row.name)).not.toContain('third.md');
    } finally {
      await closeWorld();
    }
  });

  it('imports a folder of the archive into a target folder of an existing vault', async () => {
    await buildWorld();
    try {
      const zip = await sampleZip();
      const start = await startImport(world.app, adminCookie, zip, {
        vaultId: world.vaultId,
        folderPath: 'notes',
      });
      const status = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(start).job_id,
      )) as unknown as StatusReport;
      expect(status.status).toBe('succeeded');
      expect(status.written_paths.some((path) => path.startsWith('notes/Notes/'))).toBe(true);
      const children = await scoped(world.db, world.tenantId)
        .selectFrom('vault_nodes')
        .select('name')
        .where('parent_id', '=', world.notesId)
        .execute();
      expect(children.map((row) => row.name)).toContain('Notes');
      // Export just that folder and verify the subtree only.
      const exported = await exportVault(world.app, adminCookie, {
        vault: world.vaultId,
        folderPath: 'notes/Notes',
      });
      const payload = jsonOf<{ filename: string; files: number }>(exported);
      // bad.md and dead.md sit at the target root, outside 'notes/Notes'.
      expect(payload.files).toBe(3);
      const { readFile } = await import('node:fs/promises');
      const round = await readZip(await readFile(join(world.dataDir, 'backups', payload.filename)));
      // folder exports keep the path from the vault root — re-importable as-is
      expect(round.has('notes/Notes/index.md')).toBe(true);
      expect(round.has('readme.md')).toBe(false); // outside the folder
    } finally {
      await closeWorld();
    }
  });

  it('treats a forged size header as the promised skip, not a job failure', async () => {
    await buildWorld({ MAX_UPLOAD_MB: '1' });
    try {
      // the directory declares 100 bytes; the payload really unpacks to
      // 1.2 MB — no declared-size pre-check can see this, only reading
      const zip = forgedSizeZip('a'.repeat(1_200_000), 100, 'ok.md');
      const check = await importCheck(world.app, adminCookie, zip);
      const plan = jsonOf<CheckPlan>(check);
      expect(plan.tooLarge.count).toBe(1);
      expect(plan.tooLarge.sample).toEqual(['evil.md']);
      const start = await startImport(world.app, adminCookie, zip, { name: 'Forged Header' });
      const status = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(start).job_id,
      )) as unknown as StatusReport;
      expect(status.status, `job died: ${status.error}`).toBe('succeeded');
      expect(status.too_large).toBe(1);
      expect(status.files).toBe(1); // ok.md still made it in
    } finally {
      await closeWorld();
    }
  });

  it('skips per-file oversize entries in the job exactly like the check', async () => {
    await buildWorld({ MAX_UPLOAD_MB: '1' });
    try {
      // compresses to a few KB, so only the UNPACKED size crosses the 1 MiB
      // per-file cap — the check skips it, so the job must too (review #1)
      const zip = await zipToBuffer([f('big.md', 'a'.repeat(1_200_000)), f('ok.md', 'fine\n')]);
      const check = await importCheck(world.app, adminCookie, zip);
      const plan = jsonOf<CheckPlan>(check);
      expect(plan.tooLarge.count).toBe(1);
      expect(plan.tooLarge.sample).toEqual(['big.md']);
      const start = await startImport(world.app, adminCookie, zip, { name: 'Oversize OK' });
      const status = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(start).job_id,
      )) as unknown as StatusReport;
      expect(status.status, `job died: ${status.error}`).toBe('succeeded');
      expect(status.too_large).toBe(1);
      expect(status.files).toBe(1);
      const exported = await exportVault(world.app, adminCookie, { vault: status.vault_id });
      const { readFile } = await import('node:fs/promises');
      const round = await readZip(
        await readFile(
          join(world.dataDir, 'backups', jsonOf<{ filename: string }>(exported).filename),
        ),
      );
      expect(round.has('ok.md')).toBe(true);
      expect(round.has('big.md')).toBe(false); // promised skip, not silent write
    } finally {
      await closeWorld();
    }
  });

  it('replace turns an existing Markdown into the non-UTF-8 attachment, never a duplicate', async () => {
    await buildWorld();
    try {
      const utf8 = await zipToBuffer([f('dup/a.md', 'original\n')]);
      const first = await startImport(world.app, adminCookie, utf8, { name: 'Latin Replace' });
      const firstStatus = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(first).job_id,
      )) as unknown as StatusReport;
      expect(firstStatus.status).toBe('succeeded');
      const vaultId = firstStatus.vault_id;
      const latin1 = Buffer.from([0x54, 0xe9, 0x78, 0x74]); // invalid UTF-8
      const second = await zipToBuffer([f('dup/a.md', latin1)]);
      const job = await startImport(world.app, adminCookie, second, {
        vaultId,
        conflict: 'replace',
      });
      const status = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(job).job_id,
      )) as unknown as StatusReport;
      expect(status.status, `job died: ${status.error}`).toBe('succeeded');
      expect(status.replaced).toBe(1);
      // review #2: never a second node with the same name under the same parent
      const rows = await scoped(world.db, world.tenantId)
        .selectFrom('vault_nodes')
        .select(['id', 'kind', 'content', 'storage_key'])
        .where('vault_id', '=', vaultId as string)
        .where('name', '=', 'a.md')
        .execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.kind).toBe('attachment'); // file node was bent, not duplicated
      expect(rows[0]!.content).toBeNull();
      expect(rows[0]!.storage_key).not.toBeNull();
      const exported = await exportVault(world.app, adminCookie, { vault: vaultId });
      const { readFile } = await import('node:fs/promises');
      const round = await readZip(
        await readFile(
          join(world.dataDir, 'backups', jsonOf<{ filename: string }>(exported).filename),
        ),
      );
      expect(round.get('dup/a.md')?.equals(latin1)).toBe(true);
    } finally {
      await closeWorld();
    }
  });

  it('the real job resolves NFD link text against NFC names, like the check promised', async () => {
    await buildWorld();
    try {
      const nfd = 'Ångström'.normalize('NFD'); // macOS writes links NFD too
      const zip = await zipToBuffer([
        f('start.md', `[link](./${nfd}.md)\n`),
        f(`${nfd}.md`, '# Ziel\n'),
      ]);
      const check = await importCheck(world.app, adminCookie, zip);
      // the check already resolves it (that is why the job must too)
      expect(jsonOf<CheckPlan>(check).brokenLinks.count).toBe(0);
      const start = await startImport(world.app, adminCookie, zip, { name: 'NFD Links' });
      const status = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(start).job_id,
      )) as unknown as StatusReport;
      expect(status.status).toBe('succeeded');
      const link = await scoped(world.db, world.tenantId)
        .selectFrom('vault_links')
        .select(['target_path', 'target_node_id'])
        .where('target_path', '=', `./${nfd}.md`)
        .executeTakeFirstOrThrow();
      const target = await scoped(world.db, world.tenantId)
        .selectFrom('vault_nodes')
        .select('id')
        .where('vault_id', '=', status.vault_id as string)
        .where('name', '=', 'Ångström.md'.normalize('NFC'))
        .executeTakeFirstOrThrow();
      // review #3: written text stays NFD, but the resolver compares NFC
      expect(link.target_path).toBe(`./${nfd}.md`);
      expect(link.target_node_id).toBe(target.id);
    } finally {
      await closeWorld();
    }
  });

  it('counts non-UTF-8 and oversized files past the fifty-entry sample cap', async () => {
    await buildWorld({ MAX_UPLOAD_MB: '1' });
    try {
      const entries: ZipFileInput[] = [];
      for (let i = 0; i < 51; i += 1) {
        entries.push(f(`g${String(i).padStart(2, '0')}.md`, Buffer.from([0xff, 0xfe])));
        entries.push(f(`f${String(i).padStart(2, '0')}.md`, 'a'.repeat(1_100_000)));
      }
      const zip = await zipToBuffer(entries);
      const check = await importCheck(world.app, adminCookie, zip);
      const plan = jsonOf<CheckPlan>(check);
      // review #4: the card counts files, the sample only names up to 50
      expect(plan.nonUtf8.count).toBe(51);
      expect(plan.nonUtf8.sample).toHaveLength(50);
      expect(plan.tooLarge.count).toBe(51);
      expect(plan.tooLarge.sample).toHaveLength(50);
    } finally {
      await closeWorld();
    }
  });

  // --- card V5 review round 2: storage side effects vs. the entry tx ------

  it('rolls a failing entry back down to the blob: no orphaned storage object survives', async () => {
    await buildWorld();
    try {
      const before = await storageObjects(world.dataDir);
      // A forced commit failure, exactly as the card asks for it: the entry
      // transaction runs to its last statement and only then dies, so an
      // already-placed blob would dangle without the entry's blob ledger.
      // Trigger DDL on the plain harness handle — same connection and test
      // schema as the guarded one, and Kysely 0.29 wants a pre-compiled
      // statement handed to executeQuery.
      await world.handle.db.executeQuery(
        sql`
        create function test_abort_vault_nodes() returns trigger language plpgsql as $$
            begin raise exception 'forced entry failure'; end;
        $$`.compile(world.handle.db),
      );
      await world.handle.db.executeQuery(
        sql`
        create trigger test_abort_node_insert before insert on vault_nodes
          for each row when (new.name = 'boom.png')
          execute function test_abort_vault_nodes()`.compile(world.handle.db),
      );
      const zip = await zipToBuffer([f('early.md', 'early entry\n'), f('boom.png', PNG)]);
      const start = await startImport(world.app, adminCookie, zip, { name: 'Boom Test' });
      const status = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(start).job_id,
      )) as unknown as StatusReport;
      expect(status.status).toBe('failed');
      expect(status.rolled_back).toBe(true);
      expect(status.error).toContain('forced entry failure');
      // The bytes put before the failing insert cannot roll back with the DB;
      // the blob ledger deletes them again — nothing is left behind.
      expect(await storageObjects(world.dataDir)).toEqual(before);
      const vaults = await world.db.selectFrom('vaults').select('id').execute();
      expect(vaults).toHaveLength(1); // the created vault went away as before
    } finally {
      await closeWorld();
    }
  });

  it('keeps the old blob and stores nothing new when a replace transaction fails', async () => {
    await buildWorld();
    try {
      // A seeded attachment: bytes on disk plus a node row pointing at them.
      const oldKey = `${world.tenantId}/zz/seeded-pic.png`;
      await mkdir(join(world.dataDir, 'files', world.tenantId, 'zz'), { recursive: true });
      await writeFile(join(world.dataDir, 'files', oldKey), PNG);
      await world.db
        .insertInto('vault_nodes')
        .values({
          id: 'seeded-pic-node',
          tenant_id: world.tenantId,
          vault_id: world.vaultId,
          parent_id: null,
          kind: 'attachment',
          name: 'pic.png',
          name_key: 'pic.png',
          protected: false,
          content: null,
          content_hash: null,
          version: 1,
          mime: 'image/png',
          size: PNG.length,
          storage_key: oldKey,
          sha256: createHash('sha256').update(PNG).digest('hex'),
          position: 4096,
          created_at: Date.now(),
          updated_at: Date.now(),
          created_by: world.tenantAdminId,
          updated_by: world.tenantAdminId,
        })
        .execute();
      const before = await storageObjects(world.dataDir);
      expect(before).toContain(`${world.tenantId}/zz/seeded-pic.png`);
      // The replace updates the node row — the transaction dies exactly
      // there, after the new blob is written and (pre-fix) after the old one
      // was deleted: the failure must neither lose the old bytes nor keep the
      // new ones.
      // Trigger DDL on the plain harness handle — same connection and test
      // schema as the guarded one, and Kysely 0.29 wants a pre-compiled
      // statement handed to executeQuery.
      await world.handle.db.executeQuery(
        sql`
        create function test_abort_vault_nodes() returns trigger language plpgsql as $$
            begin raise exception 'forced entry failure'; end;
        $$`.compile(world.handle.db),
      );
      await world.handle.db.executeQuery(
        sql`
        create trigger test_abort_node_update before update on vault_nodes
          for each row when (old.name = 'pic.png')
          execute function test_abort_vault_nodes()`.compile(world.handle.db),
      );
      const zip = await zipToBuffer([f('pic.png', PNG)]);
      const start = await startImport(world.app, adminCookie, zip, {
        vaultId: world.vaultId,
        conflict: 'replace',
      });
      const status = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(start).job_id,
      )) as unknown as StatusReport;
      expect(status.status).toBe('failed');
      expect(status.rolled_back).toBe(false);
      expect(status.error).toContain('forced entry failure');
      const after = await storageObjects(world.dataDir);
      expect(after).toEqual(before); // old blob kept, new blob compensated
      const node = await scoped(world.db, world.tenantId)
        .selectFrom('vault_nodes')
        .select('storage_key')
        .where('id', '=', 'seeded-pic-node')
        .executeTakeFirstOrThrow();
      expect(node.storage_key).toBe(oldKey);
      const kept = await readFile(join(world.dataDir, 'files', oldKey));
      expect(kept.equals(PNG)).toBe(true); // still downloadable, as the row claims
    } finally {
      await closeWorld();
    }
  });

  // --- card V5 review round 2: stale import jobs ---------------------------

  it('closes stale import jobs whose heartbeat stopped and unblocks the vault', async () => {
    await buildWorld();
    try {
      const staleAt = Date.now() - IMPORT_JOB_STALE_MS - 5 * 60_000;
      const landed = JSON.stringify({
        processed: 4,
        total: 9,
        files: 2,
        folders: 1,
        attachments: 1,
        skipped: 0,
        skippedMeta: 0,
        skippedInvalid: 0,
        conflicts: 0,
        replaced: 0,
        keptBoth: 0,
        nonUtf8: 0,
        tooLarge: 0,
        written: ['fresh.md'],
        writtenTruncated: false,
        rolledBack: false,
      });
      await world.db
        .insertInto('vault_import_jobs')
        .values({
          id: 'stale-running-job',
          tenant_id: world.tenantId,
          vault_id: world.vaultId,
          status: 'running',
          stage: 'importing',
          log: null,
          counts_json: landed,
          created_by: world.tenantAdminId,
          created_at: staleAt,
          updated_at: staleAt,
        })
        .execute();
      await world.db
        .insertInto('vault_import_jobs')
        .values({
          id: 'stale-queued-job',
          tenant_id: world.tenantId,
          vault_id: null,
          status: 'queued',
          stage: 'starting',
          log: null,
          counts_json: null,
          created_by: world.tenantAdminId,
          created_at: staleAt,
          updated_at: staleAt,
        })
        .execute();
      await world.db
        .insertInto('vault_import_jobs')
        .values({
          id: 'live-queued-job',
          tenant_id: world.tenantId,
          vault_id: null,
          status: 'queued',
          stage: 'starting',
          log: null,
          counts_json: null,
          created_by: world.tenantAdminId,
          created_at: Date.now(),
          updated_at: Date.now(),
        })
        .execute();
      await mkdir(join(world.dataDir, 'backups', 'incoming'), { recursive: true });
      const staged = join(
        world.dataDir,
        'backups',
        'incoming',
        'vault-import-stale-running-job.zip',
      );
      await writeFile(staged, 'zip');

      expect(await sweepStaleImportJobs(world.db, world.dataDir, Date.now())).toBe(2);

      const closed = await world.db
        .selectFrom('vault_import_jobs')
        .selectAll()
        .where('id', '=', 'stale-running-job')
        .executeTakeFirstOrThrow();
      expect(closed.status).toBe('failed');
      expect(closed.stage).toBe('aborted');
      expect(closed.log).toContain('no import heartbeat');
      const report = JSON.parse(closed.counts_json ?? '{}') as Record<string, unknown>;
      expect(report.written).toEqual(['fresh.md']); // the abort report keeps what landed
      expect(report.processed).toBe(4);
      expect(report.rolledBack).toBe(false);
      await expect(access(staged)).rejects.toThrow(); // staged archive goes with the job
      const live = await world.db
        .selectFrom('vault_import_jobs')
        .select('status')
        .where('id', '=', 'live-queued-job')
        .executeTakeFirstOrThrow();
      expect(live.status).toBe('queued'); // a fresh heartbeat is never stale

      // The client polling the dead job finally gets the terminal answer.
      const poll = jsonOf<Record<string, unknown>>(
        await world.app.inject({
          method: 'GET',
          url: '/api/vaults/import/stale-running-job',
          headers: { cookie: adminCookie },
        }),
      );
      expect(poll.status).toBe('failed');
      expect(poll.error).toContain('no import heartbeat');

      // And the partial unique index released the vault again — vaults.import
      // sweeps its tenant first, so the retry goes straight through.
      const zip = await zipToBuffer([f('after.md', 'after the sweep\n')]);
      const start = await startImport(world.app, adminCookie, zip, { vaultId: world.vaultId });
      expect(start.statusCode, JSON.stringify(start.json())).toBe(200);
      const status = (await pollImport(
        world.app,
        adminCookie,
        jsonOf<{ job_id: string }>(start).job_id,
      )) as unknown as StatusReport;
      expect(status.status, `job died: ${status.error}`).toBe('succeeded');
    } finally {
      await closeWorld();
    }
  });
});
