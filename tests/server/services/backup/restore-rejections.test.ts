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
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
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
  'spaces',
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
      vaultMirrorDir: null,
      enabledLanguages: [],
      // Footer source link default (card L1); tests do not assert it.
      sourceUrl: 'https://github.com/monswyk/moniki',
      // About page probes (card F5): defaults matching the app wiring.
      mcpEnabled: true,
      databaseKind: 'postgres',
      speech: {
        enabled: false,
        maxSeconds: 120,
        endpoint: null,
      },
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
      manifest.format_version = 3;
      files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
    });
    await expectRejected(future, 'book', world.b1, /format_version 3/i);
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
    // Deterministic mid-transaction failure. A dangling foreign key is no
    // longer constructible below instance scope — the object-closure gate of
    // BR2 review round 2 rejects such rows before staging — so the injection
    // is a primary-key collision instead: a page row that no other archive
    // row references as parent (so the archive stays closed) is relabelled
    // to the live sibling page p2 (it still points at b1), whose insert
    // trips the unique index after the deletes already ran.
    const broken = await repack(source, 'pk-broken.zip', (files) => {
      const referenced = new Set<unknown>();
      for (const dep of ['page_versions', 'comments', 'attachments']) {
        for (const line of new TextDecoder()
          .decode(files[`data/${dep}.ndjson`]!)
          .split('\n')
          .filter((entry) => entry.length > 0)) {
          referenced.add((JSON.parse(line) as Record<string, unknown>).page_id);
        }
      }
      const rows = new TextDecoder()
        .decode(files['data/pages.ndjson']!)
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      for (const row of rows) {
        referenced.add(row.parent_page_id);
      }
      const victim = rows.find((row) => !referenced.has(row.id));
      if (victim === undefined) {
        throw new Error('fixture has no unreferenced page row to collide');
      }
      victim.id = world.p2;
      files['data/pages.ndjson'] = new TextEncoder().encode(
        rows.map((row) => `${JSON.stringify(row)}\n`).join(''),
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
    expect(job.log).toMatch(/violates unique constraint/i);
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

// ---- tenant boundary and privilege gates (BR2 review round 1) ---------------

const ISO_T0 = '2026-12-01T10:00:00Z';

/** Appends one NDJSON line to an entry file and declares it in the manifest
 * (records + entity count), so only the injected boundary defect remains. */
function appendLine(
  files: Record<string, Uint8Array>,
  entity: string,
  line: Record<string, unknown>,
): void {
  const path = `data/${entity}.ndjson`;
  const text = new TextDecoder().decode(files[path]!);
  files[path] = new TextEncoder().encode(`${text}${JSON.stringify(line)}\n`);
  const manifest = JSON.parse(new TextDecoder().decode(files['manifest.json']!));
  manifest.entities[entity] = (manifest.entities[entity] ?? 0) + 1;
  const entry = manifest.files.find((f: { path: string }) => f.path === path);
  entry.records = (entry.records ?? 0) + 1;
  files['manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest));
}

/** The full restore path (stage + backup.restore, confirmation phrase
 * correct): the pre-execution re-validation must reject with the same plain
 * words, drop the staged upload and never create a job. */
async function expectRestoreRejected(archivePath: string, pattern: RegExp): Promise<void> {
  const upload = await stageRestoreUpload(world.dataDir, archivePath);
  const texts: string[] = [];
  await invoke('backup.restore', adminCtx, {
    upload_id: upload.uploadId,
    scope_type: 'book',
    scope_id: world.b1,
    confirm: 'Release Handbook',
  })
    .then(() => {
      throw new Error('expected rejection, got success');
    })
    .catch((error: unknown) => {
      texts.push(
        (error as Error).message,
        ...((error as { issues?: { message: string }[] }).issues ?? []).map((i) => i.message),
      );
    });
  expect(texts.join(' | ')).toMatch(pattern);
  await expect(resolveStagedUpload(world.dataDir, upload.uploadId)).rejects.toThrow();
  const active = await handle.db
    .selectFrom('restore_jobs')
    .select('id')
    .where('status', 'in', ['queued', 'running'])
    .execute();
  expect(active).toEqual([]);
}

describe('tenant boundary and privilege gates reject planted archives', () => {
  it('rejects a planted tenant-membership row before anything changes', async () => {
    const pristine = await fingerprint();
    const source = await exportBook();
    // Both gates consume (delete) the archive they reject, so each call
    // gets its own identically tampered copy.
    const tamper = (files: Record<string, Uint8Array>): void => {
      // Node-scope archives never carry memberships; this one claims an
      // admin membership for the exporting admin inside the foreign tenant.
      appendLine(files, 'tenant_members', {
        id: randomUUID(),
        tenant_id: world.t2,
        user_id: world.u1,
        role: 'admin',
        created_at: ISO_T0,
        updated_at: ISO_T0,
      });
    };
    await expectRejected(
      await repack(source, 'planted-membership-a.zip', tamper),
      'book',
      world.b1,
      /never contain memberships/i,
    );
    expect(await fingerprint()).toBe(pristine);
    await expectRestoreRejected(
      await repack(source, 'planted-membership-b.zip', tamper),
      /never contain memberships/i,
    );
    expect(await fingerprint()).toBe(pristine);
  });

  it('rejects a planted grant row that names a foreign tenant', async () => {
    const pristine = await fingerprint();
    const source = await exportBook();
    // Same tenant-count consistency as a legitimate archive; the only
    // defect is the row's tenant_id pointing at another tenant's book.
    const tamper = (files: Record<string, Uint8Array>): void => {
      appendLine(files, 'permissions', {
        id: randomUUID(),
        tenant_id: world.t2,
        object_type: 'book',
        object_id: world.b2,
        principal_type: 'user',
        principal_id: world.u1,
        role: 'admin',
        created_at: ISO_T0,
        updated_at: ISO_T0,
      });
    };
    await expectRejected(
      await repack(source, 'planted-grant-a.zip', tamper),
      'book',
      world.b1,
      /belongs to tenant/i,
    );
    expect(await fingerprint()).toBe(pristine);
    await expectRestoreRejected(
      await repack(source, 'planted-grant-b.zip', tamper),
      /belongs to tenant/i,
    );
    expect(await fingerprint()).toBe(pristine);
  });

  it('never applies the instance-admin flag from a node-scope archive', async () => {
    const source = await exportBook();
    const mallory = randomUUID();
    const crafted = await repack(source, 'instance-admin.zip', (files) => {
      appendLine(files, 'users', {
        id: mallory,
        email: 'mallory@evil.example',
        name: 'Mallory',
        password_hash: '$argon2id$test-only-fake-hash',
        locale: 'en',
        is_instance_admin: true,
        created_at: ISO_T0,
        updated_at: ISO_T0,
      });
    });
    const upload = await stageRestoreUpload(world.dataDir, crafted);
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
    expect(job.status).toBe('succeeded');
    // The restore succeeds, but the crafted flag never lands (spec 11 §5):
    // the created user is no instance admin and only gets the plain
    // membership ensureCreatedUserMemberships writes itself.
    const created = await handle.db
      .selectFrom('users')
      .select(['id', 'is_instance_admin'])
      .where('id', '=', mallory)
      .executeTakeFirstOrThrow();
    expect(created.is_instance_admin).toBe(false);
    const membership = await handle.db
      .selectFrom('tenant_members')
      .select(['tenant_id', 'role'])
      .where('user_id', '=', mallory)
      .executeTakeFirstOrThrow();
    expect(membership.tenant_id).toBe(world.t1);
    expect(membership.role).toBe('user');
  });
});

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

// ---- manifest identity and object closure gates (BR2 review round 2) -------

/** Rewrites the archive for a location-forgery probe: every string value
 * equal to the source tenant becomes `claimTenant`, and with `remapIds` every
 * row id (and every reference to it, attachment entry directory included) is
 * swapped for a fresh uuid consistently across files. The manifest then forges
 * the schema-legal one-element path claiming `claimTenant` — the schema pins
 * only the shape of each path item, never the structure an export would have
 * produced. `scope.id` stays the chosen target so the target pinning still
 * passes; only the location is a lie (the exact probe of review round 2). */
async function forgeManifest(
  sourcePath: string,
  name: string,
  opts: { claimTenant: string; remapIds: boolean; mallory?: boolean },
): Promise<string> {
  const files = unzipSync(new Uint8Array(await readFile(sourcePath)));
  const decode = new TextDecoder();
  const encode = new TextEncoder();
  const rowsOf = (path: string): Record<string, unknown>[] =>
    decode
      .decode(files[path]!)
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const dataPaths = Object.keys(files).filter((entry) => entry.startsWith('data/'));
  const remap = new Map<string, string>();
  if (opts.remapIds) {
    for (const path of dataPaths) {
      for (const row of rowsOf(path)) {
        remap.set(String(row.id), randomUUID());
      }
    }
  }
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (value === world.t1) {
        return opts.claimTenant;
      }
      return remap.get(value) ?? value;
    }
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value)) {
        out[key] = walk(inner);
      }
      return out;
    }
    return value;
  };
  for (const path of dataPaths) {
    const lines = rowsOf(path).map((row) => JSON.stringify(walk(row)));
    files[path] = encode.encode(lines.length > 0 ? `${lines.join('\n')}\n` : '');
  }
  if (opts.mallory === true) {
    appendLine(files, 'users', {
      id: randomUUID(),
      email: 'mallory@evil.example',
      name: 'Mallory',
      password_hash: '$argon2id-test-hash-for-mallory@evil.example',
      locale: 'en',
      is_instance_admin: false,
      created_at: ISO_T0,
      updated_at: ISO_T0,
    });
  }
  // Attachment bytes are addressed by attachment id in the entry directory.
  const remappedA1 = remap.get(world.a1);
  const entryPrefix = `attachments/${world.a1}/`;
  if (remappedA1 !== undefined) {
    for (const path of Object.keys(files)) {
      if (path.startsWith(entryPrefix)) {
        files[`attachments/${remappedA1}/${path.slice(entryPrefix.length)}`] = files[path]!;
        delete files[path];
      }
    }
  }
  const manifest = JSON.parse(decode.decode(files['manifest.json']!)) as {
    scope: { id: string; path: unknown[] };
    files: { path: string; sha256: string; bytes: number }[];
  };
  if (remappedA1 !== undefined) {
    for (const entry of manifest.files) {
      if (entry.path.startsWith(entryPrefix)) {
        entry.path = `attachments/${remappedA1}/${entry.path.slice(entryPrefix.length)}`;
      }
    }
  }
  manifest.scope.path = [{ type: 'tenant', id: opts.claimTenant, name: 'Globex' }];
  // The rewritten entry bodies need fresh digests, exactly like repack().
  for (const entry of manifest.files) {
    const data = Buffer.from(files[entry.path]!);
    entry.sha256 = createHash('sha256').update(data).digest('hex');
    entry.bytes = data.length;
  }
  files['manifest.json'] = encode.encode(JSON.stringify(manifest));
  const out = join(exportDir, name);
  await writeFile(out, await repoZip(files));
  return out;
}

