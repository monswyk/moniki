/**
 * Restore engine (card BR2, docs/spec/11-backup-restore.md sections 5 and 7).
 *
 * The service layer (`src/server/services/backup/restore.ts`) drives these
 * building blocks: `validateRestoreArchive` (everything that must pass
 * before any change), `stageRestoreUpload` (staging directory of spec 11
 * section 7 point 1), `planRestore`/`executeRestore` (principal matching and
 * the single database transaction) and the attachment staging of spec 11
 * section 7 point 6.
 *
 * Doctrine that shapes this file:
 * - The archive entry list comes from `manifest.json`, never from scanning
 *   the ZIP; unsafe or unknown paths abort validation.
 * - Validation is strictly read-only: an archive that fails anywhere leaves
 *   the instance untouched.
 * - Memory stays bounded (spec 11 section 8): entries are streamed and
 *   hashed while read. Only the bounded principal/membership row sets are
 *   materialised; content entities are inserted while streaming.
 * - All tenant-table access goes through `scoped()` (rule g). `users` and
 *   `tenants` are instance-level tables that `scoped()` deliberately
 *   excludes (docs/spec/03); an instance- or tenant-scope restore
 *   legitimately touches them across tenants.
 */
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';

import { discardLiveDocuments } from '../collab/live.js';
import { parseStoredJson, tenantSettingsSchema } from '../../shared/preferences/schema.js';
import { scoped, type TenantScopedTable } from '../db/repositories/scoped.js';
import type { Database } from '../db/schema.js';
import type { StorageAdapter } from '../storage/types.js';
import { ValidationError } from '../services/errors.js';
import { AUTHOR_COLUMNS, buildScopeSubtreeSubs } from './archive.js';
import type { ResolvedBackupScope } from './scope.js';
import {
  BACKUP_ENTITIES,
  entitiesRequiredForFormat,
  BackupRowValueError,
  deserializeRow,
  type BackupEntityDef,
} from './entities.js';
import { normalizeLegacyArchive } from './legacy.js';
import type { BackupManifest, BackupScopeType } from './format.js';
import { parseBackupManifest, validateEntityRow } from './validate.js';
import { entryStream, openZipArchive, scanZipEntry } from './zip-reader.js';

/** The format version this build can restore (spec 11 section 9). Version 2
 * (card V11) added the vault entities and the readable `vault-files/` tree;
 * version 1 archives stay restorable and leave the vaults of the target
 * untouched — an archive without vault data never deletes vaults. */
export const SUPPORTED_RESTORE_FORMAT_VERSION = 2;

/** Directories under the data directory (spec 11 section 7:
 * `/data/backups/incoming/<upload-id>/` and `/data/backups/pre-restore/`). */
export const INCOMING_SUBDIR = 'backups/incoming';
export const PRE_RESTORE_SUBDIR = 'backups/pre-restore';
/** Pre-restore archives kept before the oldest is deleted (card BR2). */
export const PRE_RESTORE_KEEP = 5;
/** Staged uploads older than this are swept (spec 11 section 7 point 1). */
export const STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const ENTITY_BY_KEY = new Map(BACKUP_ENTITIES.map((def) => [def.key, def]));
const MANIFEST_ENTRY = 'manifest.json';
const DATA_PREFIX = 'data/';
const ATTACHMENT_PREFIX = 'attachments/';
/** Readable vault tree prefix (spec 11 section 2.3, card V11). Checksummed
 * like every declared entry, but never read back — restore is NDJSON-only. */
const READABLE_PREFIX = 'vault-files/';
/** The manifest is small by contract; cap the streaming read anyway. */
const MANIFEST_MAX_BYTES = 4 * 1024 * 1024;

/** Object-reference columns per entity (column, referenced entity key) — the
 * same columns `entities.ts`/`archive.ts` use for the export traversal. The
 * object-closure gate below instance scope requires every non-null reference
 * to resolve inside the archive (spec 11 section 7 point 2; BR2 review round
 * 2, fund 5). Deliberately not listed: `books.cover_attachment_id` (a display
 * pointer the traversal never follows — a cover attachment outside the subtree
 * is a legitimate export state) and the grant principals, which
 * `checkPrincipalClosure` already closes. */
const OBJECT_REFERENCE_COLUMNS: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> =
  {
    projects: [['space_id', 'spaces']],
    books: [['project_id', 'projects']],
    chapters: [['book_id', 'books']],
    pages: [
      ['book_id', 'books'],
      ['chapter_id', 'chapters'],
      ['parent_page_id', 'pages'],
    ],
    page_versions: [['page_id', 'pages']],
    comments: [
      ['page_id', 'pages'],
      ['parent_comment_id', 'comments'],
    ],
    attachments: [['page_id', 'pages']],
    vault_settings: [['tenant_id', 'tenants']],
    vault_nodes: [
      ['vault_id', 'vaults'],
      ['parent_id', 'vault_nodes'],
    ],
    vault_file_versions: [['node_id', 'vault_nodes']],
    vault_links: [['from_node_id', 'vault_nodes']],
  };

/** `permissions.object_type` value -> entity key (the schema enum). */
const PERMISSION_OBJECT_ENTITIES: Readonly<Record<string, string>> = {
  space: 'spaces',
  project: 'projects',
  book: 'books',
  vault: 'vaults',
};

/** Per node scope type: the manifest target's root entity and the
 * parent-reference columns of its root row. Those may point at the existing
 * ancestor outside the archive (spec 11 section 7 point 5 recreates the node
 * at `scope.path`'s parent); every other row must stay closed. */
const ROOT_PARENT_REFS: Readonly<
  Record<'space' | 'project' | 'book', { entity: string; columns: readonly string[] }>
> = {
  space: { entity: 'spaces', columns: [] },
  project: { entity: 'projects', columns: ['space_id'] },
  book: { entity: 'books', columns: ['project_id'] },
};

/** Issues turn into the shared 400 shape; the path groups them for the UI
 * (card BR3 renders `archive` issues as plain-word validation errors). */
function invalidRestore(issues: string[]): ValidationError {
  return new ValidationError(issues.map((message) => ({ path: 'archive', message })));
}

/** NDJSON line accumulator: feeds raw chunks, yields complete lines. */
class NdjsonLines {
  private buffer = '';

  push(chunk: Buffer): string[] {
    const lines = (this.buffer + chunk.toString('utf8')).split('\n');
    this.buffer = lines.pop() ?? '';
    return lines;
  }

  /** The unterminated tail of the file, if any — BR1 always terminates with
   * LF, so a bare tail means a truncated entry. */
  tail(): string | null {
    return this.buffer.length > 0 ? this.buffer : null;
  }
}

/**
 * The full validation of spec 11 section 7 point 2 over a staged archive.
 * Throws a `ValidationError` naming every problem found; returns the parsed
 * manifest otherwise. Strictly read-only.
 */
