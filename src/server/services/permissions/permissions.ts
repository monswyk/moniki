import { z } from 'zod';
import { scoped } from '../../db/repositories/scoped.js';
import { newId } from '../../db/util.js';
import { effectiveRole } from '../../permissions/engine.js';
import { defineService, type ServiceContext } from '../define.js';
import {
  ForbiddenError,
  InvalidPrincipalError,
  NotFoundError,
  UnauthorizedError,
} from '../errors.js';

/**
 * Permission grant administration (docs/spec/03, Roles; card 11c) for the
 * three grantable object types organization, project and book. All three
 * services are gated by the object-scoped `manage` action, so the card 11
 * engine requires the caller's effective role to be `admin` on the addressed
 * object (tenant admins always are); unknown objects, foreign tenants and a
 * missing tenant context all answer 404 through the engine's path resolution.
 *
 * The input schema restricts `objectType` to the grantable types, so
 * chapters, pages and anything else answer 400 `validation_error` before
 * permissions are even consulted (spec 03: only org/project/book carry
 * grants).
 *
 * `none` is a storable role: it restricts the principal on this object and
 * more specific levels, exactly as the engine's scoring defines it.
 */

const ID_MAX = 64;

/** Object types that carry grants (spec 03: chapters and pages inherit). */
const objectTypeSchema = z.enum(['organization', 'project', 'book']);
const principalTypeSchema = z.enum(['user', 'group']);
const objectRoleSchema = z.enum(['admin', 'editor', 'reader', 'none']);

const idSchema = z.string().min(1).max(ID_MAX);

/** One grant row as the API and the MCP tools see it, with the principal's
 * display name resolved for the UI. */
const grantSchema = z.object({
  principalType: principalTypeSchema,
  principalId: idSchema,
  principalName: z.string(),
  role: objectRoleSchema,
});

type GrantableType = z.infer<typeof objectTypeSchema>;
type PrincipalKind = z.infer<typeof principalTypeSchema>;

/** Requires an identified caller with a selected tenant; keeps the handlers
 * total. The `manage` check upstream already fails on a missing tenant, so
 * reaching these throws means the pipeline configuration changed. */
function requireTenantContext(ctx: ServiceContext): { tenantId: string } {
  if (ctx.user === null) {
    // The pipeline pre-check already rejects; this keeps the type honest.
    throw new UnauthorizedError();
  }
  if (ctx.tenantId === null) {
    throw new ForbiddenError('Permission management requires a selected tenant.');
  }
  return { tenantId: ctx.tenantId };
}

/** Looks up the grant row of one principal on one object, tenant-filtered. */
async function grantRow(
  ctx: ServiceContext,
  tenantId: string,
  objectType: GrantableType,
  objectId: string,
  principalType: PrincipalKind,
  principalId: string,
): Promise<{ id: string; role: z.infer<typeof objectRoleSchema> } | undefined> {
  return await scoped(ctx.db, tenantId)
    .selectFrom('permissions')
    .select(['id', 'role'])
    .where('object_type', '=', objectType)
    .where('object_id', '=', objectId)
    .where('principal_type', '=', principalType)
    .where('principal_id', '=', principalId)
    .executeTakeFirst();
}

/** Display names of a batch of principals; users are instance rows (the
 * lookup is deliberately unscoped, same precedent as the admin services),
 * groups are tenant rows. A principal whose row is gone (a member removed
 * from the tenant keeps its grants — open point of card 11b) shows its id
 * instead of disappearing from the list. */
async function principalNames(
  ctx: ServiceContext,
  tenantId: string,
  principals: readonly { type: PrincipalKind; id: string }[],
): Promise<Map<string, string>> {
  const userIds = principals.filter((p) => p.type === 'user').map((p) => p.id);
  const groupIds = principals.filter((p) => p.type === 'group').map((p) => p.id);
  const [users, groups] = await Promise.all([
    userIds.length > 0
      ? ctx.db.selectFrom('users').select(['id', 'name']).where('id', 'in', userIds).execute()
      : Promise.resolve([]),
    groupIds.length > 0
      ? scoped(ctx.db, tenantId)
          .selectFrom('groups')
          .select(['id', 'name'])
          .where('id', 'in', groupIds)
          .execute()
      : Promise.resolve([]),
  ]);
  const names = new Map<string, string>();
  for (const row of users) {
    names.set(`user:${row.id}`, row.name);
  }
  for (const row of groups) {
    names.set(`group:${row.id}`, row.name);
  }
  return names;
}

/** Verifies the addressed principal belongs to the current tenant: a member
 * of the tenant (user) or a group of it. Grants to foreign or unknown
 * principals would be dead rows the engine never resolves — 400. */
async function requirePrincipalInTenant(
  ctx: ServiceContext,
  tenantId: string,
  principalType: PrincipalKind,
  principalId: string,
): Promise<void> {
  const found =
    principalType === 'user'
      ? await scoped(ctx.db, tenantId)
          .selectFrom('tenant_members')
          .select('id')
          .where('user_id', '=', principalId)
          .executeTakeFirst()
      : await scoped(ctx.db, tenantId)
          .selectFrom('groups')
          .select('id')
          .where('id', '=', principalId)
          .executeTakeFirst();
  if (found === undefined) {
    throw new InvalidPrincipalError();
  }
}

