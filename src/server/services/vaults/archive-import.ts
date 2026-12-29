/**
 * Vault ZIP import (card V5, docs/spec/13 sections 2-5): bring an existing
 * folder of Markdown files (typically an Obsidian vault) into a vault —
 * either a fresh vault or a folder of an existing one — completely and
 * byte-for-byte unchanged.
 *
 * - `vaults.import_check` validates an uploaded archive and reports what an
 *   import would do WITHOUT writing anything (counts, conflicts, broken
 *   links, non-UTF-8 files, oversized files). Only reads; a read token may
 *   call it.
 * - `vaults.import` stages the archive next to the restore uploads and runs
 *   the import as a background job (the `restore_jobs` pattern of card BR2).
 * - `vaults.import_status` reports job progress and the exact written-path
 *   report (card V5 task 5).
 *
 * Doctrine (card V5): `.md` files are stored byte-for-byte as text — a `.md`
 * whose bytes are not valid UTF-8 (or contain a NUL byte, which a text
 * column cannot hold) continues as an attachment instead, so its bytes still
 * export unchanged. Every other file becomes an attachment, including
 * `.canvas` and `.html` — never rendered inline. `.obsidian`, `.trash`,
 * `.git`, `__MACOSX`, `.DS_Store` and `Thumbs.db` are skipped. Archive entry
 * names are compared NFC-normalised (macOS ZIPs write NFD); file content is
 * never normalised. Existing files follow the conflict policy skip (default)
 * / replace (new version) / keep-both. A failed new-vault import leaves
 * nothing behind; a failure inside an existing vault keeps what was written
 * and the job report lists exactly that.
 */
import { join } from 'node:path';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { z } from 'zod';
import { fileTypeFromBuffer } from 'file-type';
import {
  openZipArchive,
  scanZipEntry,
  ZipEntryCapError,
  type ZipArchive,
} from '../../backup/zip-reader.js';
import { scoped } from '../../db/repositories/scoped.js';
import { newId } from '../../db/util.js';
import { POSITION_STEP } from '../hierarchy/position.js';
import { firstFreeKey } from '../hierarchy/generateKey.js';
import {
  defineService,
  type AnyServiceDefinition,
  type ServiceContext,
  type ServiceUser,
} from '../define.js';
import {
  ConflictError,
  FileTooLargeError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../errors.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import {
  MAX_FILE_BYTES,
  assertPathLength,
  liveVaultRow,
  nameKeyOf,
  requireVaultRole,
  requireVaultWrite,
  requireVaultsEnabled,
  sha256Hex,
  utf8ByteLength,
  validateNodeName,
  type VaultDb,
} from './guard.js';
import {
  extractWrittenLinks,
  resolveWrittenTarget,
  reresolveVaultLinks,
  syncFileLinks,
  type VaultLinkIndex,
} from './links.js';
import { insertFileVersion } from './versions-shared.js';
import { uniqueName } from './naming.js';

// ---------------------------------------------------------------------------
// Planning (shared by the check run and the job, so both see one plan)
// ---------------------------------------------------------------------------

const idSchema = z.string().min(1).max(64);

/** Any archive path segment inside this set (lower-cased) marks a skipped
 * application/tool directory (card V5 task 2). */
const SKIP_DIR_SEGMENTS = new Set(['.obsidian', '.trash', '.git', '__macosx']);
/** Leaf names skipped wherever they appear. */
const SKIP_FILE_NAMES = new Set(['.ds_store', 'thumbs.db']);

/** Comparison key of a name: NFC + lower case (card V5 task 4: macOS ZIPs
 * name files NFD; vault names compare case-insensitively per spec 13 §2).
 * Import-created node names are stored NFC; file content is never touched. */
export function importMatchKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

type PlannedKind = 'folder' | 'file' | 'attachment';

interface PlannedEntry {
  /** Entry name exactly as in the archive ('dir/' for directory entries). */
  entryName: string;
  kind: PlannedKind | 'skipped';
  /** NFC path relative to the archive root, without trailing slash. */
  path: string;
  name: string;
  /** NFC parent path ('' = archive root). */
  parentPath: string;
  mtimeMs: number | null;
  size: number;
  skipReason?: 'meta' | 'invalid';
}

interface ArchivePlan {
  entries: PlannedEntry[];
  files: number;
  folders: number;
  attachments: number;
  skippedMeta: number;
  skippedInvalid: number;
  /** Paths of non-skipped entries occurring twice under the same key. */
  duplicates: string[];
  totalBytes: number;
  datesPresent: boolean;
}

export function planArchive(archive: ZipArchive): ArchivePlan {
  const plan: ArchivePlan = {
    entries: [],
    files: 0,
    folders: 0,
    attachments: 0,
    skippedMeta: 0,
    skippedInvalid: 0,
    duplicates: [],
    totalBytes: 0,
    datesPresent: false,
  };
  const seen = new Set<string>();
  for (const entry of archive.entries.values()) {
    const isDir = entry.name.endsWith('/');
    const nfc = (isDir ? entry.name.slice(0, -1) : entry.name).normalize('NFC');
    const segments = nfc.split('/');
    const meta =
      segments.some((segment) => SKIP_DIR_SEGMENTS.has(segment.toLowerCase())) ||
      (segments.length > 0 && SKIP_FILE_NAMES.has(segments[segments.length - 1]!.toLowerCase()));
    let invalid = segments.length === 0 || nfc.length === 0;
    if (!invalid) {
      for (const segment of segments) {
        try {
          validateNodeName(segment, 'entry name');
        } catch {
          invalid = true;
          break;
        }
      }
    }
    const planned: PlannedEntry = {
      entryName: entry.name,
      kind: 'skipped',
      path: nfc,
      name: segments.length > 0 ? segments[segments.length - 1]! : '',
      parentPath: segments.length > 1 ? segments.slice(0, -1).join('/') : '',
      mtimeMs: entry.mtimeMs,
      size: entry.uncompressedSize,
    };
    if (meta) {
      planned.skipReason = 'meta';
      plan.skippedMeta += 1;
    } else if (invalid) {
      planned.skipReason = 'invalid';
      plan.skippedInvalid += 1;
    } else {
      planned.kind = isDir
        ? 'folder'
        : planned.name.toLowerCase().endsWith('.md')
          ? 'file'
          : 'attachment';
      if (planned.kind === 'file') {
        plan.files += 1;
      } else if (planned.kind === 'attachment') {
        plan.attachments += 1;
      } else {
        plan.folders += 1;
      }
      if (seen.has(planned.path.toLowerCase())) {
        plan.duplicates.push(planned.path);
      } else {
        seen.add(planned.path.toLowerCase());
        plan.totalBytes += entry.uncompressedSize;
      }
      if (entry.mtimeMs !== null) {
        plan.datesPresent = true;
      }
    }
    plan.entries.push(planned);
  }
  return plan;
}

/** Strict UTF-8 decode plus the text-column rule (no NUL byte); null when
 * the bytes cannot live in a text column. */
export function decodeTextContent(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.includes(String.fromCharCode(0)) ? null : text;
  } catch {
    return null;
  }
}

