import { z } from 'zod';
import { scoped } from '../../db/repositories/scoped.js';
import { newId } from '../../db/util.js';
import { defineService } from '../define.js';
import {
  FileTooLargeError,
  InvalidMoveTargetError,
  NameTakenError,
  NotFoundError,
  ValidationError,
  VersionConflictError,
} from '../errors.js';
import { nextPosition } from '../hierarchy/position.js';
import { publishVaultNodeEvent } from './live.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import {
  ancestorIds,
  assertNotProtectedWrite,
  assertPathLength,
  COALESCE_WINDOW_MS,
  folderPrefix,
  liveNodeRow,
  liveVaultRow,
  MAX_FILE_BYTES,
  MAX_NODE_PATH_CHARS,
  nameKeyOf,
  nodePath,
  requireVaultRole,
  requireVaultWrite,
  requireVaultsEnabled,
  sha256Hex,
  utf8ByteLength,
  validateNodeName,
  type VaultDb,
  type VaultNodeRow,
} from './guard.js';
import { insertFileVersion, latestFileVersionRow, nodeSummary } from './versions-shared.js';
import { applyLinkUpdates, reresolveVaultLinks, subtreeIds, syncFileLinks } from './links.js';

/**
 * Node services inside a vault (card V3, docs/spec/13 §2/§5/§6): create
 * folder, read file, write file (create or update with base hash), rename,
 * move and protect. Trash, links and attachment uploads are card V3b; the
 * MCP tools are card V4.
 *
 * Transaction doctrine (SQLite shares one connection): tenant/vault lookups
 * and engine role checks run before the transaction opens; inside it every
 * read goes through `scoped(trx)` so nothing touches the shared connection
 * twice. The state-dependent checks the card demands atomically — free
 * sibling name, protected chain, path length, base hash — all run inside
 * that transaction.
 *
 * Concurrency: two writers holding the same base hash cannot both win — the
 * content update is written as a conditional update
 * (`WHERE content_hash = <base>`), which is atomic on every supported
 * dialect; the loser sees zero updated rows and answers 409
 * `version_conflict` (spec 13 §5).
 */

const idSchema = z.string().min(1).max(64);
const hashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Expected a 64-character lowercase hex digest');

/** Node names arrive un-trimmed: spec 13 §2 forbids specific characters,
 * not whitespace, and the stored text is kept byte for byte (spec 13 §3). */
const nodeNameSchema = z.string().min(1);
const parentIdSchema = idSchema.nullable();

/** A vault file is Markdown; attachment uploads are card V3b. */
function assertMarkdownName(name: string): void {
  if (!name.toLowerCase().endsWith('.md')) {
    throw new ValidationError([
      { path: 'name', message: 'Vault files must carry the .md extension (spec 13 §2)' },
    ]);
  }
}

/** Live sibling with the same name (case-insensitive), any kind. Always
 * called inside the writer's transaction (card V3). */
async function siblingByName(
  db: VaultDb,
  vaultId: string,
  parentId: string | null,
  nameKey: string,
): Promise<VaultNodeRow | undefined> {
  return await db
    .selectFrom('vault_nodes')
    .select([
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
    ])
    .where('vault_id', '=', vaultId)
    .where('deleted_at', 'is', null)
    .where((eb) =>
      parentId === null ? eb('parent_id', 'is', null) : eb('parent_id', '=', parentId),
    )
    .where('name_key', '=', nameKey)
    .executeTakeFirst();
}

/** The deepest resulting path length when the subtree of `nodeId` gets the
 * prefix `nodePathStr`: walks the live subtree level by level (one query
 * per depth) instead of recursive SQL, so every dialect follows it. */
