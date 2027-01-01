/** i18n-ignore */
/**
 * Stale restore jobs (card t_5177f35c — the same class closed for import
 * jobs in card t_5c00f818): a process that dies during a restore used to
 * leave its `restore_jobs` row `running` forever, and the partial unique
 * index `restore_jobs_single_active` then kept EVERY later restore out with
 * `restore_busy` until someone edited the database by hand. Pins that
 * `sweepStaleRestoreJobs` closes dead rows (tenant-scoped and instance-wide)
 * with a terminal abort instead of deleting them and leaves fresh heartbeats
 * alone; that the busy path of `backup.restore` sweeps first so the retry
 * after a dead process goes straight through; and that a live heartbeat
 * keeps the gate shut.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import { engineChecker } from '../../../../src/server/permissions/engine.js';
import { writeBackupArchiveFile } from '../../../../src/server/backup/archive.js';
import { resolveBackupScope } from '../../../../src/server/backup/scope.js';
import { dropStagedUpload, stageRestoreUpload } from '../../../../src/server/backup/restore.js';
import { FsStorage } from '../../../../src/server/storage/fs.js';
import { createRegistry } from '../../../../src/server/services/registry.js';
import { createInvoker } from '../../../../src/server/services/invoke.js';
import { type ServiceContext } from '../../../../src/server/services/define.js';
import {
  RESTORE_JOB_STALE_MS,
  backupRestoreServices,
  sweepStaleRestoreJobs,
} from '../../../../src/server/services/backup/restore.js';
import { testDb } from '../../../db/helpers.js';
import { makeContext, testUser } from '../helpers.js';
import { createBackupWorld, T0, type BackupWorld } from './fixtures.js';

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
  exportDir = await mkdtemp(join(tmpdir(), 'restore-stale-'));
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
      sourceUrl: 'https://github.com/monswyk/moniki',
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
  await rm(world.dataDir, { recursive: true, force: true });
  await handle.destroy();
});

/** Seeds one `restore_jobs` row exactly as the product would leave it mid
 * flight (only the heartbeat is set artificially). Heartbeat timestamps are
 * wall-clock — `setJob` runs outside the request and writes `Date.now()`. */
async function insertJob(row: {
  id: string;
  tenantId: string | null;
  targetType: string;
  targetId: string | null;
  status: string;
  stage: string;
  createdMs: number;
  updatedMs: number;
}): Promise<void> {
  await handle.db
    .insertInto('restore_jobs')
    .values({
      id: row.id,
      tenant_id: row.tenantId,
      target_type: row.targetType,
      target_id: row.targetId,
      status: row.status,
      stage: row.stage,
      log: null,
      counts_json: null,
      pre_restore_backup: null,
      created_by: world.u1,
      created_at: row.createdMs,
      updated_at: row.updatedMs,
    })
    .execute();
}

async function selectJob(id: string): Promise<
  | {
      status: string;
      stage: string;
      log: string | null;
      updated_at: number;
    }
  | undefined
> {
  return handle.db
    .selectFrom('restore_jobs')
    .select(['status', 'stage', 'log', 'updated_at'])
    .where('id', '=', id)
    .executeTakeFirst();
}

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

