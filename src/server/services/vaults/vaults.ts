import { z } from 'zod';
import { scoped } from '../../db/repositories/scoped.js';
import type { ObjectRole } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import { defineService } from '../define.js';
import { KeyTakenError, NotFoundError } from '../errors.js';
import { keySchema, nameSchema } from '../../../shared/hierarchy/createFields.js';
import { firstFreeKey } from '../hierarchy/generateKey.js';
import { nextPosition } from '../hierarchy/position.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import { liveVaultRow, requireVaultRole, requireVaultsEnabled, assertPathLength } from './guard.js';
import { notifyVaultMirror } from './mirror.js';

/**
 * Vault-level services (card V3, docs/spec/13 §1/§2, docs/spec/03 vault rows).
 *
 * - `create` is tenant administration like `spaces.create`; the tenant must
 *   have switched `vaultsEnabled` on first — the switch gates every vault
 *   endpoint including create (spec 13 §1).
 * - `list` hides vaults the caller has no role on (spec 13 §6: "a vault is
 *   invisible for users without a role"); tenant admins see all.
 * - `rename` is `manage` on the vault; the `key` stays immutable because the
 *   folder mirror of spec 13 §9 (V3b) is named after it.
 * - `tree` answers the live folder tree with joined paths so clients never
 *   re-assemble them; reading a single file is `vaults.read_file`.
 *
 * Every service runs the single central `vaultsEnabled` check of `guard.ts`
 * (off → 403 `vaults_disabled`) and is `mcp: false` — the MCP file tools of
 * spec 13 §11 follow in card V4.
 */

const idSchema = z.string().min(1).max(64);

const vaultSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  position: z.number().int(),
});

/** One node of the live tree, `/`-joined path included (no leading slash). */
const vaultNodeSchema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  kind: z.enum(['folder', 'file', 'attachment']),
  name: z.string(),
  path: z.string(),
  protected: z.boolean(),
  version: z.number().int(),
  contentHash: z.string().nullable(),
  mime: z.string().nullable(),
  size: z.number().nullable(),
  updatedAt: z.number().int(),
});

export const vaultsCreateService = defineService({
  name: 'vaults.create',
  description:
    'Creates a vault in the tenant. Requires tenant administration and the vaults switch ' +
    'of the tenant settings to be on. The key is optional: without it the server generates ' +
    'one from the name (slugified, `-2`, `-3` … on conflict within the tenant).',
  input: z.object({ key: keySchema.optional(), name: nameSchema }),
  output: vaultSchema,
  permission: { action: 'tenantAdmin' },
  http: { method: 'POST', path: '/api/vaults' },
  mcp: false,
  mcpReason: 'vault administration is web UI work; agents list and read vaults',
  handler: async (ctx, { key: requestedKey, name }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    let key = requestedKey;
    if (key !== undefined) {
      // Duplicate check spans soft-deleted vaults on purpose: the unique
      // constraint on (tenant_id, key) covers them too (spaces doctrine).
      const duplicate = await scoped(ctx.db, tenantId)
        .selectFrom('vaults')
        .select('id')
        .where('key', '=', key)
        .executeTakeFirst();
      if (duplicate !== undefined) {
        throw new KeyTakenError();
      }
    } else {
      const takenRows = await scoped(ctx.db, tenantId).selectFrom('vaults').select('key').execute();
      key = firstFreeKey(name, 'vault', new Set(takenRows.map((row) => row.key)));
    }
    const siblings = await scoped(ctx.db, tenantId)
      .selectFrom('vaults')
      .select('position')
      .where('deleted_at', 'is', null)
      .execute();
    const position = nextPosition(siblings.map((row) => row.position));
    const id = newId();
    const now = ctx.now().getTime();
    const userId = ctx.user!.id;
    await scoped(ctx.db, tenantId)
      .insertInto('vaults', {
        id,
        key,
        name,
        position,
        created_at: now,
        updated_at: now,
        created_by: userId,
        updated_by: userId,
      })
      .execute();
    return { id, key, name, position };
  },
});

/** Role order for "highest grant wins"; `none` is the bottom (mirrors the
 * engine's ROLE_RANK, which is module-private there). */
const ROLE_RANK: Record<ObjectRole, number> = { none: 0, reader: 1, editor: 2, admin: 3 };