export async function validateRestoreArchive(
  archivePath: string,
  restoreMaxBytes: number,
): Promise<BackupManifest> {
  // Card S1: archives written before the organization->space rename keep
  // restoring — the staged copy is normalized once so every pass below sees
  // only the current format (src/server/backup/legacy.ts).
  try {
    await normalizeLegacyArchive(archivePath, restoreMaxBytes);
  } catch (error) {
    throw invalidRestore([
      `the staged archive could not be converted from the old format: ${(error as Error).message}`,
    ]);
  }
  let archive;
  try {
    archive = await openZipArchive(archivePath);
  } catch (error) {
    throw invalidRestore([`the upload is not a readable zip archive: ${(error as Error).message}`]);
  }
  const totalUncompressed = [...archive.entries.values()].reduce(
    (sum, entry) => sum + entry.uncompressedSize,
    0,
  );
  if (totalUncompressed > restoreMaxBytes) {
    throw invalidRestore([
      `the archive unpacks to ${totalUncompressed} bytes, over the restore limit of ${restoreMaxBytes} bytes`,
    ]);
  }
  if (!archive.entries.has(MANIFEST_ENTRY)) {
    throw invalidRestore([`the archive does not contain ${MANIFEST_ENTRY}`]);
  }
  let manifestText = '';
  const manifestScan = await scanZipEntry(archive, MANIFEST_ENTRY, {
    maxUncompressed: MANIFEST_MAX_BYTES,
    onChunk: (chunk) => {
      manifestText += chunk.toString('utf8');
    },
  });
  if (manifestScan.bytes === 0) {
    throw invalidRestore([`${MANIFEST_ENTRY} is empty`]);
  }
  const parsed = parseBackupManifest(manifestText);
  if (!parsed.ok) {
    throw invalidRestore(parsed.errors);
  }
  const manifest = parsed.manifest;
  if (manifest.format_version > SUPPORTED_RESTORE_FORMAT_VERSION) {
    throw invalidRestore([
      `the archive uses format_version ${manifest.format_version}; this instance supports version ${SUPPORTED_RESTORE_FORMAT_VERSION}`,
    ]);
  }
  // Tenant boundary gate (spec 11 section 7 point 2; BR2 review round 1):
  // below instance scope an archive may only ever carry rows of its own
  // tenant. The manifest is attacker-controlled bytes until this gate has
  // spoken, and the write binder in insertEntityFile/upsertGroups comes from
  // the row data, so the bound must be pinned here — before anything
  // changes. The reference tenant comes from the manifest's own scope: tenant
  // scope names itself, node scopes name their tenant in `scope.path`. That
  // claim is itself only trustworthy because the service layer verifies it
  // against the database: requireRestorePermission pins the claimed tenant and
  // [type, id] path against the resolved scope, in both handlers and in the
  // job, before staging or execution (BR2 review round 2, fund 4);
  // requireTargetMatchesManifest pins the chosen target to the manifest.
  // Legitimate BR1 archives never violate any of this: archive.ts reads node
  // and tenant content exclusively through scoped(db, scopeTenant).
  const scopeTenant = manifestTargetTenant(manifest);
  const problems: string[] = [];
  if (manifest.scope.type !== 'instance' && scopeTenant === null) {
    problems.push('the manifest path does not name the tenant this archive belongs to');
  }
  // Object-closure collection (BR2 review round 2, fund 5; resolved after the
  // file scan below). Below instance scope every object reference of a row
  // must resolve to an object the archive itself carries; the ids and the
  // references are gathered during the single streaming pass so memory stays
  // at id-set size (spec 11 section 8).
  const idsInArchive = new Map<string, Set<string>>();
  const objectRefs: Array<{ where: string; label: string; targetKey: string; target: string }> = [];
  const rootRef =
    manifest.scope.type === 'space' ||
    manifest.scope.type === 'project' ||
    manifest.scope.type === 'book'
      ? ROOT_PARENT_REFS[manifest.scope.type]
      : null;
  const collectObjectRefs = (key: string, row: Record<string, unknown>, where: string): void => {
    const rowId = row.id;
    if (typeof rowId === 'string') {
      const bucket = idsInArchive.get(key) ?? new Set<string>();
      bucket.add(rowId);
      idsInArchive.set(key, bucket);
    }
    const isRootRow = rootRef !== null && key === rootRef.entity && rowId === manifest.scope.id;
    for (const [column, targetKey] of OBJECT_REFERENCE_COLUMNS[key] ?? []) {
      if (isRootRow && rootRef!.columns.includes(column)) {
        continue;
      }
      const target = row[column];
      if (typeof target === 'string' && target.length > 0) {
        objectRefs.push({ where, label: targetKey, targetKey, target });
      }
    }
    if (key === 'permissions') {
      const objectType = row.object_type;
      const target = row.object_id;
      if (typeof objectType === 'string' && typeof target === 'string' && target.length > 0) {
        const targetKey = PERMISSION_OBJECT_ENTITIES[objectType];
        if (targetKey !== undefined) {
          objectRefs.push({ where, label: objectType, targetKey, target });
        }
      }
    }
  };
  // The manifest must declare exactly the archive's file entries.
  const declared = new Map<string, { bytes: number; sha256: string }>();
  for (const file of manifest.files) {
    if (
      !file.path.startsWith(DATA_PREFIX) &&
      !file.path.startsWith(ATTACHMENT_PREFIX) &&
      !file.path.startsWith(READABLE_PREFIX)
    ) {
      problems.push(`the manifest lists an unknown path "${file.path}"`);
      continue;
    }
    if (declared.has(file.path)) {
      problems.push(`the manifest lists "${file.path}" twice`);
      continue;
    }
    declared.set(file.path, { bytes: file.bytes, sha256: file.sha256 });
  }
  for (const name of archive.entries.keys()) {
    if (name !== MANIFEST_ENTRY && !declared.has(name)) {
      problems.push(`the archive holds an entry the manifest does not declare: "${name}"`);
    }
  }
  // Manifest entity counts must agree with the declared file records, and
  // every known entity must be covered by the manifest at all.
  for (const [key, count] of Object.entries(manifest.entities)) {
    const file = manifest.files.find(
      (f) => f.path === `${DATA_PREFIX}${key}.ndjson` && f.records === count,
    );
    if (file === undefined) {
      problems.push(`manifest entities.${key} = ${count} has no matching file record`);
    }
  }
  for (const key of entitiesRequiredForFormat(manifest.format_version)) {
    if (!(key in manifest.entities)) {
      problems.push(`the manifest says nothing about entity "${key}"`);
    }
  }
  if (problems.length > 0) {
    throw invalidRestore(problems);
  }

  // Every declared file: present, right size, right sha256. NDJSON files are
  // additionally schema-validated line by line with record counting.
  for (const file of manifest.files) {
    const entry = archive.entries.get(file.path);
    if (entry === undefined) {
      problems.push(`the archive does not contain "${file.path}"`);
      continue;
    }
    const isData = file.path.startsWith(DATA_PREFIX);
    const entityKey = isData ? file.path.slice(DATA_PREFIX.length).replace(/\.ndjson$/, '') : null;
    const entity = entityKey === null ? undefined : ENTITY_BY_KEY.get(entityKey);
    if (isData && entity === undefined) {
      problems.push(`"${file.path}" is not a known NDJSON data file`);
      continue;
    }
    // Spec 11 section 7 point 2 zip-bomb guard: at most the declared size
    // plus one percent may unpack.
    const maxUncompressed = file.bytes + Math.ceil(file.bytes * 0.01);
    let lines = 0;
    const ndjson = new NdjsonLines();
    const checkLine = (line: string): void => {
      lines += 1;
      if (entity === undefined) {
        return;
      }
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        problems.push(`"${file.path}" line ${lines} is not valid JSON`);
        return;
      }
      const checked = validateEntityRow(entity.key, value);
      if (!checked.ok) {
        problems.push(...checked.errors.slice(0, 3));
      } else if (manifest.scope.type !== 'instance') {
        // Tenant boundary gate, row by row (BR2 review round 1, fund 1):
        // a crafted entry file must never route content into another
        // tenant, add tenants below instance scope, or write tenant
        // memberships below tenant scope (a node restore's only membership
        // is the `role: user` row ensureCreatedUserMemberships adds itself).
        if (entity.key === 'tenants') {
          // A tenant-scope archive legitimately carries exactly one tenant:
          // its own scope tenant (spec 11 section 3).
          if (manifest.scope.type !== 'tenant' || checked.row.id !== manifest.scope.id) {
            problems.push(
              `"${file.path}" line ${lines} carries a tenant other than the archive's own scope tenant`,
            );
          }
        } else if (manifest.scope.type !== 'tenant' && entity.key === 'tenant_members') {
          problems.push(
            `"${file.path}" line ${lines} carries a tenant membership, but archives below tenant scope never contain memberships`,
          );
        } else if (manifest.scope.type !== 'tenant' && entity.key === 'vault_settings') {
          // (instance archives were handled by the first branch — they may
          // carry per-tenant switches, card V11)
          problems.push(
            `"${file.path}" line ${lines} carries a vault settings switch, but archives below tenant scope never contain switches`,
          );
        } else {
          const rowTenant = checked.row.tenant_id;
          if (typeof rowTenant === 'string' && rowTenant !== scopeTenant) {
            problems.push(
              `"${file.path}" line ${lines} belongs to tenant "${rowTenant}", but this archive belongs to tenant "${scopeTenant}"`,
            );
          }
        }
        collectObjectRefs(entity.key, checked.row, `"${file.path}" line ${lines}`);
      }
    };
    try {
      const scan = await scanZipEntry(archive, file.path, {
        maxUncompressed,
        onChunk: isData
          ? (chunk) => {
              for (const line of ndjson.push(chunk)) {
                if (line.length > 0) {
                  checkLine(line);
                }
              }
            }
          : undefined,
      });
      if (isData) {
        const tail = ndjson.tail();
        if (tail !== null) {
          checkLine(tail);
          problems.push(`"${file.path}" does not end with a newline`);
        }
        if (lines !== file.records) {
          problems.push(
            `"${file.path}" holds ${lines} records, the manifest declares ${file.records}`,
          );
        }
      }
      if (scan.bytes !== file.bytes) {
        problems.push(
          `"${file.path}" unpacks to ${scan.bytes} bytes, the manifest declares ${file.bytes}`,
        );
      }
      if (scan.sha256 !== file.sha256) {
        problems.push(`"${file.path}" does not match its manifest sha256`);
      }
    } catch (error) {
      problems.push(`"${file.path}" cannot be read: ${(error as Error).message}`);
    }
  }
  if (problems.length > 0) {
    throw invalidRestore(problems);
  }
  // Object-closure gate (spec 11 section 7 point 2; BR2 review round 2,
  // fund 5): below instance scope every object reference of an archive row
  // must resolve to an object the archive itself carries. A legitimate BR1
  // export satisfies this by construction — archive.ts reads grants only via
  // `grantObjectSubs` (the scope node and its subtree) and content only via
  // `bookIdSub`/`pageIdSub` — while a crafted row could otherwise plant a
  // grant or content row onto an object outside the replaced subtree. Only
  // the manifest target's own root row keeps its parent reference (section 7
  // point 5 recreates it at the recorded ancestor).
  const closureProblems: string[] = [];
  // Card V11 rule (spec 11 section 7): an archive without vault data never
  // deletes vaults — vaults survive a restore untouched, and so do their
  // grants. Such an archive may therefore carry vault grants (and vault
  // links) pointing at vaults it does not contain; the closure gate exempts
  // exactly those references.
  const carriesVault = (manifest.entities.vaults ?? 0) + (manifest.entities.vault_nodes ?? 0) > 0;
  for (const ref of objectRefs) {
    if (!carriesVault && (ref.targetKey === 'vaults' || ref.targetKey === 'vault_nodes')) {
      continue;
    }
    if (!(idsInArchive.get(ref.targetKey)?.has(ref.target) ?? false)) {
      closureProblems.push(
        `${ref.where} references ${ref.label} "${ref.target}", which the archive never contains`,
      );
    }
  }
  if (closureProblems.length > 0) {
    throw invalidRestore([...new Set(closureProblems)].slice(0, 20));
  }
  // Membership and grant rows must resolve against the principals the
  // archive itself exports (spec 11 section 4 guarantees that closure on
  // export; an archive that breaks it is corrupt). Tenant archives are the
  // documented exception for grants: their user set is membership-based, and
  // a grant to a non-member legitimately names a user the file does not
  // carry (that user keeps existing in the database across the restore).
  await checkPrincipalClosure(archivePath, manifest);
  return manifest;
}

