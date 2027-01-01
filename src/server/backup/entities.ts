/**
 * Entity column sets for the backup data files (docs/spec/11-backup-restore.md
 * sections 2.2 and 3, docs/spec/backup-schema/*.schema.json). Each entry
 * mirrors one entity schema exactly; the serializer only emits these keys, so
 * a database column added later cannot silently leak into format_version 1
 * (the schema README requires a format_version bump for new columns).
 *
 * Ordering here is also the export file order: it follows the entity table of
 * spec 11 section 3.
 */

import { isoUtc } from './format.js';

/** Value conversion for one exported column. */
export type BackupColumnKind =
  /** Pass the stored value through unchanged (text, numbers, booleans). */
  | 'plain'
  /** epoch milliseconds to an ISO 8601 UTC string; null stays null. */
  | 'iso'
  /** Stored JSON text parsed back to a value; null stays null. */
  | 'json';

export interface BackupEntityDef {
  /** Entity key: file name stem, `data/<key>.ndjson`, manifest entity key. */
  key: string;
  /** The Kysely table the rows are read from. */
  table: string;
  /** Column name to conversion, matching the entity JSON schema. */
  columns: ReadonlyArray<readonly [string, BackupColumnKind]>;
}

function def(
  key: string,
  table: string,
  columns: ReadonlyArray<readonly [string, BackupColumnKind]>,
): BackupEntityDef {
  return { key, table, columns };
}

const ID: readonly [string, BackupColumnKind] = ['id', 'plain'];
const TENANT: readonly [string, BackupColumnKind] = ['tenant_id', 'plain'];
const AUDIT: ReadonlyArray<readonly [string, BackupColumnKind]> = [
  ['created_at', 'iso'],
  ['updated_at', 'iso'],
  ['created_by', 'plain'],
  ['updated_by', 'plain'],
];
const DELETED: readonly [string, BackupColumnKind] = ['deleted_at', 'iso'];
const CONTENT: readonly [string, BackupColumnKind] = ['content_json', 'json'];

/** The 14 entities of format_version 1, in export order (spec 11 section 3). */
export const BACKUP_ENTITIES: ReadonlyArray<BackupEntityDef> = [
  def('tenants', 'tenants', [
    ID,
    ['key', 'plain'],
    ['name', 'plain'],
    ['status', 'plain'],
    ['accent_color', 'plain'],
    ['created_at', 'iso'],
    ['updated_at', 'iso'],
  ]),
  def('spaces', 'spaces', [
    ID,
    TENANT,
    ['key', 'plain'],
    ['name', 'plain'],
    ['description', 'plain'],
    ['position', 'plain'],
    ...AUDIT,
    DELETED,
  ]),
  def('projects', 'projects', [
    ID,
    TENANT,
    ['space_id', 'plain'],
    ['key', 'plain'],
    ['name', 'plain'],
    ['description', 'plain'],
    ['position', 'plain'],
    ...AUDIT,
    DELETED,
  ]),
  def('books', 'books', [
    ID,
    TENANT,
    ['project_id', 'plain'],
    ['name', 'plain'],
    ['description', 'plain'],
    ['cover_attachment_id', 'plain'],
    ['is_public', 'plain'],
    ['position', 'plain'],
    ...AUDIT,
    DELETED,
  ]),
  def('chapters', 'chapters', [
    ID,
    TENANT,
    ['book_id', 'plain'],
    ['title', 'plain'],
    ['description', 'plain'],
    ['position', 'plain'],
    ...AUDIT,
    DELETED,
  ]),
  def('pages', 'pages', [
    ID,
    TENANT,
    ['book_id', 'plain'],
    ['chapter_id', 'plain'],
    ['parent_page_id', 'plain'],
    ['title', 'plain'],
    ['slug', 'plain'],
    CONTENT,
    ['version', 'plain'],
    ['status', 'plain'],
    ['position', 'plain'],
    ...AUDIT,
    DELETED,
  ]),
  def('page_versions', 'page_versions', [
    ID,
    TENANT,
    ['page_id', 'plain'],
    ['version', 'plain'],
    ['title', 'plain'],
    CONTENT,
    ['author_id', 'plain'],
    ['source', 'plain'],
    ...AUDIT,
  ]),
  def('comments', 'comments', [
    ID,
    TENANT,
    ['page_id', 'plain'],
    ['parent_comment_id', 'plain'],
    ['anchor_id', 'plain'],
    ['quote', 'plain'],
    ['author_id', 'plain'],
    ['body', 'plain'],
    ['resolved', 'plain'],
    ...AUDIT,
  ]),
  def('attachments', 'attachments', [
    ID,
    TENANT,
    ['page_id', 'plain'],
    ['filename', 'plain'],
    ['mime', 'plain'],
    ['size', 'plain'],
    ['storage_key', 'plain'],
    ['sha256', 'plain'],
    ...AUDIT,
  ]),
  def('users', 'users', [
    ID,
    ['email', 'plain'],
    ['name', 'plain'],
    // Deliberately exported (spec 11 section 5: restored users can log in
    // immediately); the archive itself is declared sensitive there.
    ['password_hash', 'plain'],
    ['locale', 'plain'],
    ['is_instance_admin', 'plain'],
    ['created_at', 'iso'],
    ['updated_at', 'iso'],
  ]),
  def('tenant_members', 'tenant_members', [
    ID,
    TENANT,
    ['user_id', 'plain'],
    ['role', 'plain'],
    ...AUDIT,
  ]),
  def('groups', 'groups', [ID, TENANT, ['name', 'plain'], ...AUDIT]),
  def('group_members', 'group_members', [
    ID,
    TENANT,
    ['group_id', 'plain'],
    ['user_id', 'plain'],
    ...AUDIT,
  ]),
  def('permissions', 'permissions', [
    ID,
    TENANT,
    ['object_type', 'plain'],
    ['object_id', 'plain'],
    ['principal_type', 'plain'],
    ['principal_id', 'plain'],
    ['role', 'plain'],
    ...AUDIT,
  ]),
  // --- format_version 2 (card V11): vaults, spec 11 section 3 / spec 13 ----
  def('vaults', 'vaults', [
    ID,
    TENANT,
    ['key', 'plain'],
    ['name', 'plain'],
    ['position', 'plain'],
    ...AUDIT,
    DELETED,
  ]),
  def('vault_nodes', 'vault_nodes', [
    ID,
    TENANT,
    ['vault_id', 'plain'],
    ['parent_id', 'plain'],
    ['kind', 'plain'],
    ['name', 'plain'],
    ['name_key', 'plain'],
    ['protected', 'plain'],
    // Markdown text exported verbatim (UTF-8, line endings kept); the JSON
    // string round-trips it byte for byte (spec 13 §3, spec 11 section 2.2).
    ['content', 'plain'],
    ['content_hash', 'plain'],
    ['version', 'plain'],
    ['mime', 'plain'],
    ['size', 'plain'],
    ['storage_key', 'plain'],
    ['sha256', 'plain'],
    ['position', 'plain'],
    ...AUDIT,
    DELETED,
  ]),
  def('vault_file_versions', 'vault_file_versions', [
    ID,
    TENANT,
    ['node_id', 'plain'],
    ['version', 'plain'],
    ['content', 'plain'],
    ['author_id', 'plain'],
    ['source', 'plain'],
    ['token_name', 'plain'],
    ...AUDIT,
  ]),
  def('vault_links', 'vault_links', [
    ID,
    TENANT,
    ['from_node_id', 'plain'],
    ['target_path', 'plain'],
    ['target_node_id', 'plain'],
    ['anchor', 'plain'],
    ...AUDIT,
  ]),
  // `vault_settings` is a projected entity (not a table): one row per tenant
  // derived from `tenant_settings.settings.vaultsEnabled` — the switch is
  // part of tenant backups (card V11 task 5) without dragging the unrelated
  // switches of the settings blob through a replace.
  def('vault_settings', 'tenant_settings', [
    TENANT,
    ['vaults_enabled', 'plain'],
    ['updated_at', 'iso'],
  ]),
];

