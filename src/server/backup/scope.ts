/**
 * Backup scope resolution and the permission gate of spec 11 section 6.
 * `resolveBackupScope` answers two questions for one `backup.create` call:
 * may this caller export this scope at all, and which tenant subtree does the
 * scope describe? Everything downstream (archive.ts) only sees the resolved
 * scope, never the caller.
 */
import type { ServiceContext } from '../services/define.js';
import { NotFoundError, ForbiddenError, ValidationError } from '../services/errors.js';
import { effectiveRole } from '../permissions/engine.js';
import { scoped } from '../db/repositories/scoped.js';
import type { BackupScopePathItem, BackupScopeType } from './format.js';

export interface ResolvedBackupScope {
  type: BackupScopeType;
  /** Scope node id; null only for the instance scope. */
  id: string | null;
  /** Node name; `instance` for the instance scope. */
  name: string;
  /** Ancestors root -> parent for the manifest (spec 11 section 2.1). */
  path: BackupScopePathItem[];
  /** Tenant owning the scope subtree; null for the instance scope. */
  tenantId: string | null;
}

export function isNodeScopeType(type: BackupScopeType): type is 'space' | 'project' | 'book' {
  return type === 'space' || type === 'project' || type === 'book';
}

/** Vault scope (card V11): the vault is a tenant-level root, so its manifest
 * path is exactly [tenant]. */
export function isVaultScopeType(type: BackupScopeType): type is 'vault' {
  return type === 'vault';
}

/**
 * Enforces the spec 11 section 6 export matrix:
 * instance -> instance admin only; tenant -> instance admin or the tenant's
 * own admin; node -> the `manage` (admin) role on the node via the permission
 * engine, instance admins may export across tenants.
 */
export async function resolveBackupScope(
  ctx: ServiceContext,
  type: BackupScopeType,
  scopeId?: string,
): Promise<ResolvedBackupScope> {
  const user = ctx.user;
  if (user === null) {
    throw new ForbiddenError();
  }
  if (type === 'instance') {
    if (!user.isInstanceAdmin) {
      throw new ForbiddenError('Exporting the instance scope requires instance admin');
    }
    return { type, id: null, name: 'instance', path: [], tenantId: null };
  }
  if (scopeId === undefined) {
    throw new ValidationError([
      { path: 'scope_id', message: 'scope_id is required for every scope type but instance' },
    ]);
  }
  if (type === 'tenant') {
    const tenant = await ctx.db
      .selectFrom('tenants')
      .select(['id', 'name'])
      .where('id', '=', scopeId)
      .executeTakeFirst();
    if (tenant === undefined) {
      throw new NotFoundError(`Tenant "${scopeId}" not found`);
    }
    const allowed =
      user.isInstanceAdmin || (ctx.tenantId === scopeId && user.tenantRole === 'admin');
    if (!allowed) {
      throw new ForbiddenError('Exporting a tenant scope requires that tenant admin');
    }
    return { type, id: scopeId, name: tenant.name, path: [], tenantId: scopeId };
  }

  if (type === 'vault') {
    // Card V11 task 6: vault admins may back up their own vault; instance
    // admins any vault across tenants. The backup runs on the database
    // directly, so it also works while the tenant has vaults switched off
    // (card V11 task 5) — no vaults gate here on purpose.
    const vault = user.isInstanceAdmin
      ? await ctx.db
          .selectFrom('vaults')
          .select(['id', 'name', 'tenant_id'])
          .where('id', '=', scopeId)
          .executeTakeFirst()
      : ctx.tenantId === null
        ? undefined
        : await scoped(ctx.db, ctx.tenantId)
            .selectFrom('vaults')
            .select(['id', 'name', 'tenant_id'])
            .where('id', '=', scopeId)
            .executeTakeFirst();
    if (vault === undefined) {
      throw new NotFoundError(`Vault "${scopeId}" not found`);
    }
    if (!user.isInstanceAdmin) {
      const role = await effectiveRole(ctx, { type: 'vault', id: scopeId }, { allowDeleted: true });
      if (role !== 'admin') {
        throw new ForbiddenError('Exporting a vault scope requires the admin role on it');
      }
    }
    const tenant = await ctx.db
      .selectFrom('tenants')
      .select(['id', 'name'])
      .where('id', '=', vault.tenant_id)
      .executeTakeFirst();
    if (tenant === undefined) {
      throw new NotFoundError(`Tenant "${vault.tenant_id}" not found`);
    }
    return {
      type,
      id: scopeId,
      name: vault.name,
      path: [{ type: 'tenant', id: tenant.id, name: tenant.name }],
      tenantId: vault.tenant_id,
    };
  }

  const row = await loadNodeRow(ctx, type, scopeId, user.isInstanceAdmin);
  if (row === undefined) {
    throw new NotFoundError(`${type} "${scopeId}" not found`);
  }
  if (!user.isInstanceAdmin) {
    const role = await effectiveRole(ctx, { type, id: scopeId }, { allowDeleted: true });
    if (role !== 'admin') {
      throw new ForbiddenError(`Exporting a ${type} scope requires the admin role on it`);
    }
  }
  const tenantId = row.tenant_id;
  const path = await buildScopePath(ctx, tenantId, type, row);
  return { type, id: scopeId, name: row.name, path, tenantId };
}

