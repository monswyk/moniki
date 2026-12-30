import { createHash } from 'node:crypto';
import { scoped } from '../../db/repositories/scoped.js';
import type { ObjectRole } from '../../db/schema.js';
import { effectiveRole } from '../../permissions/engine.js';
import type { ServiceContext } from '../define.js';
import { ForbiddenError, ValidationError, VaultsDisabledError } from '../errors.js';
import {
  parseStoredJson,
  tenantSettingsSchema,
  vaultsEnabledFor,
  type TenantSettings,
} from '../../../shared/preferences/schema.js';

/**
 * Shared building blocks of the vault services (card V3, docs/spec/13):
 * the one central `vaultsEnabled` gate, the naming and size rules of
 * spec 13 §2, hashing, and the role/protected-folder gate every write runs
 * through.
 *
 * All row helpers take an ALREADY tenant-scoped builder (`VaultDb`): pass
 * `scoped(ctx.db, tenantId)` before a transaction and `scoped(trx, tenantId)`
 * inside one. Role checks always run on `ctx.db` OUTSIDE an open
 * transaction — the engine queries there, and on SQLite the connection is
 * shared, so a nested read would deadlock.
 */

/** A tenant-scoped query builder, from `ctx.db` or from a transaction. */
export type VaultDb = ReturnType<typeof scoped>;

/** Maximum characters per node name (spec 13 §2). */
export const MAX_NODE_NAME_CHARS = 200;
/** Maximum characters of a full `/`-joined path (spec 13 §2). */
export const MAX_NODE_PATH_CHARS = 1000;
/** A Markdown file may hold at most 5 MB of UTF-8 (card V3). */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Coalescing window of spec 13 §4: a write by the same author with the
 * same source within five minutes of the newest version updates that
 * version instead of adding one. */
export const COALESCE_WINDOW_MS = 5 * 60 * 1000;

/** Role order for minimum-role checks (mirrors the engine's ROLE_RANK). */
const ROLE_RANK: Record<ObjectRole, number> = { none: 0, reader: 1, editor: 2, admin: 3 };

/** Name characters forbidden by spec 13 §2: `/`, `\` and control characters. */
// eslint-disable-next-line no-control-regex -- control characters in a name are exactly what we reject
const FORBIDDEN_NAME_CHARS = /[\\/\u0000-\u001F\u007F]/;

/**
 * The single `vaultsEnabled` gate (card V3 task 2, spec 13 §1): while the
 * tenant setting is not explicitly `true`, every vault endpoint answers
 * 403 `vaults_disabled`. Every vault service calls this first.
 */
export async function requireVaultsEnabled(ctx: ServiceContext, tenantId: string): Promise<void> {
  const row = await scoped(ctx.db, tenantId)
    .selectFrom('tenant_settings')
    .select('settings')
    .executeTakeFirst();
  const settings: TenantSettings = parseStoredJson(tenantSettingsSchema, row?.settings ?? null);
  if (!vaultsEnabledFor(settings)) {
    throw new VaultsDisabledError();
  }
}

/** Validates one node name against spec 13 §2 (empty, `.`, `..`, forbidden
 * characters, 200-character cap). Throws 400 `validation_error`. */
export function validateNodeName(name: string, field: string): void {
  const issues: { path: string; message: string }[] = [];
  if (name.length === 0) {
    issues.push({ path: field, message: 'Name must not be empty' });
  } else if (name === '.' || name === '..') {
    issues.push({ path: field, message: 'Name must not be "." or ".."' });
  }
  if (name.length > MAX_NODE_NAME_CHARS) {
    issues.push({ path: field, message: `Name exceeds ${MAX_NODE_NAME_CHARS} characters` });
  }
  if (FORBIDDEN_NAME_CHARS.test(name)) {
    issues.push({ path: field, message: 'Name must not contain /, \\ or control characters' });
  }
  if (issues.length > 0) {
    throw new ValidationError(issues);
  }
}

/** The lower-cased uniqueness key stored beside `name` (spec 13 §2: names
 * are unique per folder compared case-insensitively). Computed in code only
 * — never via a dialect's lower() — so all dialects agree on one form. */