export const vaultsListService = defineService({
  name: 'vaults.list',
  description:
    'Lists the live vaults of the tenant the caller has at least reader on, ' +
    'with the effective role per vault.',
  input: z.object({}),
  output: z.object({
    vaults: z.array(vaultSchema.extend({ role: z.enum(['admin', 'editor', 'reader']) })),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/vaults' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool list_vaults',
  handler: async (ctx) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const rows = await scoped(ctx.db, tenantId)
      .selectFrom('vaults')
      .select(['id', 'key', 'name', 'position'])
      .where('deleted_at', 'is', null)
      .orderBy('position')
      .execute();
    if (rows.length === 0) {
      return { vaults: [] };
    }
    if (ctx.user !== null && ctx.user.tenantRole === 'admin') {
      // Tenant admins have admin on everything in their tenant (spec 03).
      return { vaults: rows.map((row) => ({ ...row, role: 'admin' as const })) };
    }
    // The vault carries the only grantable object of its area (spec 13 §6),
    // so one grant query over the caller's principals answers visibility.
    if (ctx.user === null) {
      return { vaults: [] };
    }
    const groupRows = await scoped(ctx.db, tenantId)
      .selectFrom('group_members')
      .select('group_id')
      .where('user_id', '=', ctx.user.id)
      .execute();
    const groupIds = groupRows.map((row) => row.group_id);
    const grantRows = await scoped(ctx.db, tenantId)
      .selectFrom('permissions')
      .select(['object_id', 'role'])
      .where('object_type', '=', 'vault')
      .where((eb) =>
        eb.or([
          eb.and([eb('principal_type', '=', 'user'), eb('principal_id', '=', ctx.user!.id)]),
          ...(groupIds.length > 0
            ? [eb.and([eb('principal_type', '=', 'group'), eb('principal_id', 'in', groupIds)])]
            : []),
        ]),
      )
      .execute();
    const bestRole = new Map<string, ObjectRole>();
    for (const row of grantRows) {
      const current = bestRole.get(row.object_id) ?? 'none';
      if (ROLE_RANK[row.role] > ROLE_RANK[current]) {
        bestRole.set(row.object_id, row.role);
      }
    }
    return {
      vaults: rows
        .filter((row) => (bestRole.get(row.id) ?? 'none') !== 'none')
        .map((row) => ({
          ...row,
          role: bestRole.get(row.id) as 'admin' | 'editor' | 'reader',
        })),
    };
  },
});

export const vaultsRenameService = defineService({
  name: 'vaults.rename',
  description: 'Renames a vault (admin on the vault); the key never changes.',
  input: z.object({ id: idSchema, name: nameSchema }),
  output: vaultSchema,
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'PATCH', path: '/api/vaults/:id' },
  mcp: false,
  mcpReason: 'vault renaming is admin work in the web UI',
  handler: async (ctx, { id, name }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const vault = await liveVaultRow(scoped(ctx.db, tenantId), id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    const now = ctx.now().getTime();
    await scoped(ctx.db, tenantId)
      .updateTable('vaults')
      .set({ name, updated_at: now, updated_by: ctx.user!.id })
      .where('id', '=', vault.id)
      .execute();
    // the folder mirror names the folder after the vault (card V12)
    notifyVaultMirror(tenantId, vault.id);
    return { ...vault, name };
  },
});

export const vaultsTreeService = defineService({
  name: 'vaults.tree',
  description:
    'Lists the live folder tree of a vault with the full path of every node; ' +
    'needs reader on the vault.',
  input: z.object({ id: idSchema }),
  output: z.object({
    vault: vaultSchema,
    nodes: z.array(vaultNodeSchema),
  }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'GET', path: '/api/vaults/:id/tree' },
  mcp: false,
  mcpReason: 'path-based twin exposed as MCP tool vault_list',
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const vault = await liveVaultRow(scoped(ctx.db, tenantId), id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    await requireVaultRole(ctx, vault.id, 'reader');
    const rows = await scoped(ctx.db, tenantId)
      .selectFrom('vault_nodes')
      .select([
        'id',
        'parent_id',
        'kind',
        'name',
        'protected',
        'version',
        'position',
        'content_hash',
        'mime',
        'size',
        'updated_at',
      ])
      .where('vault_id', '=', vault.id)
      .where('deleted_at', 'is', null)
      .execute();
    // Paths and order are assembled in memory from the parent links: one
    // query, no recursive SQL, dialect-neutral. Breadth-first from the
    // roots, siblings by their gapped position.
    const byParent = new Map<string | null, typeof rows>();
    for (const row of rows) {
      const list = byParent.get(row.parent_id);
      if (list === undefined) {
        byParent.set(row.parent_id, [row]);
      } else {
        list.push(row);
      }
    }
    for (const list of byParent.values()) {
      list.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
    }
    const paths = new Map<string, string>();
    const ordered: typeof rows = [];
    const visit = (parentId: string | null): void => {
      for (const row of byParent.get(parentId) ?? []) {
        const prefix = parentId === null ? '' : (paths.get(parentId) ?? '');
        const path = prefix === '' ? row.name : `${prefix}/${row.name}`;
        assertPathLength(path);
        paths.set(row.id, path);
        ordered.push(row);
        visit(row.id);
      }
    };
    visit(null);
    return {
      vault,
      nodes: ordered.map((row) => ({
        id: row.id,
        parentId: row.parent_id,
        kind: row.kind,
        name: row.name,
        path: paths.get(row.id) ?? row.name,
        // Boolean(): better-sqlite3 hands 0/1 for boolean columns (card t_11b727d5).
        protected: Boolean(row.protected),
        version: row.version,
        contentHash: row.content_hash,
        mime: row.mime,
        size: row.size,
        updatedAt: row.updated_at,
      })),
    };
  },
});

/** Vault-level services registered with every instance (card V3). */
export const vaultLevelServices = [
  vaultsCreateService,
  vaultsListService,
  vaultsRenameService,
  vaultsTreeService,
];