export const permissionsListService = defineService({
  name: 'permissions.list',
  description:
    "Lists the permission grants of an organization, project or book together with the caller's effective role.",
  input: z.object({ objectType: objectTypeSchema, objectId: idSchema }),
  output: z.object({
    grants: z.array(grantSchema),
    effectiveRole: objectRoleSchema,
  }),
  permission: {
    action: 'manage',
    object: (input) => ({ type: input.objectType, id: input.objectId }),
  },
  http: { method: 'GET', path: '/api/permissions/:objectType/:objectId' },
  mcp: { tool: 'list_permissions' },
  handler: async (ctx, { objectType, objectId }) => {
    const { tenantId } = requireTenantContext(ctx);
    // The checker already resolved this exact key (manage → allowDeleted),
    // so the per-request role cache answers without new queries.
    const callerRole = await effectiveRole(
      ctx,
      { type: objectType, id: objectId },
      { allowDeleted: true },
    );
    const rows = await scoped(ctx.db, tenantId)
      .selectFrom('permissions')
      .select(['principal_type', 'principal_id', 'role'])
      .where('object_type', '=', objectType)
      .where('object_id', '=', objectId)
      .execute();
    const principals = rows.map((row) => ({
      type: row.principal_type,
      id: row.principal_id,
    }));
    const names = await principalNames(ctx, tenantId, principals);
    return {
      grants: rows.map((row) => ({
        principalType: row.principal_type,
        principalId: row.principal_id,
        principalName: names.get(`${row.principal_type}:${row.principal_id}`) ?? row.principal_id,
        role: row.role,
      })),
      effectiveRole: callerRole,
    };
  },
});

export const permissionsSetService = defineService({
  name: 'permissions.set',
  description:
    'Grants a role (admin, editor, reader) or a restriction (none) to a user or group on an organization, project or book; replaces any previous grant of that principal on that object.',
  input: z.object({
    objectType: objectTypeSchema,
    objectId: idSchema,
    principalType: principalTypeSchema,
    principalId: idSchema,
    role: objectRoleSchema,
  }),
  output: grantSchema,
  permission: {
    action: 'manage',
    object: (input) => ({ type: input.objectType, id: input.objectId }),
  },
  http: { method: 'PUT', path: '/api/permissions/:objectType/:objectId' },
  mcp: { tool: 'set_permission' },
  handler: async (ctx, { objectType, objectId, principalType, principalId, role }) => {
    const { tenantId } = requireTenantContext(ctx);
    await requirePrincipalInTenant(ctx, tenantId, principalType, principalId);
    const existing = await grantRow(
      ctx,
      tenantId,
      objectType,
      objectId,
      principalType,
      principalId,
    );
    const now = ctx.now().getTime();
    if (existing !== undefined) {
      // Upsert: one row per (object, principal) — the latest role wins.
      await scoped(ctx.db, tenantId)
        .updateTable('permissions')
        .set({ role, updated_at: now })
        .where('id', '=', existing.id)
        .execute();
    } else {
      await scoped(ctx.db, tenantId)
        .insertInto('permissions', {
          id: newId(),
          object_type: objectType,
          object_id: objectId,
          principal_type: principalType,
          principal_id: principalId,
          role,
          created_at: now,
          updated_at: now,
        })
        .execute();
    }
    const names = await principalNames(ctx, tenantId, [{ type: principalType, id: principalId }]);
    return {
      principalType,
      principalId,
      principalName: names.get(`${principalType}:${principalId}`) ?? principalId,
      role,
    };
  },
});

export const permissionsRemoveService = defineService({
  name: 'permissions.remove',
  description:
    'Removes the permission grant of a user or group from an organization, project or book.',
  input: z.object({
    objectType: objectTypeSchema,
    objectId: idSchema,
    principalType: principalTypeSchema,
    principalId: idSchema,
  }),
  output: z.object({}),
  permission: {
    action: 'manage',
    object: (input) => ({ type: input.objectType, id: input.objectId }),
  },
  http: {
    method: 'DELETE',
    path: '/api/permissions/:objectType/:objectId/:principalType/:principalId',
  },
  mcp: { tool: 'remove_permission' },
  handler: async (ctx, { objectType, objectId, principalType, principalId }) => {
    const { tenantId } = requireTenantContext(ctx);
    // No tenant check on the principal here: a member removed from the
    // tenant keeps its grant rows (card 11b open point), and exactly those
    // leftovers must stay cleanable. A missing grant is 404, mirroring the
    // card 11b remove semantics.
    const existing = await grantRow(
      ctx,
      tenantId,
      objectType,
      objectId,
      principalType,
      principalId,
    );
    if (existing === undefined) {
      throw new NotFoundError();
    }
    await scoped(ctx.db, tenantId)
      .deleteFrom('permissions')
      .where('id', '=', existing.id)
      .execute();
    return {};
  },
});

/** Permission grant services registered with every instance. */
export const permissionServices = [
  permissionsListService,
  permissionsSetService,
  permissionsRemoveService,
];