async function maxSubtreePathLength(
  db: VaultDb,
  vaultId: string,
  nodeId: string,
  nodePathStr: string,
): Promise<number> {
  let longest = nodePathStr.length;
  let frontier = new Map<string, number>([[nodeId, nodePathStr.length]]);
  const seen = new Set<string>([nodeId]);
  while (frontier.size > 0) {
    const rows = await db
      .selectFrom('vault_nodes')
      .select(['id', 'parent_id', 'name'])
      .where('vault_id', '=', vaultId)
      .where('deleted_at', 'is', null)
      .where('parent_id', 'in', [...frontier.keys()])
      .execute();
    const next = new Map<string, number>();
    for (const row of rows) {
      if (seen.has(row.id) || row.parent_id === null) {
        continue; // cycle guard for corrupted data
      }
      seen.add(row.id);
      const parentLength = frontier.get(row.parent_id) ?? nodePathStr.length;
      const rowLength = parentLength + 1 + row.name.length;
      longest = Math.max(longest, rowLength);
      next.set(row.id, rowLength);
    }
    frontier = next;
  }
  return longest;
}

/** Next sibling position (step 1024) inside a transaction. */
async function siblingPosition(
  db: VaultDb,
  vaultId: string,
  parentId: string | null,
): Promise<number> {
  const rows = await db
    .selectFrom('vault_nodes')
    .select('position')
    .where('vault_id', '=', vaultId)
    .where('deleted_at', 'is', null)
    .where((eb) =>
      parentId === null ? eb('parent_id', 'is', null) : eb('parent_id', '=', parentId),
    )
    .execute();
  return nextPosition(rows.map((row) => row.position));
}

const nodeResultSchema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  kind: z.enum(['folder', 'file', 'attachment']),
  name: z.string(),
  path: z.string(),
  protected: z.boolean(),
  version: z.number().int(),
  contentHash: z.string().nullable(),
  updatedAt: z.number().int(),
});

/** One file whose link text a rename/move rewrote (or could not, because
 * the actor may not write it) — card V3b, spec 13 §7. */
const linkFileSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  version: z.number().int(),
});

// ---------------------------------------------------------------------------
// vaults.create_folder
// ---------------------------------------------------------------------------

export const vaultsCreateFolderService = defineService({
  name: 'vaults.create_folder',
  description:
    'Creates a folder in a vault. Needs editor on the vault; only vault admins may ' +
    'write into a protected folder or its subtree.',
  input: z.object({ id: idSchema, parentId: parentIdSchema, name: nodeNameSchema }),
  output: nodeResultSchema,
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/folders' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_mkdir',
  handler: async (ctx, { id, parentId, name }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const vault = await liveVaultRow(scoped(ctx.db, tenantId), id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    validateNodeName(name, 'name');
    await requireVaultWrite(ctx, tenantId, vault.id, parentId);
    const folder = await ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      await assertNotProtectedWrite(ctx, db, vault.id, parentId);
      const prefix = await folderPrefix(db, vault.id, parentId);
      if (prefix === null) {
        throw new NotFoundError('Target folder not found');
      }
      const path = prefix === '' ? name : `${prefix}${name}`;
      assertPathLength(path);
      if (await siblingByName(db, vault.id, parentId, nameKeyOf(name))) {
        throw new NameTakenError();
      }
      const now = ctx.now().getTime();
      const nodeId = newId();
      const position = await siblingPosition(db, vault.id, parentId);
      await db
        .insertInto('vault_nodes', {
          id: nodeId,
          vault_id: vault.id,
          parent_id: parentId,
          kind: 'folder',
          name,
          name_key: nameKeyOf(name),
          protected: false,
          content: null,
          content_hash: null,
          version: 1,
          mime: null,
          size: null,
          storage_key: null,
          sha256: null,
          position,
          created_at: now,
          updated_at: now,
          created_by: ctx.user!.id,
          updated_by: ctx.user!.id,
        })
        .execute();
      return {
        id: nodeId,
        parentId,
        kind: 'folder' as const,
        name,
        path,
        protected: false,
        version: 1,
        contentHash: null,
        updatedAt: now,
      };
    });
    publishVaultNodeEvent(ctx, 'created', {
      vaultId: vault.id,
      nodeId: folder.id,
      path: folder.path,
    });
    return folder;
  },
});

// ---------------------------------------------------------------------------
// vaults.read_file
// ---------------------------------------------------------------------------