async function waitJobFinished(jobId: string, timeoutMs = 30_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await selectJob(jobId);
    if (job && (job.status === 'succeeded' || job.status === 'failed')) {
      return job.status;
    }
    if (Date.now() > deadline) {
      throw new Error(`job ${jobId} did not finish within ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('stale restore jobs (card t_5177f35c)', () => {
  it('closes only the dead row: sweep, tenant filter, and the polling client', async () => {
    const now = Date.now();
    const staleAt = now - RESTORE_JOB_STALE_MS - 60_000;
    // The dead case: a 'running' job whose process died (tenant t1) — the
    // stage and the missing counts are exactly what a crash between stages
    // leaves behind.
    await insertJob({
      id: 'dead-running-job',
      tenantId: world.t1,
      targetType: 'book',
      targetId: world.b1,
      status: 'running',
      stage: 'replacing',
      createdMs: staleAt - 3_600_000,
      updatedMs: staleAt,
    });
    // The live control: a fresh heartbeat — a 'queued' row, the other
    // non-terminal status of the partial index. Must never be touched.
    await insertJob({
      id: 'live-queued-job',
      tenantId: world.t1,
      targetType: 'book',
      targetId: world.b1,
      status: 'queued',
      stage: 'starting',
      createdMs: now,
      updatedMs: now,
    });
    // The tenant filter keeps a sweep inside its tenant (rule g): t2 owns no
    // job here, so nothing is closed and the dead t1 row stays for the next
    // call.
    expect(await sweepStaleRestoreJobs(handle.db, Date.now(), world.t2)).toBe(0);
    // Tenant-scoped sweep closes the dead row of t1.
    expect(await sweepStaleRestoreJobs(handle.db, Date.now(), world.t1)).toBe(1);
    const closed = await selectJob('dead-running-job');
    expect(closed?.status).toBe('failed');
    expect(closed?.stage).toBe('aborted');
    expect(closed?.log).toContain('no restore heartbeat');
    // The row is CLOSED, not deleted, and its heartbeat went terminal so a
    // repeat sweep has nothing left to do.
    expect(await selectJob('live-queued-job')).toMatchObject({ status: 'queued' });
    expect(await sweepStaleRestoreJobs(handle.db, Date.now())).toBe(0);
    // A polling client finally gets the terminal answer (the import sweep's
    // symptom class: before the sweep it polled an awake row forever).
    const status = (await invoke('backup.restore_status', adminCtx, {
      jobId: 'dead-running-job',
    })) as { status: string; error: string | null };
    expect(status.status).toBe('failed');
    expect(status.error).toContain('no restore heartbeat');
    await handle.db.deleteFrom('restore_jobs').execute();
  });

  it('the busy path sweeps first, so the retry after a dead process goes through', async () => {
    const staleAt = Date.now() - RESTORE_JOB_STALE_MS - 60_000;
    // Dead instance-scope row: `tenant_id` NULL, like every instance restore.
    // Only an instance-wide sweep reaches it — the busy gate it blocks is
    // instance-wide as well (spec 11 section 7).
    await insertJob({
      id: 'dead-instance-job',
      tenantId: null,
      targetType: 'instance',
      targetId: null,
      status: 'running',
      stage: 'backing_up',
      createdMs: staleAt - 3_600_000,
      updatedMs: staleAt,
    });
    const source = await exportBook();
    const upload = await stageRestoreUpload(world.dataDir, source);
    const started = (await invoke('backup.restore', adminCtx, {
      upload_id: upload.uploadId,
      scope_type: 'book',
      scope_id: world.b1,
      confirm: 'Release Handbook',
    })) as { job_id: string };
    // The opportunistic sweep ran before the new job inserted: the dead row
    // is terminal, and the retry was not answered `restore_busy`.
    const dead = await selectJob('dead-instance-job');
    expect(dead?.status).toBe('failed');
    expect(dead?.stage).toBe('aborted');
    expect(dead?.log).toContain('no restore heartbeat');
    expect(await waitJobFinished(started.job_id)).toBe('succeeded');
  });

  it('a live heartbeat keeps the gate shut', async () => {
    const now = Date.now();
    // 'running' with a fresh heartbeat: a restore whose process is alive
    // (this doubles as the sweep's negative control one level up).
    await insertJob({
      id: 'live-running-job',
      tenantId: world.t1,
      targetType: 'book',
      targetId: world.b1,
      status: 'running',
      stage: 'replacing',
      createdMs: now - 60_000,
      updatedMs: now,
    });
    expect(await sweepStaleRestoreJobs(handle.db, Date.now())).toBe(0);
    const source = await exportBook();
    const upload = await stageRestoreUpload(world.dataDir, source);
    let busyCode: string | undefined;
    let busyMessage: string | undefined;
    try {
      await invoke('backup.restore', adminCtx, {
        upload_id: upload.uploadId,
        scope_type: 'book',
        scope_id: world.b1,
        confirm: 'Release Handbook',
      });
      throw new Error('expected the restore to be rejected as busy');
    } catch (error) {
      const failure = error as { code?: string; message?: string };
      if (failure.code === undefined) {
        throw error;
      }
      busyCode = failure.code;
      busyMessage = failure.message;
    }
    expect(busyCode).toBe('restore_busy');
    expect(busyMessage).toMatch(/already running/i);
    // The live row survived both the sweep and the busy path untouched.
    expect(await selectJob('live-running-job')).toMatchObject({ status: 'running' });
    // The busy path rejects before consuming the upload (existing behaviour)
    // — remove it so the case leaves no staged bytes behind.
    await dropStagedUpload(world.dataDir, upload.uploadId);
    await handle.db.deleteFrom('restore_jobs').execute();
  });
});
