/**
 * Restore services (card BR2, docs/spec/11-backup-restore.md sections 6, 7,
 * 8 and 10). The card names them `inspect_backup` and `restore_backup`; the
 * service names follow spec 10's table (`backup.validate_restore`,
 * `backup.restore`, `backup.restore_status`) exactly the way BR1 mapped
 * `create_backup` onto `backup.create`.
 *
 * - `backup.validate_restore` receives the archive as a multipart upload
 *   streamed to the staging directory under MONIKI_RESTORE_MAX_MB, runs the
 *   full read-only validation and answers with `upload_id` plus the manifest
 *   summary and replacement preview — it changes nothing.
 * - `backup.restore` consumes the staged upload, enforces the confirmation
 *   phrase, guards the single-restore-per-instance rule through the
 *   `restore_jobs` table and starts the background job; it answers with the
 *   `job_id` the UI polls.
 * - `backup.restore_status` reports a job's status, stage, counts, the name
 *   of the automatic pre-restore backup and the failure log.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import type { Kysely } from 'kysely';

import type { CleanupLogger } from '../../auth/sessions.js';
import { writeBackupArchiveFile } from '../../backup/archive.js';
import { backupFileName, SCOPE_TYPES, type BackupManifest } from '../../backup/format.js';
import {
  PRE_RESTORE_SUBDIR,
  discardLivePageDocuments,
  deleteCollabStates,
  dropStagedUpload,
  executeRestore,
  finalizeStagedAttachments,
  manifestTargetParent,
  manifestTargetScope,
  manifestTargetTenant,
  planRestore,
  requireTargetMatchesManifest,
  resolveStagedUpload,
  rotatePreRestore,
  stageArchiveAttachments,
  stageRestoreUpload,
  sweepRestoreStaging,
  unstageArchiveAttachments,
  retireStorageObjects,
  validateRestoreArchive,
  type StagedRestoreUpload,
} from '../../backup/restore.js';
import { resolveBackupScope, type ResolvedBackupScope } from '../../backup/scope.js';
import { reresolveVaultLinks } from '../vaults/links.js';
import { publishVaultLive } from '../vaults/live.js';
import type { Database } from '../../db/schema.js';
import { scoped } from '../../db/repositories/scoped.js';
import { effectiveRole } from '../../permissions/engine.js';
import { defineService, type AnyServiceDefinition, type ServiceContext } from '../define.js';
import {
  ForbiddenError,
  NotFoundError,
  RestoreBusyError,
  RestoreParentMissingError,
  ServiceError,
  ValidationError,
} from '../errors.js';

const idSchema = z.string().min(1).max(64);
const scopeRef = {
  scope_type: z.enum(SCOPE_TYPES),
  scope_id: idSchema.optional(),
};

/** Manifest summary for the preview card (spec 11 section 11 point 3). */
const summarySchema = z.object({
  format_version: z.number().int().min(1),
  moniki_version: z.string(),
  created_at: z.string(),
  scope: z.object({
    type: z.enum(SCOPE_TYPES),
    id: idSchema.nullable(),
    name: z.string(),
    path: z.array(
      z.object({
        type: z.enum(['tenant', 'space', 'project', 'book']),
        id: z.string(),
        name: z.string(),
      }),
    ),
  }),
  entities: z.record(z.string(), z.number().int().min(0)),
  attachment_files: z.number().int().min(0),
  attachment_bytes: z.number().int().min(0),
});

const validateInput = z.object({
  file: z.custom<{ filename: string; mimeType: string; path: string; bytes: number }>(),
  ...scopeRef,
});

const validateOutput = z.object({
  upload_id: idSchema,
  filename: z.string(),
  summary: summarySchema,
  /** What the restore will remove (spec 11 section 11 point 3). */
  replacement: z.object({
    /** Null for the instance scope: everything, everywhere. */
    target_name: z.string().nullable(),
    target_path: z.array(z.string()),
    /** True when the recorded parent of the target no longer exists; the
     * restore would abort with `restore_parent_missing`. */
    parent_missing: z.boolean(),
  }),
});