export const vaultsReadFileService = defineService({
  name: 'vaults.read_file',
  description: 'Reads one vault file with its content, current hash and version; needs reader.',
  input: z.object({ id: idSchema, nodeId: idSchema }),
  output: z.object({
    id: z.string(),
    parentId: z.string().nullable(),
    kind: z.literal('file'),
    name: z.string(),
    path: z.string(),
    protected: z.boolean(),
    content: z.string(),
    contentHash: z.string(),
    version: z.number().int(),
    updatedAt: z.number().int(),
    // Card V8: the page bar shows "last changed … by <author>"; users is an
    // instance table, resolved like the vault overview does.
    updatedBy: z.string().nullable(),
  }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'GET', path: '/api/vaults/:id/files/:nodeId' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_read',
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
    if (node === undefined || node.kind !== 'file' || node.content === null) {
      throw new NotFoundError();
    }
    const path = await nodePath(db, vault.id, nodeId);
    if (path === null) {
      throw new NotFoundError();
    }
    // Display name of the last author (users is an instance table — the
    // principalNames precedent from the vault overview applies).
    const authorRow =
      node.updated_by === null
        ? undefined
        : await ctx.db
            .selectFrom('users')
            .select(['name', 'email'])
            .where('id', '=', node.updated_by)
            .executeTakeFirst();
    return {
      id: node.id,
      parentId: node.parent_id,
      kind: 'file' as const,
      name: node.name,
      path,
      // Boolean(): better-sqlite3 hands 0/1 for boolean columns (card t_11b727d5).
      protected: Boolean(node.protected),
      content: node.content,
      contentHash: node.content_hash ?? '',
      version: node.version,
      updatedAt: node.updated_at,
      updatedBy:
        authorRow === undefined
          ? null
          : authorRow.name !== null && authorRow.name.trim() !== ''
            ? authorRow.name
            : authorRow.email,
    };
  },
});

/** The base-hash guard lost inside the write transaction (spec 13 §5).
 * Pure control flow: it carries the winner id out of `execute()` so the
 * handler can resolve the display name AFTER the transaction ended — the
 * SQLite dialect (deployment mode 1) shares the one connection the
 * transaction holds, and a root `ctx.db` read from inside it would wait
 * forever (transaction doctrine at the top of this file). */
class BaseHashConflictSignal extends Error {
  constructor(
    readonly currentVersion: number,
    readonly winnerId: string | null,
  ) {
    super('the write lost the base-hash guard');
  }
}

// ---------------------------------------------------------------------------
// vaults.write_file
// ---------------------------------------------------------------------------

