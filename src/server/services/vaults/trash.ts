import { z } from 'zod';
import { effectiveRole } from '../../permissions/engine.js';
import { scoped } from '../../db/repositories/scoped.js';
import { defineService } from '../define.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import {
  chainProtected,
  liveNodeRow,
  liveVaultRow,
  nameKeyOf,
  nodePath,
  requireVaultRole,
  requireVaultWrite,
  requireVaultsEnabled,
  type VaultDb,
} from './guard.js';
import { publishVaultNodeEvent } from './live.js';
import { notifyVaultMirror } from './mirror.js';
import { reresolveVaultLinks } from './links.js';
import { uniqueName } from './naming.js';

/**
 * Vault trash (card V3b, docs/spec/13 §8): delete is a soft delete of a
 * node and its whole subtree (or of a whole vault) into the trash, restore
 * brings the subtree back with its structure, purge removes the rows and
 * the stored attachment bytes. Deleted files stay in the tree with
 * `deleted_at` set, so links pointing at them keep their rows and simply
 * resolve to nothing — exactly the broken-link picture spec 13 §7/§8 asks
 * for — and `reresolveVaultLinks` after every trash mutation refreshes the
 * picture.
 *
 * Decisions (spec 13 §8 names the operations, not the edges): deleting or
 * restoring a subtree that contains protected folders is admin-only like
 * every write in a protected zone; restore keeps the placement and restores
 * deleted ancestors with the node (the structure comes back whole), and a
 * name a live sibling took in the meantime yields `name (n)` with the
 * answer saying so; purge and the whole-vault operations need vault admin.
 */

const idSchema = z.string().min(1).max(64);

interface TrashNodeRow {
  id: string;
  parent_id: string | null;
  kind: 'folder' | 'file' | 'attachment';
  name: string;
  name_key: string;
  protected: boolean;
  deleted_at: number | null;
  storage_key: string | null;
}

/** Every row of the subtree of `rootId` (live and trashed alike,
 * cycle-safe) — restore and purge address both states. */
async function trashSubtree(db: VaultDb, vaultId: string, rootId: string): Promise<TrashNodeRow[]> {
  const all = await db
    .selectFrom('vault_nodes')
    .select([
      'id',
      'parent_id',
      'kind',
      'name',
      'name_key',
      'protected',
      'deleted_at',
      'storage_key',
    ])
    .where('vault_id', '=', vaultId)
    .execute();
  const byParent = new Map<string | null, TrashNodeRow[]>();
  for (const row of all) {
    const list = byParent.get(row.parent_id) ?? [];
    list.push(row);
    byParent.set(row.parent_id, list);
  }
  const root = all.find((row) => row.id === rootId);
  if (root === undefined) {
    return [];
  }
  const collected: TrashNodeRow[] = [];
  const seen = new Set<string>([rootId]);
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    collected.push(current);
    for (const child of byParent.get(current.id) ?? []) {
      if (!seen.has(child.id)) {
        seen.add(child.id);
        stack.push(child);
      }
    }
  }
  return collected;
}

/** A subtree that still contains protected folders (below the root) is a
 * write inside the protected zone for its whole content — admins only. */
function assertProtectedContent(role: string, subtree: TrashNodeRow[], rootId: string): void {
  if (role === 'admin') {
    return;
  }
  if (subtree.some((row) => row.id !== rootId && row.protected)) {
    throw new ForbiddenError(
      'Only vault admins may delete or restore content that contains protected folders (spec 13 §6).',
    );
  }
}

// ---------------------------------------------------------------------------
// vaults.delete_node / vaults.restore_node / vaults.purge_node
// ---------------------------------------------------------------------------