/**
 * Restore permissions equal export permissions (spec 11 section 6: "Export
 * and restore use the same checks"). The one legitimate difference: a node
 * scope whose node was deleted cannot be checked against the node any more —
 * then the admin of the tenant the manifest path names takes over, because
 * restoring is exactly the act that brings the node back.
 *
 * The resolved scope is never discarded (BR2 review round 2, fund 4): below
 * instance scope the manifest's claimed tenant and `[type, id]` path are
 * attacker-controlled bytes until this gate has spoken, and every downstream
 * writer (executor, pre-restore backup, `restore_jobs.tenant_id`) binds to
 * `manifestTargetScope`. So the claim is pinned against the database here,
 * before any staging or job. Only ids are compared — a node may legitimately
 * be renamed after the export, and the confirmation phrase stays
 * manifest-based (documented UX no-op).
 */
async function requireRestorePermission(
  ctx: ServiceContext,
  manifest: BackupManifest,
): Promise<void> {
  const type = manifest.scope.type;
  let resolved: ResolvedBackupScope;
  try {
    resolved = await resolveBackupScope(ctx, type, manifest.scope.id ?? undefined);
  } catch (error) {
    const nodeGone = error instanceof NotFoundError && type !== 'instance' && type !== 'tenant';
    if (!nodeGone) {
      throw error;
    }
    const tenantId = manifestTargetTenant(manifest);
    const user = ctx.user;
    const allowed =
      user !== null &&
      (user.isInstanceAdmin || (ctx.tenantId === tenantId && user.tenantRole === 'admin'));
    if (!allowed) {
      throw error;
    }
    return;
  }
  if (type === 'instance') {
    return;
  }
  const problems: string[] = [];
  if (resolved.tenantId !== manifestTargetTenant(manifest)) {
    problems.push(
      'the archive claims a different tenant than the one the selected target lives in',
    );
  }
  const claimed = manifest.scope.path;
  if (claimed.length !== resolved.path.length) {
    problems.push('the archive path does not match the current location of the selected target');
  } else {
    for (let i = 0; i < claimed.length; i += 1) {
      if (claimed[i]!.type !== resolved.path[i]!.type || claimed[i]!.id !== resolved.path[i]!.id) {
        problems.push(
          'the archive path does not match the current location of the selected target',
        );
        break;
      }
    }
  }
  if (problems.length > 0) {
    throw new ValidationError(
      [...new Set(problems)].map((message) => ({ path: 'scope_type', message })),
    );
  }
}

function requireUser(ctx: ServiceContext): { id: string; email: string } {
  if (ctx.user === null) {
    throw new ValidationError([{ path: 'scope_type', message: 'authentication required' }]);
  }
  return { id: ctx.user.id, email: ctx.user.email };
}

/** The parent recorded in `scope.path` must exist, or the recreated node
 * would hang off nothing (spec 11 section 7 point 5, i18n error). */
async function parentIsMissing(
  db: ServiceContext['db'],
  manifest: BackupManifest,
): Promise<boolean> {
  const parent = manifestTargetParent(manifest);
  const tenantId = manifestTargetTenant(manifest);
  if (tenantId !== null) {
    const tenant = await db
      .selectFrom('tenants')
      .select('id')
      .where('id', '=', tenantId)
      .executeTakeFirst();
    if (tenant === undefined) {
      return true;
    }
  }
  if (parent === null || tenantId === null) {
    return false;
  }
  const s = scoped(db, tenantId);
  if (parent.type === 'space') {
    const row = await s
      .selectFrom('spaces')
      .select('id')
      .where('id', '=', parent.id)
      .executeTakeFirst();
    return row === undefined;
  }
  if (parent.type === 'project') {
    const row = await s
      .selectFrom('projects')
      .select('id')
      .where('id', '=', parent.id)
      .executeTakeFirst();
    return row === undefined;
  }
  const row = await s
    .selectFrom('books')
    .select('id')
    .where('id', '=', parent.id)
    .executeTakeFirst();
  return row === undefined;
}

