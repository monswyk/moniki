/** i18n-ignore */
/**
 * BR2 rejection and rollback tests (card point 6, docs/spec/11 section 7):
 * corrupt archives, lying checksums, foreign scope types and newer format
 * versions must be rejected before anything changes, and a failure injected
 * into the replacement transaction must leave the target byte-identical with
 * the staged files removed. Rounding out the suite: the packaged schema
 * copies must stay identical to the spec directory they mirror.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import { engineChecker } from '../../../../src/server/permissions/engine.js';
import { writeBackupArchiveFile } from '../../../../src/server/backup/archive.js';
import { streamZip } from '../../../../src/server/backup/zip-writer.js';
import { resolveBackupScope } from '../../../../src/server/backup/scope.js';
import { resolveStagedUpload, stageRestoreUpload } from '../../../../src/server/backup/restore.js';
import { FsStorage } from '../../../../src/server/storage/fs.js';
import { createRegistry } from '../../../../src/server/services/registry.js';
import { createInvoker } from '../../../../src/server/services/invoke.js';
import { type ServiceContext } from '../../../../src/server/services/define.js';
import { backupRestoreServices } from '../../../../src/server/services/backup/restore.js';
import { testDb } from '../../../db/helpers.js';
import { makeContext, testUser } from '../helpers.js';
import { createBackupWorld, T0, type BackupWorld } from './fixtures.js';

const FINGERPRINT_TABLES = [
  'tenants',
  'organizations',
  'projects',
  'books',
  'chapters',
  'pages',
  'page_versions',
  'comments',
  'attachments',
  'permissions',
  'users',
  'groups',
  'tenant_members',
  'group_members',
];

async function fingerprint(): Promise<string> {
  const parts: string[] = [];
  for (const table of FINGERPRINT_TABLES) {
    // Table names are static test constants, never user input (same idiom as
    // countRows in tests/db/helpers.ts).
    const rows = await sql<
      Record<string, unknown>
    >`select * from ${sql.table(table)} order by id`.execute(handle.db);
    parts.push(`${table}=${JSON.stringify(rows.rows)}`);
  }
  return parts.join('\n');
}

let handle: DatabaseHandle;
let world: BackupWorld;
let worldStorage: FsStorage;
let exportDir: string;
let invoke: ReturnType<typeof createInvoker>;
let adminCtx: ServiceContext;

beforeAll(async () => {
  handle = await testDb();
  world = await createBackupWorld(handle.db);
  worldStorage = new FsStorage(world.dataDir);
  exportDir = await mkdtemp(join(tmpdir(), 'restore-reject-'));
  const registry = createRegistry();
  for (const service of backupRestoreServices) {
    registry.register(service);
  }
  invoke = createInvoker(registry, { checker: engineChecker });
  adminCtx = makeContext({
    db: handle.db,
    tenantId: world.t1,
    user: { ...testUser, id: world.u1, email: 'admin@acme.example', tenantRole: 'admin' },
    runtime: {
      storage: worldStorage,
      maxUploadBytes: 50 * 1024 * 1024,
      restoreMaxBytes: 2048 * 1024 * 1024,
      baseUrl: 'https://test.invalid',
      dataDir: world.dataDir,
    },
  });
});

afterAll(async () => {
  await rm(exportDir, { recursive: true, force: true });
  await handle.destroy();
});

async function exportBook(): Promise<string> {
  const scope = await resolveBackupScope(adminCtx, 'book', world.b1);
  const path = join(exportDir, `book-${randomUUID().slice(0, 8)}.zip`);
  await writeBackupArchiveFile(path, {
    db: handle.db,
    storage: worldStorage,
    scope,
    createdBy: { id: world.u1, email: 'admin@acme.example' },
    createdMs: T0,
  });
  return path;
}

/** Re-packs an archive after mutating its entries, recomputing every digest
 * the manifest pins so only the intended defect remains. */