export const vaultsDeleteNodeService = defineService({
  name: 'vaults.delete_node',
  description:
    'Moves a file, attachment or folder (with its whole content) into the trash ' +
    '(spec 13 §8); the rows stay and links pointing at the subtree count as ' +
    'broken. Needs editor; protected content is admin-only.',
  input: z.object({ id: idSchema, nodeId: idSchema }),
  output: z.object({ id: z.string(), deletedAt: z.number().int(), deletedNodes: z.number().int() }),
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'DELETE', path: '/api/vaults/:id/nodes/:nodeId' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_delete',
  handler: async (ctx, { id, nodeId }) => {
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
    await requireVaultWrite(ctx, tenantId, vault.id, node.id);
    const role = await requireVaultRole(ctx, vault.id, 'editor');
    // the path is gone once the trash landed — resolve it while it exists
    const deletedPath = (await nodePath(db0, vault.id, node.id)) ?? node.name;
    const trashed = await ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      await assertNotProtectedWriteChain(ctx, db, vault.id, node.id);
      const subtree = await trashSubtree(db, vault.id, node.id);
      assertProtectedContent(role, subtree, node.id);
      const now = ctx.now().getTime();
      let count = 0;
      for (const row of subtree) {
        if (row.deleted_at !== null) {
          continue; // an earlier trash keeps its timestamp
        }
        await db
          .updateTable('vault_nodes')
          .set({ deleted_at: now, updated_at: now, updated_by: ctx.user!.id })
          .where('id', '=', row.id)
          .execute();
        count += 1;
      }
      await reresolveVaultLinks(db, vault.id);
      return { id: node.id, deletedAt: now, deletedNodes: count };
    });
    publishVaultNodeEvent(ctx, 'deleted', {
      vaultId: vault.id,
      nodeId: node.id,
      path: deletedPath,
    });
    return trashed;
  },
});

/** Inside-transaction protected-chain check for a node id (folder or file):
 * the chain walk of `assertNotProtectedWrite` also works from a file. */
async function assertNotProtectedWriteChain(
  ctx: Parameters<typeof effectiveRole>[0],
  db: VaultDb,
  vaultId: string,
  nodeId: string,
): Promise<void> {
  if (!(await chainProtected(db, vaultId, nodeId))) {
    return;
  }
  const role = await effectiveRole(ctx, { type: 'vault', id: vaultId });
  if (role !== 'admin') {
    throw new ForbiddenError('Only vault admins may write below a protected folder.');
  }
}