async function checkPrincipalClosure(archivePath: string, manifest: BackupManifest): Promise<void> {
  const problems: string[] = [];
  const userIds = new Set(
    (await loadArchiveRows(archivePath, manifest, 'users')).map((row) => String(row.id)),
  );
  const groupIds = new Set(
    (await loadArchiveRows(archivePath, manifest, 'groups')).map((row) => String(row.id)),
  );
  for (const row of await loadArchiveRows(archivePath, manifest, 'tenant_members')) {
    if (!userIds.has(String(row.user_id))) {
      problems.push(
        `tenant_members references user ${String(row.user_id)}, which the archive never exports`,
      );
    }
  }
  for (const row of await loadArchiveRows(archivePath, manifest, 'group_members')) {
    if (!userIds.has(String(row.user_id))) {
      problems.push(
        `group_members references user ${String(row.user_id)}, which the archive never exports`,
      );
    }
    if (!groupIds.has(String(row.group_id))) {
      problems.push(
        `group_members references group ${String(row.group_id)}, which the archive never exports`,
      );
    }
  }
  if (manifest.scope.type !== 'tenant') {
    for (const row of await loadArchiveRows(archivePath, manifest, 'permissions')) {
      const pool = row.principal_type === 'group' ? groupIds : userIds;
      if (!pool.has(String(row.principal_id))) {
        problems.push(
          `permissions references ${String(row.principal_type)} ${String(row.principal_id)}, which the archive never exports`,
        );
      }
    }
  }
  if (problems.length > 0) {
    throw invalidRestore([...new Set(problems)].slice(0, 20));
  }
}

/** Reads all rows of one entity file (the bounded users, groups, memberships
 * and attachment-metadata sets). Re-validates every line — the read path
 * must never trust that an earlier pass already checked it. */
export async function loadArchiveRows(
  archivePath: string,
  manifest: BackupManifest,
  entityKey: string,
): Promise<Record<string, unknown>[]> {
  const entity = ENTITY_BY_KEY.get(entityKey);
  if (entity === undefined) {
    throw new Error(`unknown backup entity "${entityKey}"`);
  }
  const file = manifest.files.find((f) => f.path === `${DATA_PREFIX}${entityKey}.ndjson`);
  if (file === undefined) {
    throw new Error(`the manifest does not declare data/${entityKey}.ndjson`);
  }
  const archive = await openZipArchive(archivePath);
  const rows: Record<string, unknown>[] = [];
  const ndjson = new NdjsonLines();
  const handle = (line: string): void => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw invalidRestore([`"${file.path}" holds a line that is not valid JSON`]);
    }
    const checked = validateEntityRow(entityKey, value);
    if (!checked.ok) {
      throw invalidRestore(checked.errors);
    }
    rows.push(checked.row);
  };
  await scanZipEntry(archive, file.path, {
    maxUncompressed: file.bytes + Math.ceil(file.bytes * 0.01),
    onChunk: (chunk) => {
      for (const line of ndjson.push(chunk)) {
        if (line.length > 0) {
          handle(line);
        }
      }
    },
  });
  const tail = ndjson.tail();
  if (tail !== null) {
    handle(tail);
  }
  return rows;
}

// ---- staging (spec 11 section 7 point 1) ----------------------------------

export interface StagedRestoreUpload {
  uploadId: string;
  dir: string;
  archivePath: string;
}

/** The route streams the upload body to `backups/incoming/.upload-<uuid>.zip`
 * (the `multipartToTemp` dispatch path); this moves it into the per-upload
 * staging directory named by the returned upload id. */
export async function stageRestoreUpload(
  dataDir: string,
  tempUploadPath: string,
): Promise<StagedRestoreUpload> {
  const uploadId = randomUUID();
  const dir = join(dataDir, INCOMING_SUBDIR, uploadId);
  await mkdir(dir, { recursive: true });
  const archivePath = join(dir, 'upload.zip');
  await rename(tempUploadPath, archivePath);
  return { uploadId, dir, archivePath };
}

/** Resolves and sanity-checks a staged upload for `backup.restore`. */
export async function resolveStagedUpload(
  dataDir: string,
  uploadId: string,
): Promise<StagedRestoreUpload> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uploadId)) {
    throw new ValidationError([
      { path: 'upload_id', message: 'upload_id does not have the expected form' },
    ]);
  }
  const dir = join(dataDir, INCOMING_SUBDIR, uploadId);
  const archivePath = join(dir, 'upload.zip');
  const size = await stat(archivePath).catch(() => null);
  if (size === null || size.size === 0) {
    throw new ValidationError([
      {
        path: 'upload_id',
        message: 'the uploaded archive is no longer available; upload it again',
      },
    ]);
  }
  return { uploadId, dir, archivePath };
}

/** Deletes an upload's staging directory once its restore is done. */
export async function dropStagedUpload(dataDir: string, uploadId: string): Promise<void> {
  await rm(join(dataDir, INCOMING_SUBDIR, uploadId), { recursive: true, force: true }).catch(
    () => undefined,
  );
}

/** Sweeps staged upload directories and route temp-file leftovers older than
 * 24 h (spec 11 section 7 point 1). Returns how many entries were removed. */
export async function sweepRestoreStaging(dataDir: string, nowMs: number): Promise<number> {
  const base = join(dataDir, INCOMING_SUBDIR);
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const path = join(base, name);
    const info = await stat(path).catch(() => null);
    if (info === null || nowMs - info.mtimeMs < STAGING_MAX_AGE_MS) {
      continue;
    }
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
    removed += 1;
  }
  return removed;
}

/** Keeps the newest `PRE_RESTORE_KEEP` archives in the pre-restore directory
 * (card BR2). File names end in the UTC timestamp `YYYYMMDDTHHMMSSZ`
 * (spec 11 section 2); sorting on that timestamp keeps the order correct even
 * when different scope types wrote into the same directory. Returns the
 * removed file names. */