describe('object closure gate rejects references outside the archive', () => {
  it('rejects a planted admin grant on a sibling book of the archive own tenant', async () => {
    const pristine = await fingerprint();
    const source = await exportBook();
    const tamper = (files: Record<string, Uint8Array>): void => {
      appendLine(files, 'permissions', {
        id: randomUUID(),
        tenant_id: world.t1, // correct own tenant — the tenant gate passes
        object_type: 'book',
        object_id: world.b2, // sibling book outside the replaced subtree
        principal_type: 'user',
        principal_id: world.u1,
        role: 'admin',
        created_at: ISO_T0,
        updated_at: ISO_T0,
      });
    };
    await expectRejected(
      await repack(source, 'sibling-grant-a.zip', tamper),
      'book',
      world.b1,
      /references book "[^"]+", which the archive never contains/,
    );
    expect(await fingerprint()).toBe(pristine);
    // ... and over the full restore path.
    await expectRestoreRejected(
      await repack(source, 'sibling-grant-b.zip', tamper),
      /references book "[^"]+", which the archive never contains/,
    );
    expect(await fingerprint()).toBe(pristine);
  });

  it('rejects a planted chapter row hanging off a sibling book', async () => {
    const pristine = await fingerprint();
    const source = await exportBook();
    const tamper = (files: Record<string, Uint8Array>): void => {
      appendLine(files, 'chapters', {
        id: randomUUID(),
        tenant_id: world.t1,
        book_id: world.b2, // sibling book outside the replaced subtree
        title: 'Planted Chapter',
        position: 0,
        created_at: ISO_T0,
        updated_at: ISO_T0,
      });
    };
    await expectRejected(
      await repack(source, 'sibling-chapter-a.zip', tamper),
      'book',
      world.b1,
      /references books "[^"]+", which the archive never contains/,
    );
    expect(await fingerprint()).toBe(pristine);
    await expectRestoreRejected(
      await repack(source, 'sibling-chapter-b.zip', tamper),
      /references books "[^"]+", which the archive never contains/,
    );
    expect(await fingerprint()).toBe(pristine);
  });
});