function summaryOf(manifest: BackupManifest) {
  const attachments = manifest.files.filter((f) => f.path.startsWith('attachments/'));
  return {
    format_version: manifest.format_version,
    moniki_version: manifest.moniki_version,
    created_at: manifest.created_at,
    scope: {
      type: manifest.scope.type,
      id: manifest.scope.id,
      name: manifest.scope.name,
      path: manifest.scope.path,
    },
    entities: manifest.entities,
    attachment_files: attachments.length,
    attachment_bytes: attachments.reduce((sum, f) => sum + f.bytes, 0),
  };
}

/**
 * Upload + validate + preview (card BR2 `inspect_backup`, spec 10
 * `backup.validate_restore`). Strictly read-only: the archive is staged on
 * disk, nothing in the database or storage changes.
 */
export const backupValidateRestoreService = defineService({
  name: 'backup.validate_restore',
  description:
    'Validate an uploaded backup archive and return its manifest summary and the replacement preview for the chosen target. Changes nothing. Over MCP the archive arrives either as { file: { filename, mimeType, dataBase64 } } or as { file: { backupFile } } naming a file under DATA_DIR/backups (e.g. the archive of create_backup); the size cap MONIKI_RESTORE_MAX_MB applies before decoding.',
  input: validateInput,
  output: validateOutput,
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/backup/validate', multipart: true, multipartToTemp: true },
  // Only reads (card F4): staging a temp upload changes no data — the code
  // above documents it as strictly read-only — so a read token may call it.
  readOnly: true,
  mcp: { tool: 'validate_restore' },
  handler: async (ctx, input) => {
    requireUser(ctx);
    // Opportunistic housekeeping (spec 11 section 7 point 1): uploads that
    // nobody resumed are cleaned after 24 h.
    await sweepRestoreStaging(ctx.runtime.dataDir, ctx.now().getTime());
    const tempPath = input.file.path;
    let manifest: BackupManifest;
    try {
      manifest = await validateRestoreArchive(tempPath, ctx.runtime.restoreMaxBytes);
      requireTargetMatchesManifest(manifest, input.scope_type, input.scope_id);
      await requireRestorePermission(ctx, manifest);
    } catch (error) {
      // The route handed us the temp file; failed validations must not leak it.
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
    const staged = await stageRestoreUpload(ctx.runtime.dataDir, tempPath);
    const parentMissing = await parentIsMissing(ctx.db, manifest);
    return {
      upload_id: staged.uploadId,
      filename: backupFileName(manifest.scope.type, manifest.scope.name, ctx.now()),
      summary: summaryOf(manifest),
      replacement: {
        target_name: manifest.scope.type === 'instance' ? null : manifest.scope.name,
        target_path: manifest.scope.path.map((item) => item.name),
        parent_missing: parentMissing,
      },
    };
  },
});

const restoreInput = z.object({
  upload_id: idSchema,
  ...scopeRef,
  /** Spec 11 section 11 point 4: the typed confirmation. The UI gates the
   * button; the service verifies the value against the archive itself. */
  confirm: z.string().min(1).max(200),
});

const restoreOutput = z.object({ job_id: idSchema });

/** The name the confirmation phrase must equal (the node's own name; the
 * instance scope asks for the literal `instance`, matching the UI). */
function expectedConfirmation(manifest: BackupManifest): string {
  return manifest.scope.type === 'instance' ? 'instance' : manifest.scope.name;
}

async function setJob(
  db: ServiceContext['db'],
  jobId: string,
  patch: {
    status?: 'queued' | 'running' | 'succeeded' | 'failed';
    stage?: string;
    log?: string;
    counts_json?: string;
    pre_restore_backup?: string;
  },
): Promise<void> {
  await db
    .updateTable('restore_jobs')
    .set({ ...patch, updated_at: ctxNowMs() })
    .where('id', '=', jobId)
    .execute();
}

// The job runner executes outside any request, so timestamps there are plain
// wall-clock time; the helper keeps the column write in one place.
function ctxNowMs(): number {
  return Date.now();
}

// ---------------------------------------------------------------------------
// Stale jobs (card t_5177f35c — the same class closed for import jobs in
// card t_5c00f818 by `sweepStaleImportJobs`)
// ---------------------------------------------------------------------------

/**
 * A live restore refreshes `updated_at` through `setJob` — but only at stage
 * boundaries, unlike the import job whose per-entry `setJob` ticks with every
 * file. The longest quiet stretch a live restore can therefore produce is one
 * whole stage: `backing_up` streams a full pre-restore export of the target
 * and `replacing` stages every attachment of the archive and runs the
 * replacement transaction, both bounded only by MONIKI_RESTORE_MAX_MB (2 GB
 * by default). The threshold must stay a comfortable multiple of the
 * worst-case stage: the card left its direction open, and coarser heartbeats
 * make the conservative direction LONGER than the import's 1 h, not shorter —
 * closing a LIVE row would free the `restore_jobs_single_active` slot while a
 * restore is still mutating data and invite a second concurrent restore,
 * which is far worse than waiting. 4 h sits an order of magnitude above what
 * a capped archive needs even on slow disks, yet still frees the instance's
 * restore within the working day after a process died, instead of leaving it
 * blocked until someone edits the database by hand.
 *
 * The threshold is measured against the WALL-CLOCK heartbeat `setJob` writes
 * (`Date.now()` — the job runner lives outside any request), never against a
 * request context's `now()`, which tests freeze.
 */
export const RESTORE_JOB_STALE_MS = 4 * 60 * 60_000;

/** Period of the background sweeper started in app.ts (the import sweeper's
 * 15-min posture). */
export const RESTORE_JOB_SWEEP_INTERVAL_MS = 15 * 60_000;

/**
 * Closes restore jobs whose process died (card t_5177f35c): a `queued`/
 * `running` row holds the instance's single restore slot forever through the
 * partial unique index `restore_jobs_single_active`, so every later restore
 * answers `restore_busy` and every polling client waits in vain. The row is
 * not deleted — it is closed terminal `failed` (stage `aborted`) with an
 * abort log, the same shape `runJob`'s crash path writes, so readers see a
 * terminal answer. `counts_json` stays as it is: a restore publishes counts
 * only with its success, so a dead job has none to preserve. The job's staged
 * upload cannot be removed from here — the row carries no upload id — and it
 * does not block anything; those bytes expire through `sweepRestoreStaging`
 * (24 h) like every other abandoned upload.
 *
 * Housekeeping posture (the import sweep, the session cleanup): never fails
 * the caller, returns the number of closed jobs. A `tenantId` keeps the sweep
 * inside that tenant with an explicit `tenant_id` filter (rule g); the busy
 * path and the periodic timer pass null and sweep instance-wide — the busy
 * gate is instance-wide by spec (spec 11 section 7: one restore per
 * instance), and the blocking row may belong to any tenant or to none at all
 * (instance-scope restores carry `tenant_id` NULL).
 *
 * The closing UPDATE re-checks status AND the heartbeat predicate (V5 review
 * note): a row that resumed its heartbeat between SELECT and UPDATE is a live
 * row and stays untouched.
 */
export async function sweepStaleRestoreJobs(
  db: Kysely<Database>,
  nowMs: number,
  tenantId: string | null = null,
): Promise<number> {
  try {
    let found = db
      .selectFrom('restore_jobs')
      .select('id')
      .where('status', 'in', ['queued', 'running'])
      .where('updated_at', '<', nowMs - RESTORE_JOB_STALE_MS);
    if (tenantId !== null) {
      found = found.where('tenant_id', '=', tenantId);
    }
    const stale = await found.execute();
    let closed = 0;
    for (const job of stale) {
      let closing = db
        .updateTable('restore_jobs')
        .set({
          status: 'failed',
          stage: 'aborted',
          log:
            `interrupted: no restore heartbeat for over ` +
            `${Math.round(RESTORE_JOB_STALE_MS / 60_000)} min — the process died before the job ` +
            'reached a terminal stage; if a pre-restore backup was written it is kept',
          updated_at: nowMs,
        })
        .where('id', '=', job.id)
        .where('status', 'in', ['queued', 'running'])
        .where('updated_at', '<', nowMs - RESTORE_JOB_STALE_MS);
      if (tenantId !== null) {
        closing = closing.where('tenant_id', '=', tenantId);
      }
      const outcome = await closing.execute();
      // Dialect note: Postgres answers an UPDATE with a plain row count,
      // SQLite/MySQL with UpdateResult(s) — count both shapes (Kysely types
      // this handle dialect-agnostically as UpdateResult[]).
      closed += Array.isArray(outcome)
        ? Number(outcome[0]?.numUpdatedRows ?? 0)
        : Number(outcome) || 0;
    }
    return closed;
  } catch {
    // Housekeeping must never break the caller — the next sweep retries.
    return 0;
  }
}

export interface RestoreJobSweepOptions {
  intervalMs?: number;
}

/**
 * Periodic stale-restore-job sweeper, started from app.ts exactly like
 * `startSessionCleanup` and `startImportJobSweeper`: unref'd interval,
 * in-flight guard, and a stop function for `onClose` so the timer ends before
 * the pool closes. Its cross-tenant reach over the raw pool is the
 * session-cleanup precedent; `sweepStaleRestoreJobs` documents why this
 * sweep is instance-wide by design.
 */
export function startRestoreJobSweeper(
  db: Kysely<Database>,
  log: CleanupLogger,
  options: RestoreJobSweepOptions = {},
): () => Promise<void> {
  const intervalMs = options.intervalMs ?? RESTORE_JOB_SWEEP_INTERVAL_MS;
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (stopped || inFlight !== null) {
      return;
    }
    inFlight = sweepStaleRestoreJobs(db, Date.now())
      .then((closed) => {
        if (closed > 0) {
          log.info(`Closed ${closed} stale restore job(s).`);
        }
      })
      .catch((err: unknown) => {
        log.error(err, 'restore job sweep failed');
      })
      .finally(() => {
        inFlight = null;
      });
  }, intervalMs);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await inFlight;
  };
}