export async function rotatePreRestore(dataDir: string): Promise<string[]> {
  const dir = join(dataDir, PRE_RESTORE_SUBDIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const stampOf = (name: string): string => /\d{8}T\d{6}Z/.exec(name)?.[0] ?? '';
  const archives = names
    .filter((name) => /^moniki-backup-.*\.zip$/.test(name))
    .sort((a, b) =>
      stampOf(a) === stampOf(b) ? a.localeCompare(b) : stampOf(a) < stampOf(b) ? -1 : 1,
    );
  const removed: string[] = [];
  while (archives.length > PRE_RESTORE_KEEP) {
    const oldest = archives.shift()!;
    await rm(join(dir, oldest), { force: true }).catch(() => undefined);
    removed.push(oldest);
  }
  return removed;
}

// ---- scope / manifest helpers ----------------------------------------------

/** The archive's target must be the target the caller chose (spec 11
 * section 7 point 3: scope type and id must match). */
export function requireTargetMatchesManifest(
  manifest: BackupManifest,
  scopeType: BackupScopeType,
  scopeId: string | undefined,
): void {
  const problems: string[] = [];
  if (manifest.scope.type !== scopeType) {
    problems.push(
      `the archive was made for scope type "${manifest.scope.type}", not "${scopeType}"`,
    );
  }
  if (scopeType === 'instance') {
    if (manifest.scope.id !== null) {
      problems.push('the archive is scoped to a node, not to the instance');
    }
  } else if (scopeId === undefined || manifest.scope.id !== scopeId) {
    problems.push('the archive does not belong to the selected target');
  }
  if (problems.length > 0) {
    throw new ValidationError(problems.map((message) => ({ path: 'scope_type', message })));
  }
}

/** Tenant the target lives in, read off the manifest path (spec 11
 * section 2.1); the tenant scope names itself, the instance has none. */
export function manifestTargetTenant(manifest: BackupManifest): string | null {
  if (manifest.scope.type === 'instance') {
    return null;
  }
  if (manifest.scope.type === 'tenant') {
    return manifest.scope.id;
  }
  return manifest.scope.path.find((item) => item.type === 'tenant')?.id ?? null;
}

/** Parent of the target node as recorded in `scope.path` (spec 11 section 7
 * point 5); null when the target hangs directly under a tenant or is one. */
export function manifestTargetParent(
  manifest: BackupManifest,
): { type: 'space' | 'project' | 'book'; id: string } | null {
  const parent = manifest.scope.path.at(-1);
  if (parent === undefined || parent.type === 'tenant') {
    return null;
  }
  return { type: parent.type, id: parent.id };
}

/** A {@link ResolvedBackupScope} for the target as the manifest describes it
 * — the scope whose *current* content the pre-restore backup captures. */
export function manifestTargetScope(manifest: BackupManifest): ResolvedBackupScope {
  return {
    type: manifest.scope.type,
    id: manifest.scope.id,
    name: manifest.scope.name,
    path: manifest.scope.path,
    tenantId: manifestTargetTenant(manifest),
  };
}

// ---- principal plan (spec 11 section 5) -------------------------------------

export interface PrincipalPlanEntry {
  /** Entity id inside the archive. */
  archiveId: string;
  /** Id inside the instance; null when the row is created with the
   * archive's original id. */
  localId: string | null;
}

export interface RestorePlan {
  /** Instance and tenant scopes replace principals; node scopes only match
   * them (spec 11 section 5). */
  replacePrincipals: boolean;
  users: Map<string, PrincipalPlanEntry>;
  groups: Map<string, PrincipalPlanEntry>;
  /** E-mails of users that will be created (job counts, BR3 summary). */
  createdUsers: string[];
  /** Names of groups that will be created. */
  createdGroups: string[];
}

/**
 * Builds the users/groups id-remap. Users match by id first, then by
 * lower-case e-mail; groups by id, then case-insensitive name within the
 * target tenant (node scopes). The instance-wide lookups are intentional:
 * spec 11 section 5 matches principals across the whole instance.
 */
export async function planRestore(
  db: Kysely<Database>,
  archivePath: string,
  manifest: BackupManifest,
): Promise<RestorePlan> {
  const replace = manifest.scope.type === 'instance' || manifest.scope.type === 'tenant';
  const createdUsers: string[] = [];
  const createdGroups: string[] = [];
  const users = new Map<string, PrincipalPlanEntry>();
  const userRows = await loadArchiveRows(archivePath, manifest, 'users');
  const userIds = userRows.map((row) => String(row.id));
  const usersById = new Set<string>();
  if (userIds.length > 0) {
    const found = await db.selectFrom('users').select('id').where('id', 'in', userIds).execute();
    for (const row of found) {
      usersById.add(row.id);
    }
  }
  const emails = userRows.map((row) => String(row.email).toLowerCase());
  const usersByEmail = new Map<string, string>();
  if (emails.length > 0) {
    const found = await db
      .selectFrom('users')
      .select(['id', 'email'])
      .where('email', 'in', emails)
      .execute();
    for (const row of found) {
      usersByEmail.set(row.email, row.id);
    }
  }
  for (const row of userRows) {
    const archiveId = String(row.id);
    const email = String(row.email).toLowerCase();
    const localId = usersById.has(archiveId) ? archiveId : (usersByEmail.get(email) ?? null);
    users.set(archiveId, { archiveId, localId });
    if (localId === null) {
      createdUsers.push(email);
    }
  }
  const tenantId = manifestTargetTenant(manifest);
  const groups = new Map<string, PrincipalPlanEntry>();
  const groupRows = await loadArchiveRows(archivePath, manifest, 'groups');
  const groupIds = groupRows.map((row) => String(row.id));
  const groupsById = new Set<string>();
  if (groupIds.length > 0) {
    const found = await db.selectFrom('groups').select('id').where('id', 'in', groupIds).execute();
    for (const row of found) {
      groupsById.add(row.id);
    }
  }
  const groupsByName = new Map<string, string>();
  if (!replace && tenantId !== null && groupRows.length > 0) {
    const found = await scoped(db, tenantId).selectFrom('groups').select(['id', 'name']).execute();
    for (const row of found) {
      groupsByName.set(row.name.toLowerCase(), row.id);
    }
  }
  for (const row of groupRows) {
    const archiveId = String(row.id);
    if (replace) {
      // Tenant/instance scope deletes every group row of the scope before
      // inserting (deleteScopePrincipals), so nothing here can match an
      // existing row — every exported group is written anew with its
      // original id.
      groups.set(archiveId, { archiveId, localId: null });
      createdGroups.push(String(row.name));
      continue;
    }
    const localId = groupsById.has(archiveId)
      ? archiveId
      : (groupsByName.get(String(row.name).toLowerCase()) ?? null);
    groups.set(archiveId, { archiveId, localId });
    if (localId === null) {
      createdGroups.push(String(row.name));
    }
  }
  return { replacePrincipals: replace, users, groups, createdUsers, createdGroups };
}

// ---- attachment staging (spec 11 section 7 point 6) -------------------------

/** Storage key of a staged attachment temp object: the leading segments keep
 * the storage adapter's key grammar (assertStorageKey). */
export function stagedAttachmentKey(attachmentId: string): string {
  return `tmp/${attachmentId.slice(0, 2)}/restore-${attachmentId}`;
}

export interface StagedAttachment {
  attachmentId: string;
  stagedKey: string;
  sha256: string;
  bytes: number;
}

/**
 * Moves every archive attachment onto the storage adapter under a temp key,
 * verifying sha256 while reading. Real keys stay untouched: a rollback only
 * leaves temp objects behind, which {@link finalizeStagedAttachments}
 * consumes or {@link unstageArchiveAttachments} removes.
 */
export async function stageArchiveAttachments(
  storage: StorageAdapter,
  archivePath: string,
  manifest: BackupManifest,
): Promise<StagedAttachment[]> {
  const archive = await openZipArchive(archivePath);
  const staged: StagedAttachment[] = [];
  const fail = async (message: string, stagedKey?: string): Promise<never> => {
    if (stagedKey !== undefined) {
      await storage.delete(stagedKey).catch(() => undefined);
    }
    throw invalidRestore([message]);
  };
  for (const file of manifest.files) {
    if (!file.path.startsWith(ATTACHMENT_PREFIX)) {
      continue;
    }
    const rest = file.path.slice(ATTACHMENT_PREFIX.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) {
      return fail(`attachment entry "${file.path}" is malformed`);
    }
    const attachmentId = rest.slice(0, slash);
    const stagedKey = stagedAttachmentKey(attachmentId);
    const maxUncompressed = file.bytes + Math.ceil(file.bytes * 0.01);
    const { stream, finished } = await entryStream(archive, file.path, { maxUncompressed });
    let put;
    try {
      put = await storage.put(stagedKey, stream);
    } catch (error) {
      stream.destroy();
      await finished.catch(() => undefined);
      return fail(`"${file.path}" could not be staged: ${(error as Error).message}`, stagedKey);
    }
    const scan = await finished.catch(() => null);
    if (scan === null) {
      return fail(`"${file.path}" exceeded its declared size while staging`, stagedKey);
    }
    if (scan.sha256 !== file.sha256 || put.sha256 !== file.sha256) {
      return fail(`"${file.path}" does not match its manifest sha256`, stagedKey);
    }
    staged.push({ attachmentId, stagedKey, sha256: file.sha256, bytes: put.size });
  }
  return staged;
}

/** Removes every staged temp object (failure path of a restore). */
export async function unstageArchiveAttachments(
  storage: StorageAdapter,
  staged: StagedAttachment[],
): Promise<void> {
  for (const item of staged) {
    await storage.delete(item.stagedKey).catch(() => undefined);
  }
}

export interface AttachmentPlacement {
  attachmentId: string;
  stagedKey: string;
  finalKey: string;
}

/** Post-commit step (spec 11 section 7 point 6): the temp keys become the
 * final storage keys the restored rows reference. */
export async function finalizeStagedAttachments(
  storage: StorageAdapter,
  placements: AttachmentPlacement[],
): Promise<void> {
  for (const placement of placements) {
    await storage.put(placement.finalKey, storage.get(placement.stagedKey));
    await storage.delete(placement.stagedKey).catch(() => undefined);
  }
}

/** Deletes storage objects a completed restore made unreachable. */
export async function retireStorageObjects(storage: StorageAdapter, keys: string[]): Promise<void> {
  for (const key of keys) {
    await storage.delete(key).catch(() => undefined);
  }
}

// ---- the transaction (spec 11 section 7 point 5) ----------------------------

/** Kysely cannot type table names that arrive as runtime strings. The rows
 * that flow through these helpers were schema-validated (`validateEntityRow`)
 * and deserialized (`deserializeRow`) on the way in, so the dynamic-table
 * view is safe; same confined-cast doctrine as repositories/scoped.ts. */
type AnyRow = Record<string, unknown>;
type AnyKysely = Kysely<Record<string, AnyRow>>;

function anyDb(db: Kysely<Database>): AnyKysely {
  return db as unknown as AnyKysely;
}

interface DeferredFixup {
  id: string;
  values: AnyRow;
}

/**
 * Streaming insert of one entity file inside the restore transaction.
 * - `remap` applies the principal-id rewrite.
 * - `pull` removes columns from the insert and reports them per row for a
 *   later fix-up pass (self-referencing FKs, book covers).
 * - `sink` observes every inserted row (page ids, attachment keys).
 * - `skip` suppresses rows that must not be re-inserted (existing group
 *   memberships at node scopes).
 * Rows are inserted through `scoped()` (rule g). The binder is never the
 * archive's word alone: `validateRestoreArchive` has already rejected every
 * row whose `tenant_id` differs from the tenant bound by the manifest scope
 * before anything changed (BR2 review round 1), and `flush` re-asserts that
 * bound here so the write path stays honest even if the executor is ever
 * reached without that gate.
 */
async function insertEntityFile(
  trx: Kysely<Database>,
  archivePath: string,
  manifest: BackupManifest,
  entityKey: string,
  options: {
    remap?: (row: AnyRow) => AnyRow;
    pull?: string[];
    sink?: (inserted: AnyRow) => void;
    skip?: (row: AnyRow) => boolean;
  } = {},
): Promise<{ count: number; pulled: DeferredFixup[] }> {
  const entity = ENTITY_BY_KEY.get(entityKey);
  if (entity === undefined) {
    throw new Error(`unknown backup entity "${entityKey}"`);
  }
  const expectedTenant = manifestTargetTenant(manifest);
  const archive = await openZipArchive(archivePath);
  const file = manifest.files.find((f) => f.path === `${DATA_PREFIX}${entityKey}.ndjson`);
  if (file === undefined) {
    throw new Error(`the manifest does not declare data/${entityKey}.ndjson`);
  }
  const pulled: DeferredFixup[] = [];
  let count = 0;
  let pending: AnyRow[] = [];
  const flush = async (): Promise<void> => {
    for (const row of pending) {
      const tenantId = row.tenant_id;
      if (typeof tenantId !== 'string') {
        // users and tenants are handled by dedicated loops; every tenant
        // table row carries its tenant_id by contract.
        throw new Error(`restored "${entityKey}" row is missing tenant_id`);
      }
      if (expectedTenant !== null && tenantId !== expectedTenant) {
        throw invalidRestore([
          `data/${entityKey}.ndjson holds a row of tenant "${tenantId}", which is outside the tenant this archive belongs to ("${expectedTenant}")`,
        ]);
      }
      await scoped(trx, tenantId)
        .insertInto(entity.table as TenantScopedTable, row as never)
        .execute();
      options.sink?.(row);
    }
    pending = [];
  };
  const handleLine = async (line: string): Promise<void> => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw invalidRestore([`data/${entityKey}.ndjson holds a line that is not valid JSON`]);
    }
    const checked = validateEntityRow(entityKey, value);
    if (!checked.ok) {
      throw invalidRestore(checked.errors);
    }
    let values: AnyRow;
    try {
      values = deserializeRow(entity as BackupEntityDef, checked.row);
    } catch (error) {
      if (error instanceof BackupRowValueError) {
        throw invalidRestore([error.message]);
      }
      throw error;
    }
    if (options.remap !== undefined) {
      values = options.remap(values);
    }
    if (options.skip !== undefined && options.skip(values)) {
      return;
    }
    count += 1;
    if (options.pull !== undefined) {
      const rowPull: AnyRow = { id: values.id };
      for (const column of options.pull) {
        rowPull[column] = values[column];
        delete values[column];
      }
      pulled.push({ id: String(values.id), values: rowPull });
    }
    pending.push(values);
    if (pending.length >= 100) {
      await flush();
    }
  };
  const ndjson = new NdjsonLines();
  await scanZipEntry(archive, file.path, {
    maxUncompressed: file.bytes + Math.ceil(file.bytes * 0.01),
    onChunk: async (chunk) => {
      // scanZipEntry awaits this hook, so lines keep their file order.
      for (const line of ndjson.push(chunk)) {
        if (line.length > 0) {
          await handleLine(line);
        }
      }
    },
  });
  const tail = ndjson.tail();
  if (tail !== null) {
    await handleLine(tail);
  }
  await flush();
  return { count, pulled };
}

