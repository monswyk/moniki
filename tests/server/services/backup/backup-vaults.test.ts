/** i18n-ignore */
/**
 * V11 vault backup tests (docs/spec/11-backup-restore.md sections 2.3, 3 and 7,
 * docs/spec/13-vaults.md): vaults ride in instance/tenant archives, a new
 * `vault` scope exports and restores a single vault, live Markdown files get a
 * readable `.md` copy with JSON sidecars, the tenant's `vaultsEnabled` switch
 * travels in tenant archives, and a version 1 archive without vault data never
 * deletes the vaults of the target. Driven through the product flow like the
 * round-trip suite: `writeBackupArchiveFile` -> staged upload ->
 * `backup.restore` job.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import { engineChecker } from '../../../../src/server/permissions/engine.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import { writeBackupArchiveFile, vaultFilesPrefix } from '../../../../src/server/backup/archive.js';
import { openZipArchive, entryStream } from '../../../../src/server/backup/zip-reader.js';
import { streamZip, type ZipFileInput } from '../../../../src/server/backup/zip-writer.js';
import { resolveBackupScope } from '../../../../src/server/backup/scope.js';
import {
  stageRestoreUpload,
  validateRestoreArchive,
} from '../../../../src/server/backup/restore.js';
import { FsStorage } from '../../../../src/server/storage/fs.js';
import { createRegistry } from '../../../../src/server/services/registry.js';
import { createInvoker } from '../../../../src/server/services/invoke.js';
import { type ServiceContext } from '../../../../src/server/services/define.js';
import { backupRestoreServices } from '../../../../src/server/services/backup/restore.js';
import { backupAccessServices } from '../../../../src/server/services/backup/access.js';
import { testDb } from '../../../db/helpers.js';
import { makeContext, testUser } from '../helpers.js';
import { ATTACHMENT_A1_BYTES, createBackupWorld, T0, type BackupWorld } from './fixtures.js';

const T1 = T0 + 3_600_000;

/** Data files that exist only since format version 2. */
const VAULT_V2_ONLY_FILES = new Set([
  'data/vaults.ndjson',
  'data/vault_nodes.ndjson',
  'data/vault_file_versions.ndjson',
  'data/vault_links.ndjson',
  'data/vault_settings.ndjson',
]);

/** The Markdown text with the byte shapes the mirror must preserve: umlauts,
 * an emoji, a CRLF line followed by LF, and a non-resolving `[[…]]` link. */
const NOTES_MD =
  '# Notizen\r\nMit äöü ß und 🚀 Emoji.\r\n\r\nZeile 3 nur mit LF.\n\n[[gone]] und [[top.md]].\n';
const NOTES_SHA = createHash('sha256').update(NOTES_MD, 'utf8').digest('hex');
const TOP_MD = '# Top\n';

interface VaultIds {
  v1: string;
  folder: string;
  deep: string;
  notes: string;
  top: string;
  trash: string;
  att: string;
}

let handle: DatabaseHandle;
let world: BackupWorld;
let worldStorage: FsStorage;
let exportDir: string;
let invoke: ReturnType<typeof createInvoker>;
let adminCtx: ServiceContext; // u1: tenant admin of t1
let rootCtx: ServiceContext; // u5: instance admin
let vaultAdminCtx: ServiceContext; // u2: vault admin of v1 only (reader in the fixture grants)
const vault: VaultIds = {
  v1: randomUUID(),
  folder: randomUUID(),
  deep: randomUUID(),
  notes: randomUUID(),
  top: randomUUID(),
  trash: randomUUID(),
  att: randomUUID(),
};

function ctxFor(user: Partial<ServiceContext['user']>, tenantId?: string): ServiceContext {
  return makeContext({
    db: handle.db,
    tenantId,
    user: { ...testUser, ...user },
    runtime: {
      storage: worldStorage,
      maxUploadBytes: 50 * 1024 * 1024,
      restoreMaxBytes: 2048 * 1024 * 1024,
      baseUrl: 'https://test.invalid',
      dataDir: world.dataDir,
      vaultMirrorDir: null,
      enabledLanguages: [],
      sourceUrl: 'https://github.com/monswyk/moniki',
      mcpEnabled: true,
      databaseKind: 'postgres',
      speech: { enabled: false, maxSeconds: 120, endpoint: null },
    },
  });
}