/** Reads one entry fully into memory under the per-file size cap; a forged
 * (too small) declared size surfaces as the same `FileTooLargeError` as an
 * honestly declared oversized entry, so callers skip it uniformly. */
async function readEntryBytes(
  archive: ZipArchive,
  name: string,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    await scanZipEntry(archive, name, {
      maxUncompressed: maxBytes,
      onChunk: (chunk) => {
        size += chunk.length;
        chunks.push(chunk);
      },
    });
  } catch (error) {
    if (error instanceof ZipEntryCapError) {
      throw new FileTooLargeError(`"${name}" exceeds the ${maxBytes} byte per-file import limit`);
    }
    throw error;
  }
  return Buffer.concat(chunks, size);
}

// ---------------------------------------------------------------------------
// Live-node tree kept in memory while an import runs
// ---------------------------------------------------------------------------

interface TreeRow {
  id: string;
  parent_id: string | null;
  kind: 'folder' | 'file' | 'attachment';
  name: string;
  storage_key: string | null;
  version: number;
  position: number;
}

/** One active import per vault, so this cache is authoritative while the
 * job runs; every created node is registered immediately. */
class ImportTree {
  readonly byPath = new Map<string, TreeRow>();
  private readonly children = new Map<string, Map<string, TreeRow>>();

  constructor(rows: TreeRow[]) {
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const row of rows) {
      const parts: string[] = [row.name];
      let parent = row.parent_id === null ? undefined : byId.get(row.parent_id);
      while (parent !== undefined) {
        parts.unshift(parent.name);
        parent = parent.parent_id === null ? undefined : byId.get(parent.parent_id);
      }
      this.register(row, parts.join('/'));
    }
  }

  register(row: TreeRow, path: string): void {
    this.byPath.set(path.toLowerCase(), row);
    const parentKey = row.parent_id ?? '';
    let list = this.children.get(parentKey);
    if (list === undefined) {
      list = new Map();
      this.children.set(parentKey, list);
    }
    list.set(importMatchKey(row.name), row);
  }

  findChild(parentId: string | null, name: string): TreeRow | undefined {
    return this.children.get(parentId ?? '')?.get(importMatchKey(name));
  }

  /** Live children of one folder, read through the caller's (possibly
   * transactional) handle — name matching happens in code because stored
   * names may predate the NFC comparison rule. */
  async loadChildren(db: VaultDb, vaultId: string, parentId: string | null): Promise<TreeRow[]> {
    const rows = await db
      .selectFrom('vault_nodes')
      .select(['id', 'parent_id', 'kind', 'name', 'storage_key', 'version', 'position'])
      .where('vault_id', '=', vaultId)
      .where('parent_id', parentId === null ? 'is' : '=', parentId)
      .where('deleted_at', 'is', null)
      .execute();
    return rows as TreeRow[];
  }

  nextPosition(siblings: TreeRow[]): number {
    return siblings.length === 0
      ? POSITION_STEP
      : Math.max(...siblings.map((row) => row.position)) + POSITION_STEP;
  }
}

// ---------------------------------------------------------------------------
// Job bookkeeping
// ---------------------------------------------------------------------------

const CONFLICT_MODES = ['skip', 'replace', 'keep-both'] as const;
type ConflictMode = (typeof CONFLICT_MODES)[number];

const COUNTER_KEYS = [
  'total',
  'processed',
  'files',
  'folders',
  'attachments',
  'skipped',
  'conflicts',
  'replaced',
  'keptBoth',
  'skippedMeta',
  'skippedInvalid',
  'nonUtf8',
  'tooLarge',
] as const;

type ImportCounters = Record<(typeof COUNTER_KEYS)[number], number>;

/** JSON payload of `vault_import_jobs.counts_json`. */
interface JobReport extends ImportCounters {
  written: string[];
  writtenTruncated: boolean;
  rolledBack: boolean;
}

const WRITTEN_REPORT_CAP = 500;

function emptyCounters(): ImportCounters {
  return Object.fromEntries(COUNTER_KEYS.map((key) => [key, 0])) as ImportCounters;
}

function reportOf(counters: ImportCounters, written: string[], rolledBack = false): JobReport {
  return {
    ...counters,
    written: written.slice(0, WRITTEN_REPORT_CAP),
    writtenTruncated: written.length > WRITTEN_REPORT_CAP,
    rolledBack,
  };
}

function parseReport(raw: string | null): Partial<JobReport> {
  if (raw === null) {
    return {};
  }
  try {
    return JSON.parse(raw) as Partial<JobReport>;
  } catch {
    return {};
  }
}

function countersFrom(report: Partial<JobReport>): ImportCounters {
  const counters = emptyCounters();
  for (const key of COUNTER_KEYS) {
    if (typeof report[key] === 'number') {
      counters[key] = report[key] as number;
    }
  }
  return counters;
}

interface ImportJobRun {
  jobId: string;
  tenantId: string;
  userId: string;
  tokenName: string | null;
  /** Existing target vault; null when the job creates one. */
  vaultId: string | null;
  /** Target folder inside the vault (null = root); '' path for new vaults. */
  folderId: string | null;
  folderPath: string;
  /** Vault the job writes into — equals vaultId or the freshly created one. */
  vaultIdFinal: string;
  /** Set once the job created the vault; drives the task-5 rollback. */
  createdVaultId: string | null;
  vaultName: string;
  conflict: ConflictMode;
  archivePath: string;
  maxUploadBytes: number;
  restoreMaxBytes: number;
}