export const vaultsRestoreNodeService = defineService({
  name: 'vaults.restore_node',
  description:
    'Restores a trashed file, attachment or folder from the trash with its ' +
    'content and structure (spec 13 §8); a name a live sibling took meanwhile ' +
    'yields a numbered free name and the answer says so. Needs editor; ' +
    'protected content is admin-only.',
  input: z.object({ id: idSchema, nodeId: idSchema }),
  output: z.object({
    id: z.string(),
    name: z.string(),
    path: z.string(),
    renamed: z.boolean(),
    restoredNodes: z.number().int(),
  }),
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/nodes/:nodeId/trash/restore' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_restore',
  handler: async (ctx, { id, nodeId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db0 = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db0, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    const node = await db0
      .selectFrom('vault_nodes')
      .select([
        'id',
        'parent_id',
        'kind',
        'name',
        'name_key',
        'protected',
        'deleted_at',
        'storage_key',
      ])
      .where('vault_id', '=', vault.id)
      .where('id', '=', nodeId)
      .executeTakeFirst();
    if (node === undefined || node.deleted_at === null) {
      throw new NotFoundError();
    }
    // the write lands in the node's original zone; a protected chain (or a
    // protected folder inside the subtree) is admin-only
    await requireVaultWrite(ctx, tenantId, vault.id, node.id);
    const role = await requireVaultRole(ctx, vault.id, 'editor');
    const restoredNode = await ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      await assertNotProtectedWriteChain(ctx, db, vault.id, node.id);
      const subtree = await trashSubtree(db, vault.id, node.id);
      assertProtectedContent(role, subtree, node.id);
      // deleted ancestors come back with the node so the structure is whole
      const restoreSet = new Map<string, TrashNodeRow>();
      restoreSet.set(node.id, node);
      let parentId = node.parent_id;
      while (parentId !== null) {
        const parent = await db
          .selectFrom('vault_nodes')
          .select([
            'id',
            'parent_id',
            'kind',
            'name',
            'name_key',
            'protected',
            'deleted_at',
            'storage_key',
          ])
          .where('vault_id', '=', vault.id)
          .where('id', '=', parentId)
          .executeTakeFirst();
        if (parent === undefined) {
          throw new NotFoundError('Parent folder not found');
        }
        if (parent.deleted_at === null) {
          break;
        }
        restoreSet.set(parent.id, parent);
        parentId = parent.parent_id;
      }
      for (const row of subtree) {
        if (row.deleted_at !== null) {
          restoreSet.set(row.id, row);
        }
      }
      // top-down so every parent is back before its children are checked
      const depth = (row: TrashNodeRow): number => {
        let d = 0;
        let current = row;
        const guard = new Set<string>();
        while (current.parent_id !== null && !guard.has(current.id)) {
          guard.add(current.id);
          const next = restoreSet.get(current.parent_id);
          if (next === undefined) {
            break;
          }
          current = next;
          d += 1;
        }
        return d;
      };
      const ordered = [...restoreSet.values()].sort((a, b) => depth(a) - depth(b));
      let renamed = false;
      for (const row of ordered) {
        const siblings = await db
          .selectFrom('vault_nodes')
          .select(['id', 'name'])
          .where('vault_id', '=', vault.id)
          .where('parent_id', row.parent_id === null ? 'is' : '=', row.parent_id)
          .where('deleted_at', 'is', null)
          .where('id', '!=', row.id)
          .execute();
        const takenNames = new Set(siblings.map((sibling) => sibling.name.toLowerCase()));
        let name = row.name;
        if (takenNames.has(row.name.toLowerCase())) {
          name = uniqueName(row.name, (candidate) => takenNames.has(candidate.toLowerCase()));
          takenNames.add(name.toLowerCase());
          if (row.id === node.id) {
            renamed = true;
          }
        }
        await db
          .updateTable('vault_nodes')
          .set({ deleted_at: null, name, name_key: nameKeyOf(name) })
          .where('id', '=', row.id)
          .execute();
      }
      await reresolveVaultLinks(db, vault.id);
      const restored = await db
        .selectFrom('vault_nodes')
        .select('name')
        .where('id', '=', node.id)
        .executeTakeFirstOrThrow();
      const path = await nodePath(db, vault.id, node.id);
      return {
        id: node.id,
        name: restored.name,
        path: path ?? restored.name,
        renamed,
        restoredNodes: ordered.length,
      };
    });
    publishVaultNodeEvent(ctx, 'restored', {
      vaultId: vault.id,
      nodeId: node.id,
      path: restoredNode.path,
    });
    return restoredNode;
  },
});

export const vaultsPurgeNodeService = defineService({
  name: 'vaults.purge_node',
  description:
    'Removes a trashed node and its whole content for good: rows, file ' +
    'versions and the stored bytes of attachments (spec 13 §8). Needs admin ' +
    'on the vault.',
  input: z.object({ id: idSchema, nodeId: idSchema }),
  output: z.object({ id: z.string(), purgedNodes: z.number().int() }),
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/nodes/:nodeId/trash/purge' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_purge (admin only)',
  handler: async (ctx, { id, nodeId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db0 = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db0, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    await requireVaultRole(ctx, vault.id, 'admin');
    const node = await db0
      .selectFrom('vault_nodes')
      .select(['id', 'deleted_at'])
      .where('vault_id', '=', vault.id)
      .where('id', '=', nodeId)
      .executeTakeFirst();
    if (node === undefined) {
      throw new NotFoundError();
    }
    if (node.deleted_at === null) {
      throw new ValidationError([
        { path: 'nodeId', message: 'Only trashed nodes can be purged (spec 13 §8)' },
      ]);
    }
    const storageKeys: string[] = [];
    const purgedNodes = await ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      const subtree = await trashSubtree(db, vault.id, node.id);
      const ids = subtree.map((row) => row.id);
      for (const row of subtree) {
        if (row.kind === 'attachment' && row.storage_key !== null) {
          storageKeys.push(row.storage_key);
        }
      }
      if (ids.length > 0) {
        await db.deleteFrom('vault_file_versions').where('node_id', 'in', ids).execute();
        await db.deleteFrom('vault_nodes').where('id', 'in', ids).execute();
      }
      return ids.length;
    });
    for (const key of storageKeys) {
      await ctx.runtime.storage.delete(key);
    }
    notifyVaultMirror(tenantId, vault.id); // purged rows must leave the mirror
    return { id: node.id, purgedNodes };
  },
});