/** Post-insert fix-ups (self-referencing parents, book covers): apply the
 * pulled columns now that every row of the entity exists. Values whose
 * target is absent become null — a reference the archive could not satisfy
 * must not keep the whole restore hostage (book covers carry no FK by
 * migration doctrine and the application nulls dangling ones anyway). */
async function applyFixups(
  trx: Kysely<Database>,
  table: string,
  fixups: DeferredFixup[],
  availableTargets?: (values: AnyRow) => AnyRow,
): Promise<void> {
  const dynamic = anyDb(trx);
  for (const item of fixups) {
    const { id: _omitId, ...rest } = item.values;
    const patch = availableTargets === undefined ? rest : availableTargets(rest);
    await dynamic.updateTable(table).set(patch).where('id', '=', item.id).execute();
  }
}

export interface RestoreExecutionResult {
  counts: Record<string, number>;
  /** Pages whose content the restore replaced (live-document drop). */
  pageIds: string[];
  /** Where each restored attachment's bytes must live after the commit. */
  attachmentRows: { attachmentId: string; finalKey: string }[];
  /** Storage keys the replaced rows referenced (retire after commit). */
  staleAttachmentKeys: string[];
  /** Users that were created and given a membership (node scopes). */
  usersCreated: number;
  groupsCreated: number;
  /** Vaults whose rows this restore wrote (link re-resolution, card V11). */
  vaultIds: string[];
}

/**
 * The single database transaction of a restore (spec 11 section 7 point 5):
 * delete everything the target scope currently holds, then insert every
 * entity file in FK-safe order with the archive's original ids, rewriting
 * only inbound principal references. Any failure rolls the whole
 * transaction back and the instance is untouched.
 */