function requireUser(ctx: ServiceContext): ServiceUser {
  if (ctx.user === null || ctx.user === undefined) {
    throw new ForbiddenError('An authenticated principal is required');
  }
  return ctx.user;
}

/** Resolves a vault by id, key or name (the agent-tool convention). */
async function resolveVaultRef(
  ctx: ServiceContext,
  tenantId: string,
  ref: string,
): Promise<{ id: string; key: string; name: string }> {
  const db = scoped(ctx.db, tenantId);
  const byId = await liveVaultRow(db, ref);
  if (byId !== undefined) {
    return byId;
  }
  const wanted = ref.toLowerCase();
  const rows = await db
    .selectFrom('vaults')
    .select(['id', 'key', 'name'])
    .where('deleted_at', 'is', null)
    .execute();
  const sameKey = rows.filter((row) => row.key.toLowerCase() === wanted);
  const matches =
    sameKey.length > 0 ? sameKey : rows.filter((row) => row.name.toLowerCase() === wanted);
  if (matches.length === 1) {
    const vault = await liveVaultRow(db, matches[0]!.id);
    if (vault !== undefined) {
      return vault;
    }
  }
  throw new NotFoundError(`Vault "${ref}" not found`);
}

/** Folder node for a `/`-joined path inside a vault; '' is the root. */
async function resolveFolderPath(
  db: VaultDb,
  vaultId: string,
  folderPath: string,
): Promise<{ id: string | null; path: string }> {
  if (folderPath === '') {
    return { id: null, path: '' };
  }
  let parentId: string | null = null;
  for (const segment of folderPath.split('/')) {
    const children = await db
      .selectFrom('vault_nodes')
      .select(['id', 'name'])
      .where('vault_id', '=', vaultId)
      .where('parent_id', parentId === null ? 'is' : '=', parentId)
      .where('kind', '=', 'folder')
      .where('deleted_at', 'is', null)
      .execute();
    const hit = children.find((row) => importMatchKey(row.name) === importMatchKey(segment));
    if (hit === undefined) {
      throw new NotFoundError(`Folder "${folderPath}" not found`);
    }
    parentId = hit.id;
  }
  return { id: parentId, path: folderPath };
}

async function setJob(
  ctx: ServiceContext,
  tenantId: string,
  jobId: string,
  patch: Partial<{
    status: string;
    stage: string;
    vault_id: string | null;
    log: string | null;
    counts_json: string;
  }>,
): Promise<void> {
  await scoped(ctx.db, tenantId)
    .updateTable('vault_import_jobs')
    .set({ ...patch, updated_at: ctx.now().getTime() })
    .where('id', '=', jobId)
    .execute();
}

// ---------------------------------------------------------------------------
// The background job
// ---------------------------------------------------------------------------

/** Creates the missing tail of a folder chain; returns the folder id, its
 * vault path and the paths this call created. */
async function ensureFolderChain(
  db: VaultDb,
  tree: ImportTree,
  run: ImportJobRun,
  segments: string[],
  stampMs: number,
): Promise<{ id: string | null; path: string; created: string[] }> {
  let parentId = run.folderId;
  let path = run.folderPath;
  const created: string[] = [];
  for (const segment of segments) {
    path = path === '' ? segment : `${path}/${segment}`;
    const existing = tree.findChild(parentId, segment);
    if (existing !== undefined) {
      if (existing.kind !== 'folder') {
        throw new ConflictError(`"${path}" exists and is not a folder`);
      }
      parentId = existing.id;
      continue;
    }
    const siblings = await tree.loadChildren(db, run.vaultIdFinal, parentId);
    const node: TreeRow = {
      id: newId(),
      parent_id: parentId,
      kind: 'folder',
      name: segment,
      storage_key: null,
      version: 1,
      position: tree.nextPosition(siblings),
    };
    await db
      .insertInto('vault_nodes', {
        id: node.id,
        vault_id: run.vaultIdFinal,
        parent_id: parentId,
        kind: 'folder',
        name: segment,
        name_key: nameKeyOf(segment),
        protected: false,
        content: null,
        content_hash: null,
        version: 1,
        mime: null,
        size: null,
        storage_key: null,
        sha256: null,
        position: node.position,
        created_at: stampMs,
        updated_at: stampMs,
        created_by: run.userId,
        updated_by: run.userId,
      })
      .execute();
    tree.register(node, path);
    created.push(path);
    parentId = node.id;
  }
  return { id: parentId, path, created };
}

/** Writes (or replaces) one Markdown file; the bytes were already verified
 * to round-trip through the text column. */
async function writeImportFile(
  db: VaultDb,
  tree: ImportTree,
  run: ImportJobRun,
  parentId: string | null,
  name: string,
  content: string,
  stampMs: number,
): Promise<{ outcome: 'created' | 'replaced'; id: string }> {
  const existing = tree.findChild(parentId, name);
  const hash = sha256Hex(content);
  if (existing !== undefined && existing.kind === 'file') {
    const version = existing.version + 1;
    await db
      .updateTable('vault_nodes')
      .set({
        content,
        content_hash: hash,
        version,
        size: utf8ByteLength(content),
        updated_at: stampMs,
        updated_by: run.userId,
      })
      .where('id', '=', existing.id)
      .execute();
    await insertFileVersion(db, {
      nodeId: existing.id,
      version,
      content,
      authorId: run.userId,
      source: 'import',
      tokenName: run.tokenName,
      now: stampMs,
    });
    await syncFileLinks(db, existing.id, content, { now: stampMs, userId: run.userId });
    existing.version = version;
    return { outcome: 'replaced', id: existing.id };
  }
  const siblings = await tree.loadChildren(db, run.vaultIdFinal, parentId);
  const id = newId();
  await db
    .insertInto('vault_nodes', {
      id,
      vault_id: run.vaultIdFinal,
      parent_id: parentId,
      kind: 'file',
      name,
      name_key: nameKeyOf(name),
      protected: false,
      content,
      content_hash: hash,
      version: 1,
      mime: 'text/markdown',
      size: utf8ByteLength(content),
      storage_key: null,
      sha256: null,
      position: tree.nextPosition(siblings),
      created_at: stampMs,
      updated_at: stampMs,
      created_by: run.userId,
      updated_by: run.userId,
    })
    .execute();
  await insertFileVersion(db, {
    nodeId: id,
    version: 1,
    content,
    authorId: run.userId,
    source: 'import',
    tokenName: run.tokenName,
    now: stampMs,
  });
  await syncFileLinks(db, id, content, { now: stampMs, userId: run.userId });
  return { outcome: 'created', id };
}