export const vaultsWriteFileService = defineService({
  name: 'vaults.write_file',
  description:
    'Creates or updates a .md file in a vault. Updating an existing file must name the ' +
    'content hash it is based on; a stale hash answers version_conflict (409) and writes ' +
    'nothing. A write by the same author with the same source within five minutes of the ' +
    'newest version updates that version instead of adding one. Needs editor on the ' +
    'vault; protected folders are admin-only.',
  input: z.object({
    id: idSchema,
    parentId: parentIdSchema,
    name: nodeNameSchema,
    content: z.string(),
    baseHash: hashSchema.optional(),
  }),
  output: z.object({
    id: z.string(),
    name: z.string(),
    path: z.string(),
    contentHash: z.string(),
    version: z.number().int(),
    updatedAt: z.number().int(),
    coalesced: z.boolean(),
  }),
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/files' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_write',
  handler: async (ctx, { id, parentId, name, content, baseHash }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const vault = await liveVaultRow(scoped(ctx.db, tenantId), id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    validateNodeName(name, 'name');
    assertMarkdownName(name);
    const bytes = utf8ByteLength(content);
    if (bytes > MAX_FILE_BYTES) {
      throw new FileTooLargeError(`Markdown files are limited to ${MAX_FILE_BYTES} bytes`);
    }
    await requireVaultWrite(ctx, tenantId, vault.id, parentId);
    // Review round 1 (card V8): the winner lookup runs AFTER the transaction
    // has ended — on the shared SQLite connection (deployment mode 1) a root
    // ctx.db read from inside an open transaction deadlocks the server. The
    // transaction raises a signal, this catch resolves it outside.
    // what a successful transaction must publish afterwards (card V9)
    let wrote: { kind: 'created' | 'changed'; nodeId: string; path: string } | undefined;
    try {
      const written = await ctx.db.transaction().execute(async (trx) => {
        const db = scoped(trx, tenantId);
        await assertNotProtectedWrite(ctx, db, vault.id, parentId);
        const prefix = await folderPrefix(db, vault.id, parentId);
        if (prefix === null) {
          throw new NotFoundError('Target folder not found');
        }
        const path = prefix === '' ? name : `${prefix}${name}`;
        assertPathLength(path);
        const hash = sha256Hex(content);
        const now = ctx.now().getTime();
        const authorId = ctx.user!.id;
        const existing = await siblingByName(db, vault.id, parentId, nameKeyOf(name));
        if (existing === undefined) {
          if (baseHash !== undefined) {
            throw new ValidationError([
              {
                path: 'baseHash',
                message: 'A new file has no hash to base on; omit baseHash to create it',
              },
            ]);
          }
          const nodeId = newId();
          const position = await siblingPosition(db, vault.id, parentId);
          await db
            .insertInto('vault_nodes', {
              id: nodeId,
              vault_id: vault.id,
              parent_id: parentId,
              kind: 'file',
              name,
              name_key: nameKeyOf(name),
              protected: false,
              content,
              content_hash: hash,
              version: 1,
              mime: 'text/markdown',
              size: bytes,
              storage_key: null,
              sha256: null,
              position,
              created_at: now,
              updated_at: now,
              created_by: authorId,
              updated_by: authorId,
            })
            .execute();
          await insertFileVersion(db, {
            nodeId,
            version: 1,
            content,
            authorId,
            source: ctx.source,
            tokenName: ctx.tokenName,
            now,
          });
          // links are tracked from every write (spec 13 §7); the reresolve
          // also lets older files resolve to this new file (V3b)
          await syncFileLinks(db, nodeId, content, { now, userId: authorId });
          await reresolveVaultLinks(db, vault.id);
          wrote = { kind: 'created', nodeId, path };
          return {
            id: nodeId,
            name,
            path,
            contentHash: hash,
            version: 1,
            updatedAt: now,
            coalesced: false,
          };
        }
        if (existing.kind !== 'file' || existing.content === null) {
          throw new NameTakenError();
        }
        // The stored display name stays untouched by a content write; a
        // differently-cased payload name addresses the file (name_key match)
        // but renaming is the rename service's job.
        const displayName = existing.name;
        const displayPath = prefix === '' ? displayName : `${prefix}${displayName}`;
        if (baseHash === undefined) {
          throw new ValidationError([
            {
              path: 'baseHash',
              message: 'Updating an existing file must name the content hash it is based on',
            },
          ]);
        }
        // Coalescing (spec 13 §4): same author, same source, within the window
        // of the newest version — that version is updated instead of a new one
        // added. Any other author or source always adds a version.
        const latest = await latestFileVersionRow(db, existing.id);
        const coalesce =
          latest !== undefined &&
          latest.author_id === authorId &&
          latest.source === ctx.source &&
          now - latest.created_at <= COALESCE_WINDOW_MS;
        const newVersion =
          latest === undefined
            ? existing.version + 1
            : coalesce
              ? latest.version
              : latest.version + 1;
        // Atomic base-hash guard (spec 13 §5): the update lands only while the
        // row still carries the base hash, so exactly one of two racing
        // writers wins on every supported dialect.
        const update = await db
          .updateTable('vault_nodes')
          .set({
            content,
            content_hash: hash,
            size: bytes,
            version: newVersion,
            updated_at: now,
            updated_by: authorId,
          })
          .where('id', '=', existing.id)
          .where('content_hash', '=', baseHash)
          .where('deleted_at', 'is', null)
          .executeTakeFirst();
        if (Number(update.numUpdatedRows) === 0) {
          const current = await liveNodeRow(db, vault.id, existing.id);
          if (current === undefined) {
            throw new NotFoundError();
          }
          // Card V8: the losing editor names the winner ("Changed by <name>").
          // The lookup must NOT run here (review round 1): the SQLite dialect
          // shares the one connection this transaction holds, so a root ctx.db
          // read would wait forever. The signal carries the winner id out of
          // execute(); the handler resolves the name after the rollback.
          throw new BaseHashConflictSignal(current.version, current.updated_by);
        }
        if (coalesce) {
          await db
            .updateTable('vault_file_versions')
            .set({ content, updated_at: now })
            .where('node_id', '=', existing.id)
            .where('version', '=', newVersion)
            .execute();
        } else {
          await insertFileVersion(db, {
            nodeId: existing.id,
            version: newVersion,
            content,
            authorId,
            source: ctx.source,
            tokenName: ctx.tokenName,
            now,
          });
        }
        // links are tracked from every write (spec 13 §7); the reresolve
        // covers targets this write created, removed or left ambiguous (V3b)
        await syncFileLinks(db, existing.id, content, { now, userId: authorId });
        await reresolveVaultLinks(db, vault.id);
        wrote = { kind: 'changed', nodeId: existing.id, path: displayPath };
        return {
          id: existing.id,
          name: displayName,
          path: displayPath,
          contentHash: hash,
          version: newVersion,
          updatedAt: now,
          coalesced: coalesce,
        };
      });
      if (wrote !== undefined) {
        publishVaultNodeEvent(ctx, wrote.kind, {
          vaultId: vault.id,
          nodeId: wrote.nodeId,
          path: wrote.path,
          version: written.version,
        });
      }
      return written;
    } catch (err) {
      if (err instanceof BaseHashConflictSignal) {
        // The transaction has rolled back; reading the winner is safe now.
        const winnerRow =
          err.winnerId === null
            ? undefined
            : await ctx.db
                .selectFrom('users')
                .select(['name', 'email'])
                .where('id', '=', err.winnerId)
                .executeTakeFirst();
        const changedBy =
          winnerRow === undefined
            ? null
            : winnerRow.name !== null && winnerRow.name.trim() !== ''
              ? winnerRow.name
              : winnerRow.email;
        throw new VersionConflictError(err.currentVersion, changedBy);
      }
      throw err;
    }
  },
});

// ---------------------------------------------------------------------------
// vaults.rename_node
// ---------------------------------------------------------------------------

export const vaultsRenameNodeService = defineService({
  name: 'vaults.rename_node',
  description:
    'Renames a folder or file inside its folder; a file keeps the .md extension ' +
    '(spec 13 §2). Needs editor; renaming a protected folder itself or anything ' +
    'inside its subtree is admin-only. Links pointing at the node are rewritten: ' +
    'only their target text changes, and files the actor may not write are ' +
    'listed untouched (spec 13 §7, card V3b).',
  input: z.object({ id: idSchema, nodeId: idSchema, name: nodeNameSchema }),
  output: nodeResultSchema.extend({
    linksUpdated: z.array(linkFileSchema),
    linksSkipped: z.array(linkFileSchema),
  }),
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/nodes/:nodeId/rename' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_move',
  handler: async (ctx, { id, nodeId, name }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db0 = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db0, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    validateNodeName(name, 'name');
    const node = await liveNodeRow(db0, vault.id, nodeId);
    if (node === undefined) {
      throw new NotFoundError();
    }
    if (node.kind === 'file') {
      assertMarkdownName(name);
    }
    // A rename is a write IN the node's own protected zone: spec 13 §6 covers
    // the protected folder itself and its whole subtree, so the check walks
    // the node's chain including the node (chainProtected(node.id) also
    // covers every ancestor through node.parent_id).
    await requireVaultWrite(ctx, tenantId, vault.id, node.id);
    const role = await requireVaultRole(ctx, vault.id, 'editor');
    let renamedPath: string | undefined;
    const renamed = await ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      await assertNotProtectedWrite(ctx, db, vault.id, node.id);
      const prefix = await folderPrefix(db, vault.id, node.parent_id);
      if (prefix === null) {
        throw new NotFoundError('Parent folder not found');
      }
      const clash = await siblingByName(db, vault.id, node.parent_id, nameKeyOf(name));
      if (clash !== undefined && clash.id !== node.id) {
        throw new NameTakenError();
      }
      const newPath = prefix === '' ? name : `${prefix}${name}`;
      const deepest = await maxSubtreePathLength(db, vault.id, node.id, newPath);
      if (deepest > MAX_NODE_PATH_CHARS) {
        throw new ValidationError([
          { path: 'name', message: `Resulting path exceeds ${MAX_NODE_PATH_CHARS} characters` },
        ]);
      }
      const now = ctx.now().getTime();
      await db
        .updateTable('vault_nodes')
        .set({ name, name_key: nameKeyOf(name), updated_at: now, updated_by: ctx.user!.id })
        .where('id', '=', node.id)
        .execute();
      // spec 13 §7: links pointing at the renamed node (or its subtree)
      // follow through the V2 library, only their target text changing
      const affected = await subtreeIds(db, vault.id, node.id);
      const links = await applyLinkUpdates(ctx, db, vault.id, affected, role, now);
      renamedPath = newPath;
      return {
        ...nodeSummary({ ...node, name }, newPath, now),
        linksUpdated: links.updated,
        linksSkipped: links.skipped,
      };
    });
    if (renamedPath !== undefined) {
      publishVaultNodeEvent(ctx, 'renamed', {
        vaultId: vault.id,
        nodeId: node.id,
        path: renamedPath,
      });
    }
    return renamed;
  },
});

