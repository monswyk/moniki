import { z } from 'zod';
import { scoped } from '../../db/repositories/scoped.js';
import { defineService } from '../define.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import { requireVaultsEnabled } from './guard.js';
import { mirrorStateSchema, readMirrorStates } from './mirror.js';

/**
 * The Settings > Vaults overview (one row per live vault): file/attachment
 * count, last change with the author's display name, and the users holding a
 * direct grant on the vault. Tenant administration only — the page is an
 * admin surface — and read-only: plain queries, no transaction (the shared
 * connection of the single-connection dialects must never nest a read).
 *
 * The vault order is the one of `vaults.list` (gapped `position`). All tenant
 * rows are read through `scoped`; `users` is an instance table and its name
 * lookup follows the unscoped precedent of `principalNames` in the permission
 * services.
 */

/** Epoch millis -> ISO string (same API shape as the other services). */
function iso(ms: number): string {
  return new Date(ms).toISOString();
}

const isoString = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

const agentSchema = z.object({
  id: z.string(),
  /** `users.name`, falling back to `users.email` for a missing display name. */
  name: z.string(),
});

const overviewRowSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  /** Live `file` and `attachment` nodes; folders are not counted. */
  fileCount: z.number().int(),
  /** Newest live node's `updated_at`, the vault row's when it has none. */
  lastChangeAt: isoString.nullable(),
  /** `updated_by` of that same row. */
  lastChangeBy: z.string().nullable(),
  /** Display name of that user; null when the row is gone or has no author. */
  lastChangeByName: z.string().nullable(),
  /** Users with a direct grant on the vault, tenant admins excluded. */
  agents: z.array(agentSchema),
  /** Folder copy state (card V12); null when the switch was never used. */
  mirror: mirrorStateSchema.nullable(),
});

/** `users.name ?? users.email` — an empty name counts as missing like null. */
function displayName(name: string | null, email: string): string {
  return name === null || name === '' ? email : name;
}

/** Case-insensitive ascending name order, ids as tie-breaker. */
function compareAgents(a: { id: string; name: string }, b: { id: string; name: string }): number {
  const left = a.name.toLowerCase();
  const right = b.name.toLowerCase();
  if (left !== right) {
    return left < right ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export const vaultsOverviewService = defineService({
  name: 'vaults.overview',
  description:
    'Per-vault overview for the Settings > Vaults page: live file count, last change ' +
    'with author display name, and the users holding a direct grant (tenant admins ' +
    'excluded). Requires tenant administration and the vaults switch of the tenant.',
  input: z.object({}),
  output: z.object({
    vaults: z.array(overviewRowSchema),
    /** False without VAULT_MIRROR_DIR — then the folder copy is invisible. */
    mirrorAvailable: z.boolean(),
  }),
  permission: { action: 'tenantAdmin' },
  http: { method: 'GET', path: '/api/vaults/overview' },
  mcp: false,
  mcpReason: 'the vaults settings page is admin work in the web UI',
  handler: async (ctx) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db = scoped(ctx.db, tenantId);
    const vaultRows = await db
      .selectFrom('vaults')
      .select(['id', 'key', 'name', 'updated_at', 'updated_by'])
      .where('deleted_at', 'is', null)
      // same order as `vaults.list`: the gapped sibling position
      .orderBy('position')
      .execute();
    if (vaultRows.length === 0) {
      return { mirrorAvailable: ctx.runtime.vaultMirrorDir !== null, vaults: [] };
    }
    const vaultIds = vaultRows.map((row) => row.id);
    const nodeRows = await db
      .selectFrom('vault_nodes')
      .select(['vault_id', 'kind', 'updated_at', 'updated_by'])
      .where('deleted_at', 'is', null)
      .where('vault_id', 'in', vaultIds)
      .execute();
    const fileCount = new Map<string, number>();
    const newestNode = new Map<string, { updated_at: number; updated_by: string | null }>();
    for (const node of nodeRows) {
      if (node.kind === 'file' || node.kind === 'attachment') {
        fileCount.set(node.vault_id, (fileCount.get(node.vault_id) ?? 0) + 1);
      }
      const current = newestNode.get(node.vault_id);
      if (
        current === undefined ||
        node.updated_at > current.updated_at ||
        // tie-break: prefer a row that names its author over one that does not
        (node.updated_at === current.updated_at &&
          current.updated_by === null &&
          node.updated_by !== null)
      ) {
        newestNode.set(node.vault_id, { updated_at: node.updated_at, updated_by: node.updated_by });
      }
    }
    const grantRows = await db
      .selectFrom('permissions')
      .select(['object_id', 'principal_id'])
      .where('object_type', '=', 'vault')
      .where('principal_type', '=', 'user')
      .where('object_id', 'in', vaultIds)
      .execute();
    // Tenant admins have admin on everything by definition (spec 03); an
    // explicit grant never makes them an "agent" of the settings page.
    const adminRows = await db
      .selectFrom('tenant_members')
      .select('user_id')
      .where('role', '=', 'admin')
      .execute();
    const tenantAdminIds = new Set(adminRows.map((row) => row.user_id));
    // One unscoped users query for both name resolutions: agents come from
    // the direct grants, authors from the newest rows (users is an instance
    // table — the principalNames precedent applies).
    const authorIds = vaultRows
      .map((row) => (newestNode.get(row.id) ?? row).updated_by)
      .filter((id): id is string => id !== null);
    const userIds = [...new Set([...grantRows.map((row) => row.principal_id), ...authorIds])];
    const userRows =
      userIds.length === 0
        ? []
        : await ctx.db
            .selectFrom('users')
            .select(['id', 'name', 'email'])
            .where('id', 'in', userIds)
            .execute();
    const names = new Map(userRows.map((row) => [row.id, displayName(row.name, row.email)]));
    // vault_mirror_state is keyed by vault_id (not a tenant table) — the ids
    // already come from the scoped vault rows, so this stays inside tenant
    // bounds without a second filter.
    const mirrorByVault = await readMirrorStates(
      ctx.db,
      vaultRows.map((row) => row.id),
    );
    return {
      mirrorAvailable: ctx.runtime.vaultMirrorDir !== null,
      vaults: vaultRows.map((row) => {
        // No live node -> the vault row itself carries the last change.
        const change = newestNode.get(row.id) ?? {
          updated_at: row.updated_at,
          updated_by: row.updated_by,
        };
        const agents = new Map<string, { id: string; name: string }>();
        for (const grant of grantRows) {
          if (grant.object_id !== row.id || tenantAdminIds.has(grant.principal_id)) {
            continue;
          }
          // A grant to a user whose row is gone shows the id (the
          // principalNames precedent) instead of dropping the grant.
          agents.set(grant.principal_id, {
            id: grant.principal_id,
            name: names.get(grant.principal_id) ?? grant.principal_id,
          });
        }
        const lastChangeBy = change.updated_by;
        return {
          id: row.id,
          key: row.key,
          name: row.name,
          fileCount: fileCount.get(row.id) ?? 0,
          lastChangeAt: iso(change.updated_at),
          lastChangeBy,
          // null when the user no longer exists — the id never shows here
          lastChangeByName: lastChangeBy === null ? null : (names.get(lastChangeBy) ?? null),
          agents: [...agents.values()].sort(compareAgents),
          mirror: mirrorByVault.get(row.id) ?? null,
        };
      }),
    };
  },
});

/** Overview services registered with every instance. */
export const vaultOverviewServices = [vaultsOverviewService];