// ---------------------------------------------------------------------------
// vaults.delete / vaults.restore / vaults.purge (whole vaults)
// ---------------------------------------------------------------------------

export const vaultsDeleteService = defineService({
  name: 'vaults.delete',
  description:
    'Moves a whole vault with all its content into the trash (spec 13 §8). ' +
    'Needs admin on the vault; the tenant admin always has it.',
  input: z.object({ id: idSchema }),
  output: z.object({ id: z.string(), deletedAt: z.number().int() }),
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'DELETE', path: '/api/vaults/:id' },
  mcp: false,
  mcpReason: 'vault deletion is admin work in the web UI',
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const vault = await liveVaultRow(scoped(ctx.db, tenantId), id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    await requireVaultRole(ctx, vault.id, 'admin');
    const now = ctx.now().getTime();
    await ctx.db.transaction().execute(async (trx) => {
      await scoped(trx, tenantId)
        .updateTable('vaults')
        .set({ deleted_at: now, updated_at: now, updated_by: ctx.user!.id })
        .where('id', '=', vault.id)
        .execute();
    });
    notifyVaultMirror(tenantId, vault.id); // a trashed vault mirrors as an empty folder
    return { id: vault.id, deletedAt: now };
  },
});

export const vaultsRestoreService = defineService({
  name: 'vaults.restore',
  description:
    'Restores a trashed vault with all its content (spec 13 §8). Needs admin ' +
    'on the vault; the grants of a trashed vault stay in place, so its admins ' +
    'can restore it.',
  input: z.object({ id: idSchema }),
  output: z.object({ id: z.string(), key: z.string(), name: z.string() }),
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/restore' },
  mcp: false,
  mcpReason: 'vault-level trash is admin work in the web UI',
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const row = await scoped(ctx.db, tenantId)
      .selectFrom('vaults')
      .select(['id', 'key', 'name', 'deleted_at'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (row === undefined || row.deleted_at === null) {
      throw new NotFoundError();
    }
    // the vault itself is trashed — the engine's manage path (allowDeleted)
    // answers the role for restore and purge
    const role = await effectiveRole(ctx, { type: 'vault', id }, { allowDeleted: true });
    if (role !== 'admin') {
      throw new ForbiddenError();
    }
    const now = ctx.now().getTime();
    await ctx.db.transaction().execute(async (trx) => {
      await scoped(trx, tenantId)
        .updateTable('vaults')
        .set({ deleted_at: null, updated_at: now, updated_by: ctx.user!.id })
        .where('id', '=', row.id)
        .execute();
    });
    notifyVaultMirror(tenantId, row.id); // the restored vault fills its folder again
    return { id: row.id, key: row.key, name: row.name };
  },
});

export const vaultsPurgeService = defineService({
  name: 'vaults.purge',
  description:
    'Removes a trashed vault for good: every node, version and link row plus ' +
    'the stored bytes of its attachments (spec 13 §8). Needs admin on the ' +
    'vault.',
  input: z.object({ id: idSchema }),
  output: z.object({ id: z.string(), purgedNodes: z.number().int() }),
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/purge' },
  mcp: false,
  mcpReason: 'vault-level trash is admin work in the web UI',
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const row = await scoped(ctx.db, tenantId)
      .selectFrom('vaults')
      .select(['id', 'deleted_at'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (row === undefined || row.deleted_at === null) {
      throw new NotFoundError();
    }
    const role = await effectiveRole(ctx, { type: 'vault', id }, { allowDeleted: true });
    if (role !== 'admin') {
      throw new ForbiddenError();
    }
    const storageKeys: string[] = [];
    const purgedNodes = await ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      const attachments = await db
        .selectFrom('vault_nodes')
        .select('storage_key')
        .where('vault_id', '=', row.id)
        .where('kind', '=', 'attachment')
        .where('storage_key', 'is not', null)
        .execute();
      const nodeCount = await db
        .selectFrom('vault_nodes')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('vault_id', '=', row.id)
        .executeTakeFirstOrThrow();
      storageKeys.push(
        ...attachments.map((entry) => entry.storage_key!).filter((key) => key !== undefined),
      );
      // the row goes last: the foreign keys cascade over nodes, versions
      // and link rows (0012)
      await db.deleteFrom('vaults').where('id', '=', row.id).execute();
      return Number(nodeCount.n);
    });
    for (const key of storageKeys) {
      await ctx.runtime.storage.delete(key);
    }
    return { id: row.id, purgedNodes };
  },
});