export function nameKeyOf(name: string): string {
  return name.toLowerCase();
}

/** UTF-8 byte length of a text; the 5 MB file cap counts bytes, not chars. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Lower-case SHA-256 hex digest of a Markdown text (spec 13 §5). */
export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** A vault as the services and the API see it. */
export interface VaultSummary {
  id: string;
  key: string;
  name: string;
  position: number;
}

/** The live (not soft-deleted) vault row, or undefined for foreign,
 * unknown and deleted ids — one answer, mirroring `liveSpaceRow`. */
export async function liveVaultRow(db: VaultDb, id: string): Promise<VaultSummary | undefined> {
  const row = await db
    .selectFrom('vaults')
    .select(['id', 'key', 'name', 'position'])
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined
    ? undefined
    : { id: row.id, key: row.key, name: row.name, position: row.position };
}

/** A live vault node with the columns every service needs. */
export interface VaultNodeRow {
  id: string;
  vault_id: string;
  parent_id: string | null;
  kind: 'folder' | 'file' | 'attachment';
  name: string;
  protected: boolean;
  content: string | null;
  content_hash: string | null;
  version: number;
  position: number;
  updated_at: number;
  /** Card V8: the file endpoint names the last author; the conflict path
   * names the winner of a lost race. */
  updated_by: string | null;
}

const NODE_COLUMNS = [
  'id',
  'vault_id',
  'parent_id',
  'kind',
  'name',
  'protected',
  'content',
  'content_hash',
  'version',
  'position',
  'updated_at',
  'updated_by',
] as const;

/** The live node of this vault, or undefined for foreign, wrong-vault,
 * wrong-tenant and deleted ids. */