describe('manifest identity gate rejects a forged location', () => {
  it('rejects the full review probe: claimed tenant, relabelled rows, fresh ids', async () => {
    const pristine = await fingerprint();
    const usersBefore = await handle.db.selectFrom('users').select('id').execute();
    const source = await exportBook();
    // Replica of the review probe. The fresh-id variant now trips the object
    // closure gate (the remapped root row lost its exemption, so its parent
    // reference points outside the archive) — the forged manifest never
    // reaches staging or the executor either way; the path pinning itself is
    // proven directly by the next test.
    const pattern =
      /the archive never contains|claims a different tenant|current location of the selected target/;
    await expectRejected(
      await forgeManifest(source, 'forged-full-a.zip', {
        claimTenant: world.t2,
        remapIds: true,
        mallory: true,
      }),
      'book',
      world.b1,
      pattern,
    );
    expect(await fingerprint()).toBe(pristine);
    await expectRestoreRejected(
      await forgeManifest(source, 'forged-full-b.zip', {
        claimTenant: world.t2,
        remapIds: true,
        mallory: true,
      }),
      pattern,
    );
    expect(await fingerprint()).toBe(pristine);
    // The victim tenant received no book, no pages, and no new user arrived
    // (mallory exists only if an earlier legitimate-restore test created her —
    // the count must not move over the two rejected attempts).
    const plantedBooks = await handle.db
      .selectFrom('books')
      .select('id')
      .where('tenant_id', '=', world.t2)
      .execute();
    expect(plantedBooks).toHaveLength(1); // only the fixture book bX
    const usersAfter = await handle.db.selectFrom('users').select('id').execute();
    expect(usersAfter.length).toBe(usersBefore.length);
  });

  it('rejects a forged location on an otherwise legitimate archive (ids kept)', async () => {
    const pristine = await fingerprint();
    const source = await exportBook();
    // The minimal form: every row stays legitimate and internally closed;
    // only scope.path claims another tenant and the rows follow that claim.
    // Without the DB-pinned path comparison this archive passed every gate
    // and the executor bound to the claimed tenant (review probe, v0.1.70).
    await expectRejected(
      await forgeManifest(source, 'forged-min-a.zip', { claimTenant: world.t2, remapIds: false }),
      'book',
      world.b1,
      /claims a different tenant/,
    );
    expect(await fingerprint()).toBe(pristine);
    await expectRestoreRejected(
      await forgeManifest(source, 'forged-min-b.zip', { claimTenant: world.t2, remapIds: false }),
      /claims a different tenant/,
    );
    expect(await fingerprint()).toBe(pristine);
  });

  it('accepts a legitimate archive whose ancestor was renamed after the export', async () => {
    // Positive guard for the path gate: ids are pinned, names are not — a
    // node renamed between export and restore must stay restorable, and the
    // job row pins the real tenant. Runs last: it changes the fixture state.
    const source = await exportBook();
    await scoped(handle.db, world.t1)
      .updateTable('projects')
      .set({ name: 'Handbook Project (renamed)' })
      .where('id', '=', world.proj1)
      .execute();
    const size = await stat(source);
    const preview = (await invoke('backup.validate_restore', adminCtx, {
      file: {
        filename: 'backup.zip',
        mimeType: 'application/zip',
        path: source,
        bytes: size.size,
      },
      scope_type: 'book',
      scope_id: world.b1,
    })) as { upload_id: string };
    const started = (await invoke('backup.restore', adminCtx, {
      upload_id: preview.upload_id,
      scope_type: 'book',
      scope_id: world.b1,
      confirm: 'Release Handbook',
    })) as { job_id: string };
    let job = await waitJob(started.job_id);
    for (let i = 0; i < 200 && job.status !== 'failed' && job.status !== 'succeeded'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      job = await waitJob(started.job_id);
    }
    expect(job.status).toBe('succeeded');
    const jobRow = await handle.db
      .selectFrom('restore_jobs')
      .select(['tenant_id', 'target_type', 'target_id'])
      .where('id', '=', started.job_id)
      .executeTakeFirstOrThrow();
    expect(jobRow.tenant_id).toBe(world.t1);
    expect(jobRow.target_type).toBe('book');
    expect(jobRow.target_id).toBe(world.b1);
    const pages = await handle.db
      .selectFrom('pages')
      .select('id')
      .where('book_id', '=', world.b1)
      .execute();
    expect(pages).toHaveLength(3);
  });
});
