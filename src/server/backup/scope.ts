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

export function isNodeScopeType(
  type: BackupScopeType,
): type is 'organization' | 'project' | 'book' {
  return type === 'organization' || type === 'project' || type === 'book';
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
  organization_id?: string;
}

/**
 * Loads the scope node row. Instance admins may export other tenants' nodes;
 * the lookup then leaves the session tenant deliberately (rule g exception for
 * the instance role — the same right that makes the instance scope
 * exportable at all).
 */
async function loadNodeRow(
  ctx: ServiceContext,
  type: 'organization' | 'project' | 'book',
  scopeId: string,
  instanceAdmin: boolean,
): Promise<NodeRow | undefined> {
  if (ctx.tenantId === null && !instanceAdmin) {
    return undefined;
  }
  if (type === 'organization') {
    return instanceAdmin
      ? await ctx.db
          .selectFrom('organizations')
          .select(['id', 'name', 'tenant_id'])
          .where('id', '=', scopeId)
          .executeTakeFirst()
      : await scoped(ctx.db, ctx.tenantId!)
          .selectFrom('organizations')
          .select(['id', 'name', 'tenant_id'])
          .where('id', '=', scopeId)
          .executeTakeFirst();
  }
  if (type === 'project') {
    return instanceAdmin
      ? await ctx.db
          .selectFrom('projects')
          .select(['id', 'name', 'tenant_id', 'organization_id'])
          .where('id', '=', scopeId)
          .executeTakeFirst()
      : await scoped(ctx.db, ctx.tenantId!)
          .selectFrom('projects')
          .select(['id', 'name', 'tenant_id', 'organization_id'])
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
 * itself): organization -> [tenant], project -> [tenant, organization],
 * book -> [tenant, organization, project].
 */
async function buildScopePath(
  ctx: ServiceContext,
  tenantId: string,
  type: 'organization' | 'project' | 'book',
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
  if (type === 'organization') {
    return path;
  }
  const s = scoped(ctx.db, tenantId);
  const projectId = type === 'project' ? (node.id as string) : (node.project_id as string);
  const project = await s
    .selectFrom('projects')
    .select(['id', 'name', 'organization_id'])
    .where('id', '=', projectId)
    .executeTakeFirst();
  if (project === undefined) {
    throw new NotFoundError(`Project "${projectId}" not found`);
  }
  const organization = await s
    .selectFrom('organizations')
    .select(['id', 'name'])
    .where('id', '=', project.organization_id)
    .executeTakeFirst();
  if (organization === undefined) {
    throw new NotFoundError(`Organization "${project.organization_id}" not found`);
  }
  path.push({ type: 'organization', id: organization.id, name: organization.name });
  if (type === 'book') {
    path.push({ type: 'project', id: project.id, name: project.name });
  }
  return path;
}