/** Stores bytes as an attachment node (create or replace); the replaced
 * storage object is deleted after the update succeeded. An existing
 * Markdown node hit by the non-UTF-8 fallback (card V5 review round 1,
 * point 2) is turned into the attachment itself — the review decision is
 * "bend the file node into an attachment and overwrite": the node keeps its
 * id (backlinks survive), its text and content links are dropped, and under
 * the same parent the same name never appears twice. */
async function writeImportAttachment(
  db: VaultDb,
  tree: ImportTree,
  run: ImportJobRun,
  ctx: ServiceContext,
  parentId: string | null,
  name: string,
  bytes: Buffer,
  stampMs: number,
): Promise<{ outcome: 'created' | 'replaced'; id: string }> {
  const existing = tree.findChild(parentId, name);
  const objectKey = newId();
  const storageKey = `${run.tenantId}/${objectKey.slice(0, 2)}/${objectKey}`;
  const sniffed = await fileTypeFromBuffer(bytes.subarray(0, 4100));
  const mime = sniffed?.mime ?? 'application/octet-stream';
  const stored = await ctx.runtime.storage.put(storageKey, bytes);
  if (existing !== undefined && existing.kind === 'file') {
    await db
      .updateTable('vault_nodes')
      .set({
        kind: 'attachment',
        content: null,
        content_hash: null,
        mime,
        size: stored.size,
        storage_key: storageKey,
        sha256: stored.sha256,
        version: existing.version + 1,
        updated_at: stampMs,
        updated_by: run.userId,
      })
      .where('id', '=', existing.id)
      .execute();
    // outgoing links belonged to the dropped text; the old text stays
    // readable only through the version rows, as for every replaced file
    await syncFileLinks(db, existing.id, '', { now: stampMs, userId: run.userId });
    existing.kind = 'attachment';
    existing.storage_key = storageKey;
    return { outcome: 'replaced', id: existing.id };
  }
  if (existing !== undefined && existing.kind === 'attachment') {
    await db
      .updateTable('vault_nodes')
      .set({
        mime,
        size: stored.size,
        storage_key: storageKey,
        sha256: stored.sha256,
        updated_at: stampMs,
        updated_by: run.userId,
      })
      .where('id', '=', existing.id)
      .execute();
    if (existing.storage_key !== null && existing.storage_key !== storageKey) {
      await ctx.runtime.storage.delete(existing.storage_key).catch(() => undefined);
    }
    existing.storage_key = storageKey;
    return { outcome: 'replaced', id: existing.id };
  }
  const siblings = await tree.loadChildren(db, run.vaultIdFinal, parentId);
  const id = newId();
  await db
    .insertInto('vault_nodes', {
      id,
      vault_id: run.vaultIdFinal,
      parent_id: parentId,
      kind: 'attachment',
      name,
      name_key: nameKeyOf(name),
      protected: false,
      content: null,
      content_hash: null,
      version: 1,
      mime,
      size: stored.size,
      storage_key: storageKey,
      sha256: stored.sha256,
      position: tree.nextPosition(siblings),
      created_at: stampMs,
      updated_at: stampMs,
      created_by: run.userId,
      updated_by: run.userId,
    })
    .execute();
  return { outcome: 'created', id };
}

/** Writes one planned entry inside its own transaction, so a failure never
 * leaves a half node behind (card V5 task 5). */
async function importEntry(
  ctx: ServiceContext,
  archive: ZipArchive,
  run: ImportJobRun,
  tree: ImportTree,
  entry: PlannedEntry,
  counters: ImportCounters,
  written: string[],
): Promise<void> {
  const stampMs = entry.mtimeMs ?? ctx.now().getTime();
  const segments = entry.path.split('/');
  const parentSegments = segments.slice(0, -1);

  await ctx.db.transaction().execute(async (trx) => {
    const db = scoped(trx, run.tenantId);
    const parent = await ensureFolderChain(db, tree, run, parentSegments, stampMs);
    for (const createdPath of parent.created) {
      counters.folders += 1;
      written.push(createdPath);
    }
    if (entry.kind === 'folder') {
      const own = await ensureFolderChain(db, tree, run, segments, stampMs);
      for (const createdPath of own.created) {
        counters.folders += 1;
        written.push(createdPath);
      }
      return;
    }

    let name = entry.name;
    let existing = tree.findChild(parent.id, name);
    if (existing !== undefined && existing.kind !== entry.kind) {
      // A folder, file or attachment already sits at this exact name: the
      // policies never destroy a node of the other kind — it is a conflict.
      counters.conflicts += 1;
      counters.skipped += 1;
      return;
    }
    if (existing !== undefined) {
      if (run.conflict === 'skip') {
        counters.conflicts += 1;
        counters.skipped += 1;
        return;
      }
      if (run.conflict === 'keep-both') {
        const siblings = await tree.loadChildren(db, run.vaultIdFinal, parent.id);
        const taken = new Set(siblings.map((row) => importMatchKey(row.name)));
        name = uniqueName(name, (candidate) => taken.has(importMatchKey(candidate)));
        existing = undefined; // the renamed write below creates a new node
      }
    }

    const parentPrefix = joinUnder(run.folderPath, entry.parentPath);
    const relativePath = parentPrefix === '' ? name : `${parentPrefix}/${name}`;
    try {
      assertPathLength(relativePath);
    } catch {
      counters.skippedInvalid += 1;
      return;
    }

    if (entry.kind === 'file') {
      let bytes: Buffer;
      try {
        bytes = await readEntryBytes(archive, entry.entryName, run.maxUploadBytes);
      } catch (error) {
        if (error instanceof FileTooLargeError) {
          // declared size was honest or forged — either way this is exactly
          // the skip the check promised, not a reason to kill the job
          counters.tooLarge += 1;
          return;
        }
        throw error;
      }
      const text = decodeTextContent(bytes);
      if (text === null) {
        // A `.md` that cannot live in a text column keeps its bytes as an
        // attachment (files arrive unchanged or not at all).
        counters.nonUtf8 += 1;
        const res = await writeImportAttachment(
          db,
          tree,
          run,
          ctx,
          parent.id,
          name,
          bytes,
          stampMs,
        );
        if (res.outcome === 'replaced') {
          counters.replaced += 1;
        } else {
          counters.attachments += 1;
          tree.register(
            {
              id: res.id,
              parent_id: parent.id,
              kind: 'attachment',
              name,
              storage_key: null,
              version: 1,
              position: 0,
            },
            relativePath,
          );
        }
        written.push(relativePath);
        return;
      }
      if (utf8ByteLength(text) > MAX_FILE_BYTES) {
        counters.tooLarge += 1;
        return;
      }
      const res = await writeImportFile(db, tree, run, parent.id, name, text, stampMs);
      if (res.outcome === 'replaced') {
        counters.replaced += 1;
      } else {
        if (entry.name !== name) {
          counters.keptBoth += 1;
        } else {
          counters.files += 1;
        }
        tree.register(
          {
            id: res.id,
            parent_id: parent.id,
            kind: 'file',
            name,
            storage_key: null,
            version: 1,
            position: 0,
          },
          relativePath,
        );
      }
      written.push(relativePath);
      return;
    }

    let attachBytes: Buffer;
    try {
      attachBytes = await readEntryBytes(archive, entry.entryName, run.maxUploadBytes);
    } catch (error) {
      if (error instanceof FileTooLargeError) {
        counters.tooLarge += 1;
        return;
      }
      throw error;
    }
    const res = await writeImportAttachment(
      db,
      tree,
      run,
      ctx,
      parent.id,
      name,
      attachBytes,
      stampMs,
    );
    if (res.outcome === 'replaced') {
      counters.replaced += 1;
    } else {
      if (entry.name !== name) {
        counters.keptBoth += 1;
      } else {
        counters.attachments += 1;
      }
      tree.register(
        {
          id: res.id,
          parent_id: parent.id,
          kind: 'attachment',
          name,
          storage_key: null,
          version: 1,
          position: 0,
        },
        relativePath,
      );
    }
    written.push(relativePath);
  });
}

