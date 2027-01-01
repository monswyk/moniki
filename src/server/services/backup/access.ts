/**
 * `backup.access` (card BR3): the read-only probe the settings page uses to
 * decide whether to show the «Backup» menu item at all and which nodes of
 * the scope picker are selectable. It answers exactly the questions the
 * spec-11 section-6 gate asks for every backup and restore call, one level
 * ahead of the action: instance admin, tenant admin, and the nodes of the
 * current tenant whose effective role (spec 03) is `admin`.
 *
 * The enumeration calls `effectiveRole` per visible node so the answer is
 * provably the same computation the gate itself performs (most specific
 * grant level wins, `none` restricts, tenant admins are admin everywhere)
 * — the per-request role cache keeps it to one path resolution per node.
 */
import { z } from 'zod';
import { defineService, type AnyServiceDefinition } from '../define.js';
import { scoped } from '../../db/repositories/scoped.js';
import { effectiveRole } from '../../permissions/engine.js';
import type { PermissionObjectType } from '../../db/schema.js';

const nodeSchema = z.object({
  type: z.enum(['space', 'project', 'book']),
  id: z.string(),
  name: z.string(),
});

const accessOutput = z.object({
  /** Caller may export/restore the instance scope. */
  instance: z.boolean(),
  /** Caller may export/restore the current tenant as a whole. */
  tenant: z.boolean(),
  /** True when `instance` or `tenant` holds: every node is then selectable
   * and `nodes` is empty by design (not a partial allow-list). */
  all: z.boolean(),
  /** Nodes with the effective `admin` role; empty when `all` is true. */
  nodes: z.array(nodeSchema),
  /** Current tenant's id and name for the picker root row; null id when no
   * tenant is selected (then `nodes` is empty too). */
  tenant_id: z.string().nullable(),
  tenant_name: z.string().nullable(),
  /** Live vaults of the current tenant the caller may back up (card V11):
   * all of them for tenant admins, the caller's admin vaults otherwise.
   * Enumerated from the database — the list exists even while the tenant's
   * vaults are switched off, because backups do not care about the switch. */
  vaults: z.array(z.object({ id: z.string(), name: z.string() })),
});

/** The three grant-carrying node tables of the picker (spec 11 section 11). */
const NODE_TABLES: ReadonlyArray<{
  type: 'space' | 'project' | 'book';
  table: 'spaces' | 'projects' | 'books';
}> = [
  { type: 'space', table: 'spaces' },
  { type: 'project', table: 'projects' },
  { type: 'book', table: 'books' },
];

export const backupAccessService = defineService({
  name: 'backup.access',
  description:
    'Which backup scopes the caller may export and restore: instance and tenant flags plus the nodes with the admin role (spec 11 section 6). Read-only.',
  input: z.object({}),
  output: accessOutput,
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/backup/access' },
  mcp: { tool: 'get_backup_access' },
  handler: async (ctx) => {
    const user = ctx.user;
    if (user === null) {
      return {
        instance: false,
        tenant: false,
        all: false,
        nodes: [],
        tenant_id: null,
        tenant_name: null,
        vaults: [],
      };
    }
    const instance = user.isInstanceAdmin === true;
    let tenantId: string | null = null;
    let tenantName: string | null = null;
    if (ctx.tenantId !== null) {
      const row = await ctx.db
        .selectFrom('tenants')
        .select(['id', 'name'])
        .where('id', '=', ctx.tenantId)
        .executeTakeFirst();
      if (row !== undefined) {
        tenantId = row.id;
        tenantName = row.name;
      }
    }
    const tenant = instance || (tenantId !== null && user.tenantRole === 'admin');
    const base = { instance, tenant, tenant_id: tenantId, tenant_name: tenantName };
    // Vault rows (card V11): the picker lists the vaults the caller may back
    // up. Same computation as the node loop below — `effectiveRole` is the
    // exact question the gate asks.
    const vaults: { id: string; name: string }[] = [];
    if (tenantId !== null) {
      const vaultRows = await scoped(ctx.db, tenantId)
        .selectFrom('vaults')
        .select(['id', 'name'])
        .where('deleted_at', 'is', null)
        .orderBy('position', 'asc')
        .execute();
      const adminLike = instance || user.tenantRole === 'admin';
      for (const row of vaultRows) {
        if (
          adminLike ||
          (await effectiveRole(ctx, { type: 'vault', id: row.id }, { allowDeleted: true })) ===
            'admin'
        ) {
          vaults.push({ id: row.id, name: row.name });
        }
      }
    }
    const withVaults = { ...base, vaults };
    if (instance || tenantId === null) {
      // Instance admins reach every node of every tenant (the picker shows
      // the current tenant's tree with all rows selectable); users without
      // a selected tenant have no node scope at all.
      return { ...withVaults, all: instance || tenant, nodes: [] };
    }
    if (user.tenantRole === 'admin') {
      return { ...withVaults, tenant: true, all: true, nodes: [] };
    }
    const nodes: z.infer<typeof nodeSchema>[] = [];
    for (const { type, table } of NODE_TABLES) {
      const rows = await scoped(ctx.db, tenantId)
        .selectFrom(table)
        .select(['id', 'name'])
        .where('deleted_at', 'is', null)
        .orderBy('position', 'asc')
        .execute();
      for (const row of rows) {
        const role = await effectiveRole(
          ctx,
          { type, id: row.id } satisfies { type: PermissionObjectType; id: string },
          { allowDeleted: true },
        );
        if (role === 'admin') {
          nodes.push({ type, id: row.id, name: row.name });
        }
      }
    }
    return { ...withVaults, all: false, nodes };
  },
});

export const backupAccessServices: readonly AnyServiceDefinition[] = [backupAccessService];