export async function executeRestore(options: {
  db: Kysely<Database>;
  archivePath: string;
  manifest: BackupManifest;
  plan: RestorePlan;
}): Promise<RestoreExecutionResult> {
  const { db, archivePath, manifest, plan } = options;
  const scope = manifestTargetScope(manifest);
  const counts: Record<string, number> = {};
  let result!: RestoreExecutionResult;

  // Card V11, spec 11 section 7: an archive that carries no vault data
  // never deletes vaults of the target — the vault entities are absent (a
  // format_version 1 archive) or all zero. Such a restore leaves existing
  // vaults, their grants and their stored bytes completely alone.
  const carriesVaultData =
    (manifest.entities.vaults ?? 0) + (manifest.entities.vault_nodes ?? 0) > 0;

  await db.transaction().execute(async (trx) => {
    const staleAttachmentKeys = await collectScopeAttachments(trx, scope, carriesVaultData);
    await deleteScopeContent(trx, scope, carriesVaultData);
    if (plan.replacePrincipals) {
      await deleteScopePrincipals(trx, scope, archivePath, manifest);
    }

    const usersOf = (archiveId: unknown): unknown =>
      archiveId === null || archiveId === undefined
        ? null
        : (plan.users.get(String(archiveId))?.localId ?? archiveId);
    const groupsOf = (archiveId: unknown): unknown =>
      archiveId === null || archiveId === undefined
        ? null
        : (plan.groups.get(String(archiveId))?.localId ?? archiveId);
    // Author/audit columns (AUTHOR_COLUMNS) plus the universal created_by /
    // updated_by: exported user ids become the matched local ids. Unknown
    // ids stay as they are — created_by/updated_by carry no FK (migration
    // 0002 doctrine) and must not be silently rewritten to something else.
    const authorRemap = (row: AnyRow): AnyRow => {
      for (const column of ['created_by', 'updated_by']) {
        if (column in row) {
          row[column] = usersOf(row[column]);
        }
      }
      for (const [, column] of AUTHOR_COLUMNS) {
        if (column in row) {
          row[column] = usersOf(row[column]);
        }
      }
      return row;
    };

    // Instance-level tables first: tenants and users must exist before any
    // tenant-table row references them (FK order).
    counts.tenants = await upsertTenants(trx, archivePath, manifest, plan);
    counts.users = await upsertUsers(trx, archivePath, manifest, plan);

    counts.tenant_members = (
      await insertEntityFile(trx, archivePath, manifest, 'tenant_members', {
        remap: (row) => {
          row.user_id = usersOf(row.user_id);
          row.created_by = usersOf(row.created_by);
          row.updated_by = usersOf(row.updated_by);
          return row;
        },
      })
    ).count;
    const groupInsert = await upsertGroups(trx, archivePath, manifest, plan);
    counts.groups = groupInsert.count;

    // Node scopes never replace memberships: existing unique pairs are
    // skipped instead of hitting the constraint.
    const existingPairs = plan.replacePrincipals
      ? new Set<string>()
      : await existingGroupMemberPairs(trx, scope, archivePath, manifest, plan);
    counts.group_members = (
      await insertEntityFile(trx, archivePath, manifest, 'group_members', {
        remap: (row) => {
          row.user_id = usersOf(row.user_id);
          row.group_id = groupsOf(row.group_id);
          row.created_by = usersOf(row.created_by);
          row.updated_by = usersOf(row.updated_by);
          return row;
        },
        skip: (row) => existingPairs.has(`${String(row.group_id)}|${String(row.user_id)}`),
      })
    ).count;

    for (const entityKey of ['spaces', 'projects'] as const) {
      counts[entityKey] = (
        await insertEntityFile(trx, archivePath, manifest, entityKey, { remap: authorRemap })
      ).count;
    }
    // Book covers reference attachments, which are inserted later; pull the
    // column and fix it up once the attachment rows exist.
    const bookInsert = await insertEntityFile(trx, archivePath, manifest, 'books', {
      remap: authorRemap,
      pull: ['cover_attachment_id'],
    });
    counts.books = bookInsert.count;
    // Chapters hang off books (FK) — only valid after the book rows exist.
    counts.chapters = (
      await insertEntityFile(trx, archivePath, manifest, 'chapters', { remap: authorRemap })
    ).count;
    const pageInsert = await insertEntityFile(trx, archivePath, manifest, 'pages', {
      remap: authorRemap,
      pull: ['parent_page_id'],
    });
    counts.pages = pageInsert.count;
    const pageIds = pageInsert.pulled.map((item) => item.id);
    // Sub-pages hang off their parents; insert order is not tree order, so
    // parent references are a fix-up pass once all pages exist.
    await applyFixups(trx, 'pages', pageInsert.pulled);
    counts.page_versions = (
      await insertEntityFile(trx, archivePath, manifest, 'page_versions', { remap: authorRemap })
    ).count;
    const commentInsert = await insertEntityFile(trx, archivePath, manifest, 'comments', {
      remap: authorRemap,
      pull: ['parent_comment_id'],
    });
    counts.comments = commentInsert.count;
    await applyFixups(trx, 'comments', commentInsert.pulled);
    const attachmentInsert = await insertEntityFile(trx, archivePath, manifest, 'attachments', {
      remap: authorRemap,
    });
    counts.attachments = attachmentInsert.count;
    const attachmentRows: { attachmentId: string; finalKey: string }[] = [];
    const attachmentSource = await loadArchiveRows(archivePath, manifest, 'attachments');
    for (const row of attachmentSource) {
      attachmentRows.push({ attachmentId: String(row.id), finalKey: String(row.storage_key) });
    }
    await applyFixups(trx, 'books', bookInsert.pulled, (values) => ({
      // A cover whose attachment this archive does not restore becomes null
      // (application doctrine for dangling covers, migration 0002 note).
      cover_attachment_id:
        values.cover_attachment_id !== null &&
        values.cover_attachment_id !== undefined &&
        attachmentRows.some((a) => a.attachmentId === String(values.cover_attachment_id))
          ? String(values.cover_attachment_id)
          : null,
    }));
    // Vaults (card V11, spec 11 section 3): the vault rows before their
    // nodes, the nodes before versions and links (FK order). Node parents
    // are deferred like page parents — the file is not in tree order.
    // Archives below format version 2 declare no vault files at all;
    // skipping the block is what makes them restore while leaving the
    // target's vaults untouched.
    const vaultIds = new Set<string>();
    if (manifest.files.some((f) => f.path === `${DATA_PREFIX}vaults.ndjson`)) {
      counts.vaults = (
        await insertEntityFile(trx, archivePath, manifest, 'vaults', { remap: authorRemap })
      ).count;
      const vaultNodeInsert = await insertEntityFile(trx, archivePath, manifest, 'vault_nodes', {
        remap: authorRemap,
        pull: ['parent_id'],
      });
      counts.vault_nodes = vaultNodeInsert.count;
      await applyFixups(trx, 'vault_nodes', vaultNodeInsert.pulled);
      counts.vault_file_versions = (
        await insertEntityFile(trx, archivePath, manifest, 'vault_file_versions', {
          remap: authorRemap,
        })
      ).count;
      // `target_node_id` needs no fix-up: validation only ever accepts a
      // non-null target that the archive itself carries (closure gate), and
      // dangling links travel with a null target.
      counts.vault_links = (
        await insertEntityFile(trx, archivePath, manifest, 'vault_links', { remap: authorRemap })
      ).count;
      // Vault attachment bytes reuse the staged `attachments/` entries: the
      // staging directory is the node id, the final key the row's storage_key.
      const vaultNodeSource = await loadArchiveRows(archivePath, manifest, 'vault_nodes');
      for (const row of vaultNodeSource) {
        vaultIds.add(String(row.vault_id));
        if (
          row.kind === 'attachment' &&
          row.storage_key !== null &&
          row.storage_key !== undefined
        ) {
          attachmentRows.push({ attachmentId: String(row.id), finalKey: String(row.storage_key) });
        }
      }
    }
    counts.permissions = (
      await insertEntityFile(trx, archivePath, manifest, 'permissions', {
        skip: (row) =>
          // Card V11 rule: an archive without vault data leaves vaults
          // alone — their grants already sit in the target untouched, so a
          // vault grant inside such an archive is stale by contract and
          // must not collide with (or clobber) the surviving grant.
          !carriesVaultData && row.object_type === 'vault',
        remap: (row) => {
          row.principal_id =
            row.principal_type === 'group' ? groupsOf(row.principal_id) : usersOf(row.principal_id);
          row.created_by = usersOf(row.created_by);
          row.updated_by = usersOf(row.updated_by);
          return row;
        },
      })
    ).count;

    // Projected switch entity (card V11 task 5): merged into the tenant's
    // settings blob, not table-replaced — only tenant archives carry it.
    if (manifest.files.some((f) => f.path === `${DATA_PREFIX}vault_settings.ndjson`)) {
      counts.vault_settings = await applyVaultSettingsSwitch(trx, archivePath, manifest);
    }

    // Node scopes: users this restore created still need a membership in the
    // target tenant, otherwise they could not see the restored content
    // (spec 11 section 5: created users get a tenant membership, role user).
    let usersCreated = plan.createdUsers.length;
    if (!plan.replacePrincipals) {
      usersCreated = await ensureCreatedUserMemberships(trx, scope, plan);
    }

    result = {
      counts,
      pageIds,
      attachmentRows,
      staleAttachmentKeys,
      usersCreated,
      groupsCreated: plan.createdGroups.length,
      vaultIds: [...vaultIds],
    };
  });
  return result;
}

/** tenants: instance-level upsert by id. */
async function upsertTenants(
  trx: Kysely<Database>,
  archivePath: string,
  manifest: BackupManifest,
  plan: RestorePlan,
): Promise<number> {
  const rows = await loadArchiveRows(archivePath, manifest, 'tenants');
  if (manifest.scope.type !== 'instance' && manifest.scope.type !== 'tenant' && rows.length > 0) {
    // Defense in depth for the validation gate (BR2 review round 1): node
    // archives never legitimately carry tenant rows.
    throw invalidRestore(['archives below tenant scope never carry tenant rows']);
  }
  const entity = ENTITY_BY_KEY.get('tenants')!;
  let count = 0;
  for (const raw of rows) {
    const values = deserializeRow(entity, raw) as Record<string, unknown>;
    const archiveId = String(values.id);
    const existing = await trx
      .selectFrom('tenants')
      .select('id')
      .where('id', '=', archiveId)
      .executeTakeFirst();
    if (existing !== undefined) {
      if (plan.replacePrincipals) {
        const { id: _omit, ...rest } = values;
        await trx
          .updateTable('tenants')
          .set(rest as never)
          .where('id', '=', archiveId)
          .execute();
      }
    } else {
      await trx
        .insertInto('tenants')
        .values(values as never)
        .execute();
    }
    count += 1;
  }
  return count;
}