/** Everything the background job needs, captured from the request. */
interface RestoreJobRun {
  jobId: string;
  upload: StagedRestoreUpload;
  scopeType: (typeof SCOPE_TYPES)[number];
  scopeId: string | undefined;
  actor: { id: string; email: string };
}

const runningJobs = new Map<string, RestoreJobRun>();

/** Best-effort promise runner: job failures land in the job row, never in
 * an unhandled rejection. */
function runJob(deps: RestoreJobRun, ctx: ServiceContext): void {
  const db = ctx.db;
  const runtime = ctx.runtime;
  const task = (async () => {
    try {
      await setJob(db, deps.jobId, { stage: 'validating' });
      // Re-validate at execution time: the staged bytes must still be the
      // archive the user was shown (spec 11 section 7 point 2).
      const manifest = await validateRestoreArchive(
        deps.upload.archivePath,
        runtime.restoreMaxBytes,
      );
      requireTargetMatchesManifest(manifest, deps.scopeType, deps.scopeId);
      // BR2 review round 2, fund 4: the DB pinning both handlers applied must
      // still hold when the job starts — before the pre-restore backup and
      // every executor binding, the manifest claim is re-checked against the
      // resolved scope with the request context.
      await requireRestorePermission(ctx, manifest);
      if (await parentIsMissing(db, manifest)) {
        throw new RestoreParentMissingError();
      }

      await setJob(db, deps.jobId, { stage: 'backing_up' });
      // Spec 11 section 7 point 4: a failing pre-restore backup aborts.
      const scope = manifestTargetScope(manifest);
      const when = new Date();
      const preRestoreName = backupFileName(scope.type, scope.name, when);
      const preRestorePath = join(runtime.dataDir, PRE_RESTORE_SUBDIR, preRestoreName);
      await writeBackupArchiveFile(preRestorePath, {
        db,
        storage: runtime.storage,
        scope,
        createdBy: deps.actor,
        createdMs: when.getTime(),
      });
      await rotatePreRestore(runtime.dataDir).catch(() => []);
      await setJob(db, deps.jobId, { pre_restore_backup: preRestoreName, stage: 'replacing' });

      const plan = await planRestore(db, deps.upload.archivePath, manifest);
      // Attachments first (spec 11 section 7 point 6): storage writes go to
      // temp keys, the transaction only references them.
      const staged = await stageArchiveAttachments(
        runtime.storage,
        deps.upload.archivePath,
        manifest,
      );
      let execution;
      try {
        execution = await executeRestore({
          db,
          archivePath: deps.upload.archivePath,
          manifest,
          plan,
        });
      } catch (error) {
        await unstageArchiveAttachments(runtime.storage, staged);
        throw error;
      }
      await setJob(db, deps.jobId, { stage: 'finalizing' });
      const byAttachment = new Map(staged.map((s) => [s.attachmentId, s.stagedKey]));
      await finalizeStagedAttachments(
        runtime.storage,
        execution.attachmentRows
          .filter((row) => byAttachment.has(row.attachmentId))
          .map((row) => ({
            attachmentId: row.attachmentId,
            stagedKey: byAttachment.get(row.attachmentId)!,
            finalKey: row.finalKey,
          })),
      );
      await retireStorageObjects(
        runtime.storage,
        // A restored attachment typically reuses its old storage key; those
        // bytes were just placed by the finalization above and must not be
        // retired with the replaced rows.
        execution.staleAttachmentKeys.filter(
          (key) => !execution.attachmentRows.some((row) => row.finalKey === key),
        ),
      );
      // Spec 11 section 7 point 7: open editors must reload the restored
      // state; draft states of the replaced pages are dropped with them.
      await discardLivePageDocuments(execution.pageIds);
      await deleteCollabStates(db, execution.pageIds);
      // Card V11: vault links re-enter the resolver against the restored
      // tree (spec 11 section 7 point 7 names the page equivalent), and the
      // live vault views get one invalidation event per restored vault. The
      // restore itself succeeded — a refresh failure never fails the job.
      const restoredTenant = manifestTargetTenant(manifest);
      if (restoredTenant !== null) {
        for (const vaultId of execution.vaultIds) {
          try {
            await reresolveVaultLinks(scoped(db, restoredTenant), vaultId);
          } catch {
            // The restore itself succeeded — a link refresh failure must not
            // fail the job; the next write re-runs the resolver anyway.
          }
          publishVaultLive(restoredTenant, {
            vaultId,
            nodeId: vaultId,
            kind: 'changed',
            path: '',
            version: null,
            author: 'Restore',
            authorId: null,
            source: 'restore',
            at: Date.now(),
          });
        }
      }
      await dropStagedUpload(runtime.dataDir, deps.upload.uploadId);
      await setJob(db, deps.jobId, {
        status: 'succeeded',
        stage: 'done',
        counts_json: JSON.stringify({
          ...execution.counts,
          users_created: execution.usersCreated,
          groups_created: execution.groupsCreated,
        }),
      });
    } catch (error) {
      const issues = (error as { issues?: { message: string }[] }).issues;
      const message =
        error instanceof ServiceError
          ? `${error.code}: ${error.message}${
              issues !== undefined && issues.length > 0 ? ` — ${issues[0]!.message}` : ''
            }`
          : ((error as Error).message ?? 'restore failed');
      await setJob(db, deps.jobId, { status: 'failed', log: message.slice(0, 2000) }).catch(
        () => undefined,
      );
      await dropStagedUpload(runtime.dataDir, deps.upload.uploadId).catch(() => undefined);
    } finally {
      runningJobs.delete(deps.jobId);
    }
  })();
  runningJobs.set(deps.jobId, deps);
  void task;
}

