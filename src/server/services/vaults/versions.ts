import { z } from 'zod';
import { scoped } from '../../db/repositories/scoped.js';
import { defineService, type ServiceContext } from '../define.js';
import { NotFoundError, VersionConflictError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import { notifyVaultMirror } from './mirror.js';
import {
  assertNotProtectedWrite,
  assertPathLength,
  liveNodeRow,
  liveVaultRow,
  nodePath,
  requireVaultRole,
  requireVaultWrite,
  requireVaultsEnabled,
  sha256Hex,
  utf8ByteLength,
} from './guard.js';
import {
  fileVersionRow,
  insertFileVersion,
  listFileVersionRows,
  nodeSummary,
} from './versions-shared.js';

/**
 * Version services of vault files (card V3, docs/spec/13 §4): list, read and
 * restore. There is no publishing — every write already went live — so a
 * restore is one more write: it appends a NEW version carrying the restored
 * text (card V3: "Restore of a version writes a new version"), it never
 * deletes or rewrites the versions that came after.
 *
 * The restore update is again the conditional update on the current hash
 * (spec 13 §5): a file that changed between reading the version list and
 * restoring answers 409 `version_conflict` instead of clobbering.
 */

const idSchema = z.string().min(1).max(64);
const versionSchema = z.coerce.number().int().min(1);

const versionMetaSchema = z.object({
  version: z.number().int(),
  authorId: z.string().nullable(),
  /** Display name of the author (card V8b); null when the author is gone. */
  authorName: z.string().nullable(),
  source: z.enum(['ui', 'mcp', 'import']),
  tokenName: z.string().nullable(),
  createdAt: z.number().int(),
});

/**
 * Display names of version authors (users is an instance table — the
 * principalNames precedent from the vault overview applies).
 */
async function authorNames(
  ctx: ServiceContext,
  ids: (string | null)[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => id !== null))];
  if (unique.length === 0) {
    return new Map();
  }
  const rows = await ctx.db
    .selectFrom('users')
    .select(['id', 'name', 'email'])
    .where('id', 'in', unique)
    .execute();
  return new Map(
    rows.map((row) => [row.id, row.name !== null && row.name.trim() !== '' ? row.name : row.email]),
  );
}

export const vaultsListVersionsService = defineService({
  name: 'vaults.list_versions',
  description:
    'Lists the stored versions of a vault file, newest first, without content. ' +
    'Needs reader on the vault.',
  input: z.object({ id: idSchema, nodeId: idSchema }),
  output: z.object({ versions: z.array(versionMetaSchema) }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'GET', path: '/api/vaults/:id/versions' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_history',
  handler: async (ctx, { id, nodeId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    await requireVaultRole(ctx, vault.id, 'reader');
    const node = await liveNodeRow(db, vault.id, nodeId);
    if (node === undefined || node.kind !== 'file') {
      throw new NotFoundError();
    }
    const rows = await listFileVersionRows(db, node.id);
    const names = await authorNames(
      ctx,
      rows.map((row) => row.author_id),
    );
    return {
      versions: rows.map((row) => ({
        version: row.version,
        authorId: row.author_id,
        authorName: row.author_id === null ? null : (names.get(row.author_id) ?? null),
        source: row.source,
        tokenName: row.token_name,
        createdAt: row.created_at,
      })),
    };
  },
});

export const vaultsGetVersionService = defineService({
  name: 'vaults.get_version',
  description: 'Reads one stored version of a vault file including its content; needs reader.',
  input: z.object({ id: idSchema, nodeId: idSchema, version: versionSchema }),
  output: versionMetaSchema.extend({ content: z.string() }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'GET', path: '/api/vaults/:id/versions/:version' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_read_version',
  handler: async (ctx, { id, nodeId, version }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    await requireVaultRole(ctx, vault.id, 'reader');
    const node = await liveNodeRow(db, vault.id, nodeId);
    if (node === undefined || node.kind !== 'file') {
      throw new NotFoundError();
    }
    const row = await fileVersionRow(db, node.id, version);
    if (row === undefined) {
      throw new NotFoundError('Version not found');
    }
    const names = await authorNames(ctx, [row.author_id]);
    return {
      version: row.version,
      authorId: row.author_id,
      authorName: row.author_id === null ? null : (names.get(row.author_id) ?? null),
      source: row.source,
      tokenName: row.token_name,
      createdAt: row.created_at,
      content: row.content,
    };
  },
});

export const vaultsRestoreVersionService = defineService({
  name: 'vaults.restore_version',
  description:
    'Restores a stored version of a vault file by writing it as a NEW version; later ' +
    'versions stay untouched. Needs editor on the vault; below a protected folder ' +
    'admin only. A file that changed since reading answers version_conflict (409).',
  input: z.object({ id: idSchema, nodeId: idSchema, version: versionSchema }),
  output: z.object({
    id: z.string(),
    parentId: z.string().nullable(),
    kind: z.enum(['folder', 'file', 'attachment']),
    name: z.string(),
    path: z.string(),
    protected: z.boolean(),
    version: z.number().int(),
    contentHash: z.string().nullable(),
    updatedAt: z.number().int(),
  }),
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/nodes/:nodeId/restore' },
  mcp: false,
  mcpReason: 'rebuild via vault_read_version plus vault_write',
  handler: async (ctx, { id, nodeId, version }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db0 = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db0, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    const node = await liveNodeRow(db0, vault.id, nodeId);
    if (node === undefined || node.kind !== 'file' || node.content === null) {
      throw new NotFoundError();
    }
    await requireVaultWrite(ctx, tenantId, vault.id, node.parent_id);
    const restored = await ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      await assertNotProtectedWrite(ctx, db, vault.id, node.parent_id);
      const source = await fileVersionRow(db, node.id, version);
      if (source === undefined) {
        throw new NotFoundError('Version not found');
      }
      const prefix =
        node.parent_id === null ? '' : `${(await nodePath(db, vault.id, node.parent_id)) ?? ''}/`;
      const path = prefix === '' ? node.name : `${prefix}${node.name}`;
      assertPathLength(path);
      const now = ctx.now().getTime();
      const authorId = ctx.user!.id;
      const hash = sha256Hex(source.content);
      const bytes = utf8ByteLength(source.content);
      const newVersion = node.version + 1;
      const update = await db
        .updateTable('vault_nodes')
        .set({
          content: source.content,
          content_hash: hash,
          size: bytes,
          version: newVersion,
          updated_at: now,
          updated_by: authorId,
        })
        .where('id', '=', node.id)
        .where('content_hash', '=', node.content_hash)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (Number(update.numUpdatedRows) === 0) {
        const current = await liveNodeRow(db, vault.id, node.id);
        if (current === undefined) {
          throw new NotFoundError();
        }
        throw new VersionConflictError(current.version);
      }
      await insertFileVersion(db, {
        nodeId: node.id,
        version: newVersion,
        content: source.content,
        authorId,
        source: ctx.source,
        tokenName: ctx.tokenName,
        now,
      });
      return nodeSummary({ ...node, version: newVersion, content_hash: hash }, path, now);
    });
    // the mirror follows the restored bytes (card V12)
    notifyVaultMirror(tenantId, vault.id);
    return restored;
  },
});

/** Version services for vault files, registered with every instance. */
export const vaultVersionServices = [
  vaultsListVersionsService,
  vaultsGetVersionService,
  vaultsRestoreVersionService,
];
