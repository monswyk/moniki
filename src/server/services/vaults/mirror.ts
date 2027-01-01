/**
 * Vault folder mirror (card V12, docs/spec/13 §9 generalized to the
 * `VAULT_MIRROR_DIR` environment variable): a database-to-folder, read-only
 * copy of a vault as plain files under
 * `<VAULT_MIRROR_DIR>/<tenant key>/<vault name>/`, so programs that read a
 * folder keep working. One direction only — writes always go to the database,
 * never into the mirror.
 *
 * Safety doctrine (card V12 task 4):
 * - the folder carries a marker `.moniki-mirror.json` naming the vault id;
 *   Moniki creates it only in an empty or new folder and never touches a
 *   non-empty folder that does not carry it;
 * - deletions happen only for relative paths listed in `vault_mirror_files`,
 *   Moniki's own index — foreign files stay forever;
 * - no symlink is ever followed, no path outside the target folder is
 *   written; a symlink in the way is an error, not an invitation;
 * - every file lands via a temp file in the same folder and a rename, so a
 *   reader never sees a partial copy.
 *
 * Liveness (task 3): every vault write reaches the mirror within five
 * seconds — `notifyVaultMirror` debounces per vault by 1.5 s and re-reads the
 * database, so trigger noise collapses into one diff pass. Consistency
 * (task 5): a start and hourly full hash comparison repairs foreign folder
 * changes (counted in `foreign_changes`); an unreachable share never crashes
 * anything — retries grow 1, 2, 4 … up to 60 minutes and the state is visible
 * next to the switch.
 */
import { randomBytes, createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import type { Kysely } from 'kysely';
import {
  parseStoredJson,
  tenantSettingsSchema,
  vaultsEnabledFor,
} from '../../../shared/preferences/schema.js';
import type { AppConfig } from '../../config.js';
import type { Database } from '../../db/schema.js';
import { scoped } from '../../db/repositories/scoped.js';
import type { CleanupLogger } from '../../auth/sessions.js';
import type { StorageAdapter } from '../../storage/types.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import { defineService, type ServiceContext } from '../define.js';
import { liveVaultRow, requireVaultsEnabled } from './guard.js';

/** Name of the ownership marker inside every mirrored folder (task 4). */
export const MIRROR_MARKER_FILE = '.moniki-mirror.json';

/** Sync this long after a vault write; the card's window is 5 seconds. */
const MIRROR_DEBOUNCE_MS = 1_500;

/** Sweeper tick: cheap due-state check every minute; full hash comparison
 * every hour (and once on start — "start and every hour", task 5). */
export const MIRROR_SWEEP_INTERVAL_MS = 60_000;
export const MIRROR_FULL_COMPARE_INTERVAL_MS = 3_600_000;

/** Growing retry distance for an unreachable share: 1, 2, 4 … minutes,
 * capped at one hour so retries never outnumber the hourly comparison. */
const MIRROR_RETRY_BASE_MS = 60_000;
const MIRROR_RETRY_MAX_MS = 3_600_000;

/** Task 6: characters a common file system (Windows/SMB in particular)
 * refuses, plus the reserved device names. Replaced mirrored names use `~`,
 * which is legal everywhere Moniki mirrors to. */
const FORBIDDEN_FS_CHARS = '<>:"/\\|?*';
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** One node name as it will appear in the mirror. Deterministic: the same
 * input always yields the same output, so rename/delete diffs stay exact. */
export function mirrorSegmentName(name: string): string {
  let out = '';
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 || FORBIDDEN_FS_CHARS.includes(char) ? '~' : char;
  }
  // trailing dots and spaces are impossible on Windows shares
  out = out.replace(/[. ]+$/, '');
  if (out === '') {
    out = '~';
  }
  if (WINDOWS_RESERVED.test(out)) {
    out = `~${out}`;
  }
  return out;
}

/** A blocked folder (foreign content, wrong marker, symlink in the way):
 * visible error, no retry pressure — nothing is ever written. */
export class MirrorBlockedError extends Error {}

/** The share itself is gone (unmounted, offline): retry with growing
 * distance, state 'unreachable' (task 5). */
export class MirrorUnreachableError extends Error {}