export async function liveNodeRow(
  db: VaultDb,
  vaultId: string,
  nodeId: string,
): Promise<VaultNodeRow | undefined> {
  return await db
    .selectFrom('vault_nodes')
    .select(NODE_COLUMNS)
    .where('id', '=', nodeId)
    .where('vault_id', '=', vaultId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
}

/**
 * Walks the parent chain from `nodeId` (inclusive) to the vault root and
 * returns the live ids along the way. Returns null when the chain leaves
 * the vault, hits a deleted row or loops — corrupt data then answers like
 * not-found for the caller instead of guessing.
 */
export async function ancestorIds(
  db: VaultDb,
  vaultId: string,
  nodeId: string,
): Promise<string[] | null> {
  const ids: string[] = [];
  const seen = new Set<string>();
  let current: string | null = nodeId;
  while (current !== null) {
    if (seen.has(current)) {
      return null; // cycle guard for corrupted parent chains
    }
    seen.add(current);
    const row = await db
      .selectFrom('vault_nodes')
      .select(['id', 'parent_id', 'vault_id', 'deleted_at'])
      .where('id', '=', current)
      .executeTakeFirst();
    if (row === undefined || row.vault_id !== vaultId || row.deleted_at !== null) {
      return null;
    }
    ids.push(row.id);
    current = row.parent_id;
  }
  return ids;
}

/** True when the node/folder `folderId` itself or any ancestor is protected
 * (spec 13 §6: protection applies to the folder and its whole subtree).
 * Any live node id may be passed — a file carries `protected = false`, so
 * its chain reduces to its ancestors' flags. A `folderId` of null is the
 * vault root, which is never protected; a broken chain reads as
 * not-protected here, and the callers re-check the chain's liveness
 * through their other queries anyway. */
export async function chainProtected(
  db: VaultDb,
  vaultId: string,
  folderId: string | null,
): Promise<boolean> {
  if (folderId === null) {
    return false;
  }
  const ids = await ancestorIds(db, vaultId, folderId);
  if (ids === null || ids.length === 0) {
    return false;
  }
  const hit = await db
    .selectFrom('vault_nodes')
    .select('id')
    .where('id', 'in', ids)
    .where('protected', '=', true)
    .executeTakeFirst();
  return hit !== undefined;
}

/** The `/`-joined path of a node (names, no leading slash; spec 13 §2);
 * null when the chain is broken (deleted or foreign parent). */
export async function nodePath(
  db: VaultDb,
  vaultId: string,
  nodeId: string,
): Promise<string | null> {
  const names: string[] = [];
  let current: string | null = nodeId;
  const seen = new Set<string>();
  while (current !== null) {
    if (seen.has(current)) {
      return null;
    }
    seen.add(current);
    const row = await db
      .selectFrom('vault_nodes')
      .select(['id', 'parent_id', 'name', 'vault_id', 'deleted_at'])
      .where('id', '=', current)
      .executeTakeFirst();
    if (row === undefined || row.vault_id !== vaultId || row.deleted_at !== null) {
      return null;
    }
    names.unshift(row.name);
    current = row.parent_id;
  }
  return names.join('/');
}

/** The path prefix of a folder including the trailing `/`, or `''` for the
 * vault root; null for a broken chain or a target that is not a live
 * folder. */
export async function folderPrefix(
  db: VaultDb,
  vaultId: string,
  parentId: string | null,
): Promise<string | null> {
  if (parentId === null) {
    return '';
  }
  const parent = await liveNodeRow(db, vaultId, parentId);
  if (parent === undefined || parent.kind !== 'folder') {
    return null;
  }
  const path = await nodePath(db, vaultId, parentId);
  return path === null ? null : `${path}/`;
}

/** Rejects paths longer than 1000 characters (spec 13 §2). */
export function assertPathLength(path: string): void {
  if (path.length > MAX_NODE_PATH_CHARS) {
    throw new ValidationError([
      { path: 'name', message: `Resulting path exceeds ${MAX_NODE_PATH_CHARS} characters` },
    ]);
  }
}

/**
 * Resolves the caller's effective role on the vault and requires at least
 * `min` (spec 13 §6: a grant on the vault covers all nodes; users without
 * any grant see no vault at all). Runs before the service transaction —
 * the engine queries on `ctx.db` and must never run inside an open
 * transaction (single-connection dialects deadlock); the per-request role
 * cache of the pipeline makes the call free after the permission check.
 */
export async function requireVaultRole(
  ctx: ServiceContext,
  vaultId: string,
  min: 'reader' | 'editor' | 'admin',
): Promise<ObjectRole> {
  const role = await effectiveRole(ctx, { type: 'vault', id: vaultId });
  if (ROLE_RANK[role] < ROLE_RANK[min]) {
    throw new ForbiddenError();
  }
  return role;
}

/**
 * The write gate of spec 13 §6: writing needs `editor` on the vault, but
 * below a protected folder (that folder and its whole subtree) only vault
 * admins may write. `folderId` is the folder the write lands in. Write
 * services re-check the protected chain inside their transaction with
 * `chainProtected` plus the cached effective role.
 */
export async function requireVaultWrite(
  ctx: ServiceContext,
  tenantId: string,
  vaultId: string,
  folderId: string | null,
): Promise<void> {
  const role = await requireVaultRole(ctx, vaultId, 'editor');
  if (role === 'admin') {
    return;
  }
  if (await chainProtected(scoped(ctx.db, tenantId), vaultId, folderId)) {
    throw new ForbiddenError('Only vault admins may write below a protected folder.');
  }
}

/**
 * Inside-transaction re-check of the protected-folder rule (spec 13 §6):
 * the role itself comes from the pipeline's per-request cache (no engine
 * query on the transaction's connection), only the chain is read again on
 * that connection. Write services call this after opening their
 * transaction, mirroring the pre-transaction `requireVaultWrite`.
 */
export async function assertNotProtectedWrite(
  ctx: ServiceContext,
  db: VaultDb,
  vaultId: string,
  folderId: string | null,
): Promise<void> {
  if (!(await chainProtected(db, vaultId, folderId))) {
    return;
  }
  const role = await effectiveRole(ctx, { type: 'vault', id: vaultId });
  if (role !== 'admin') {
    throw new ForbiddenError('Only vault admins may write below a protected folder.');
  }
}