/** users: instance-level. Instance/tenant scopes update matched users with
 * the exported values; node scopes leave existing users completely alone
 * (spec 11 section 5) and only create the missing ones. The
 * `is_instance_admin` flag is the one exported field no restore below
 * instance scope may apply (spec 11 section 5, BR2 review round 1):
 * instance-restore — reachable only by an instance admin — is the sole
 * writer of that column in this flow; everywhere else created users get
 * `false` and matched users keep the flag stored in this instance. */
async function upsertUsers(
  trx: Kysely<Database>,
  archivePath: string,
  manifest: BackupManifest,
  plan: RestorePlan,
): Promise<number> {
  const rows = await loadArchiveRows(archivePath, manifest, 'users');
  const entity = ENTITY_BY_KEY.get('users')!;
  const adminFlagFromArchive = manifest.scope.type === 'instance';
  let count = 0;
  for (const raw of rows) {
    const values = deserializeRow(entity, raw) as Record<string, unknown>;
    const entry = plan.users.get(String(values.id))!;
    if (entry.localId !== null) {
      if (plan.replacePrincipals) {
        const { id: _omit, ...rest } = values;
        if (!adminFlagFromArchive) {
          delete rest.is_instance_admin;
        }
        await trx
          .updateTable('users')
          .set(rest as never)
          .where('id', '=', entry.localId)
          .execute();
      }
    } else {
      if (!adminFlagFromArchive) {
        values.is_instance_admin = false;
      }
      await trx
        .insertInto('users')
        .values(values as never)
        .execute();
    }
    count += 1;
  }
  return count;
}

/** groups: tenant table. Replacing scopes deleted all group rows before, so
 * every row inserts; node scopes leave existing groups untouched and insert
 * only the missing ones. */
async function upsertGroups(
  trx: Kysely<Database>,
  archivePath: string,
  manifest: BackupManifest,
  plan: RestorePlan,
): Promise<{ count: number }> {
  const rows = await loadArchiveRows(archivePath, manifest, 'groups');
  const entity = ENTITY_BY_KEY.get('groups')!;
  const expectedTenant = manifestTargetTenant(manifest);
  let count = 0;
  for (const raw of rows) {
    const values = deserializeRow(entity, raw) as Record<string, unknown>;
    const entry = plan.groups.get(String(values.id))!;
    if (entry.localId === null) {
      // Same re-assertion as insertEntityFile's flush (BR2 review round 1).
      const rowTenant = String(values.tenant_id);
      if (expectedTenant !== null && rowTenant !== expectedTenant) {
        throw invalidRestore([
          `data/groups.ndjson holds a group of tenant "${rowTenant}", which is outside the tenant this archive belongs to ("${expectedTenant}")`,
        ]);
      }
      await scoped(trx, rowTenant)
        .insertInto(entity.table as TenantScopedTable, values as never)
        .execute();
    } else if (plan.replacePrincipals) {
      const { id: _omitId, tenant_id: _omitTenant, ...rest } = values;
      await anyDb(trx).updateTable('groups').set(rest).where('id', '=', entry.localId).execute();
    }
    count += 1;
  }
  return { count };
}

/** `vault_settings` (projected entity, card V11 task 5): the tenant's
 * `vaultsEnabled` switch travels with tenant archives. It is the one
 * restore write that merges instead of replacing — the settings blob holds
 * unrelated switches that a tenant restore never touches (spec 11 section 3
 * keeps settings out of every archive). */
async function applyVaultSettingsSwitch(
  trx: Kysely<Database>,
  archivePath: string,
  manifest: BackupManifest,
): Promise<number> {
  const rows = await loadArchiveRows(archivePath, manifest, 'vault_settings');
  if (rows.length === 0) {
    return 0;
  }
  const tenantId = manifestTargetTenant(manifest);
  if (manifest.scope.type !== 'tenant' && manifest.scope.type !== 'instance') {
    // Defense in depth for the validation gate (same doctrine as upsertTenants).
    throw invalidRestore(['archives below tenant scope never carry vault settings']);
  }
  if (manifest.scope.type === 'tenant' && tenantId === null) {
    throw invalidRestore(['tenant archive without a tenant identity']);
  }
  let count = 0;
  for (const raw of rows) {
    const rowTenant = String(raw.tenant_id);
    if (manifest.scope.type === 'tenant' && rowTenant !== tenantId) {
      throw invalidRestore([
        `data/vault_settings.ndjson holds a switch of tenant "${rowTenant}", which is outside the tenant this archive belongs to ("${tenantId}")`,
      ]);
    }
    const s = scoped(trx, rowTenant);
    const enabled = raw.vaults_enabled === true;
    const existing = await s
      .selectFrom('tenant_settings')
      .select('settings')
      .where('tenant_id', '=', rowTenant)
      .executeTakeFirst();
    const current = parseStoredJson(tenantSettingsSchema, existing?.settings ?? null);
    const next = JSON.stringify({ ...current, vaultsEnabled: enabled });
    await s
      .insertInto('tenant_settings', {
        tenant_id: rowTenant,
        settings: next,
        updated_at: Date.now(),
      })
      .onConflict((oc) =>
        oc.column('tenant_id').doUpdateSet({ settings: next, updated_at: Date.now() }),
      )
      .execute();
    count += 1;
  }
  return count;
}

// ---- deletion ----------------------------------------------------------------

/** Storage keys currently referenced by the scope's attachment rows; they
 * become unreachable once the rows are replaced (retire after commit). */
async function collectScopeAttachments(
  trx: Kysely<Database>,
  scope: ResolvedBackupScope,
  carriesVaultData: boolean,
): Promise<string[]> {
  if (scope.type === 'instance' || scope.type === 'tenant') {
    const tenantIds =
      scope.type === 'instance' ? await listAllTenantIds(trx) : [tenantScopeId(scope)];
    const keys: string[] = [];
    for (const tenantId of tenantIds) {
      const rows = await scoped(trx, tenantId)
        .selectFrom('attachments')
        .select('storage_key')
        .execute();
      keys.push(...rows.map((row) => row.storage_key));
      if (carriesVaultData) {
        const vaultKeys = await scoped(trx, tenantId)
          .selectFrom('vault_nodes')
          .select('storage_key')
          .where('kind', '=', 'attachment')
          .where('storage_key', 'is not', null)
          .execute();
        keys.push(...vaultKeys.map((row) => String(row.storage_key)));
      }
    }
    return keys;
  }
  if (scope.type === 'vault') {
    const rows = await scoped(trx, scope.tenantId!)
      .selectFrom('vault_nodes')
      .select('storage_key')
      .where('vault_id', '=', vaultScopeId(scope))
      .where('kind', '=', 'attachment')
      .where('storage_key', 'is not', null)
      .execute();
    return rows.map((row) => String(row.storage_key));
  }
  const subs = buildScopeSubtreeSubs(scope);
  const rows = await scoped(trx, scope.tenantId!)
    .selectFrom('attachments')
    .select('storage_key')
    .where('page_id', 'in', (eb) => subs.pageIdSub(eb))
    .execute();
  return rows.map((row) => String(row.storage_key));
}

/** In tenant scope the scope id is the tenant id (spec 11 section 2.1); the
 * union type of `id` does not carry that correlation. */
function tenantScopeId(scope: ResolvedBackupScope): string {
  if (typeof scope.id !== 'string') {
    throw new Error('tenant scope without id');
  }
  return scope.id;
}

/** The vault scope always names its vault (card V11). */
function vaultScopeId(scope: ResolvedBackupScope): string {
  if (typeof scope.id !== 'string') {
    throw new Error('vault scope without id');
  }
  return scope.id;
}

/** Deletes the scope's content rows (spec 11 section 7 point 5: "all format
 * entities within the target scope"). Children first; nothing relies on
 * cascade side effects. */