/** Syscall codes that mean "the share is not there right now". */
const UNREACHABLE_CODES = new Set([
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'EIO',
  'ENETDOWN',
  'ENXIO',
  'ENODEV',
  'ENOTCONN',
  'ESTALE',
]);

function syscallCodeOf(err: unknown): string | undefined {
  return typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined;
}

interface MirrorHandle {
  db: Kysely<Database>;
  storage: StorageAdapter;
  mirrorDir: string;
  log: CleanupLogger;
}

/** Module singleton wired by `startVaultMirrorSweeper` (the module-level bus
 * posture of `live.ts`): write triggers and services use it; a context
 * without a built app simply keeps the mirror inert. */
let handle: MirrorHandle | null = null;

const pendingSyncs = new Map<string, ReturnType<typeof setTimeout>>();
const runningSyncs = new Set<string>();

/** Fire-and-forget trigger after a committed vault change. Safe to call
 * unconditionally: without `VAULT_MIRROR_DIR` (or an enabled vault) the
 * queued sync returns immediately. */
export function notifyVaultMirror(tenantId: string, vaultId: string): void {
  if (handle === null) {
    return;
  }
  const key = `${tenantId}/${vaultId}`;
  const existing = pendingSyncs.get(key);
  if (existing !== undefined) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    pendingSyncs.delete(key);
    void syncVaultMirror(tenantId, vaultId, false).catch((err: unknown) => {
      handle?.log.error(err, `vault mirror sync failed for vault ${vaultId}`);
    });
  }, MIRROR_DEBOUNCE_MS);
  timer.unref();
  pendingSyncs.set(key, timer);
}

/** One replaced name (task 6): the vault path and how it is mirrored. */
interface ReplacedName {
  path: string;
  mirrored: string;
}

interface ExpectedEntry {
  rel: string;
  /** SHA-256 hex of the bytes the mirror must carry. */
  hash: string;
  kind: 'file' | 'attachment';
  nodeId: string;
  storageKey: string | null;
}

interface SyncResult {
  folderRel: string;
  foreignDelta: number;
  replaced: ReplacedName[];
  /** Entries the mirror could not bring in line (blocked by non-file). */
  notes: string[];
}

/** Epoch millis -> ISO string (API shape of the other vault services). */
function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

const isoString = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

/** The visible state of one vault's folder copy (overview + switch). */
export const mirrorStateSchema = z.object({
  enabled: z.boolean(),
  status: z.enum(['ok', 'error', 'unreachable']),
  lastCopyAt: isoString.nullable(),
  lastError: z.string().nullable(),
  foreignChanges: z.number().int(),
  /** Names task 6 replaced so the copy survives common file systems. */
  replaced: z.array(z.object({ path: z.string(), mirrored: z.string() })),
});

/** API shape of the mirror state (also embedded in the vault overview). */
export interface MirrorStateView {
  enabled: boolean;
  status: 'ok' | 'error' | 'unreachable';
  lastCopyAt: string | null;
  lastError: string | null;
  foreignChanges: number;
  replaced: ReplacedName[];
}

function toMirrorState(row: {
  enabled: boolean;
  status: string;
  last_copy_at: number | null;
  last_error: string | null;
  foreign_changes: number;
  replaced_json: string | null;
}): MirrorStateView {
  let replaced: ReplacedName[] = [];
  if (row.replaced_json !== null) {
    try {
      const parsed: unknown = JSON.parse(row.replaced_json);
      if (Array.isArray(parsed)) {
        replaced = parsed.filter(
          (entry): entry is ReplacedName =>
            typeof (entry as ReplacedName)?.path === 'string' &&
            typeof (entry as ReplacedName)?.mirrored === 'string',
        );
      }
    } catch {
      replaced = [];
    }
  }
  const status = row.status === 'error' || row.status === 'unreachable' ? row.status : 'ok';
  return {
    enabled: row.enabled,
    status,
    lastCopyAt: iso(row.last_copy_at),
    lastError: row.last_error,
    foreignChanges: row.foreign_changes,
    replaced,
  };
}

/** Read the visible state of one vault; null when never configured. */
export async function readMirrorState(
  db: Kysely<Database>,
  vaultId: string,
): Promise<MirrorStateView | null> {
  const states = await readMirrorStates(db, [vaultId]);
  return states.get(vaultId) ?? null;
}