function joinUnder(folderPath: string, parentPath: string): string {
  if (parentPath === '') {
    return folderPath;
  }
  return folderPath === '' ? parentPath : `${folderPath}/${parentPath}`;
}

/** Full job body; throws on failure (the caller records and cleans up). */
async function executeImport(ctx: ServiceContext, run: ImportJobRun): Promise<void> {
  await setJob(ctx, run.tenantId, run.jobId, { status: 'running', stage: 'unpacking' });
  const archive = await openZipArchive(run.archivePath, { allowDirectoryEntries: true });
  let declared = 0;
  for (const entry of archive.entries.values()) {
    declared += entry.uncompressedSize;
    if (declared > run.restoreMaxBytes) {
      throw new ValidationError([
        {
          path: 'file',
          message: `the archive unpacks past ${run.restoreMaxBytes} bytes (import limit, same as backups)`,
        },
      ]);
    }
  }
  const plan = planArchive(archive);

  await ctx.db.transaction().execute(async (trx) => {
    const db = scoped(trx, run.tenantId);
    if (run.vaultId === null) {
      // New vault: created up front so the job row can lock on it; any
      // later failure removes it again (card V5 task 5).
      const takenRows = await db.selectFrom('vaults').select('key').execute();
      const key = firstFreeKey(run.vaultName, 'vault', new Set(takenRows.map((row) => row.key)));
      const positions = await db
        .selectFrom('vaults')
        .select('position')
        .where('deleted_at', 'is', null)
        .execute();
      const position =
        positions.length === 0
          ? POSITION_STEP
          : Math.max(...positions.map((row) => row.position)) + POSITION_STEP;
      const now = ctx.now().getTime();
      const id = newId();
      await db
        .insertInto('vaults', {
          id,
          key,
          name: run.vaultName,
          position,
          deleted_at: null,
          created_at: now,
          updated_at: now,
          created_by: run.userId,
          updated_by: run.userId,
        })
        .execute();
      run.createdVaultId = id;
      // Same transaction as the vault insert: an out-of-transaction write
      // would hit the vault_id foreign key before the row is visible.
      await scoped(trx, run.tenantId)
        .updateTable('vault_import_jobs')
        .set({ vault_id: id, updated_at: ctx.now().getTime() })
        .where('id', '=', run.jobId)
        .execute();
    }
    run.vaultIdFinal = run.vaultId ?? run.createdVaultId!;
  });

  const counters = emptyCounters();
  counters.total = plan.entries.length;
  counters.skippedMeta = plan.skippedMeta;
  counters.skippedInvalid = plan.skippedInvalid;
  const written: string[] = [];
  await setJob(ctx, run.tenantId, run.jobId, {
    stage: 'importing',
    counts_json: JSON.stringify(reportOf(counters, written)),
  });

  const tree = new ImportTree(
    (await scoped(ctx.db, run.tenantId)
      .selectFrom('vault_nodes')
      .select(['id', 'parent_id', 'kind', 'name', 'storage_key', 'version', 'position'])
      .where('vault_id', '=', run.vaultIdFinal)
      .where('deleted_at', 'is', null)
      .execute()) as TreeRow[],
  );

  // Progress and the written-path list persist after EVERY entry, so a job
  // that breaks mid-way still reports exactly what landed (card V5 task 5).
  for (const entry of plan.entries) {
    counters.processed += 1;
    if (entry.kind === 'skipped') {
      continue;
    }
    // Same cap the check applied (task 1 promises a skip, not a failure):
    // an entry over the per-file limit is counted and left out, never read.
    if (entry.kind !== 'folder') {
      const cap =
        entry.kind === 'file' ? Math.min(run.maxUploadBytes, MAX_FILE_BYTES) : run.maxUploadBytes;
      if (entry.size > cap) {
        counters.tooLarge += 1;
        continue;
      }
    }
    await importEntry(ctx, archive, run, tree, entry, counters, written);
    await setJob(ctx, run.tenantId, run.jobId, {
      counts_json: JSON.stringify(reportOf(counters, written)),
    });
  }

  await setJob(ctx, run.tenantId, run.jobId, { stage: 'finalizing' });
  await ctx.db.transaction().execute(async (trx) => {
    // Links resolve after all files are in (card V5 task 4).
    await reresolveVaultLinks(scoped(trx, run.tenantId), run.vaultIdFinal);
  });
  await setJob(ctx, run.tenantId, run.jobId, {
    status: 'succeeded',
    stage: 'done',
    counts_json: JSON.stringify(reportOf(counters, written)),
  });
}

