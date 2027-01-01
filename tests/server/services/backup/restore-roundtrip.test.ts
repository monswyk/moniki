/** i18n-ignore */
/**
 * BR2 round-trip tests (card point 6, docs/spec/11-backup-restore.md section
 * 7): for every scope type — export, mutate/delete, restore, and the scope is
 * identical to the original again, including versions, comments, attachments
 * and grants. Also pins the users/groups semantics (spec section 5): node
 * scopes keep existing users untouched (match by e-mail/name) and recreate
 * missing referenced users with their original ids; instance/tenant scopes
 * replace the scope's principals wholesale. Driven through the service layer
 * the product exposes (`backup.validate_restore` -> `backup.restore`
 * background job -> `backup.restore_status`).
 */
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import { engineChecker } from '../../../../src/server/permissions/engine.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import { writeBackupArchiveFile } from '../../../../src/server/backup/archive.js';
import {
  openZipArchive,
  scanZipEntry,
  entryStream,
} from '../../../../src/server/backup/zip-reader.js';
import { streamZip, type ZipFileInput } from '../../../../src/server/backup/zip-writer.js';
import { resolveBackupScope } from '../../../../src/server/backup/scope.js';
import {
  PRE_RESTORE_SUBDIR,
  resolveStagedUpload,
  stageRestoreUpload,
  validateRestoreArchive,
} from '../../../../src/server/backup/restore.js';
import { FsStorage } from '../../../../src/server/storage/fs.js';
import { createRegistry } from '../../../../src/server/services/registry.js';
import { createInvoker } from '../../../../src/server/services/invoke.js';
import { type ServiceContext } from '../../../../src/server/services/define.js';
import { backupRestoreServices } from '../../../../src/server/services/backup/restore.js';
import { testDb } from '../../../db/helpers.js';
import { makeContext, testUser } from '../helpers.js';
import {
  ATTACHMENT_A1_BYTES,
  ATTACHMENT_A2_BYTES,
  createBackupWorld,
  T0,
  type BackupWorld,
} from './fixtures.js';

type ScopeType = 'instance' | 'tenant' | 'space' | 'project' | 'book';

/** Content tables a scope restore must bring back identically. `links` and
 * `page_collab_state` are derived state (spec sections 7 and 13): link rows
 * pointing at replaced pages disappear with them (no link rebuild exists
 * yet), draft collab states are dropped on purpose — the collab drop is
 * asserted separately, neither is compared for equality. */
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
];
// Principal tables follow the spec section 5 match/replace rules; they only
// belong in the fingerprint when users are compared as a whole (tenant and
// instance scope).
const PRINCIPAL_TABLES = ['groups', 'tenant_members', 'group_members'] as const;

/** The backup JSON schemas pin ids to the UUID format (spec 11 section 4) —
 * every id a test creates must therefore be a real UUID. */
function newId(): string {
  return randomUUID();
}

let handle: DatabaseHandle;
let world: BackupWorld;
let worldStorage: FsStorage;
let exportDir: string;
let invoke: ReturnType<typeof createInvoker>;
let adminCtx: ServiceContext; // u1: tenant admin of t1 (org1 admin via grant)
let rootCtx: ServiceContext; // u5: instance admin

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
}

async function fingerprint(options: { includeUsers: boolean }): Promise<string> {
  const tables = options.includeUsers
    ? [...FINGERPRINT_TABLES, ...PRINCIPAL_TABLES, 'users']
    : FINGERPRINT_TABLES;
  const parts: string[] = [];
  for (const table of tables) {
    // Table names are static test constants, never user input (same idiom as
    // countRows in tests/db/helpers.ts).
    const rows = await sql<
      Record<string, unknown>
    >`select * from ${sql.table(table)} order by id`.execute(handle.db);
    parts.push(`${table}=${JSON.stringify(rows.rows)}`);
  }
  return parts.join('\n');
}