/** Inserts one vault row set: vault, folders, files (one with trash), an
 * attachment node with real stored bytes, versions, a non-resolving link and
 * an admin plus a reader grant. */
async function createVaultFixture(tenantId: string, id: VaultIds): Promise<void> {
  await handle.db
    .insertInto('vaults')
    .values({
      id: id.v1,
      tenant_id: tenantId,
      key: 'team',
      name: 'Team Vault',
      position: 1024,
      created_at: T0,
      updated_at: T1,
      created_by: world.u1,
      updated_by: world.u1,
    })
    .execute();
  const folder = (nodeId: string, parentId: string | null, name: string, protectedFlag: boolean) =>
    handle.db.insertInto('vault_nodes').values({
      id: nodeId,
      tenant_id: tenantId,
      vault_id: id.v1,
      parent_id: parentId,
      kind: 'folder',
      name,
      name_key: name.toLowerCase(),
      protected: protectedFlag,
      position: 1024,
      created_at: T0,
      updated_at: T0,
      created_by: world.u1,
      updated_by: null,
    });
  await folder(id.folder, null, 'docs', true).execute();
  await folder(id.deep, id.folder, 'deep', true).execute();
  await handle.db
    .insertInto('vault_nodes')
    .values({
      id: id.notes,
      tenant_id: tenantId,
      vault_id: id.v1,
      parent_id: id.folder,
      kind: 'file',
      name: 'notes.md',
      name_key: 'notes.md',
      protected: true,
      content: NOTES_MD,
      content_hash: NOTES_SHA,
      version: 2,
      position: 1024,
      created_at: T0,
      updated_at: T1,
      created_by: world.u1,
      updated_by: world.u2,
    })
    .execute();
  await handle.db
    .insertInto('vault_nodes')
    .values({
      id: id.top,
      tenant_id: tenantId,
      vault_id: id.v1,
      parent_id: null,
      kind: 'file',
      name: 'top.md',
      name_key: 'top.md',
      protected: false,
      content: TOP_MD,
      content_hash: createHash('sha256').update(TOP_MD, 'utf8').digest('hex'),
      version: 1,
      position: 2048,
      created_at: T0,
      updated_at: T0,
      created_by: world.u2,
      updated_by: null,
    })
    .execute();
  await handle.db
    .insertInto('vault_nodes')
    .values({
      id: id.trash,
      tenant_id: tenantId,
      vault_id: id.v1,
      parent_id: null,
      kind: 'file',
      name: 'gone.md',
      name_key: 'gone.md',
      protected: false,
      content: 'trash text',
      content_hash: createHash('sha256').update('trash text', 'utf8').digest('hex'),
      version: 1,
      position: 3072,
      deleted_at: T1,
      created_at: T0,
      updated_at: T1,
      created_by: world.u1,
      updated_by: world.u1,
    })
    .execute();
  const storageKey = `${tenantId}/${vault.att.slice(0, 2)}/${vault.att}-diagram.png`;
  const put = await worldStorage.put(storageKey, ATTACHMENT_A1_BYTES);
  await handle.db
    .insertInto('vault_nodes')
    .values({
      id: id.att,
      tenant_id: tenantId,
      vault_id: id.v1,
      parent_id: id.folder,
      kind: 'attachment',
      name: 'diagram.png',
      name_key: 'diagram.png',
      protected: false,
      mime: 'image/png',
      size: put.size,
      storage_key: storageKey,
      sha256: put.sha256,
      version: 0,
      position: 4096,
      created_at: T0,
      updated_at: T0,
      created_by: world.u1,
      updated_by: null,
    })
    .execute();
  await handle.db
    .insertInto('vault_file_versions')
    .values([
      {
        id: randomUUID(),
        tenant_id: tenantId,
        node_id: id.notes,
        version: 1,
        content: '# Notizen\nAltstand.\n',
        author_id: world.u1,
        source: 'ui',
        token_name: null,
        created_at: T0,
        updated_at: T0,
        created_by: world.u1,
        updated_by: null,
      },
      {
        id: randomUUID(),
        tenant_id: tenantId,
        node_id: id.notes,
        version: 2,
        content: NOTES_MD,
        author_id: world.u2,
        source: 'mcp',
        token_name: 'ci-token',
        created_at: T1,
        updated_at: T1,
        created_by: world.u2,
        updated_by: null,
      },
    ])
    .execute();
  await handle.db
    .insertInto('vault_links')
    .values({
      id: linkId,
      tenant_id: tenantId,
      from_node_id: id.notes,
      // Stale on purpose: the archive is written while nothing resolved it.
      target_path: 'top.md',
      target_node_id: null,
      anchor: null,
      created_at: T1,
      updated_at: T1,
      created_by: null,
      updated_by: null,
    })
    .execute();
  for (const [principal, role] of [
    [world.u2, 'admin'],
    [world.u4, 'reader'],
  ] as const) {
    await handle.db
      .insertInto('permissions')
      .values({
        id: randomUUID(),
        tenant_id: tenantId,
        object_type: 'vault',
        object_id: id.v1,
        principal_type: 'user',
        principal_id: principal,
        role,
        created_at: T0,
        updated_at: T0,
        created_by: world.u1,
      })
      .execute();
  }
}