/** Removes everything a failed new-vault import left behind. */
async function rollbackNewVault(ctx: ServiceContext, run: ImportJobRun): Promise<void> {
  if (run.createdVaultId === null) {
    return;
  }
  const db = scoped(ctx.db, run.tenantId);
  const keys = await db
    .selectFrom('vault_nodes')
    .select(['storage_key'])
    .where('vault_id', '=', run.createdVaultId)
    .where('storage_key', 'is not', null)
    .execute();
  for (const row of keys) {
    if (row.storage_key !== null) {
      await ctx.runtime.storage.delete(row.storage_key).catch(() => undefined);
    }
  }
  await db.deleteFrom('vault_nodes').where('vault_id', '=', run.createdVaultId).execute();
  await db.deleteFrom('vaults').where('id', '=', run.createdVaultId).execute();
}

function startImportJob(run: ImportJobRun, ctx: ServiceContext): void {
  void executeImport(ctx, run)
    .catch(async (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      let rolledBack = false;
      try {
        if (run.createdVaultId !== null) {
          await rollbackNewVault(ctx, run);
          rolledBack = true;
        }
      } catch {
        // The recorded report still describes the attempt.
      }
      try {
        const row = await scoped(ctx.db, run.tenantId)
          .selectFrom('vault_import_jobs')
          .select('counts_json')
          .where('id', '=', run.jobId)
          .executeTakeFirst();
        const report = parseReport(row?.counts_json ?? null);
        await setJob(ctx, run.tenantId, run.jobId, {
          status: 'failed',
          log: message.slice(0, 2000),
          counts_json: JSON.stringify(
            reportOf(countersFrom(report), report.written ?? [], rolledBack),
          ),
        });
      } catch {
        // The job row keeps whatever progress was last saved.
      }
    })
    .finally(() => {
      void rm(run.archivePath, { force: true }).catch(() => undefined);
    });
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

const archiveFileSchema = z.custom<{
  filename: string;
  mimeType: string;
  path: string;
  bytes: number;
}>();

const targetFields = {
  /** Existing vault (id, key or name); omit to import into a new vault. */
  vaultId: z.string().min(1).max(64).optional(),
  /** Folder inside the vault the archive lands in; '' means the root. */
  folderPath: z.string().max(1000).default(''),
  conflict: z.enum(CONFLICT_MODES).default('skip'),
};

const checkInput = z.object({ file: archiveFileSchema, ...targetFields });

const sampleList = z.array(z.string());

const checkOutput = z.object({
  entries: z.number().int(),
  files: z.number().int(),
  folders: z.number().int(),
  attachments: z.number().int(),
  skipped: z.object({
    meta: z.number().int(),
    invalid: z.number().int(),
    duplicate: z.number().int(),
  }),
  totalBytes: z.number().int(),
  conflicts: z.object({ count: z.number().int(), sample: sampleList }),
  kindMismatch: z.object({ count: z.number().int(), sample: sampleList }),
  brokenLinks: z.object({ count: z.number().int(), sample: sampleList }),
  nonUtf8: z.object({ count: z.number().int(), sample: sampleList }),
  tooLarge: z.object({ count: z.number().int(), sample: sampleList }),
  datesPresent: z.boolean(),
});

export const vaultsImportCheckService = defineService({
  name: 'vaults.import_check',
  description:
    'Check a ZIP archive (an Obsidian-style folder export) against a vault import target WITHOUT ' +
    'writing anything: counts of files, folders and attachments, skipped entries, name conflicts, ' +
    'links that would stay broken, non-UTF-8 Markdown and oversized files. Over MCP the archive ' +
    'arrives as { file: { filename, mimeType, dataBase64 } }; the backup size cap applies. ' +
    'Example: {"file":{...},"vaultId":"team-notes","folderPath":"imported"}',
  input: checkInput,
  output: checkOutput,
  permission: { action: 'authenticated' },
  http: {
    method: 'POST',
    path: '/api/vaults/import-check',
    multipart: true,
    multipartToTemp: true,
  },
  readOnly: true,
  mcp: { tool: 'vault_import_check' },
  handler: async (ctx, input) => {
    requireUser(ctx);
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    try {
      return await runImportCheck(ctx, tenantId, input);
    } finally {
      // The route staged the upload; a check keeps nothing.
      await rm(input.file.path, { force: true }).catch(() => undefined);
    }
  },
});

async function runImportCheck(
  ctx: ServiceContext,
  tenantId: string,
  input: z.infer<typeof checkInput>,
): Promise<z.infer<typeof checkOutput>> {
  let archive: ZipArchive;
  try {
    archive = await openZipArchive(input.file.path, { allowDirectoryEntries: true });
  } catch (error) {
    throw new ValidationError([
      {
        path: 'file',
        message: `the upload is not a readable ZIP archive: ${error instanceof Error ? error.message : String(error)}`,
      },
    ]);
  }
  let declared = 0;
  for (const entry of archive.entries.values()) {
    declared += entry.uncompressedSize;
    if (declared > ctx.runtime.restoreMaxBytes) {
      throw new ValidationError([
        {
          path: 'file',
          message: `the archive unpacks past ${ctx.runtime.restoreMaxBytes} bytes (import limit, same as backups)`,
        },
      ]);
    }
  }
  const plan = planArchive(archive);

  // Existing target content (only when importing into a vault).
  const rootPath = input.folderPath;
  const existingByPath = new Map<string, 'folder' | 'file' | 'attachment'>();

  // Card V5 task 4: the check must promise exactly what the job will
  // deliver, so broken links are decided by the REAL resolver of spec 13 §7
  // over a simulated index — same shape reresolveVaultLinks() will see
  // after the import (stored names NFC, paths from the vault root).
  type PlanNode = VaultLinkIndex['nodes'] extends Map<string, infer N> ? N : never;
  const planNodes = new Map<string, PlanNode>();
  const planByPath = new Map<string, PlanNode[]>();
  const planByName = new Map<string, PlanNode[]>();
  const addPlanNode = (
    id: string,
    kind: 'folder' | 'file' | 'attachment',
    fullPath: string,
    name: string,
  ): void => {
    const node = { id, parentId: null, kind, name, path: fullPath } as PlanNode;
    planNodes.set(id, node);
    const pathKey = fullPath.toLowerCase();
    planByPath.set(pathKey, [...(planByPath.get(pathKey) ?? []), node]);
    const nameKey = importMatchKey(name);
    planByName.set(nameKey, [...(planByName.get(nameKey) ?? []), node]);
  };

  if (input.vaultId !== undefined) {
    const vault = await resolveVaultRef(ctx, tenantId, input.vaultId);
    await requireVaultRole(ctx, vault.id, 'reader');
    await resolveFolderPath(scoped(ctx.db, tenantId), vault.id, input.folderPath);
    const db = scoped(ctx.db, tenantId);
    const rows = await db
      .selectFrom('vault_nodes')
      .select(['id', 'parent_id', 'kind', 'name'])
      .where('vault_id', '=', vault.id)
      .where('deleted_at', 'is', null)
      .execute();
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const row of rows) {
      const parts: string[] = [row.name];
      let parent = row.parent_id === null ? undefined : byId.get(row.parent_id);
      while (parent !== undefined) {
        parts.unshift(parent.name);
        parent = parent.parent_id === null ? undefined : byId.get(parent.parent_id);
      }
      const path = parts.join('/').normalize('NFC').toLowerCase();
      existingByPath.set(path, row.kind);
      addPlanNode(`existing:${row.id}`, row.kind, path, row.name);
    }
  }

  // Planned entries are candidates too — links resolve against what the
  // vault looks like once the import is through.
  for (const entry of plan.entries) {
    if (entry.kind === 'skipped') {
      continue;
    }
    const full = joinUnder(rootPath, entry.path).normalize('NFC');
    addPlanNode(`planned:${entry.entryName}`, entry.kind, full, full.split('/').pop() ?? full);
  }
  const planIndex: VaultLinkIndex = { nodes: planNodes, byPath: planByPath, byName: planByName };
  // Mirror of reresolveVaultLinks(): a stored row has no via, only the
  // written text decides whether a relative resolution was demanded.
  const viaAsReresolved = (target: string): 'md' | 'wiki' =>
    target.startsWith('./') || target.startsWith('../') ? 'md' : 'wiki';

  const conflicts: string[] = [];
  const kindMismatch: string[] = [];
  let conflictCount = 0;
  let mismatchCount = 0;
  for (const entry of plan.entries) {
    if (entry.kind === 'skipped') {
      continue;
    }
    const full = joinUnder(rootPath, entry.path);
    const kind = existingByPath.get(full.toLowerCase());
    if (kind === undefined) {
      continue;
    }
    if (kind === 'folder' && entry.kind === 'folder') {
      continue; // folders merge
    }
    if (kind === 'folder' || entry.kind === 'folder') {
      mismatchCount += 1;
      if (kindMismatch.length < 50) kindMismatch.push(full);
    } else {
      conflictCount += 1;
      if (conflicts.length < 50) conflicts.push(full);
    }
  }

  const resolvesAfterImport = (
    folderPath: string,
    target: string,
    anchor: string | null,
  ): boolean =>
    resolveWrittenTarget(planIndex, folderPath, {
      // the comparison of the card's NFC rule: stored names arrive NFC, so
      // the plan looks the target up in its NFC form (file text untouched)
      target: target.normalize('NFC'),
      anchor,
      via: viaAsReresolved(target),
    }) !== null;

  const brokenLinks: string[] = [];
  const nonUtf8: string[] = [];
  const tooLarge: string[] = [];
  let brokenCount = 0;
  // the sample list caps at 50, the count does not (card task 1 wants the
  // real number of files that will not import)
  let nonUtf8Count = 0;
  let tooLargeCount = 0;
  for (const entry of plan.entries) {
    if (entry.kind !== 'file' && entry.kind !== 'attachment') {
      continue;
    }
    const sizeCap =
      entry.kind === 'file'
        ? Math.min(ctx.runtime.maxUploadBytes, MAX_FILE_BYTES)
        : ctx.runtime.maxUploadBytes;
    if (entry.size > sizeCap) {
      tooLargeCount += 1;
      if (tooLarge.length < 50) tooLarge.push(entry.path);
      continue;
    }
    if (entry.kind !== 'file') {
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await readEntryBytes(archive, entry.entryName, ctx.runtime.maxUploadBytes);
    } catch (error) {
      if (error instanceof FileTooLargeError) {
        // forged declared size: the entry unpacks past the cap, same skip
        tooLargeCount += 1;
        if (tooLarge.length < 50) tooLarge.push(entry.path);
        continue;
      }
      throw error;
    }
    const text = decodeTextContent(bytes);
    if (text === null) {
      nonUtf8Count += 1;
      if (nonUtf8.length < 50) nonUtf8.push(entry.path);
      continue;
    }
    const sourceFolder = entry.path.includes('/')
      ? joinUnder(rootPath, entry.path.slice(0, entry.path.lastIndexOf('/'))).normalize('NFC')
      : rootPath;
    for (const link of extractWrittenLinks(text)) {
      if (!resolvesAfterImport(sourceFolder, link.target, link.anchor)) {
        brokenCount += 1;
        if (brokenLinks.length < 50) brokenLinks.push(`${entry.path} -> ${link.target}`);
      }
    }
  }

  return {
    entries: archive.entries.size,
    files: plan.files,
    folders: plan.folders,
    attachments: plan.attachments,
    skipped: {
      meta: plan.skippedMeta,
      invalid: plan.skippedInvalid,
      duplicate: plan.duplicates.length,
    },
    totalBytes: plan.totalBytes,
    conflicts: { count: conflictCount, sample: conflicts },
    kindMismatch: { count: mismatchCount, sample: kindMismatch },
    brokenLinks: { count: brokenCount, sample: brokenLinks },
    nonUtf8: { count: nonUtf8Count, sample: nonUtf8 },
    tooLarge: { count: tooLargeCount, sample: tooLarge },
    datesPresent: plan.datesPresent,
  };
}