// ---------------------------------------------------------------------------
// vaults.move_node
// ---------------------------------------------------------------------------

export const vaultsMoveNodeService = defineService({
  name: 'vaults.move_node',
  description:
    'Moves a folder or file to another folder (null moves to the vault root). ' +
    'Needs editor; a move touches both the source chain and the destination ' +
    'chain, so a protected folder on either side is admin-only. An optional ' +
    'targetVaultId moves the whole subtree into another vault (card V7) — the ' +
    'actor then needs write access in both. Links pointing at the node are ' +
    'rewritten: only their target text changes, and files the actor may not ' +
    'write are listed untouched (spec 13 §7, card V3b).',
  input: z.object({
    id: idSchema,
    nodeId: idSchema,
    targetParentId: parentIdSchema,
    targetVaultId: idSchema.optional(),
  }),
  output: nodeResultSchema.extend({
    linksUpdated: z.array(linkFileSchema),
    linksSkipped: z.array(linkFileSchema),
  }),
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/nodes/:nodeId/move' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_move',
  handler: async (ctx, { id, nodeId, targetParentId, targetVaultId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db0 = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db0, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    const node = await liveNodeRow(db0, vault.id, nodeId);
    if (node === undefined) {
      throw new NotFoundError();
    }
    // Card V7: an optional targetVaultId names the destination vault; the
    // move stays inside the source vault when it is absent or identical.
    const dest =
      targetVaultId === undefined || targetVaultId === vault.id
        ? vault
        : await liveVaultRow(db0, targetVaultId);
    if (dest === undefined) {
      throw new NotFoundError('Destination vault not found');
    }
    const crossVault = dest.id !== vault.id;
    // A move is a write on BOTH chains: removing a node from a protected
    // subtree writes in that zone just as writing into it does, and moving
    // the protected folder itself is a write in the zone too (spec 13 §6
    // covers the folder and its whole subtree). Check the source chain
    // including the node itself in addition to the target chain — which
    // lives in the destination vault for a cross-vault move (card V7).
    await requireVaultWrite(ctx, tenantId, vault.id, node.id);
    await requireVaultWrite(ctx, tenantId, dest.id, targetParentId);
    const role = await requireVaultRole(ctx, vault.id, 'editor');
    const moved = await ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      if (targetParentId !== null) {
        if (targetParentId === node.id) {
          throw new InvalidMoveTargetError('A node cannot be moved into itself');
        }
        const chain = await ancestorIds(db, dest.id, targetParentId);
        if (chain === null) {
          throw new NotFoundError('Target folder not found');
        }
        if (chain.includes(node.id)) {
          throw new InvalidMoveTargetError('A node cannot be moved into its own subtree');
        }
      }
      await assertNotProtectedWrite(ctx, db, vault.id, node.id);
      await assertNotProtectedWrite(ctx, db, dest.id, targetParentId);
      const prefix = await folderPrefix(db, dest.id, targetParentId);
      if (prefix === null) {
        throw new NotFoundError('Target folder not found');
      }
      const targetPath = prefix === '' ? node.name : `${prefix}${node.name}`;
      // The subtree still carries the SOURCE vault id while the resulting
      // path is measured — the relocation below is what moves it over.
      const deepest = await maxSubtreePathLength(db, vault.id, node.id, targetPath);
      if (deepest > MAX_NODE_PATH_CHARS) {
        throw new ValidationError([
          {
            path: 'targetParentId',
            message: `Resulting path exceeds ${MAX_NODE_PATH_CHARS} characters`,
          },
        ]);
      }
      const clash = await siblingByName(db, dest.id, targetParentId, nameKeyOf(node.name));
      if (clash !== undefined && clash.id !== node.id) {
        throw new NameTakenError();
      }
      const now = ctx.now().getTime();
      const position = await siblingPosition(db, dest.id, targetParentId);
      // Read the subtree BEFORE any relocation: the walk keys on the source
      // vault id, which the cross-vault update below replaces (card V7).
      const affected = await subtreeIds(db, vault.id, node.id);
      if (crossVault) {
        await db
          .updateTable('vault_nodes')
          .set({ vault_id: dest.id })
          .where('id', 'in', [...affected])
          .execute();
      }
      await db
        .updateTable('vault_nodes')
        .set({ parent_id: targetParentId, position, updated_at: now, updated_by: ctx.user!.id })
        .where('id', '=', node.id)
        .execute();
      if (crossVault) {
        // Vault-wide links (spec 13 §7): after a cross-vault move no [[...]]
        // target text can survive on either side — references left in the
        // source vault and references carried into the destination are simply
        // no longer resolvable there. Re-resolve both vaults so dangling
        // references are marked broken instead of rewritten across vaults.
        await reresolveVaultLinks(db, vault.id);
        await reresolveVaultLinks(db, dest.id);
        return {
          ...nodeSummary(node, targetPath, now),
          linksUpdated: [],
          linksSkipped: [],
        };
      }
      // spec 13 §7: links pointing at the moved node (or its subtree)
      // follow through the V2 library, only their target text changing
      const links = await applyLinkUpdates(ctx, db, vault.id, affected, role, now);
      return {
        ...nodeSummary(node, targetPath, now),
        linksUpdated: links.updated,
        linksSkipped: links.skipped,
      };
    });
    if (dest.id === vault.id) {
      publishVaultNodeEvent(ctx, 'moved', { vaultId: dest.id, nodeId: node.id, path: moved.path });
    } else {
      // a cross-vault move leaves the source tree and joins another one
      publishVaultNodeEvent(ctx, 'deleted', {
        vaultId: vault.id,
        nodeId: node.id,
        path: moved.path,
      });
      publishVaultNodeEvent(ctx, 'created', {
        vaultId: dest.id,
        nodeId: node.id,
        path: moved.path,
      });
    }
    return moved;
  },
});