/** Rows of every vault table plus vault grants — the identity a restore must
 * bring back unchanged. */
const linkId = randomUUID();

async function vaultFingerprint(): Promise<string> {
  const parts: string[] = [];
  // `vault_links` is derived state: the post-commit refresh rewrites the rows
  // with fresh ids, so it is asserted separately, never inside this hash.
  for (const table of ['vaults', 'vault_nodes', 'vault_file_versions']) {
    const rows = await sql<
      Record<string, unknown>
    >`select * from ${sql.table(table)} order by id`.execute(handle.db);
    parts.push(`${table}=${JSON.stringify(rows.rows)}`);
  }
  const grants = await handle.db
    .selectFrom('permissions')
    .selectAll()
    .where('object_type', '=', 'vault')
    .orderBy('id')
    .execute();
  parts.push(`vaultGrants=${JSON.stringify(grants)}`);
  return parts.join('\n');
}

async function switchOf(tenantId: string): Promise<boolean> {
  const row = await handle.db
    .selectFrom('tenant_settings')
    .select('settings')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (row === undefined) return false;
  return (JSON.parse(row.settings) as { vaultsEnabled?: boolean }).vaultsEnabled === true;
}

async function setSwitch(tenantId: string, enabled: boolean): Promise<void> {
  const settings = JSON.stringify({ vaultsEnabled: enabled });
  await handle.db
    .insertInto('tenant_settings')
    .values({ tenant_id: tenantId, settings, updated_at: T1 })
    .onConflict((oc) => oc.column('tenant_id').doUpdateSet({ settings, updated_at: T1 }))
    .execute();
}

async function exportArchive(
  ctx: ServiceContext,
  scopeType: 'instance' | 'tenant' | 'vault',
  scopeId: string | undefined,
  tag: string,
): Promise<string> {
  const scope = await resolveBackupScope(ctx, scopeType, scopeId);
  const path = join(exportDir, `export-${tag}.zip`);
  const actor = ctx.user!;
  await writeBackupArchiveFile(path, {
    db: handle.db,
    storage: worldStorage,
    scope,
    createdBy: { id: actor.id, email: actor.email },
    createdMs: T0,
  });
  return path;
}

interface JobRow {
  status: string;
  stage: string | null;
  log: string | null;
  counts_json: string | null;
}