const importInput = z.object({
  file: archiveFileSchema,
  ...targetFields,
  /** Name for the vault created when vaultId is omitted. */
  name: z.string().min(1).max(200).optional(),
});

const importOutput = z.object({ job_id: idSchema });

export const vaultsImportService = defineService({
  name: 'vaults.import',
  description:
    'Import a ZIP archive into a vault: an existing vault (vaultId, optional folderPath) or a new ' +
    'one (omit vaultId; optionally name it with name — needs tenant administration). Markdown ' +
    'files arrive byte-for-byte, every other file becomes an attachment, .obsidian/.trash/.git/' +
    '.DS_Store/__MACOSX/Thumbs.db are skipped and archive dates become file dates. Existing files ' +
    'follow conflict=skip|replace|keep-both (default skip). Starts a background job; poll it with ' +
    'vault_import_status. Run vault_import_check first. Over MCP the archive arrives as ' +
    '{ file: { filename, mimeType, dataBase64 } }. ' +
    'Example: {"file":{...},"vaultId":"team-notes","conflict":"replace"}',
  input: importInput,
  output: importOutput,
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/vaults/import', multipart: true, multipartToTemp: true },
  mcp: { tool: 'vault_import' },
  handler: async (ctx, input) => {
    const user = requireUser(ctx);
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);

    let vaultId: string | null = null;
    let folderId: string | null = null;
    if (input.vaultId !== undefined) {
      const vault = await resolveVaultRef(ctx, tenantId, input.vaultId);
      const folder = await resolveFolderPath(scoped(ctx.db, tenantId), vault.id, input.folderPath);
      await requireVaultWrite(ctx, tenantId, vault.id, folder.id);
      vaultId = vault.id;
      folderId = folder.id;
    } else if (user.tenantRole !== 'admin') {
      throw new ForbiddenError('Importing into a new vault requires tenant administration');
    }
    const vaultName =
      input.name ?? (input.file.filename.replace(/\.zip$/i, '') || 'Imported vault');

    const jobId = newId();
    const stagedDir = join(ctx.runtime.dataDir, 'backups', 'incoming');
    const stagedPath = join(stagedDir, `vault-import-${jobId}.zip`);
    await mkdir(stagedDir, { recursive: true });
    try {
      await copyFile(input.file.path, stagedPath);
    } finally {
      await rm(input.file.path, { force: true }).catch(() => undefined);
    }

    try {
      await scoped(ctx.db, tenantId)
        .insertInto('vault_import_jobs', {
          id: jobId,
          vault_id: vaultId,
          status: 'queued',
          stage: 'unpacking',
          log: null,
          counts_json: JSON.stringify(reportOf(emptyCounters(), [])),
          created_by: user.id,
          created_at: ctx.now().getTime(),
          updated_at: ctx.now().getTime(),
        })
        .execute();
    } catch {
      await rm(stagedPath, { force: true }).catch(() => undefined);
      throw new ConflictError('Another import is already running for this vault');
    }

    const run: ImportJobRun = {
      jobId,
      tenantId,
      userId: user.id,
      tokenName: ctx.tokenName ?? null,
      vaultId,
      folderId,
      folderPath: vaultId === null ? '' : input.folderPath,
      vaultIdFinal: vaultId ?? '',
      createdVaultId: null,
      vaultName,
      conflict: input.conflict,
      archivePath: stagedPath,
      maxUploadBytes: ctx.runtime.maxUploadBytes,
      restoreMaxBytes: ctx.runtime.restoreMaxBytes,
    };
    startImportJob(run, ctx);
    return { job_id: jobId };
  },
});