async function deleteScopeContent(
  trx: Kysely<Database>,
  scope: ResolvedBackupScope,
  carriesVaultData: boolean,
): Promise<void> {
  const clearTenantContent = async (tenantId: string): Promise<void> => {
    const s = scoped(trx, tenantId);
    await s.deleteFrom('page_versions').execute();
    await s.deleteFrom('comments').execute();
    await s.deleteFrom('attachments').execute();
    await s.deleteFrom('pages').execute();
    await s.deleteFrom('chapters').execute();
    if (carriesVaultData) {
      await s.deleteFrom('permissions').execute();
    } else {
      // Vault grants belong to the surviving vaults (card V11 rule).
      await s.deleteFrom('permissions').where('object_type', '!=', 'vault').execute();
    }
    await s.deleteFrom('books').execute();
    await s.deleteFrom('projects').execute();
    await s.deleteFrom('spaces').execute();
    if (carriesVaultData) {
      // Vaults go with the tenant content (spec 11 section 7 point 5: every
      // format entity in the scope). Children first.
      await s.deleteFrom('vault_file_versions').execute();
      await s.deleteFrom('vault_links').execute();
      await s.deleteFrom('vault_nodes').execute();
      await s.deleteFrom('vaults').execute();
    }
  };
  if (scope.type === 'instance') {
    for (const tenantId of await listAllTenantIds(trx)) {
      await clearTenantContent(tenantId);
    }
    return;
  }
  if (scope.type === 'tenant') {
    await clearTenantContent(tenantScopeId(scope));
    return;
  }
  if (scope.type === 'vault') {
    // Card V11: the vault scope replaces exactly one vault — its nodes with
    // versions and links, the vault row and its grants. Page content and
    // principals of the tenant stay untouched.
    const s = scoped(trx, scope.tenantId!);
    const vaultId = vaultScopeId(scope);
    const nodeSub = (eb: Parameters<ReturnType<typeof buildScopeSubtreeSubs>['pageIdSub']>[0]) =>
      eb
        .selectFrom('vault_nodes')
        .select('vault_nodes.id')
        .where('vault_nodes.tenant_id', '=', scope.tenantId!)
        .where('vault_nodes.vault_id', '=', vaultId) as never;
    await s.deleteFrom('vault_file_versions').where('node_id', 'in', nodeSub).execute();
    await s.deleteFrom('vault_links').where('from_node_id', 'in', nodeSub).execute();
    await s.deleteFrom('vault_nodes').where('vault_id', '=', vaultId).execute();
    await s.deleteFrom('vaults').where('id', '=', vaultId).execute();
    await s
      .deleteFrom('permissions')
      .where('object_type', '=', 'vault')
      .where('object_id', '=', vaultId)
      .execute();
    return;
  }
  const subs = buildScopeSubtreeSubs(scope);
  const s = scoped(trx, scope.tenantId!);
  const pageIdSub = (eb: Parameters<typeof subs.pageIdSub>[0]) => subs.pageIdSub(eb);
  const bookIdSub = (eb: Parameters<typeof subs.bookIdSub>[0]) => subs.bookIdSub(eb);
  await s.deleteFrom('page_versions').where('page_id', 'in', pageIdSub).execute();
  await s.deleteFrom('comments').where('page_id', 'in', pageIdSub).execute();
  await s.deleteFrom('attachments').where('page_id', 'in', pageIdSub).execute();
  await s.deleteFrom('pages').where('id', 'in', pageIdSub).execute();
  await s.deleteFrom('chapters').where('book_id', 'in', bookIdSub).execute();
  await s
    .deleteFrom('permissions')
    .where((eb) => eb.or(subs.grantObjectSubs().map((sub) => eb('object_id', 'in', sub(eb)))))
    .execute();
  if (scope.type === 'book') {
    await s.deleteFrom('books').where('id', 'in', bookIdSub).execute();
  }
  if (scope.type === 'project') {
    await s.deleteFrom('books').where('project_id', '=', scope.id).execute();
    await s.deleteFrom('projects').where('id', '=', scope.id).execute();
  }
  if (scope.type === 'space') {
    await s
      .deleteFrom('books')
      .where(
        'project_id',
        'in',
        (eb) =>
          eb
            .selectFrom('projects')
            .select('projects.id')
            .where('projects.space_id', '=', scope.id) as never,
      )
      .execute();
    await s.deleteFrom('projects').where('space_id', '=', scope.id).execute();
    await s.deleteFrom('spaces').where('id', '=', scope.id).execute();
  }
}

/** Deletes the principals a replacing scope swaps out wholesale (spec 11
 * section 5: instance and tenant scopes replace users, groups and
 * memberships). */
async function deleteScopePrincipals(
  trx: Kysely<Database>,
  scope: ResolvedBackupScope,
  archivePath: string,
  manifest: BackupManifest,
): Promise<void> {
  const exportedUserIds = new Set(
    (await loadArchiveRows(archivePath, manifest, 'users')).map((row) => String(row.id)),
  );
  if (scope.type === 'instance') {
    // Global replacement. Every membership and group row goes; users the
    // archive carries survive (they are updated in place), users it does not
    // carry are unreachable after a full-instance restore and leave too.
    await trx.deleteFrom('group_members').execute();
    await trx.deleteFrom('tenant_members').execute();
    await trx.deleteFrom('groups').execute();
    const doomedUsers = await trx
      .selectFrom('users')
      .select('id')
      .where('id', 'not in', [...exportedUserIds])
      .execute();
    if (doomedUsers.length > 0) {
      await trx
        .deleteFrom('users')
        .where(
          'id',
          'in',
          doomedUsers.map((row) => row.id),
        )
        .execute();
    }
    return;
  }
  if (scope.type !== 'tenant') {
    return;
  }
  const s = scoped(trx, tenantScopeId(scope));
  const memberRows = await s.selectFrom('tenant_members').select('user_id').execute();
  const outsiders = await trx
    .selectFrom('tenant_members')
    .select('user_id')
    .where('tenant_id', '!=', scope.id)
    .distinct()
    .execute();
  const otherTenants = new Set(outsiders.map((row) => row.user_id));
  await s.deleteFrom('group_members').execute();
  await s.deleteFrom('tenant_members').execute();
  await s.deleteFrom('groups').execute();
  // Users are instance-level: one that loses its last membership would be
  // unreachable, so it leaves with the scope. Users the archive carries are
  // updated, never deleted.
  const doomed = memberRows
    .map((row) => row.user_id)
    .filter((id) => !otherTenants.has(id) && !exportedUserIds.has(id));
  if (doomed.length > 0) {
    await trx.deleteFrom('users').where('id', 'in', doomed).execute();
  }
}

async function listAllTenantIds(db: Kysely<Database>): Promise<string[]> {
  const rows = await db.selectFrom('tenants').select('id').orderBy('id').execute();
  return rows.map((row) => row.id);
}

/** Group memberships that already exist (node scopes never replace them;
 * re-inserting an existing pair would hit the unique constraint). */
async function existingGroupMemberPairs(
  trx: Kysely<Database>,
  scope: ResolvedBackupScope,
  archivePath: string,
  manifest: BackupManifest,
  plan: RestorePlan,
): Promise<Set<string>> {
  const tenantId = scope.tenantId;
  if (tenantId === null) {
    return new Set();
  }
  const groupRows = await loadArchiveRows(archivePath, manifest, 'groups');
  const localGroupIds = new Set<string>();
  for (const row of groupRows) {
    const entry = plan.groups.get(String(row.id));
    if (entry !== undefined && entry.localId !== null) {
      localGroupIds.add(entry.localId);
    }
  }
  if (localGroupIds.size === 0) {
    return new Set();
  }
  const rows = await scoped(trx, tenantId)
    .selectFrom('group_members')
    .select(['group_id', 'user_id'])
    .where('group_id', 'in', [...localGroupIds])
    .execute();
  return new Set(rows.map((row) => `${row.group_id}|${row.user_id}`));
}

/** Tenant memberships for users this restore created (node scopes). Returns
 * the number of created users, which is what the job counts report. */
async function ensureCreatedUserMemberships(
  trx: Kysely<Database>,
  scope: ResolvedBackupScope,
  plan: RestorePlan,
): Promise<number> {
  const createdIds: string[] = [];
  for (const entry of plan.users.values()) {
    if (entry.localId === null) {
      createdIds.push(entry.archiveId);
    }
  }
  const tenantId = scope.tenantId;
  if (tenantId === null || createdIds.length === 0) {
    return createdIds.length;
  }
  const existing = await scoped(trx, tenantId)
    .selectFrom('tenant_members')
    .select('user_id')
    .where('user_id', 'in', createdIds)
    .execute();
  const have = new Set(existing.map((row) => row.user_id));
  const nowMs = Date.now();
  for (const userId of createdIds) {
    if (have.has(userId)) {
      continue;
    }
    await scoped(trx, tenantId)
      .insertInto('tenant_members', {
        id: randomUUID(),
        user_id: userId,
        role: 'user',
        created_at: nowMs,
        updated_at: nowMs,
        created_by: null,
        updated_by: null,
      })
      .execute();
  }
  return createdIds.length;
}

// ---- after the commit (spec 11 section 7 points 6 and 7) ---------------------

/** Spec 11 section 7 point 7: connected editors must see the restored state
 * — close their documents so the next session loads from the database. */
export async function discardLivePageDocuments(pageIds: string[]): Promise<number> {
  return discardLiveDocuments(pageIds);
}

/** Deletes the stored Yjs draft states of the affected pages (they belonged
 * to the previous content). Runs after the live documents were dropped, so
 * a final flush cannot recreate them; pages that were deleted with the
 * scope were cleaned by the cascading FK already. */
export async function deleteCollabStates(db: Kysely<Database>, pageIds: string[]): Promise<number> {
  if (pageIds.length === 0) {
    return 0;
  }
  let deleted = 0;
  for (let index = 0; index < pageIds.length; index += 500) {
    const chunk = pageIds.slice(index, index + 500);
    const outcome = await db
      .deleteFrom('page_collab_state')
      .where('page_id', 'in', chunk)
      .executeTakeFirst();
    deleted += Number(outcome.numDeletedRows ?? 0n);
  }
  return deleted;
}