/** Exports through the real BR1 writer and returns the archive file path. */
async function exportArchive(
  ctx: ServiceContext,
  scopeType: ScopeType,
  scopeId: string | undefined,
): Promise<string> {
  const scope = await resolveBackupScope(ctx, scopeType, scopeId);
  const path = join(exportDir, `export-${scopeType}-${scopeId ?? 'root'}.zip`);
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
  pre_restore_backup: string | null;
}

async function waitJobFinished(jobId: string): Promise<JobRow> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const row = await handle.db
      .selectFrom('restore_jobs')
      .select(['status', 'stage', 'log', 'counts_json', 'pre_restore_backup'])
      .where('id', '=', jobId)
      .executeTakeFirstOrThrow();
    if (row.status === 'succeeded' || row.status === 'failed') {
      return row;
    }
    if (Date.now() > deadline) {
      throw new Error(`restore job ${jobId} did not finish: ${JSON.stringify(row)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The full product flow: staged upload -> restore job -> finished job row. */
async function restoreScope(
  ctx: ServiceContext,
  archivePath: string,
  scopeType: ScopeType,
  scopeId: string | undefined,
  confirm: string,
): Promise<{ jobId: string; job: JobRow }> {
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
  if (job.status !== 'succeeded') {
    throw new Error(`restore job failed: ${job.log ?? 'no log'}`);
  }
  return { jobId: started.job_id, job };
}

/** Failure-message friendly equality: points at the table whose rows move. */
function expectIdentical(before: string, after: string): void {
  if (before === after) {
    return;
  }
  const a = before.split('\n');
  const b = after.split('\n');
  const details: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) {
      const table = (a[i] ?? b[i] ?? '').split('=')[0];
      const x = a[i] ?? '';
      const y = b[i] ?? '';
      let at = 0;
      while (at < x.length && at < y.length && x[at] === y[at]) {
        at += 1;
      }
      const around = (s: string) => s.slice(Math.max(0, at - 160), at + 160);
      details.push(`${table} @${at}:\n  BEFORE ${around(x)}\n  AFTER  ${around(y)}`);
    }
  }
  throw new Error(`fingerprint mismatch\n${details.join('\n')}`);
}

async function readStorageBytes(key: string): Promise<Buffer> {
  const stream = await worldStorage.get(key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function attachmentKeyA1(): string {
  return `${world.t1}/${world.a1.slice(0, 2)}/${world.a1}-diagram.png`;
}

function attachmentKeyA2(): string {
  return `${world.t1}/${world.a2.slice(0, 2)}/${world.a2}-notes.pdf`;
}

beforeAll(async () => {
  handle = await testDb();
  world = await createBackupWorld(handle.db);
  worldStorage = new FsStorage(world.dataDir);
  exportDir = await mkdtemp(join(tmpdir(), 'moniki-restore-exports-'));
  const registry = createRegistry();
  for (const service of backupRestoreServices) {
    registry.register(service);
  }
  invoke = createInvoker(registry, { checker: engineChecker });
  adminCtx = ctxFor({ id: world.u1, email: 'admin@acme.example', tenantRole: 'admin' }, world.t1);
  rootCtx = ctxFor({ id: world.u5, email: 'root@example.com', isInstanceAdmin: true }, world.t1);
});

afterAll(async () => {
  await rm(exportDir, { recursive: true, force: true });
  await rm(world.dataDir, { recursive: true, force: true });
  await handle.destroy();
});

describe('restore round trip — book scope (full content)', () => {
  it('restores pages, versions, comments, attachments and grants identically', async () => {
    // A user without any tenant membership but authoring a comment inside
    // the book: the export references them; after their row is deleted the
    // restore must recreate them with the original id (spec section 5).
    const uRef = newId();
    const refComment = newId();
    await handle.db
      .insertInto('users')
      .values({
        id: uRef,
        email: 'ghost@acme.example',
        name: 'Ghost Author',
        password_hash: 'x',
        locale: 'de',
        is_instance_admin: false,
        created_at: T0,
        updated_at: T0,
      })
      .execute();
    await scoped(handle.db, world.t1)
      .insertInto('comments', {
        id: refComment,
        page_id: world.p1,
        author_id: uRef,
        body: 'Authored by a headless user',
        resolved: false,
        created_at: T0,
        updated_at: T0,
        created_by: uRef,
      })
      .execute();

    const refUserRow = await handle.db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', uRef)
      .executeTakeFirstOrThrow();
    // Card D5: this page carries a BPMN block — its stored source (the
    // server-normalised XML) must survive export and restore unchanged.
    const bpmnContent = {
      type: 'doc',
      content: [
        {
          type: 'bpmn',
          attrs: {
            blockId: '01987abc-0000-7000-8000-0000000000d5',
            xml:
              '<?xml version="1.0" encoding="UTF-8"?>' +
              '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" ' +
              'xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" id="d1" ' +
              'targetNamespace="http://bpmn.io/schema/bpmn">' +
              '<bpmn:process id="P"><bpmn:task id="T_1" name="Schritt" /></bpmn:process>' +
              '</bpmn:definitions>',
          },
        },
      ],
    };
    await scoped(handle.db, world.t1)
      .updateTable('pages')
      .set({ content_json: JSON.stringify(bpmnContent) })
      .where('id', '=', world.p1)
      .execute();

    const baseline = await fingerprint({ includeUsers: false });
    const archive = await exportArchive(adminCtx, 'book', world.b1);
    const v1 = await handle.db
      .selectFrom('page_versions')
      .select('id')
      .where('page_id', '=', world.p1)
      .where('version', '=', 1)
      .executeTakeFirstOrThrow();

    // Mutate the live world in every way the restore must undo.
    await scoped(handle.db, world.t1)
      .updateTable('pages')
      .set({ title: 'Install v3', version: 3, updated_at: T0 + 5_000 })
      .where('id', '=', world.p1)
      .execute();
    const strayPage = newId();
    await scoped(handle.db, world.t1)
      .insertInto('pages', {
        id: strayPage,
        book_id: world.b1,
        title: 'Stray',
        slug: 'stray',
        content_json: '{}',
        version: 1,
        status: 'published',
        position: 99,
        created_at: T0 + 6_000,
        updated_at: T0 + 6_000,
        created_by: world.u1,
      })
      .execute();
    await scoped(handle.db, world.t1)
      .insertInto('comments', {
        id: newId(),
        page_id: world.p1,
        author_id: world.u1,
        body: 'Stray comment',
        resolved: false,
        created_at: T0 + 6_000,
        updated_at: T0 + 6_000,
        created_by: world.u1,
      })
      .execute();
    // Existing user mutated — a node-scope restore must NOT roll this back.
    await handle.db
      .updateTable('users')
      .set({ password_hash: 'mutated-hash', name: 'Mutated Name' })
      .where('id', '=', world.u2)
      .execute();
    // Attachment row and its bytes deleted; a version deleted; a grant
    // changed; the referenced author user deleted outright.
    await scoped(handle.db, world.t1)
      .deleteFrom('attachments')
      .where('id', '=', world.a1)
      .execute();
    await worldStorage.delete(attachmentKeyA1());
    await scoped(handle.db, world.t1).deleteFrom('page_versions').where('id', '=', v1.id).execute();
    await scoped(handle.db, world.t1)
      .updateTable('permissions')
      .set({ role: 'editor' })
      .where('principal_type', '=', 'user')
      .where('principal_id', '=', world.u2)
      .where('object_type', '=', 'book')
      .where('object_id', '=', world.b1)
      .execute();
    await handle.db.deleteFrom('users').where('id', '=', uRef).execute();

    const { job } = await restoreScope(adminCtx, archive, 'book', world.b1, 'Release Handbook');
    expect(job.status).toBe('succeeded');
    const counts = JSON.parse(job.counts_json ?? '{}') as Record<string, number>;
    expect(counts.pages).toBe(3);
    expect(counts.page_versions).toBe(2);
    expect(counts.comments).toBe(3);
    // Only a1 hangs off a page of b1; a2 sits on p2 in another project.
    expect(counts.attachments).toBe(1);

    // Identical to the original (users intentionally excluded here — they
    // follow the match-by-e-mail/name rules asserted next).
    expectIdentical(baseline, await fingerprint({ includeUsers: false }));

    // The BPMN page content survived byte-identically (card D5).
    const p1Row = await handle.db
      .selectFrom('pages')
      .select('content_json')
      .where('id', '=', world.p1)
      .executeTakeFirstOrThrow();
    expect(p1Row.content_json).toBe(JSON.stringify(bpmnContent));

    // Existing users below the tenant scope are untouched.
    const u2 = await handle.db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', world.u2)
      .executeTakeFirstOrThrow();
    expect(u2.password_hash).toBe('mutated-hash');
    expect(u2.name).toBe('Mutated Name');

    // Missing referenced user recreated with the original id, plus the
    // membership insert (spec section 5).
    const refRestored = await handle.db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', uRef)
      .executeTakeFirstOrThrow();
    expect(refRestored).toEqual(refUserRow);
    const membership = await handle.db
      .selectFrom('tenant_members')
      .select('role')
      .where('tenant_id', '=', world.t1)
      .where('user_id', '=', uRef)
      .executeTakeFirst();
    expect(membership?.role).toBe('user');

    // Attachment bytes came back at the original storage key; the untouched
    // attachment of another book is unchanged.
    expect((await readStorageBytes(attachmentKeyA1())).equals(ATTACHMENT_A1_BYTES)).toBe(true);
    expect((await readStorageBytes(attachmentKeyA2())).equals(ATTACHMENT_A2_BYTES)).toBe(true);

    // Staged upload and storage temp keys are gone (no leftovers).
    expect(await readdir(join(world.dataDir, 'backups', 'incoming'))).toEqual([]);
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

    // Pre-restore backup of the target exists (card point 3).
    expect(job.pre_restore_backup).toMatch(/^moniki-backup-book-release-handbook-/);
    const preDir = await readdir(join(world.dataDir, PRE_RESTORE_SUBDIR));
    expect(preDir).toContain(job.pre_restore_backup!);
    const preStat = await stat(join(world.dataDir, PRE_RESTORE_SUBDIR, job.pre_restore_backup!));
    expect(preStat.size).toBeGreaterThan(0);

    // Draft collab states of restored pages were dropped so editors reload.
    const collab = await handle.db
      .selectFrom('page_collab_state')
      .select('page_id')
      .where('page_id', '=', world.p1)
      .execute();
    expect(collab).toEqual([]);

    // Post-restore the status service reports the finished job (BR3 polls it).
    const latest = await handle.db
      .selectFrom('restore_jobs')
      .select('id')
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow();
    const status = (await invoke('backup.restore_status', adminCtx, {
      jobId: latest.id,
    })) as {
      status: string;
      stage: string;
      counts: Record<string, number>;
      pre_restore_path: string | null;
    };
    expect(status.status).toBe('succeeded');
    expect(status.counts.pages).toBe(3);
    // Round-1 review fund 2: the status names the real location — the path
    // is derived from the runtime data directory, not a fixed /data.
    expect(status.pre_restore_path).toBe(
      join(world.dataDir, PRE_RESTORE_SUBDIR, job.pre_restore_backup!),
    );
  });
});

describe('restore round trip — project, space, tenant, instance', () => {
  it('replaces a project subtree including books deleted after the export', async () => {
    const baseline = await fingerprint({ includeUsers: false });
    const archive = await exportArchive(adminCtx, 'project', world.proj1);
    // Delete a whole book of the project and rename a page inside it.
    await scoped(handle.db, world.t1).deleteFrom('books').where('id', '=', world.b4).execute();
    const strayBook = newId();
    await scoped(handle.db, world.t1)
      .insertInto('books', {
        id: strayBook,
        project_id: world.proj1,
        name: 'Stray Book',
        is_public: false,
        position: 0,
        created_at: T0 + 7_000,
        updated_at: T0 + 7_000,
        created_by: world.u1,
      })
      .execute();

    const { job } = await restoreScope(
      adminCtx,
      archive,
      'project',
      world.proj1,
      'Handbook Project',
    );
    expect(job.status).toBe('succeeded');
    expectIdentical(baseline, await fingerprint({ includeUsers: false }));
    const stray = await handle.db
      .selectFrom('books')
      .select('id')
      .where('id', '=', strayBook)
      .executeTakeFirst();
    expect(stray).toBeUndefined();
  });

  it('replaces an space subtree and leaves the other tenant untouched', async () => {
    const baseline = await fingerprint({ includeUsers: false });
    const archive = await exportArchive(adminCtx, 'space', world.org1);
    const strayProject = newId();
    await scoped(handle.db, world.t1)
      .insertInto('projects', {
        id: strayProject,
        space_id: world.org1,
        key: 'org-stray',
        name: 'Org Stray',
        position: 0,
        created_at: T0 + 8_000,
        updated_at: T0 + 8_000,
        created_by: world.u1,
      })
      .execute();
    await scoped(handle.db, world.t2)
      .updateTable('pages')
      .set({ title: 'Other tenant mutation' })
      .where('id', '=', world.pX)
      .execute();

    const { job } = await restoreScope(adminCtx, archive, 'space', world.org1, 'Acme Engineering');
    expect(job.status).toBe('succeeded');
    // The t2 mutation is NOT part of the export and must survive untouched.
    const t2Page = await scoped(handle.db, world.t2)
      .selectFrom('pages')
      .select('title')
      .where('id', '=', world.pX)
      .executeTakeFirstOrThrow();
    expect(t2Page.title).toBe('Other tenant mutation');
    const stray = await handle.db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', strayProject)
      .executeTakeFirst();
    expect(stray).toBeUndefined();
    // Reset the other tenant so later whole-database fingerprints compare.
    await scoped(handle.db, world.t2)
      .updateTable('pages')
      .set({ title: 'Globex Page' })
      .where('id', '=', world.pX)
      .execute();
    expectIdentical(baseline, await fingerprint({ includeUsers: false }));
  });

  it('replaces tenant principals wholesale and drops users added later', async () => {
    const baseline = await fingerprint({ includeUsers: true });
    const archive = await exportArchive(adminCtx, 'tenant', world.t1);
    const uLate = newId();
    await handle.db
      .insertInto('users')
      .values({
        id: uLate,
        email: 'late@acme.example',
        name: 'Late Member',
        password_hash: 'late-hash',
        locale: 'en',
        is_instance_admin: false,
        created_at: T0 + 9_000,
        updated_at: T0 + 9_000,
      })
      .execute();
    await scoped(handle.db, world.t1)
      .insertInto('tenant_members', {
        id: newId(),
        role: 'admin',
        created_at: T0 + 9_000,
        updated_at: T0 + 9_000,
        user_id: uLate,
      })
      .execute();
    await handle.db
      .updateTable('users')
      .set({ name: 'Renamed Admin', locale: 'fr' })
      .where('id', '=', world.u1)
      .execute();

    const { job } = await restoreScope(adminCtx, archive, 'tenant', world.t1, 'Acme');
    expect(job.status).toBe('succeeded');
    // Tenant scope replaces users/groups/memberships of the scope (spec
    // section 5): full equality, users included.
    expectIdentical(baseline, await fingerprint({ includeUsers: true }));
    const late = await handle.db
      .selectFrom('users')
      .select('id')
      .where('id', '=', uLate)
      .executeTakeFirst();
    expect(late).toBeUndefined();
  });

  it('restores the whole instance across both tenants', async () => {
    const baseline = await fingerprint({ includeUsers: true });
    const archive = await exportArchive(rootCtx, 'instance', undefined);
    await scoped(handle.db, world.t2)
      .updateTable('pages')
      .set({ title: 'Mutated Globex Page' })
      .where('id', '=', world.pX)
      .execute();
    await scoped(handle.db, world.t1)
      .deleteFrom('comments')
      .where('page_id', '=', world.p1)
      .execute();
    const uLateRoot = newId();
    await handle.db
      .insertInto('users')
      .values({
        id: uLateRoot,
        email: 'late@beta.example',
        name: 'Late Beta User',
        password_hash: 'late-hash',
        locale: 'en',
        is_instance_admin: false,
        created_at: T0 + 10_000,
        updated_at: T0 + 10_000,
      })
      .execute();
    await scoped(handle.db, world.t2)
      .insertInto('tenant_members', {
        id: newId(),
        role: 'user',
        created_at: T0 + 10_000,
        updated_at: T0 + 10_000,
        user_id: uLateRoot,
      })
      .execute();

    const { job } = await restoreScope(rootCtx, archive, 'instance', undefined, 'instance');
    expect(job.status).toBe('succeeded');
    expectIdentical(baseline, await fingerprint({ includeUsers: true }));
    const late = await handle.db
      .selectFrom('users')
      .select('id')
      .where('id', '=', uLateRoot)
      .executeTakeFirst();
    expect(late).toBeUndefined();
  });

  it('keeps at most five pre-restore backups after repeated restores', async () => {
    const dir = join(world.dataDir, PRE_RESTORE_SUBDIR);
    // Four restores above already wrote pre-restore backups; one more must
    // keep the total at the newest five (card point 3).
    const { job } = await restoreScope(
      adminCtx,
      await exportArchive(adminCtx, 'book', world.b1),
      'book',
      world.b1,
      'Release Handbook',
    );
    expect(job.status).toBe('succeeded');
    const after = (await readdir(dir)).filter((name) => name.endsWith('.zip'));
    expect(after.length).toBeLessThanOrEqual(5);
    expect(after).toContain(job.pre_restore_backup);
  });
});

describe('inspect path changes nothing', () => {
  it('validate_restore answers the summary without touching the database', async () => {
    const archive = await exportArchive(adminCtx, 'book', world.b1);
    const rowsBefore = await fingerprint({ includeUsers: true });
    const size = await stat(archive);
    const summary = (await invoke('backup.validate_restore', adminCtx, {
      file: {
        filename: 'backup.zip',
        mimeType: 'application/zip',
        path: archive,
        bytes: size.size,
      },
      scope_type: 'book',
      scope_id: world.b1,
    })) as {
      upload_id: string;
      summary: { scope: { type: string; name: string }; entities: Record<string, number> };
      replacement: unknown;
    };
    expect(summary.upload_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(summary.summary.scope).toMatchObject({ type: 'book', name: 'Release Handbook' });
    expect(summary.summary.entities.pages).toBe(3);
    expect(summary.replacement).toBeDefined();
    expect(await fingerprint({ includeUsers: true })).toBe(rowsBefore);
    // The validated archive is staged for the follow-up restore call.
    const staged = await resolveStagedUpload(world.dataDir, summary.upload_id);
    expect((await stat(staged.archivePath)).size).toBe(size.size);
    await rm(join(world.dataDir, 'backups', 'incoming', summary.upload_id), {
      recursive: true,
      force: true,
    });
  });
});

describe('restore of a pre-rename ("organization") archive', () => {
  /**
   * Converts a freshly written current-format archive back into the old
   * format from before card S1 (entity key and file "organizations",
   * projects.organization_id, permissions.object_type "organization") with
   * recomputed checksums — an independent mirror of
   * src/server/backup/legacy.ts, so the fixture really exercises the
   * accepted mapping instead of reproducing its bugs. Only the space level
   * was renamed, so a current "space" scope becomes the old "organization"
   * scope while "tenant"/"instance" scopes keep their type — exactly what
   * the pre-S1 writer emitted for every scope.
   */
  async function downgradeArchiveToLegacyFormat(archivePath: string): Promise<string> {
    const outPath = `${archivePath}.legacy.zip`;
    const source = await openZipArchive(archivePath);
    let manifestText = '';
    await scanZipEntry(source, 'manifest.json', {
      maxUncompressed: 4 * 1024 * 1024,
      onChunk: (chunk) => {
        manifestText += chunk.toString('utf8');
      },
    });
    const raw = JSON.parse(manifestText) as {
      scope: { type: string; path?: Array<{ type: string }> };
      entities: Record<string, number>;
      files: Array<{ path: string; bytes: number; sha256: string; records: number | null }>;
    };
    expect(['space', 'tenant', 'instance']).toContain(raw.scope.type);
    const legacyScopeType = raw.scope.type === 'space' ? 'organization' : raw.scope.type;

    async function readEntry(name: string): Promise<Buffer | null> {
      if (!source.entries.has(name)) {
        return null;
      }
      const chunks: Buffer[] = [];
      await scanZipEntry(source, name, {
        maxUncompressed: 2048 * 1024 * 1024,
        onChunk: (chunk) => {
          chunks.push(Buffer.from(chunk));
        },
      });
      return Buffer.concat(chunks);
    }

    const mapped = new Map<string, Buffer>();
    const organizations = await readEntry('data/spaces.ndjson');
    if (organizations !== null) {
      mapped.set('data/organizations.ndjson', Buffer.from(organizations));
    }
    for (const [name, key] of [
      ['data/projects.ndjson', 'space_id'],
      ['data/permissions.ndjson', 'object_type'],
    ] as const) {
      const bytes = await readEntry(name);
      if (bytes === null) {
        continue;
      }
      const lines = bytes
        .toString('utf8')
        .split('\n')
        .map((line) => {
          if (line.length === 0) {
            return line;
          }
          const row = JSON.parse(line) as Record<string, unknown>;
          if (key === 'space_id' && 'space_id' in row) {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(row)) {
              out[k === 'space_id' ? 'organization_id' : k] = v;
            }
            return JSON.stringify(out);
          }
          if (key === 'object_type' && row.object_type === 'space') {
            return JSON.stringify({ ...row, object_type: 'organization' });
          }
          return line;
        });
      mapped.set(name, Buffer.from(lines.join('\n'), 'utf8'));
    }

    const fixes = new Map<string, { bytes: number; sha256: string }>();
    for (const [name, bytes] of mapped) {
      fixes.set(name, {
        bytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    }
    const entities: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw.entities)) {
      entities[k === 'spaces' ? 'organizations' : k] = v;
    }
    const legacyManifest = {
      ...raw,
      scope: {
        ...raw.scope,
        type: legacyScopeType,
        ...(raw.scope.path
          ? {
              path: raw.scope.path.map((item) =>
                item.type === 'space' ? { ...item, type: 'organization' } : item,
              ),
            }
          : {}),
      },
      entities,
      files: raw.files.map((file) => {
        const path = file.path === 'data/spaces.ndjson' ? 'data/organizations.ndjson' : file.path;
        const fix = fixes.get(path);
        return { ...file, path, ...fix };
      }),
    };
    mapped.set(
      'manifest.json',
      Buffer.from(`${JSON.stringify(legacyManifest, null, 2)}\n`, 'utf8'),
    );

    const keepNames = [...source.entries.keys()].filter(
      (name) => name !== 'manifest.json' && name !== 'data/spaces.ndjson' && !mapped.has(name),
    );
    async function* bufferSource(bytes: Buffer): AsyncGenerator<Buffer> {
      yield bytes;
    }
    async function* inputs(): AsyncGenerator<ZipFileInput> {
      for (const [name, bytes] of mapped) {
        yield { name, source: bufferSource(bytes) };
      }
      for (const name of keepNames) {
        const { stream } = await entryStream(source, name, { maxUncompressed: 2048 * 1024 * 1024 });
        yield { name, source: stream as unknown as AsyncIterable<Buffer> };
      }
    }
    const chunks: Buffer[] = [];
    for await (const chunk of streamZip(inputs(), T0)) {
      chunks.push(Buffer.from(chunk));
    }
    await writeFile(outPath, Buffer.concat(chunks));
    return outPath;
  }

  it('accepts an old-format archive in validation and reports the space scope', async () => {
    const archive = await exportArchive(adminCtx, 'space', world.org1);
    const legacy = await downgradeArchiveToLegacyFormat(archive);
    const manifest = await validateRestoreArchive(legacy, 2048 * 1024 * 1024);
    expect(manifest.scope.type).toBe('space');
    expect(manifest.entities.spaces).toBeGreaterThan(0);
    expect(manifest.files.some((file) => file.path === 'data/spaces.ndjson')).toBe(true);
    expect(manifest.files.some((file) => file.path === 'data/organizations.ndjson')).toBe(false);
    await rm(legacy, { force: true });
  });

  it('restores an old-format space archive identically through the product flow', async () => {
    const baseline = await fingerprint({ includeUsers: false });
    const archive = await exportArchive(adminCtx, 'space', world.org1);
    const legacy = await downgradeArchiveToLegacyFormat(archive);
    const strayProject = newId();
    await scoped(handle.db, world.t1)
      .insertInto('projects', {
        id: strayProject,
        space_id: world.org1,
        key: 'legacy-stray',
        name: 'Legacy Stray',
        position: 0,
        created_at: T0 + 40_000,
        updated_at: T0 + 40_000,
        created_by: world.u1,
      })
      .execute();

    const { job } = await restoreScope(adminCtx, legacy, 'space', world.org1, 'Acme Engineering');
    expect(job.status).toBe('succeeded');
    const stray = await handle.db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', strayProject)
      .executeTakeFirst();
    expect(stray).toBeUndefined();
    expectIdentical(baseline, await fingerprint({ includeUsers: false }));
    await rm(legacy, { force: true });
  });

  it('normalizes an old-format tenant archive and keeps the tenant scope', async () => {
    const archive = await exportArchive(adminCtx, 'tenant', world.t1);
    const legacy = await downgradeArchiveToLegacyFormat(archive);
    // The fixture really emitted the old keys WITH the tenant scope type —
    // exactly the shape that used to run unnormalized into validation.
    const source = await openZipArchive(legacy);
    let manifestText = '';
    await scanZipEntry(source, 'manifest.json', {
      maxUncompressed: 4 * 1024 * 1024,
      onChunk: (chunk) => {
        manifestText += chunk.toString('utf8');
      },
    });
    const raw = JSON.parse(manifestText) as {
      scope: { type: string };
      entities: Record<string, number>;
    };
    expect(raw.scope.type).toBe('tenant');
    expect('organizations' in raw.entities).toBe(true);
    expect('spaces' in raw.entities).toBe(false);

    const manifest = await validateRestoreArchive(legacy, 2048 * 1024 * 1024);
    expect(manifest.scope.type).toBe('tenant'); // not rewritten to 'space'
    expect(manifest.entities.spaces).toBeGreaterThan(0);
    expect(manifest.files.some((file) => file.path === 'data/spaces.ndjson')).toBe(true);
    expect(manifest.files.some((file) => file.path === 'data/organizations.ndjson')).toBe(false);
    await rm(legacy, { force: true });
  });

  it('restores an old-format tenant archive identically through the product flow', async () => {
    const baseline = await fingerprint({ includeUsers: true });
    const archive = await exportArchive(adminCtx, 'tenant', world.t1);
    const legacy = await downgradeArchiveToLegacyFormat(archive);
    const strayProject = newId();
    await scoped(handle.db, world.t1)
      .insertInto('projects', {
        id: strayProject,
        space_id: world.org1,
        key: 'legacy-stray-tenant',
        name: 'Legacy Stray Tenant',
        position: 0,
        created_at: T0 + 41_000,
        updated_at: T0 + 41_000,
        created_by: world.u1,
      })
      .execute();

    const { job } = await restoreScope(adminCtx, legacy, 'tenant', world.t1, 'Acme');
    expect(job.status).toBe('succeeded');
    const stray = await handle.db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', strayProject)
      .executeTakeFirst();
    expect(stray).toBeUndefined();
    expectIdentical(baseline, await fingerprint({ includeUsers: true }));
    await rm(legacy, { force: true });
  });
});