async function repack(
  sourcePath: string,
  name: string,
  mutate: (files: Record<string, Uint8Array>) => void,
): Promise<string> {
  const files = unzipSync(new Uint8Array(await readFile(sourcePath)));
  mutate(files);
  const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']!));
  for (const entry of manifest.files) {
    const data = Buffer.from(files[entry.path]!);
    entry.sha256 = createHash('sha256').update(data).digest('hex');
    entry.bytes = data.length;
  }
  files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
  const out = join(exportDir, name);
  await writeFile(out, await repoZip(files));
  return out;
}

/** Re-packs entries with the product's own ZIP writer, so the container is
 * byte-format-identical to a BR1 export and only the injected defect
 * remains. */
async function repoZip(files: Record<string, Uint8Array>): Promise<Buffer> {
  const names = [...Object.keys(files)].sort((a, b) =>
    a === 'manifest.json' ? 1 : b === 'manifest.json' ? -1 : 0,
  );
  const chunks: Buffer[] = [];
  const gen = streamZip(
    (async function* () {
      for (const name of names) {
        const bytes = Buffer.from(files[name]!);
        yield {
          name,
          source: (async function* () {
            yield bytes;
          })(),
        };
      }
    })(),
    T0,
  );
  let step = await gen.next();
  while (!step.done) {
    chunks.push(step.value);
    step = await gen.next();
  }
  return Buffer.concat(chunks);
}

/** Keeps the manifest digest stale: the entry no longer matches it. */
async function repackWithStaleDigest(
  sourcePath: string,
  name: string,
  mutate: (files: Record<string, Uint8Array>) => void,
): Promise<string> {
  const files = unzipSync(new Uint8Array(await readFile(sourcePath)));
  mutate(files);
  const out = join(exportDir, name);
  await writeFile(out, await repoZip(files));
  return out;
}

async function expectRejected(
  archivePath: string,
  scopeType: string,
  scopeId: string | undefined,
  pattern: RegExp,
): Promise<void> {
  const size = await stat(archivePath);
  await invoke('backup.validate_restore', adminCtx, {
    file: {
      filename: 'backup.zip',
      mimeType: 'application/zip',
      path: archivePath,
      bytes: size.size,
    },
    scope_type: scopeType,
    ...(scopeId === undefined ? {} : { scope_id: scopeId }),
  } as never)
    .then(() => {
      throw new Error('expected rejection, got success');
    })
    .catch((error: unknown) => {
      // The service reports validation problems in `issues[]`; the message
      // alone is the generic 400 text.
      const issues = (error as { issues?: { message: string }[] }).issues ?? [];
      const text = [(error as Error).message, ...issues.map((i) => i.message)].join(' | ');
      expect(text).toMatch(pattern);
    });
}