// ---------------------------------------------------------------------------
// vaults.protect_node
// ---------------------------------------------------------------------------

export const vaultsProtectNodeService = defineService({
  name: 'vaults.protect_node',
  description:
    'Marks a folder protected (or lifts the mark): below it only vault admins may ' +
    'write (spec 13 §6). Needs admin on the vault.',
  input: z.object({ id: idSchema, nodeId: idSchema, protected: z.boolean() }),
  output: z.object({ id: z.string(), protected: z.boolean() }),
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/nodes/:nodeId/protect' },
  mcp: false,
  mcpReason: 'exposed as MCP tool vault_protect (admin only)',
  handler: async (ctx, { id, nodeId, protected: isProtected }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const vault = await liveVaultRow(scoped(ctx.db, tenantId), id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    return ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      const node = await liveNodeRow(db, vault.id, nodeId);
      if (node === undefined) {
        throw new NotFoundError();
      }
      if (node.kind !== 'folder') {
        throw new ValidationError([
          { path: 'nodeId', message: 'Only folders can be protected (spec 13 §6)' },
        ]);
      }
      const now = ctx.now().getTime();
      await db
        .updateTable('vault_nodes')
        .set({ protected: isProtected, updated_at: now, updated_by: ctx.user!.id })
        .where('id', '=', node.id)
        .execute();
      return { id: node.id, protected: isProtected };
    });
  },
});

/** Node services of a vault, registered with every instance (card V3). */
export const vaultNodeServices = [
  vaultsCreateFolderService,
  vaultsReadFileService,
  vaultsWriteFileService,
  vaultsRenameNodeService,
  vaultsMoveNodeService,
  vaultsProtectNodeService,
];