/** The shared shape of the three node rows (ancestor ids as needed). */
interface NodeRow {
  id: string;
  name: string;
  tenant_id: string;
  project_id?: string;
  space_id?: string;
}

/**
 * Loads the scope node row. Instance admins may export other tenants' nodes;
 * the lookup then leaves the session tenant deliberately (rule g exception for
 * the instance role — the same right that makes the instance scope
 * exportable at all).
 */
async function loadNodeRow(
  ctx: ServiceContext,
  type: 'space' | 'project' | 'book',
  scopeId: string,
  instanceAdmin: boolean,
): Promise<NodeRow | undefined> {
  if (ctx.tenantId === null && !instanceAdmin) {
    return undefined;
  }
  if (type === 'space') {
    return instanceAdmin
      ? await ctx.db
          .selectFrom('spaces')
          .select(['id', 'name', 'tenant_id'])
          .where('id', '=', scopeId)
          .executeTakeFirst()
      : await scoped(ctx.db, ctx.tenantId!)
          .selectFrom('spaces')
          .select(['id', 'name', 'tenant_id'])
          .where('id', '=', scopeId)
          .executeTakeFirst();
  }
  if (type === 'project') {
    return instanceAdmin
      ? await ctx.db
          .selectFrom('projects')
          .select(['id', 'name', 'tenant_id', 'space_id'])
          .where('id', '=', scopeId)
          .executeTakeFirst()
      : await scoped(ctx.db, ctx.tenantId!)
          .selectFrom('projects')
          .select(['id', 'name', 'tenant_id', 'space_id'])
          .where('id', '=', scopeId)
          .executeTakeFirst();
  }
  return instanceAdmin
    ? await ctx.db
        .selectFrom('books')
        .select(['id', 'name', 'tenant_id', 'project_id'])
        .where('id', '=', scopeId)
        .executeTakeFirst()
    : await scoped(ctx.db, ctx.tenantId!)
        .selectFrom('books')
        .select(['id', 'name', 'tenant_id', 'project_id'])
        .where('id', '=', scopeId)
        .executeTakeFirst();
}

/**
 * Ancestors of the node from the root down to its parent (never the node
 * itself): space -> [tenant], project -> [tenant, space],
 * book -> [tenant, space, project].
 */
async function buildScopePath(
  ctx: ServiceContext,
  tenantId: string,
  type: 'space' | 'project' | 'book',
  node: NodeRow,
): Promise<BackupScopePathItem[]> {
  const tenant = await ctx.db
    .selectFrom('tenants')
    .select(['id', 'name'])
    .where('id', '=', tenantId)
    .executeTakeFirst();
  if (tenant === undefined) {
    throw new NotFoundError(`Tenant "${tenantId}" not found`);
  }
  const path: BackupScopePathItem[] = [{ type: 'tenant', id: tenant.id, name: tenant.name }];
  if (type === 'space') {
    return path;
  }
  const s = scoped(ctx.db, tenantId);
  const projectId = type === 'project' ? (node.id as string) : (node.project_id as string);
  const project = await s
    .selectFrom('projects')
    .select(['id', 'name', 'space_id'])
    .where('id', '=', projectId)
    .executeTakeFirst();
  if (project === undefined) {
    throw new NotFoundError(`Project "${projectId}" not found`);
  }
  const space = await s
    .selectFrom('spaces')
    .select(['id', 'name'])
    .where('id', '=', project.space_id)
    .executeTakeFirst();
  if (space === undefined) {
    throw new NotFoundError(`Space "${project.space_id}" not found`);
  }
  path.push({ type: 'space', id: space.id, name: space.name });
  if (type === 'book') {
    path.push({ type: 'project', id: project.id, name: project.name });
  }
  return path;
}
