/**
 * Backup archive naming and value conventions (docs/spec/11-backup-restore.md
 * section 2, docs/spec/backup-schema/README.md). Shared by the export service
 * (BR1) and the restore service (BR2).
 */

/** Scope types a backup can cover (spec 11 section 4, `vault` since card V11). */
export const SCOPE_TYPES = ['instance', 'tenant', 'space', 'project', 'book', 'vault'] as const;
export type BackupScopeType = (typeof SCOPE_TYPES)[number];

/** Ancestor levels addressable in a manifest scope path. */
export const PATH_LEVELS = ['tenant', 'space', 'project', 'book'] as const;
export type BackupPathLevel = (typeof PATH_LEVELS)[number];

export interface BackupScopePathItem {
  type: BackupPathLevel;
  id: string;
  name: string;
}

/** One entry of manifest.json `files` (spec 11 section 2.1). */
export interface BackupFileEntry {
  path: string;
  /** Lower-case hex sha256 over the raw entry bytes. */
  sha256: string;
  bytes: number;
  /** NDJSON line count; null for attachment binaries. */
  records: number | null;
}

/** Current archive format written by this version (spec 11 section 2;
 * version 2 added the vault entities and the readable `vault-files/` tree,
 * card V11). */
export const BACKUP_FORMAT_VERSION = 2;

/** The manifest.json document; `format_version` 2 (spec 11 section 2.1). */
export interface BackupManifest {
  format_version: number;
  moniki_version: string;
  created_at: string;
  created_by: { id: string; email: string };
  scope: {
    type: BackupScopeType;
    /** null only for the instance scope. */
    id: string | null;
    name: string;
    /** Ancestors of the scope node from the root down to its parent. */
    path: BackupScopePathItem[];
  };
  /** Authoritative record counts per data file. */
  entities: Record<string, number>;
  files: BackupFileEntry[];
}

/**
 * epoch milliseconds to ISO 8601 UTC. Millisecond precision is appended only
 * when non-zero (backup-schema README timestamp convention).
 */
export function isoUtc(ms: number): string {
  const iso = new Date(ms).toISOString();
  return iso.endsWith('.000Z') ? `${iso.slice(0, -5)}Z` : iso;
}

/**
 * Lower-case ASCII slug of a scope node name (spec 11 section 2): diacritics
 * folded, non-alphanumeric runs collapsed to single hyphens, at most 40
 * characters. Names without any ASCII content fall back to `fallback`.
 */
export function slugify(name: string, fallback: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug.length > 0 ? slug : fallback;
}

/**
 * `moniki-backup-<scope>-<name>-<UTC timestamp>.zip` (spec 11 section 2):
 * the scope type plus the slugified node name, timestamp `YYYYMMDDTHHMMSSZ`.
 * The instance scope uses `instance` in the name position. The result is pure
 * ASCII, so it goes into Content-Disposition unquoted-safe as-is.
 */
export function backupFileName(
  scopeType: BackupScopeType,
  scopeName: string | null,
  when: Date,
): string {
  const stamp = isoUtc(when.getTime()).replace(/[-:]/g, '').replace(/\.\d+/, '');
  const base =
    scopeType === 'instance'
      ? 'moniki-backup-instance'
      : `moniki-backup-${scopeType}-${slugify(scopeName ?? 'scope', 'node')}`;
  return `${base}-${stamp}.zip`;
}