describe('restore rejections leave nothing behind', () => {
  it('rejects an archive whose entries were recompressed inconsistently (corrupt zip)', async () => {
    const pristine = await fingerprint();
    const source = await exportBook();
    const bytes = await readFile(source);
    const truncated = join(exportDir, 'truncated.zip');
    await writeFile(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));
    await expectRejected(truncated, 'book', world.b1, /central directory|zip/i);
    expect(await fingerprint()).toBe(pristine);
    // The upload directory may not even exist when the parse failed early.
    const incoming = await readdir(join(world.dataDir, 'backups', 'incoming')).catch(() => []);
    expect(incoming).toEqual([]);
  });

  it('rejects entries that do not match their manifest sha256', async () => {
    const pristine = await fingerprint();
    const source = await exportBook();
    const tampered = await repackWithStaleDigest(source, 'stale-sha.zip', (files) => {
      // Flip one ASCII letter (bit 0x20 toggles case) so the entry bytes
      // change while the stale manifest digest stays.
      const pages = Buffer.from(files['data/pages.ndjson']!);
      pages[10] = (pages[10] as number) ^ 0x20;
      files['data/pages.ndjson'] = new Uint8Array(pages);
    });
    await expectRejected(tampered, 'book', world.b1, /sha256|checksum/i);
    expect(await fingerprint()).toBe(pristine);
  });

  it('rejects archives from a newer format version', async () => {
    const pristine = await fingerprint();
    const source = await exportBook();
    const future = await repack(source, 'future.zip', (files) => {
      const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']!));
      manifest.format_version = 2;
      files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
    });
    await expectRejected(future, 'book', world.b1, /format_version 2/i);
    expect(await fingerprint()).toBe(pristine);
  });

  it('rejects a scope type that does not match the archive target', async () => {
    const pristine = await fingerprint();
    const source = await exportBook();
    // Same id, wrong type: the archive describes a book, the caller claims a
    // project (validation must catch it before the pre-restore backup).
    await expectRejected(source, 'project', world.b1, /scope type/i);
    // Right type, foreign id: a different book would be replaced. A fresh
    // export is needed because a processed upload path is consumed.
    await expectRejected(await exportBook(), 'book', world.b2, /Release Handbook|target|scope/i);
    expect(await fingerprint()).toBe(pristine);
  });

  it('a failure inside the replacement transaction rolls everything back', async () => {
    const pristine = await fingerprint();
    const source = await exportBook();
    // Deterministic mid-transaction failure: one page_version row gets a
    // page_id that exists neither in the archive nor in the live database,
    // so its insert trips the foreign key after deletes already ran.
    const broken = await repack(source, 'fk-broken.zip', (files) => {
      const versions = new TextDecoder().decode(files['data/page_versions.ndjson']!);
      files['data/page_versions.ndjson'] = new TextEncoder().encode(
        versions.replace(world.p1, randomUUID()),
      );
    });
    const upload = await stageRestoreUpload(world.dataDir, broken);
    const started = (await invoke('backup.restore', adminCtx, {
      upload_id: upload.uploadId,
      scope_type: 'book',
      scope_id: world.b1,
      confirm: 'Release Handbook',
    })) as { job_id: string };
    let job = await waitJob(started.job_id);
    for (let i = 0; i < 200 && job.status !== 'failed' && job.status !== 'succeeded'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      job = await waitJob(started.job_id);
    }
    expect(job.status).toBe('failed');
    expect(job.log).toMatch(/violates foreign key constraint/i);
    // The target is unchanged ...
    expect(await fingerprint()).toBe(pristine);
    // ... and no staged upload or staged attachment bytes survive the failure.
    await expect(resolveStagedUpload(world.dataDir, upload.uploadId)).rejects.toThrow();
    const tmpLeftovers: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          await walk(join(dir, entry.name));
        } else {
          tmpLeftovers.push(join(dir, entry.name));
        }
      }
    };
    await walk(join(world.dataDir, 'files', 'tmp')).catch(() => undefined);
    expect(tmpLeftovers).toEqual([]);
    // Attachment bytes in the live storage are untouched.
    const attachment = await handle.db
      .selectFrom('attachments')
      .select('storage_key')
      .where('id', '=', world.a1)
      .executeTakeFirstOrThrow();
    const chunks: Buffer[] = [];
    for await (const chunk of worldStorage.get(attachment.storage_key) as AsyncIterable<Buffer>) {
      chunks.push(chunk);
    }
    expect(Buffer.concat(chunks).length).toBeGreaterThan(0);
  });
});

async function waitJob(jobId: string): Promise<{ status: string; log: string | null }> {
  const row = await handle.db
    .selectFrom('restore_jobs')
    .select(['status', 'log'])
    .where('id', '=', jobId)
    .executeTakeFirstOrThrow();
  return row;
}

describe('packaged schemas mirror the spec directory', () => {
  it('keeps src/server/backup/schemas equal to docs/spec/backup-schema', async () => {
    const packagedDir = new URL('../../../../src/server/backup/schemas/', import.meta.url);
    const specDir = new URL('../../../../docs/spec/backup-schema/', import.meta.url);
    const packaged = (await readdir(packagedDir)).filter((name) => name.endsWith('.json')).sort();
    const spec = (await readdir(specDir)).filter((name) => name.endsWith('.json')).sort();
    expect(packaged.length).toBeGreaterThan(0);
    expect(packaged).toEqual(spec);
    for (const name of spec) {
      // The runtime copy is prettier-formatted while the spec directory is
      // the authored original — compare the documents, not the whitespace.
      const a = JSON.parse(await readFile(new URL(name, packagedDir), 'utf8'));
      const b = JSON.parse(await readFile(new URL(name, specDir), 'utf8'));
      expect(a, `schema copy drifted: ${name}`).toEqual(b);
    }
  });
});