/** The entity keys of format_version 1 — the set an archive without vault
 * data lists (card V11 task 3: such archives stay restorable and never
 * delete vaults of the target). */
export const FORMAT_V1_KEYS: ReadonlySet<string> = new Set(
  BACKUP_ENTITIES.slice(0, BACKUP_ENTITIES.length - 5).map((e) => e.key),
);

/** The entity keys an archive of `formatVersion` must describe. */
export function entitiesRequiredForFormat(formatVersion: number): ReadonlySet<string> {
  return formatVersion >= 2 ? new Set(BACKUP_ENTITIES.map((e) => e.key)) : FORMAT_V1_KEYS;
}

/** Converts one database row into the backup JSON object for `entity`. */
export function serializeRow(
  entity: BackupEntityDef,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [column, kind] of entity.columns) {
    const value = row[column];
    if (kind === 'iso') {
      // epoch milliseconds in the database (spec 11 section 2.2); the pg
      // driver can hand bigint columns over as strings.
      out[column] =
        value === null || value === undefined
          ? null
          : isoUtc(value instanceof Date ? value.getTime() : Number(value));
    } else if (kind === 'json') {
      // Stored JSON text parsed back to a value (schema README convention);
      // a corrupt value throws so the export fails loudly instead of lying.
      out[column] = typeof value === 'string' ? JSON.parse(value) : (value ?? null);
    } else {
      out[column] = value ?? null;
    }
  }
  return out;
}

/** Raised for a timestamp an archive states but the database cannot hold;
 * message is plain English for the restore error surface (card BR3). */
export class BackupRowValueError extends Error {}

/**
 * Inverse of `serializeRow`: turns one schema-validated backup row back into
 * insertable column values — ISO strings back to epoch milliseconds, parsed
 * JSON values back to stored JSON text (the columns are TEXT). Unknown keys
 * cannot appear: the entity schemas use `additionalProperties: false`, so
 * `deserializeRow` runs strictly after schema validation.
 */
export function deserializeRow(
  entity: BackupEntityDef,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [column, kind] of entity.columns) {
    const value = row[column];
    if (value === null || value === undefined) {
      out[column] = null;
    } else if (kind === 'iso') {
      const ms = Date.parse(String(value));
      if (!Number.isFinite(ms)) {
        throw new BackupRowValueError(
          `${entity.key}.${column} is not a valid timestamp: "${String(value)}"`,
        );
      }
      out[column] = ms;
    } else if (kind === 'json') {
      out[column] = typeof value === 'string' ? value : JSON.stringify(value);
    } else {
      out[column] = value;
    }
  }
  return out;
}