/** Visible states for many vaults in one query (the settings overview). */
export async function readMirrorStates(
  db: Kysely<Database>,
  vaultIds: string[],
): Promise<Map<string, MirrorStateView>> {
  if (vaultIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .selectFrom('vault_mirror_state')
    .select([
      'vault_id',
      'enabled',
      'status',
      'last_copy_at',
      'last_error',
      'foreign_changes',
      'replaced_json',
    ])
    .where('vault_id', 'in', vaultIds)
    .execute();
  return new Map(rows.map((row) => [row.vault_id, toMirrorState(row)]));
}

/** Live file/attachment nodes -> the exact expected folder contents. */
async function collectExpected(
  db: Kysely<Database>,
  tenantId: string,
  vaultId: string,
  vaultDeleted: boolean,
): Promise<{ files: Map<string, ExpectedEntry>; dirs: Set<string>; replaced: ReplacedName[] }> {
  const files = new Map<string, ExpectedEntry>();
  const dirs = new Set<string>();
  const replaced: ReplacedName[] = [];
  if (vaultDeleted) {
    // a trashed vault mirrors as an empty folder (task 3 delete semantics)
    return { files, dirs, replaced };
  }
  const rows = await db
    .selectFrom('vault_nodes')
    .select(['id', 'parent_id', 'kind', 'name', 'content_hash', 'sha256', 'storage_key'])
    .where('vault_id', '=', vaultId)
    .where('tenant_id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const pathCache = new Map<string, string[]>();
  const rawPath = (row: (typeof rows)[number]): string[] => {
    const hit = pathCache.get(row.id);
    if (hit !== undefined) {
      return hit;
    }
    const chain: string[] = [];
    let current: (typeof rows)[number] | undefined = row;
    while (current !== undefined) {
      chain.unshift(current.name);
      if (chain.length > 100) {
        throw new MirrorBlockedError(`node ${current.id} has a cyclic parent chain`);
      }
      current = current.parent_id === null ? undefined : byId.get(current.parent_id);
    }
    pathCache.set(row.id, chain);
    return chain;
  };
  // Sanitized names can collide (e.g. "a:b" and "a?b") exactly like live
  // names cannot, so the first path keeps the clean form and later ones get
  // a numeric tail before the extension. Order is by raw path to stay
  // deterministic across runs.
  const taken = new Set<string>();
  const ordered = [...rows].sort((a, b) =>
    rawPath(a).join('/').localeCompare(rawPath(b).join('/')),
  );
  for (const row of ordered) {
    const chain = rawPath(row);
    const mirrored = chain.map((segment) => mirrorSegmentName(segment));
    for (let depth = 1; depth < mirrored.length; depth += 1) {
      dirs.add(mirrored.slice(0, depth).join('/'));
    }
    const dirRel = mirrored.slice(0, -1).join('/');
    let last = mirrored[mirrored.length - 1]!;
    let collision = 1;
    while (taken.has(`${dirRel.toLowerCase()}/${last.toLowerCase()}`)) {
      collision += 1;
      const dot = last.lastIndexOf('.');
      last =
        dot > 0 ? `${last.slice(0, dot)}~${collision}${last.slice(dot)}` : `${last}~${collision}`;
    }
    taken.add(`${dirRel.toLowerCase()}/${last.toLowerCase()}`);
    const rel = dirRel === '' ? last : `${dirRel}/${last}`;
    if (chain[chain.length - 1] !== last) {
      replaced.push({ path: chain.join('/'), mirrored: rel });
    }
    if (row.kind === 'folder') {
      dirs.add(rel);
      continue;
    }
    const hash = row.kind === 'file' ? row.content_hash : row.sha256;
    if (hash === null) {
      throw new MirrorBlockedError(`node ${row.id} has no content hash`);
    }
    files.set(rel, { rel, hash, kind: row.kind, nodeId: row.id, storageKey: row.storage_key });
  }
  return { files, dirs, replaced };
}

/** lstat that maps ENOENT to null instead of throwing. */
async function tryLstat(path: string) {
  try {
    return await lstat(path);
  } catch (err) {
    if (syscallCodeOf(err) === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/** Read the marker; null when the folder or the marker does not exist. */
async function readMarker(target: string): Promise<{ vault_id?: string } | null> {
  try {
    const raw = await readFile(join(target, MIRROR_MARKER_FILE), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? (parsed as { vault_id?: string }) : null;
  } catch {
    return null;
  }
}

/** True when `st` exists and is a regular file (not a symlink). */
function isRealFile(st: Awaited<ReturnType<typeof tryLstat>>): boolean {
  return st !== null && st.isFile();
}

/** Atomically write bytes into the mirror folder: temp file in the SAME
 * folder plus rename (task 3). Returns false when a non-file entry sits in
 * the way — a symlink or directory is never replaced. */
async function atomicWrite(parentDir: string, name: string, bytes: Buffer): Promise<boolean> {
  const finalPath = join(parentDir, name);
  const existing = await tryLstat(finalPath);
  if (existing !== null && !isRealFile(existing)) {
    return false;
  }
  const tempPath = join(parentDir, `.mirror-tmp-${randomBytes(8).toString('hex')}`);
  try {
    await writeFile(tempPath, bytes);
    await rename(tempPath, finalPath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
  return true;
}

/** Streaming variant of `atomicWrite` for attachment bytes. */
async function atomicWriteStream(
  parentDir: string,
  name: string,
  source: Readable,
): Promise<boolean> {
  const finalPath = join(parentDir, name);
  const existing = await tryLstat(finalPath);
  if (existing !== null && !isRealFile(existing)) {
    return false;
  }
  const tempPath = join(parentDir, `.mirror-tmp-${randomBytes(8).toString('hex')}`);
  try {
    await pipeline(source, createWriteStream(tempPath));
    await rename(tempPath, finalPath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
  return true;
}

/** mkdir for one mirrored directory, verifying every segment is a real
 * directory — a symlink anywhere on the way blocks the sync (task 4). */
async function mkdirMirror(target: string, rel: string): Promise<void> {
  if (rel === '') {
    return;
  }
  let built = target;
  for (const segment of rel.split('/')) {
    built = join(built, segment);
    const st = await tryLstat(built);
    if (st === null) {
      await mkdir(built);
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new MirrorBlockedError(`cannot mirror through ${rel}: not a real directory`);
    }
  }
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Depth-first walk collecting every real file and directory below `root`
 * as '/'-relative paths; symlinks are never followed and never listed. */
async function walkFolder(root: string): Promise<{ files: Set<string>; dirs: Set<string> }> {
  const files = new Set<string>();
  const dirs = new Set<string>();
  const stack: string[] = [''];
  while (stack.length > 0) {
    const rel = stack.pop()!;
    const entries = await readdir(join(root, rel), { withFileTypes: true });
    for (const entry of entries) {
      const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        continue; // foreign symlink: left alone, not descended, not counted
      }
      if (entry.isDirectory()) {
        dirs.add(child);
        stack.push(child);
      } else if (entry.isFile()) {
        files.add(child);
      }
    }
  }
  return { files, dirs };
}

/** One mirror pass for a single vault; exported so services, triggers and
 * the sweeper share exactly the same code path. */
export async function syncVaultMirror(
  tenantId: string,
  vaultId: string,
  full: boolean,
): Promise<void> {
  const h = handle;
  if (h === null) {
    return;
  }
  const key = `${tenantId}/${vaultId}`;
  if (runningSyncs.has(key)) {
    return; // one pass at a time; every pass re-reads the database anyway
  }
  runningSyncs.add(key);
  try {
    await syncVaultOnce(h, tenantId, vaultId, full);
  } finally {
    runningSyncs.delete(key);
  }
}

async function syncVaultOnce(
  h: MirrorHandle,
  tenantId: string,
  vaultId: string,
  full: boolean,
): Promise<void> {
  const now = Date.now();
  const state = await h.db
    .selectFrom('vault_mirror_state')
    .select(['enabled', 'folder_rel', 'foreign_changes'])
    .where('vault_id', '=', vaultId)
    .executeTakeFirst();
  if (state === undefined || !state.enabled) {
    return;
  }
  const vault = await h.db
    .selectFrom('vaults')
    .select(['id', 'key', 'name', 'deleted_at'])
    .where('id', '=', vaultId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (vault === undefined) {
    return; // purged: the cascade dropped the state and index rows already
  }
  const tenant = await h.db
    .selectFrom('tenants')
    .select('key')
    .where('id', '=', tenantId)
    .executeTakeFirst();
  if (tenant === undefined) {
    return;
  }
  const settingsRow = await h.db
    .selectFrom('tenant_settings')
    .select('settings')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!vaultsEnabledFor(parseStoredJson(tenantSettingsSchema, settingsRow?.settings ?? null))) {
    return; // mirror stops while the tenant's vaults switch is off (spec 13 §1)
  }
  try {
    const result = await syncFolder(
      h,
      tenantId,
      tenant.key,
      vault,
      vaultId,
      state.folder_rel,
      full,
    );
    const previousFull = await lastFullOf(h, vaultId);
    await h.db
      .updateTable('vault_mirror_state')
      .set({
        // entries blocked by foreign non-file entries keep the state honest
        status: result.notes.length > 0 ? 'error' : 'ok',
        last_error: result.notes.length > 0 ? result.notes.join('; ').slice(0, 500) : null,
        last_copy_at: now,
        foreign_changes: state.foreign_changes + result.foreignDelta,
        consecutive_failures: 0,
        next_retry_at: null,
        folder_rel: result.folderRel,
        replaced_json:
          result.replaced.length > 0 ? JSON.stringify(result.replaced.slice(0, 100)) : null,
        last_full_compare_at: full ? now : previousFull,
        updated_at: now,
      })
      .where('vault_id', '=', vaultId)
      .execute();
  } catch (err) {
    const message =
      err instanceof MirrorBlockedError || err instanceof MirrorUnreachableError
        ? err.message
        : `${syscallCodeOf(err) ?? 'error'}: ${String(err)}`;
    const unreachable =
      err instanceof MirrorUnreachableError ||
      (syscallCodeOf(err) !== undefined && UNREACHABLE_CODES.has(syscallCodeOf(err)!));
    const failures = (await consecutiveFailuresOf(h, vaultId)) + 1;
    await h.db
      .updateTable('vault_mirror_state')
      .set({
        status: unreachable ? 'unreachable' : 'error',
        last_error: message.slice(0, 500),
        consecutive_failures: failures,
        next_retry_at: unreachable
          ? now + Math.min(MIRROR_RETRY_BASE_MS * 2 ** Math.min(failures, 6), MIRROR_RETRY_MAX_MS)
          : null,
        updated_at: now,
      })
      .where('vault_id', '=', vaultId)
      .execute();
  }
}

async function lastFullOf(h: MirrorHandle, vaultId: string): Promise<number | null> {
  const row = await h.db
    .selectFrom('vault_mirror_state')
    .select('last_full_compare_at')
    .where('vault_id', '=', vaultId)
    .executeTakeFirst();
  return row?.last_full_compare_at ?? null;
}

async function consecutiveFailuresOf(h: MirrorHandle, vaultId: string): Promise<number> {
  const row = await h.db
    .selectFrom('vault_mirror_state')
    .select('consecutive_failures')
    .where('vault_id', '=', vaultId)
    .executeTakeFirst();
  return row?.consecutive_failures ?? 0;
}

/** The folder-level work of one sync; throws Block/Unreachable to report. */
async function syncFolder(
  h: MirrorHandle,
  tenantId: string,
  tenantKey: string,
  vault: { id: string; key: string; name: string; deleted_at: number | null },
  vaultId: string,
  previousFolderRel: string | null,
  full: boolean,
): Promise<SyncResult> {
  const mirrorRoot = resolve(h.mirrorDir);
  const rootStat = await tryLstat(mirrorRoot).catch((err: unknown) => {
    if (syscallCodeOf(err) !== undefined && UNREACHABLE_CODES.has(syscallCodeOf(err)!)) {
      throw new MirrorUnreachableError(`VAULT_MIRROR_DIR is not reachable: ${String(err)}`);
    }
    throw err;
  });
  if (rootStat === null) {
    throw new MirrorUnreachableError('VAULT_MIRROR_DIR does not exist (share not mounted?)');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new MirrorBlockedError('VAULT_MIRROR_DIR is not a real directory');
  }
  const folderRel = `${mirrorSegmentName(tenantKey)}/${mirrorSegmentName(vault.name)}`;
  const target = join(mirrorRoot, ...folderRel.split('/'));
  if (!target.startsWith(`${mirrorRoot}/`)) {
    throw new MirrorBlockedError('mirror folder escapes VAULT_MIRROR_DIR');
  }
  const notes: string[] = [];

  // vault rename: the card's target folder names the vault, so move the
  // whole folder when only the name changed (task 3 rename).
  if (previousFolderRel !== null && previousFolderRel !== folderRel) {
    const previous = join(mirrorRoot, ...previousFolderRel.split('/'));
    if (previous.startsWith(`${mirrorRoot}/`)) {
      const oldStat = await tryLstat(previous);
      const oldMarker =
        oldStat !== null && !oldStat.isSymbolicLink() ? await readMarker(previous) : null;
      if (oldMarker?.vault_id === vaultId) {
        const newStat = await tryLstat(target);
        if (newStat === null) {
          await rename(previous, target);
        } else if ((await readMarker(target))?.vault_id !== vaultId) {
          throw new MirrorBlockedError(
            `target folder for the renamed vault already exists: ${folderRel}`,
          );
        }
      }
    }
  }

  // marker gate (task 4): created in empty or new folders only
  const targetStat = await tryLstat(target);
  if (targetStat !== null && targetStat.isSymbolicLink()) {
    throw new MirrorBlockedError('a symbolic link sits at the mirror target');
  }
  if (targetStat !== null && !targetStat.isDirectory()) {
    throw new MirrorBlockedError('the mirror target is not a directory');
  }
  if (targetStat === null) {
    await mkdirMirror(mirrorRoot, folderRel);
  }
  const entries = await readdir(target).catch((err: unknown) => {
    if (syscallCodeOf(err) === 'ENOENT') {
      return [] as string[];
    }
    throw err;
  });
  const marker = await readMarker(target);
  if (marker !== null && marker.vault_id !== undefined && marker.vault_id !== vaultId) {
    throw new MirrorBlockedError(
      `folder already mirrors another vault (marker names ${marker.vault_id})`,
    );
  }
  if (marker === null && entries.length > 0) {
    throw new MirrorBlockedError(
      'folder contains foreign files and carries no Moniki marker — nothing was touched',
    );
  }
  if (marker === null || marker.vault_id !== vaultId) {
    const markerBytes = Buffer.from(
      `${JSON.stringify(
        { moniki_mirror: true, vault_id: vaultId, tenant_key: tenantKey, vault_key: vault.key },
        null,
        2,
      )}\n`,
      'utf8',
    );
    await atomicWrite(target, MIRROR_MARKER_FILE, markerBytes);
  }

  const { files, dirs, replaced } = await collectExpected(
    h.db,
    tenantId,
    vaultId,
    vault.deleted_at !== null,
  );

  // create directories before writing, shallowest first
  const sortedDirs = [...dirs].sort((a, b) => a.split('/').length - b.split('/').length);
  for (const rel of sortedDirs) {
    await mkdirMirror(target, rel);
  }

  // our own index decides deletions and cheap change detection
  const indexRows = await h.db
    .selectFrom('vault_mirror_files')
    .select(['rel_path', 'sha256'])
    .where('vault_id', '=', vaultId)
    .execute();
  const index = new Map(indexRows.map((row) => [row.rel_path, row.sha256]));
  let foreignDelta = 0;

  // deletions: only paths our own index lists (task 4)
  const removed: string[] = [];
  for (const [rel] of index) {
    if (files.has(rel)) {
      continue;
    }
    const fsPath = join(target, ...rel.split('/'));
    const st = await tryLstat(fsPath);
    if (st === null) {
      removed.push(rel); // already gone — forget it
    } else if (isRealFile(st)) {
      await rm(fsPath, { force: true });
      removed.push(rel);
    } else {
      notes.push(`kept non-file entry at ${rel} (not touched)`);
    }
  }

  // writes: index-diff for the cheap pass; full pass also compares the disk
  const disk = full ? await walkFolder(target) : null;
  const writes = new Map<string, string>(); // rel -> sha written
  for (const entry of files.values()) {
    const fsPath = join(target, ...entry.rel.split('/'));
    let needWrite = index.get(entry.rel) !== entry.hash;
    if (full) {
      const st = await tryLstat(fsPath);
      if (isRealFile(st)) {
        const onDisk = sha256Hex(await readFile(fsPath));
        if (onDisk !== entry.hash) {
          foreignDelta += 1; // foreign change — overwritten on purpose
          needWrite = true;
        }
      } else if (st === null) {
        if (index.has(entry.rel)) {
          foreignDelta += 1; // someone deleted a mirrored file
        }
        needWrite = true;
      } else {
        foreignDelta += 1; // a symlink or directory sits in the file's slot
        needWrite = true; // the atomic write refuses it and the note reports it
      }
    }
    if (!needWrite) {
      continue;
    }
    const parentDir = dirname(fsPath);
    await mkdirMirror(target, parentDir.slice(`${target}/`.length));
    let placed: boolean;
    let finalHash = entry.hash;
    if (entry.kind === 'file') {
      const contentRow = await h.db
        .selectFrom('vault_nodes')
        .select('content')
        .where('id', '=', entry.nodeId)
        .executeTakeFirst();
      const bytes = Buffer.from(contentRow?.content ?? '', 'utf8');
      finalHash = sha256Hex(bytes);
      placed = await atomicWrite(parentDir, entry.rel.split('/').pop()!, bytes);
    } else {
      if (entry.storageKey === null) {
        notes.push(`attachment ${entry.rel} has no storage key (skipped)`);
        continue;
      }
      const source = await h.storage.get(entry.storageKey);
      if (source === null) {
        notes.push(`attachment bytes missing for ${entry.rel} (skipped)`);
        continue;
      }
      placed = await atomicWriteStream(parentDir, entry.rel.split('/').pop()!, source);
    }
    if (!placed) {
      notes.push(`blocked by non-file entry at ${entry.rel}`);
      continue;
    }
    writes.set(entry.rel, finalHash);
  }

  // full pass: prune empty foreign folders we no longer expect; files that
  // are neither expected nor indexed stay untouched (task 4)
  if (full && disk !== null) {
    const prune = [...disk.dirs]
      .filter((rel) => !dirs.has(rel))
      .sort((a, b) => b.split('/').length - a.split('/').length);
    for (const rel of prune) {
      await rm(join(target, ...rel.split('/')), { recursive: false, force: false }).catch(
        () => undefined,
      ); // fails while foreign content lives inside — exactly the point
    }
  }

  // persist the index last: it is the delete whitelist
  if (removed.length > 0) {
    await h.db
      .deleteFrom('vault_mirror_files')
      .where('vault_id', '=', vaultId)
      .where('rel_path', 'in', removed)
      .execute();
  }
  for (const [rel, sha] of writes) {
    await h.db
      .insertInto('vault_mirror_files')
      .values({ vault_id: vaultId, rel_path: rel, sha256: sha })
      .onConflict((oc) => oc.columns(['vault_id', 'rel_path']).doUpdateSet({ sha256: sha }))
      .execute();
  }
  return { folderRel, foreignDelta, replaced, notes };
}

/** Sweeper: full comparison on start, hourly full passes plus the growing
 * retry for unreachable shares. Same timer posture as the session cleanup. */
export interface VaultMirrorSweepOptions {
  intervalMs?: number;
  fullIntervalMs?: number;
}

export function startVaultMirrorSweeper(
  db: Kysely<Database>,
  config: Pick<AppConfig, 'vaultMirrorDir'>,
  storage: StorageAdapter,
  log: CleanupLogger,
  options: VaultMirrorSweepOptions = {},
): () => Promise<void> {
  handle =
    config.vaultMirrorDir === null ? null : { db, storage, mirrorDir: config.vaultMirrorDir, log };
  if (handle === null) {
    return async () => {
      handle = null;
    };
  }
  const h = handle;
  const intervalMs = options.intervalMs ?? MIRROR_SWEEP_INTERVAL_MS;
  const fullIntervalMs = options.fullIntervalMs ?? MIRROR_FULL_COMPARE_INTERVAL_MS;
  let firstTick = true;
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  const tick = async (): Promise<void> => {
    const now = Date.now();
    const due = await h.db
      .selectFrom('vault_mirror_state')
      .select(['vault_id', 'next_retry_at', 'last_full_compare_at'])
      .where('enabled', '=', true)
      .execute();
    if (due.length === 0) {
      firstTick = false;
      return;
    }
    const vaultRows = await h.db
      .selectFrom('vaults')
      .select(['id', 'tenant_id'])
      .where(
        'id',
        'in',
        due.map((row) => row.vault_id),
      )
      .execute();
    const tenantOf = new Map(vaultRows.map((row) => [row.id, row.tenant_id]));
    for (const row of due) {
      const tenantId = tenantOf.get(row.vault_id);
      if (tenantId === undefined) {
        continue;
      }
      const retryDue = row.next_retry_at !== null && row.next_retry_at <= now;
      const fullDue =
        firstTick ||
        row.last_full_compare_at === null ||
        row.last_full_compare_at <= now - fullIntervalMs;
      if (!retryDue && !fullDue) {
        continue;
      }
      await syncVaultMirror(tenantId, row.vault_id, fullDue);
    }
    firstTick = false;
  };
  const timer = setInterval(() => {
    if (stopped || inFlight !== null) {
      return;
    }
    inFlight = tick()
      .catch((err: unknown) => {
        log.error(err, 'vault mirror sweep failed');
      })
      .finally(() => {
        inFlight = null;
      });
  }, intervalMs);
  timer.unref();
  // startup pass: the card's "Start ... comparison by hash and repair"
  inFlight = tick()
    .catch((err: unknown) => {
      log.error(err, 'vault mirror startup pass failed');
    })
    .finally(() => {
      inFlight = null;
    });
  return async () => {
    stopped = true;
    clearInterval(timer);
    for (const pending of pendingSyncs.values()) {
      clearTimeout(pending);
    }
    pendingSyncs.clear();
    await inFlight;
    if (handle === h) {
      handle = null;
    }
  };
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

/** Id shape used across the vault services. */
const idSchema = z.string().min(1).max(64);

export const vaultsMirrorSetService = defineService({
  name: 'vaults.mirror_set',
  description:
    'Turns the folder copy of one vault on or off (card V12, docs/spec/13 §9). ' +
    'Instance admins only; requires VAULT_MIRROR_DIR on the instance. Enabling ' +
    'reports the mirror state immediately, including the safe rejection of a ' +
    'target folder that already holds foreign files without a Moniki marker. ' +
    'Turning off stops the writing and leaves the files in place.',
  input: z.object({ vault: idSchema, enabled: z.boolean() }),
  output: z.object({ mirror: mirrorStateSchema.nullable() }),
  permission: { action: 'instanceAdmin' },
  http: { method: 'POST', path: '/api/vaults/mirror' },
  mcp: false,
  mcpReason: 'the folder copy switch is instance administration in the web UI',
  handler: async (ctx: ServiceContext, input) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const vault = await liveVaultRow(scoped(ctx.db, tenantId), input.vault);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    if (input.enabled && ctx.runtime.vaultMirrorDir === null) {
      throw new ConflictError(
        'VAULT_MIRROR_DIR is not set, so no folder copy is available on this instance',
      );
    }
    const now = ctx.now().getTime();
    const existing = await ctx.db
      .selectFrom('vault_mirror_state')
      .select('vault_id')
      .where('vault_id', '=', vault.id)
      .executeTakeFirst();
    if (existing !== undefined) {
      await ctx.db
        .updateTable('vault_mirror_state')
        .set({
          enabled: input.enabled,
          // a re-enable gets a clean slate for the visible error state
          ...(input.enabled ? { status: 'ok', last_error: null, next_retry_at: null } : {}),
          updated_at: now,
        })
        .where('vault_id', '=', vault.id)
        .execute();
    } else {
      await ctx.db
        .insertInto('vault_mirror_state')
        .values({
          vault_id: vault.id,
          enabled: input.enabled,
          status: 'ok',
          last_copy_at: null,
          last_error: null,
          foreign_changes: 0,
          consecutive_failures: 0,
          replaced_json: null,
          folder_rel: null,
          next_retry_at: null,
          last_full_compare_at: null,
          updated_at: now,
        })
        .execute();
    }
    if (input.enabled) {
      // immediate pass so the switch shows success or the exact error now
      await syncVaultMirror(tenantId, vault.id, true);
    }
    const mirror = await readMirrorState(ctx.db, vault.id);
    return { mirror };
  },
});

/** Groups the mirror services (spread into `coreServices`). */
export const vaultMirrorServices = [vaultsMirrorSetService];