/**
 * The restore job itself (card BR2 `restore_backup`, spec 10
 * `backup.restore`). Consumes a staged upload, verifies the typed
 * confirmation, and runs the spec 11 section 7 sequence as a background job.
 */
export const backupRestoreService = defineService({
  name: 'backup.restore',
  description:
    'Restore a validated backup archive over its target scope (REPLACE). Starts a background job and returns its id for backup.restore_status.',
  input: restoreInput,
  output: restoreOutput,
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/backup/restore' },
  mcp: { tool: 'restore_backup' },
  handler: async (ctx, input) => {
    const actor = requireUser(ctx);
    const upload = await resolveStagedUpload(ctx.runtime.dataDir, input.upload_id);
    // Spec 11 section 7 point 3 again at execution time — an upload_id must
    // never restore into a target the archive was not made for.
    let manifest: BackupManifest;
    try {
      manifest = await validateRestoreArchive(upload.archivePath, ctx.runtime.restoreMaxBytes);
      requireTargetMatchesManifest(manifest, input.scope_type, input.scope_id);
      await requireRestorePermission(ctx, manifest);
    } catch (error) {
      await dropStagedUpload(ctx.runtime.dataDir, input.upload_id);
      throw error;
    }
    if (input.confirm !== expectedConfirmation(manifest)) {
      throw new ValidationError([
        {
          path: 'confirm',
          message: 'the confirmation does not match the target name',
        },
      ]);
    }
    // Only one restore per instance at a time (spec 11 section 7).
    if (runningJobs.size > 0) {
      // A job of THIS process is live — no sweep here: during a long stage
      // its own heartbeat may legitimately predate the threshold, and the DB
      // row mirrors the in-flight job anyway.
      throw new RestoreBusyError();
    }
    const active = await ctx.db
      .selectFrom('restore_jobs')
      .select('id')
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();
    if (active !== undefined) {
      // Opportunistic housekeeping (card t_5177f35c, the `vaults.import`
      // posture): a row whose process died would hold this slot forever, so
      // stale heartbeats are closed first, best-effort — instance-wide like
      // the gate itself (`sweepStaleRestoreJobs`) — and only then is the slot
      // read again. A live row (fresh heartbeat, e.g. a restore started
      // through another worker process) keeps the slot and the answer stays
      // `restore_busy`. The sweep measures against the wall-clock heartbeat,
      // not `ctx.now()` (the job runner writes that column, not the request).
      await sweepStaleRestoreJobs(ctx.db, Date.now());
      const stillActive = await ctx.db
        .selectFrom('restore_jobs')
        .select('id')
        .where('status', 'in', ['queued', 'running'])
        .executeTakeFirst();
      if (stillActive !== undefined) {
        throw new RestoreBusyError();
      }
    }
    const jobId = randomUUID();
    try {
      await ctx.db
        .insertInto('restore_jobs')
        .values({
          id: jobId,
          tenant_id: manifestTargetTenant(manifest),
          target_type: manifest.scope.type,
          target_id: manifest.scope.id,
          status: 'running',
          stage: 'starting',
          log: null,
          counts_json: null,
          pre_restore_backup: null,
          created_by: actor.id,
          created_at: ctx.now().getTime(),
          updated_at: ctx.now().getTime(),
        })
        .execute();
    } catch (error) {
      // The partial unique index `restore_jobs_single_active` is the
      // race-free form of the busy guard above.
      if ((error as { code?: string }).code === '23505') {
        throw new RestoreBusyError();
      }
      throw error;
    }
    runJob(
      {
        jobId,
        upload,
        scopeType: manifest.scope.type,
        scopeId: manifest.scope.id ?? undefined,
        actor,
      },
      ctx,
    );
    return { job_id: jobId };
  },
});