const statusInput = z.object({ jobId: idSchema });

const statusOutput = z.object({
  job_id: idSchema,
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  stage: z.string(),
  vault_id: z.string().nullable(),
  processed: z.number().int(),
  total: z.number().int(),
  files: z.number().int(),
  folders: z.number().int(),
  attachments: z.number().int(),
  skipped: z.number().int(),
  conflicts: z.number().int(),
  replaced: z.number().int(),
  kept_both: z.number().int(),
  non_utf8: z.number().int(),
  too_large: z.number().int(),
  written_paths: z.array(z.string()),
  written_more: z.boolean(),
  rolled_back: z.boolean(),
  error: z.string().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});

export const vaultsImportStatusService = defineService({
  name: 'vaults.import_status',
  description:
    'Status, progress and the written-path report of a vault import job started by vault_import.',
  input: statusInput,
  output: statusOutput,
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/vaults/import/:jobId' },
  mcp: { tool: 'vault_import_status' },
  handler: async (ctx, input) => {
    requireUser(ctx);
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    const job = await scoped(ctx.db, tenantId)
      .selectFrom('vault_import_jobs')
      .selectAll()
      .where('id', '=', input.jobId)
      .executeTakeFirst();
    if (job === undefined) {
      throw new NotFoundError('Import job not found');
    }
    const report = parseReport(job.counts_json);
    const counters = countersFrom(report);
    return {
      job_id: job.id,
      status: job.status as 'queued' | 'running' | 'succeeded' | 'failed',
      stage: job.stage,
      vault_id: job.vault_id ?? null,
      processed: counters.processed,
      total: counters.total,
      files: counters.files,
      folders: counters.folders,
      attachments: counters.attachments,
      skipped: counters.skipped + counters.skippedMeta + counters.skippedInvalid,
      conflicts: counters.conflicts,
      replaced: counters.replaced,
      kept_both: counters.keptBoth,
      non_utf8: counters.nonUtf8,
      too_large: counters.tooLarge,
      written_paths: report.written ?? [],
      written_more: report.writtenTruncated ?? false,
      rolled_back: report.rolledBack ?? false,
      error: job.log,
      created_at: Number(job.created_at),
      updated_at: Number(job.updated_at),
    };
  },
});

export const vaultArchiveImportServices: readonly AnyServiceDefinition[] = [
  vaultsImportCheckService,
  vaultsImportService,
  vaultsImportStatusService,
];