async function waitJobFinished(jobId: string): Promise<JobRow> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const row = await handle.db
      .selectFrom('restore_jobs')
      .select(['status', 'stage', 'log', 'counts_json'])
      .where('id', '=', jobId)
      .executeTakeFirstOrThrow();
    if (row.status === 'succeeded' || row.status === 'failed') return row;
    if (Date.now() > deadline) throw new Error(`restore job ${jobId} did not finish`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function restoreScope(
  ctx: ServiceContext,
  archivePath: string,
  scopeType: 'instance' | 'tenant' | 'vault',
  scopeId: string | undefined,
  confirm: string,
): Promise<JobRow> {
  const { uploadId } = await stageRestoreUpload(world.dataDir, archivePath);
  let started: { job_id: string };
  try {
    started = (await invoke('backup.restore', ctx, {
      upload_id: uploadId,
      scope_type: scopeType,
      scope_id: scopeId,
      confirm,
    })) as { job_id: string };
  } catch (error) {
    const issues = (error as { issues?: { message: string }[] }).issues;
    throw new Error(
      `restore rejected: ${issues ? issues.map((i) => i.message).join(' | ') : String(error)}`,
    );
  }
  const job = await waitJobFinished(started.job_id);
  if (job.status !== 'succeeded') throw new Error(`restore job failed: ${job.log ?? 'no log'}`);
  return job;
}

async function readEntry(zipPath: string, name: string): Promise<Buffer> {
  const source = await openZipArchive(zipPath);
  const { stream } = await entryStream(source, name, { maxUncompressed: 64 * 1024 * 1024 });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

/** Re-reads a stored object through the same adapter the export uses. */
async function readStorage(key: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of worldStorage.get(key)) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

async function manifestOf(zipPath: string): Promise<Record<string, any>> {
  return JSON.parse((await readEntry(zipPath, 'manifest.json')).toString('utf8'));
}

/** Rewrites a tenant archive into a version 1 archive: format_version 1, the
 * vault entity counts dropped, the vault data files and the readable tree
 * removed (the shape backups had before card V11). */
async function downgradeToV1(zipPath: string, outPath: string): Promise<void> {
  const source = await openZipArchive(zipPath);
  {
    const manifest = await manifestOf(zipPath);
    manifest.format_version = 1;
    for (const key of [
      'vaults',
      'vault_nodes',
      'vault_file_versions',
      'vault_links',
      'vault_settings',
    ]) {
      delete manifest.entities[key];
    }
    const legacyFiles = (file: { path: string }): boolean =>
      !VAULT_V2_ONLY_FILES.has(file.path) &&
      !file.path.startsWith('vault-files/') &&
      !/^attachments\/[0-9a-f-]+\/diagram\.png$/.test(file.path);
    manifest.files = manifest.files.filter(legacyFiles);
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const drop = new Set<string>([...VAULT_V2_ONLY_FILES, 'manifest.json']);
    async function* bufferSource(bytes: Buffer): AsyncGenerator<Buffer> {
      yield bytes;
    }
    async function* inputs(): AsyncGenerator<ZipFileInput> {
      yield { name: 'manifest.json', source: bufferSource(manifestBytes) };
      for (const name of source.entries.keys()) {
        if (drop.has(name) || name.startsWith('vault-files/')) continue;
        if (/^attachments\/[0-9a-f-]+\/diagram\.png$/.test(name)) continue;
        const { stream } = await entryStream(source, name, { maxUncompressed: 2048 * 1024 * 1024 });
        yield { name, source: stream as unknown as AsyncIterable<Buffer> };
      }
    }
    const chunks: Buffer[] = [];
    for await (const chunk of streamZip(inputs(), T0)) chunks.push(Buffer.from(chunk));
    await writeFile(outPath, Buffer.concat(chunks));
  }
}

beforeAll(async () => {
  handle = await testDb();
  world = await createBackupWorld(handle.db);
  worldStorage = world.storage;
  exportDir = await mkdtemp(join(tmpdir(), 'moniki-v11-'));
  const registry = createRegistry();
  for (const service of [...backupRestoreServices, ...backupAccessServices]) {
    registry.register(service);
  }
  invoke = createInvoker(registry, { checker: engineChecker });
  adminCtx = ctxFor({ id: world.u1, email: 'admin@acme.example', tenantRole: 'admin' }, world.t1);
  rootCtx = ctxFor({ id: world.u5, email: 'root@example.com', isInstanceAdmin: true }, world.t1);
  await createVaultFixture(world.t1, vault);
  await setSwitch(world.t1, true);
  // u2 holds a vault admin grant only (u4's reader grant is in the fixture
  // too) — the rights probe for card V11 task 6.
  vaultAdminCtx = ctxFor(
    { id: world.u2, email: 'member@acme.example', tenantRole: 'user' },
    world.t1,
  );
});

afterAll(async () => {
  await rm(exportDir, { recursive: true, force: true });
  await rm(world.dataDir, { recursive: true, force: true });
  await handle.destroy();
});

describe('vault scope export (card V11 task 1 and 2)', () => {
  it('exports the vault with a readable .md tree, sidecars and .vault.json', async () => {
    const archive = await exportArchive(vaultAdminCtx, 'vault', vault.v1, 'vault-scope');
    const manifest = await manifestOf(archive);
    expect(manifest.format_version).toBe(2);
    expect(manifest.scope.type).toBe('vault');
    expect(manifest.scope.id).toBe(vault.v1);
    expect(manifest.entities.vaults).toBe(1);
    expect(manifest.entities.vault_nodes).toBe(6);
    expect(manifest.entities.vault_file_versions).toBe(2);
    expect(manifest.entities.vault_links).toBe(1);
    expect(manifest.entities.vault_settings).toBe(0); // exported empty, no switch below tenant scope

    const prefix = vaultFilesPrefix(world.t1, 'team');
    const md = await readEntry(archive, `${prefix}docs/notes.md`);
    expect(md.equals(Buffer.from(NOTES_MD, 'utf8'))).toBe(true);
    expect((await readEntry(archive, `${prefix}top.md`)).toString('utf8')).toBe(TOP_MD);
    const sidecar = JSON.parse(
      (await readEntry(archive, `${prefix}docs/notes.md.json`)).toString('utf8'),
    );
    expect(sidecar.id).toBe(vault.notes);
    expect(sidecar.content_hash).toBe(NOTES_SHA);
    expect(sidecar.protected).toBe(true);
    expect(sidecar.versions.map((v: { version: number }) => v.version)).toEqual([1, 2]);
    expect(sidecar.versions[1].token_name).toBe('ci-token');
    const rootMeta = JSON.parse(
      (await readEntry(archive, `${prefix}.vault.json`)).toString('utf8'),
    );
    expect(rootMeta.key).toBe('team');
    expect(rootMeta.folders.map((f: { path: string }) => f.path).sort()).toEqual([
      'docs',
      'docs/deep',
    ]);
    expect(
      rootMeta.roles.some(
        (r: { principal_id: string; role: string }) =>
          r.principal_id === world.u4 && r.role === 'reader',
      ),
    ).toBe(true);
    // Trash never enters the readable tree but stays in the NDJSON truth.
    const source = await openZipArchive(archive);
    const allNames = [...source.entries.keys()];
    expect(allNames.some((n) => n.startsWith(prefix) && n.includes('gone.md'))).toBe(false);
    const ndjson = (await readEntry(archive, 'data/vault_nodes.ndjson')).toString('utf8');
    expect(ndjson).toContain('gone.md');
    // The vault attachment travels through the shared attachments namespace.
    const bytes = await readEntry(archive, `attachments/${vault.att}/diagram.png`);
    expect(bytes.equals(ATTACHMENT_A1_BYTES)).toBe(true);
    // Mirror files are checksummed in the manifest like everything else.
    expect(manifest.files.some((f: { path: string }) => f.path === `${prefix}docs/notes.md`)).toBe(
      true,
    );
    await rm(archive, { force: true });
  }, 30_000);

  it('an unmirrortable node name fails the export instead of dropping the file', async () => {
    // Spec 11 section 3.1 + spec 13 §2: empty names, path separators and
    // control characters are corruption rows — the export refuses rather
    // than write a ZIP entry no extractor can place on disk.
    const badId = randomUUID();
    const s = scoped(handle.db, world.t1);
    await handle.db
      .insertInto('vault_nodes')
      .values({
        id: badId,
        tenant_id: world.t1,
        vault_id: vault.v1,
        parent_id: null,
        kind: 'file',
        name: 'bad\u0007name.md',
        name_key: 'bad\u0007name.md',
        protected: false,
        content: 'x',
        content_hash: createHash('sha256').update('x', 'utf8').digest('hex'),
        version: 1,
        position: 5120,
        created_at: T0,
        updated_at: T0,
        created_by: world.u1,
        updated_by: null,
      })
      .execute();
    try {
      let validation: { issues?: { path: string; message: string }[] } | null = null;
      try {
        await exportArchive(vaultAdminCtx, 'vault', vault.v1, 'vault-bad-name');
      } catch (error) {
        validation = error as { issues?: { path: string; message: string }[] };
      }
      expect(validation).not.toBeNull();
      const issue = validation!.issues?.find((i) => i.path === 'vault.name');
      expect(issue?.message).toMatch(/cannot be mirrored/i);
      // The control character reaches the message escaped, not raw.
      expect(issue?.message).toContain('"bad\\u0007name.md"');
    } finally {
      await s.deleteFrom('vault_nodes').where('id', '=', badId).execute();
    }
    // Clean row again — the very next export succeeds.
    const archive = await exportArchive(vaultAdminCtx, 'vault', vault.v1, 'vault-name-fixed');
    expect((await manifestOf(archive)).entities.vault_nodes).toBe(6);
    await rm(archive, { force: true });
  }, 30_000);
});

describe('vault round trip (card V11 task 4)', () => {
  it('restores the vault into itself byte for byte, versions and roles included', async () => {
    const archive = await exportArchive(rootCtx, 'vault', vault.v1, 'vault-roundtrip');
    try {
      await validateRestoreArchive(archive, 2048 * 1024 * 1024);
    } catch (error) {
      console.log(
        'V11 VALIDATE PROBLEMS',
        JSON.stringify((error as { issues?: unknown }).issues ?? error),
      );
      throw error;
    }
    const before = await vaultFingerprint();
    const s = scoped(handle.db, world.t1);
    // Product-shaped wrecking: the vault itself lands in the trash (soft
    // delete, spec 13 §8), its tree is emptied, versions, links and grants
    // are gone, the note holds different bytes.
    await s
      .updateTable('vault_nodes')
      .set({ content: 'vermurkst' })
      .where('id', '=', vault.notes)
      .execute();
    await s.deleteFrom('vault_file_versions').where('node_id', '=', vault.notes).execute();
    await s.deleteFrom('vault_links').execute();
    await s.deleteFrom('permissions').where('object_type', '=', 'vault').execute();
    await s.deleteFrom('vault_nodes').where('vault_id', '=', vault.v1).execute();
    await s.updateTable('vaults').set({ deleted_at: T1 }).where('id', '=', vault.v1).execute();
    const job = await restoreScope(adminCtx, archive, 'vault', vault.v1, 'Team Vault');
    const counts = JSON.parse(job.counts_json!) as Record<string, number>;
    expect(counts.vaults).toBe(1);
    expect(counts.vault_nodes).toBe(6);
    expect(await vaultFingerprint()).toBe(before);
    const row = await s
      .selectFrom('vault_nodes')
      .select(['content', 'version'])
      .where('id', '=', vault.notes)
      .executeTakeFirstOrThrow();
    expect(row.content).toBe(NOTES_MD); // byte for byte, CRLF included
    expect(row.version).toBe(2);
    await rm(archive, { force: true });
  }, 30_000);

  it('re-resolves vault links after the restore', async () => {
    // The archive carried one stale link (target null while nothing
    // resolved). The post-commit refresh re-resolves every link row of the
    // restored vault against the restored content: `top.md` now resolves.
    const links = await scoped(handle.db, world.t1)
      .selectFrom('vault_links')
      .select(['target_path', 'target_node_id'])
      .where('from_node_id', '=', vault.notes)
      .execute();
    const byPath = new Map(links.map((l) => [l.target_path, l.target_node_id]));
    expect(byPath.get('top.md')).toBe(vault.top);
  });
});

describe('tenant scope carries vaults (card V11 task 1 and 5)', () => {
  it('restores vaults and the vaultsEnabled switch with the tenant', async () => {
    const archive = await exportArchive(adminCtx, 'tenant', world.t1, 'tenant-v1');
    const before = await vaultFingerprint();
    expect((await manifestOf(archive)).entities.vault_settings).toBe(1);
    // Wreck the vault, delete it, flip the switch off.
    const s = scoped(handle.db, world.t1);
    await s.deleteFrom('vault_file_versions').execute();
    await s.deleteFrom('vault_links').execute();
    await s.deleteFrom('vault_nodes').where('vault_id', '=', vault.v1).execute();
    await s.deleteFrom('vaults').where('id', '=', vault.v1).execute();
    await s.deleteFrom('permissions').where('object_type', '=', 'vault').execute();
    await setSwitch(world.t1, false);
    expect(await switchOf(world.t1)).toBe(false);
    const job = await restoreScope(adminCtx, archive, 'tenant', world.t1, 'Acme');
    const counts = JSON.parse(job.counts_json!) as Record<string, number>;
    expect(counts.vaults).toBe(1);
    expect(counts.vault_file_versions).toBe(2);
    expect(counts.vault_settings).toBe(1);
    expect(await vaultFingerprint()).toBe(before);
    expect(await switchOf(world.t1)).toBe(true);
    await rm(archive, { force: true });
  }, 30_000);
});

describe('instance scope carries vaults (card V11 task 1)', () => {
  it('restores vaults byte for byte through an instance round trip', async () => {
    // The card's TESTS line demands the instance round trip with vaults in
    // it: manifest pins, the readable `.md` inside the archive, a full wreck
    // of the vault, and the fingerprint plus storage bytes back afterwards.
    const archive = await exportArchive(rootCtx, 'instance', undefined, 'instance-vaults');
    const manifest = await manifestOf(archive);
    expect(manifest.format_version).toBe(2);
    expect(manifest.entities.vaults).toBe(1);
    expect(manifest.entities.vault_nodes).toBe(6);
    expect(manifest.entities.vault_file_versions).toBe(2);
    const prefix = vaultFilesPrefix(world.t1, 'team');
    const md = await readEntry(archive, `${prefix}docs/notes.md`);
    expect(md.equals(Buffer.from(NOTES_MD, 'utf8'))).toBe(true);

    const before = await vaultFingerprint();
    const storageKey = `${world.t1}/${vault.att.slice(0, 2)}/${vault.att}-diagram.png`;
    const s = scoped(handle.db, world.t1);
    await s.deleteFrom('vault_file_versions').execute();
    await s.deleteFrom('vault_links').execute();
    await s.deleteFrom('vault_nodes').where('vault_id', '=', vault.v1).execute();
    await s.deleteFrom('vaults').where('id', '=', vault.v1).execute();
    await s.deleteFrom('permissions').where('object_type', '=', 'vault').execute();
    await worldStorage.delete(storageKey);
    // A page change proves the instance restore really ran.
    await s
      .updateTable('pages')
      .set({ title: 'verändert nach Instance-Restore' })
      .where('id', '=', world.p1)
      .execute();
    const job = await restoreScope(rootCtx, archive, 'instance', undefined, 'instance');
    const counts = JSON.parse(job.counts_json!) as Record<string, number>;
    expect(counts.vaults).toBe(1);
    expect(counts.vault_nodes).toBe(6);
    expect(counts.vault_file_versions).toBe(2);
    expect(await vaultFingerprint()).toBe(before);
    const row = await s
      .selectFrom('vault_nodes')
      .select(['content', 'version'])
      .where('id', '=', vault.notes)
      .executeTakeFirstOrThrow();
    expect(row.content).toBe(NOTES_MD); // byte for byte, CRLF included
    expect(row.version).toBe(2);
    // The attachment bytes come back into object storage, byte for byte.
    const restored = await readStorage(storageKey);
    expect(restored.equals(ATTACHMENT_A1_BYTES)).toBe(true);
    // The tenant switch rides the instance archive as well.
    expect(await switchOf(world.t1)).toBe(true);
    await rm(archive, { force: true });
  }, 90_000);
});

describe('archives of the previous format (card V11 task 3)', () => {
  it('a version 1 archive without vault data restores and never deletes vaults', async () => {
    // A v1-shaped archive exported before the vault existed would replace the
    // tenant's pages — the vault must survive untouched.
    const archive = await exportArchive(adminCtx, 'tenant', world.t1, 'tenant-v1-src');
    const legacy = join(exportDir, 'tenant-v1-legacy.zip');
    await downgradeToV1(archive, legacy);
    const manifest = await manifestOf(legacy);
    expect(manifest.format_version).toBe(1);
    expect(manifest.entities.vaults).toBeUndefined();

    const vaultBefore = await vaultFingerprint();
    const s = scoped(handle.db, world.t1);
    // Change a page so the restore visibly does something.
    await s
      .updateTable('pages')
      .set({ title: 'verändert nach v1-Restore' })
      .where('id', '=', world.p1)
      .execute();
    const job = await restoreScope(adminCtx, legacy, 'tenant', world.t1, 'Acme');
    const counts = JSON.parse(job.counts_json!) as Record<string, number>;
    expect(counts.pages ?? 0).toBeGreaterThan(0);
    expect(await vaultFingerprint()).toBe(vaultBefore);
    const page = await s
      .selectFrom('pages')
      .select('title')
      .where('id', '=', world.p1)
      .executeTakeFirstOrThrow();
    expect(page.title).not.toBe('verändert nach v1-Restore');
    expect(await vaultFingerprint()).toBe(vaultBefore);
    await rm(archive, { force: true });
    await rm(legacy, { force: true });
  });
});

describe('rights and the vaults switch (card V11 task 5 and 6)', () => {
  it('backup.access lists the vault for its admin and nobody else', async () => {
    const vaultAdminAccess = (await invoke('backup.access', vaultAdminCtx, {})) as {
      instance: boolean;
      tenant: boolean;
      nodes: unknown[];
      vaults: { id: string; name: string }[];
    };
    expect(vaultAdminAccess.instance).toBe(false);
    expect(vaultAdminAccess.tenant).toBe(false);
    expect(vaultAdminAccess.vaults).toEqual([{ id: vault.v1, name: 'Team Vault' }]);
    const strangerCtx = ctxFor(
      { id: world.u6, email: 'stranger@acme.example', tenantRole: 'user' },
      world.t1,
    );
    const strangerAccess = (await invoke('backup.access', strangerCtx, {})) as {
      vaults: unknown[];
    };
    expect(strangerAccess.vaults).toEqual([]);
  });

  it('a vault admin may not export the tenant scope', async () => {
    await expect(resolveBackupScope(vaultAdminCtx, 'tenant', world.t1)).rejects.toThrow(/tenant/i);
  });

  it('the vault scope export gate needs the admin role on that vault', async () => {
    // Card task 6 on the export side, through the real gate in
    // resolveBackupScope: the vault admin exports their own vault, a reader
    // and a stranger are refused, a foreign tenant's vault is invisible.
    const archive = await exportArchive(vaultAdminCtx, 'vault', vault.v1, 'vault-admin-gate');
    const manifest = await manifestOf(archive);
    expect(manifest.scope).toMatchObject({ type: 'vault', id: vault.v1 });
    expect(manifest.entities.vaults).toBe(1);
    await rm(archive, { force: true });

    const readerCtx = ctxFor(
      { id: world.u4, email: 'reader@acme.example', tenantRole: 'user' },
      world.t1,
    );
    const strangerCtx = ctxFor(
      { id: world.u6, email: 'stranger@acme.example', tenantRole: 'user' },
      world.t1,
    );
    await expect(resolveBackupScope(readerCtx, 'vault', vault.v1)).rejects.toThrow(/admin role/i);
    await expect(resolveBackupScope(strangerCtx, 'vault', vault.v1)).rejects.toThrow(/admin role/i);

    const foreign = randomUUID();
    await handle.db
      .insertInto('vaults')
      .values({
        id: foreign,
        tenant_id: world.t2,
        key: 'globex',
        name: 'Globex Vault',
        position: 1024,
        created_at: T0,
        updated_at: T0,
        created_by: world.u3,
        updated_by: null,
      })
      .execute();
    try {
      await expect(resolveBackupScope(adminCtx, 'vault', foreign)).rejects.toThrow(/not found/i);
    } finally {
      await handle.db.deleteFrom('vaults').where('id', '=', foreign).execute();
    }
  });

  it('export and restore work while the tenant has vaults switched off', async () => {
    await setSwitch(world.t1, false);
    expect(await switchOf(world.t1)).toBe(false);
    const archive = await exportArchive(adminCtx, 'vault', vault.v1, 'vault-off');
    const manifest = await manifestOf(archive);
    expect(manifest.entities.vaults).toBe(1);
    const before = await vaultFingerprint();
    const s = scoped(handle.db, world.t1);
    await s.deleteFrom('vault_nodes').where('vault_id', '=', vault.v1).execute();
    await s.deleteFrom('vaults').where('id', '=', vault.v1).execute();
    const job = await restoreScope(adminCtx, archive, 'vault', vault.v1, 'Team Vault');
    expect(job.status).toBe('succeeded');
    expect(await vaultFingerprint()).toBe(before);
    // Still off: a vault archive carries no switch.
    expect(await switchOf(world.t1)).toBe(false);
    await setSwitch(world.t1, true);
    await rm(archive, { force: true });
  }, 30_000);
});