const statusInput = z.object({ jobId: idSchema });

const statusOutput = z.object({
  job_id: idSchema,
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  stage: z.string(),
  /** Per-entity counts plus `users_created`/`groups_created`; null while
   * the job is still running. */
  counts: z.record(z.string(), z.number()).nullable(),
  pre_restore_backup: z.string().nullable(),
  /** Full path of the pre-restore archive under the runtime data directory
   * (spec 11 section 11 point 3 — the result message must name the real
   * location, which follows `DATA_DIR`, not a fixed `/data`). */
  pre_restore_path: z.string().nullable(),
  /** Failure message (spec 06 error shapes); null while healthy. */
  error: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

/** Job progress for the polling UI (spec 10 `backup.restore_status`). */
export const backupRestoreStatusService = defineService({
  name: 'backup.restore_status',
  description: 'Status, progress counts, result or error of a restore job.',
  input: statusInput,
  output: statusOutput,
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/backup/restore/:jobId' },
  mcp: { tool: 'get_restore_status' },
  handler: async (ctx, input) => {
    requireUser(ctx);
    const job = await ctx.db
      .selectFrom('restore_jobs')
      .selectAll()
      .where('id', '=', input.jobId)
      .executeTakeFirst();
    if (job === undefined) {
      throw new NotFoundError('Restore job not found');
    }
    // Job readers: instance admins see all jobs, tenant admins only their
    // own tenant's (spec 11 section 6 roles, applied to the job's scope).
    const user = ctx.user!;
    if (!user.isInstanceAdmin) {
      if (job.tenant_id === null || ctx.tenantId !== job.tenant_id) {
        throw new ForbiddenError();
      }
      if (job.target_type === 'tenant') {
        if (user.tenantRole !== 'admin') {
          throw new ForbiddenError();
        }
      } else if (
        job.target_type === 'space' ||
        job.target_type === 'project' ||
        job.target_type === 'book'
      ) {
        // Node jobs always carry the node id (restore_jobs.target_id); a
        // missing one means the row did not come from this pipeline.
        if (job.target_id === null) {
          throw new ForbiddenError();
        }
        const role = await effectiveRole(
          ctx,
          { type: job.target_type, id: job.target_id },
          { allowDeleted: true },
        );
        if (role !== 'admin') {
          throw new ForbiddenError();
        }
      } else {
        throw new ForbiddenError();
      }
    }
    let counts: Record<string, number> | null = null;
    if (job.counts_json !== null) {
      try {
        counts = JSON.parse(job.counts_json) as Record<string, number>;
      } catch {
        counts = null;
      }
    }
    return {
      job_id: job.id,
      status: job.status as 'queued' | 'running' | 'succeeded' | 'failed',
      stage: job.stage,
      counts,
      pre_restore_backup: job.pre_restore_backup,
      // The archive lives under the runtime data directory (restore job
      // runner above); derive the path from it so the UI names the real
      // location for any DATA_DIR.
      pre_restore_path:
        job.pre_restore_backup === null
          ? null
          : join(ctx.runtime.dataDir, PRE_RESTORE_SUBDIR, job.pre_restore_backup),
      error: job.log,
      created_at: new Date(job.created_at).toISOString(),
      updated_at: new Date(job.updated_at).toISOString(),
    };
  },
});

export const backupRestoreServices: readonly AnyServiceDefinition[] = [
  backupValidateRestoreService,
  backupRestoreService,
  backupRestoreStatusService,
];