// ---------------------------------------------------------------------------
// vaults.trash_list
// ---------------------------------------------------------------------------

export const vaultsTrashListService = defineService({
  name: 'vaults.trash_list',
  description:
    'Lists the trash: the trashed nodes of every vault the caller may read, ' +
    'plus the trashed vaults the caller may restore or purge (spec 13 §8).',
  input: z.object({}),
  output: z.object({
    vaults: z.array(
      z.object({ id: z.string(), key: z.string(), name: z.string(), deletedAt: z.number().int() }),
    ),
    nodes: z.array(
      z.object({
        id: z.string(),
        vaultId: z.string(),
        parentId: z.string().nullable(),
        kind: z.enum(['folder', 'file', 'attachment']),
        name: z.string(),
        deletedAt: z.number().int(),
      }),
    ),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/vaults/trash' },
  mcp: false,
  mcpReason: 'agents restore by the path they deleted',
  handler: async (ctx) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db = scoped(ctx.db, tenantId);
    const deletedVaults = await db
      .selectFrom('vaults')
      .select(['id', 'key', 'name', 'deleted_at'])
      .where('deleted_at', 'is not', null)
      .orderBy('deleted_at', 'desc')
      .execute();
    const vaults: { id: string; key: string; name: string; deletedAt: number }[] = [];
    for (const vault of deletedVaults) {
      const role = await effectiveRole(
        ctx,
        { type: 'vault', id: vault.id },
        { allowDeleted: true },
      );
      if (role === 'admin') {
        vaults.push({
          id: vault.id,
          key: vault.key,
          name: vault.name,
          deletedAt: vault.deleted_at!,
        });
      }
    }
    // two-step instead of a join (the tenant filter of `scoped` is
    // unqualified and a join would make it ambiguous)
    const liveVaults = await db
      .selectFrom('vaults')
      .select('id')
      .where('deleted_at', 'is', null)
      .execute();
    const nodeRows =
      liveVaults.length === 0
        ? []
        : await db
            .selectFrom('vault_nodes')
            .select(['id', 'vault_id', 'parent_id', 'kind', 'name', 'deleted_at'])
            .where('deleted_at', 'is not', null)
            .where(
              'vault_id',
              'in',
              liveVaults.map((vault) => vault.id),
            )
            .orderBy('deleted_at', 'desc')
            .execute();
    const readable = new Map<string, boolean>();
    const nodes: {
      id: string;
      vaultId: string;
      parentId: string | null;
      kind: 'folder' | 'file' | 'attachment';
      name: string;
      deletedAt: number;
    }[] = [];
    for (const row of nodeRows) {
      let allowed = readable.get(row.vault_id);
      if (allowed === undefined) {
        const role = await effectiveRole(ctx, { type: 'vault', id: row.vault_id });
        allowed = role !== 'none';
        readable.set(row.vault_id, allowed);
      }
      if (allowed) {
        nodes.push({
          id: row.id,
          vaultId: row.vault_id,
          parentId: row.parent_id,
          kind: row.kind,
          name: row.name,
          deletedAt: row.deleted_at!,
        });
      }
    }
    return { vaults, nodes };
  },
});

/** Trash services registered with every instance (card V3b). */
export const vaultTrashServices = [
  vaultsDeleteNodeService,
  vaultsRestoreNodeService,
  vaultsPurgeNodeService,
  vaultsDeleteService,
  vaultsRestoreService,
  vaultsPurgeService,
  vaultsTrashListService,
];
