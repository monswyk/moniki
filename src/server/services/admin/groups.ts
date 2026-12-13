import { z } from 'zod';
import type { Kysely } from 'kysely';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import { defineService, type ServiceContext } from '../define.js';
import {
  ConflictError,
  ForbiddenError,
  GroupNameTakenError,
  NotFoundError,
  UnauthorizedError,
} from '../errors.js';

/**
 * Tenant group administration (docs/spec/03, Roles; card 11c). Groups are
 * tenant-scoped collections of members that a permission grant can address as
 * a principal. All seven services require the `tenantAdmin` action and reach
 * tenant data only through `scoped()`.
 *
 * Spec 06 lists one `manage_group` tool; the card replaces it with the
 * single-purpose tools declared here (create/rename/delete plus member
 * management), so every tool has exactly one effect.
 *
 * Group names are unique per tenant by application rule — `groups` has no
 * database unique constraint on (tenant_id, name) — so create and rename
 * check first and answer 409 `group_name_taken`.
 */

const GROUP_NAME_MAX = 200; // groups.name is varchar(200)
const ID_MAX = 64;

/** One group with its live member count. */
const groupSchema = z.object({
  id: z.string(),
  name: z.string(),
  memberCount: z.number().int().nonnegative(),
});

/** One group member as the admin UI and the MCP tools see it. */
const groupMemberSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
});

const idSchema = z.string().min(1).max(ID_MAX);

/** Requires an identified caller with a selected tenant; same contract as
 * the card 11b admin services. */
function requireTenantContext(ctx: ServiceContext): { tenantId: string } {
  if (ctx.user === null) {
    // The pipeline pre-check already rejects; this keeps the type honest.
    throw new UnauthorizedError();
  }
  if (ctx.tenantId === null) {
    throw new ForbiddenError('Group administration requires a selected tenant.');
  }
  return { tenantId: ctx.tenantId };
}

/** The group row of `tenantId`, or undefined for foreign/unknown ids. */
async function groupRow(
  db: Kysely<Database>,
  tenantId: string,
  groupId: string,
): Promise<{ id: string; name: string } | undefined> {
  return await scoped(db, tenantId)
    .selectFrom('groups')
    .select(['id', 'name'])
    .where('id', '=', groupId)
    .executeTakeFirst();
}

/** Members of one group joined to their user rows, ordered by email.
 * `users` carries no tenant_id, so the scoped filter stays unambiguous. */
async function membersOfGroup(
  db: Kysely<Database>,
  tenantId: string,
  groupId: string,
): Promise<z.infer<typeof groupMemberSchema>[]> {
  const rows = await scoped(db, tenantId)
    .selectFrom('group_members')
    .innerJoin('users', 'users.id', 'group_members.user_id')
    .select(['users.id', 'users.email', 'users.name'])
    .where('group_members.group_id', '=', groupId)
    .orderBy('users.email')
    .execute();
  return rows.map((row) => ({ id: row.id, email: row.email, name: row.name }));
}

/** Member counts for several groups in one query (keeps `groups.list` at a
 * fixed query count; avoids the ambiguous tenant_id of a groups×members join). */
async function memberCounts(
  db: Kysely<Database>,
  tenantId: string,
  groupIds: readonly string[],
): Promise<Map<string, number>> {
  if (groupIds.length === 0) {
    return new Map();
  }
  const rows = await scoped(db, tenantId)
    .selectFrom('group_members')
    .select(['group_id'])
    .select((eb) => eb.fn.countAll().as('count'))
    .where('group_id', 'in', [...groupIds])
    .groupBy('group_id')
    .execute();
  return new Map(rows.map((row) => [row.group_id, Number(row.count)]));
}

/** Group id + name, or 404 — one answer for foreign and unknown ids so the
 * response never probes other tenants (card 11b pattern). */
async function requireGroup(
  db: Kysely<Database>,
  tenantId: string,
  groupId: string,
): Promise<{ id: string; name: string }> {
  const group = await groupRow(db, tenantId, groupId);
  if (group === undefined) {
    throw new NotFoundError();
  }
  return group;
}

/** True when another group of this tenant already uses `name`
 * (exact, case-sensitive match — the simplest total rule, spec is silent). */
async function nameTaken(
  db: Kysely<Database>,
  tenantId: string,
  name: string,
  exceptId?: string,
): Promise<boolean> {
  let query = scoped(db, tenantId).selectFrom('groups').select('id').where('name', '=', name);
  if (exceptId !== undefined) {
    query = query.where('id', '!=', exceptId);
  }
  return (await query.executeTakeFirst()) !== undefined;
}

export const groupsListService = defineService({
  name: 'groups.list',
  description: 'Lists the groups of the current tenant with their member count.',
  input: z.object({}),
  output: z.object({ groups: z.array(groupSchema) }),
  permission: { action: 'tenantAdmin' },
  http: { method: 'GET', path: '/api/admin/groups' },
  mcp: { tool: 'list_groups' },
  handler: async (ctx) => {
    const { tenantId } = requireTenantContext(ctx);
    const groups = await scoped(ctx.db, tenantId)
      .selectFrom('groups')
      .select(['id', 'name'])
      .orderBy('name')
      .execute();
    const counts = await memberCounts(
      ctx.db,
      tenantId,
      groups.map((group) => group.id),
    );
    return {
      groups: groups.map((group) => ({
        id: group.id,
        name: group.name,
        memberCount: counts.get(group.id) ?? 0,
      })),
    };
  },
});

export const groupsCreateService = defineService({
  name: 'groups.create',
  description: 'Creates a group in the current tenant. The name must be unique per tenant.',
  input: z.object({ name: z.string().trim().min(1).max(GROUP_NAME_MAX) }),
  output: groupSchema,
  permission: { action: 'tenantAdmin' },
  http: { method: 'POST', path: '/api/admin/groups' },
  mcp: { tool: 'create_group' },
  handler: async (ctx, { name }) => {
    const { tenantId } = requireTenantContext(ctx);
    if (await nameTaken(ctx.db, tenantId, name)) {
      throw new GroupNameTakenError();
    }
    const id = newId();
    const now = ctx.now().getTime();
    await scoped(ctx.db, tenantId)
      .insertInto('groups', { id, name, created_at: now, updated_at: now })
      .execute();
    return { id, name, memberCount: 0 };
  },
});

export const groupsRenameService = defineService({
  name: 'groups.rename',
  description: 'Renames a group of the current tenant. The name must be unique per tenant.',
  input: z.object({ id: idSchema, name: z.string().trim().min(1).max(GROUP_NAME_MAX) }),
  output: groupSchema,
  permission: { action: 'tenantAdmin' },
  http: { method: 'PUT', path: '/api/admin/groups/:id' },
  mcp: { tool: 'rename_group' },
  handler: async (ctx, { id, name }) => {
    const { tenantId } = requireTenantContext(ctx);
    await requireGroup(ctx.db, tenantId, id);
    if (await nameTaken(ctx.db, tenantId, name, id)) {
      throw new GroupNameTakenError();
    }
    await scoped(ctx.db, tenantId)
      .updateTable('groups')
      .set({ name, updated_at: ctx.now().getTime() })
      .where('id', '=', id)
      .execute();
    const counts = await memberCounts(ctx.db, tenantId, [id]);
    return { id, name, memberCount: counts.get(id) ?? 0 };
  },
});

export const groupsDeleteService = defineService({
  name: 'groups.delete',
  description:
    'Deletes a group of the current tenant together with its memberships and its permission grants.',
  input: z.object({ id: idSchema }),
  output: z.object({}),
  permission: { action: 'tenantAdmin' },
  http: { method: 'DELETE', path: '/api/admin/groups/:id' },
  mcp: { tool: 'delete_group' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx);
    await requireGroup(ctx.db, tenantId, id);
    // Memberships first, then the grants that address the group as a
    // principal (`permissions.principal_id` is polymorphic without a foreign
    // key, so nothing cascades there), then the group row itself.
    await scoped(ctx.db, tenantId).deleteFrom('group_members').where('group_id', '=', id).execute();
    await scoped(ctx.db, tenantId)
      .deleteFrom('permissions')
      .where('principal_type', '=', 'group')
      .where('principal_id', '=', id)
      .execute();
    await scoped(ctx.db, tenantId).deleteFrom('groups').where('id', '=', id).execute();
    return {};
  },
});

export const groupsAddMemberService = defineService({
  name: 'groups.addMember',
  description: 'Adds a member of the current tenant to a group of the same tenant.',
  input: z.object({ id: idSchema, userId: idSchema }),
  output: z.object({}),
  permission: { action: 'tenantAdmin' },
  http: { method: 'POST', path: '/api/admin/groups/:id/members' },
  mcp: { tool: 'add_group_member' },
  handler: async (ctx, { id, userId }) => {
    const { tenantId } = requireTenantContext(ctx);
    await requireGroup(ctx.db, tenantId, id);
    // Only tenant members can be grouped: a user of another tenant or an
    // unknown id answer one 404, mirroring the card 11b admin services.
    const membership = await scoped(ctx.db, tenantId)
      .selectFrom('tenant_members')
      .select('id')
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (membership === undefined) {
      throw new NotFoundError();
    }
    const existing = await scoped(ctx.db, tenantId)
      .selectFrom('group_members')
      .select('id')
      .where('group_id', '=', id)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (existing !== undefined) {
      // The DB unique constraint (tenant, group, user) exists; this check
      // turns the driver error into the clean 409 envelope.
      throw new ConflictError('User is already a member of this group');
    }
    const now = ctx.now().getTime();
    await scoped(ctx.db, tenantId)
      .insertInto('group_members', {
        id: newId(),
        group_id: id,
        user_id: userId,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return {};
  },
});

export const groupsRemoveMemberService = defineService({
  name: 'groups.removeMember',
  description: 'Removes a user from a group of the current tenant without deleting the user.',
  input: z.object({ id: idSchema, userId: idSchema }),
  output: z.object({}),
  permission: { action: 'tenantAdmin' },
  http: { method: 'DELETE', path: '/api/admin/groups/:id/members/:userId' },
  mcp: { tool: 'remove_group_member' },
  handler: async (ctx, { id, userId }) => {
    const { tenantId } = requireTenantContext(ctx);
    await requireGroup(ctx.db, tenantId, id);
    const existing = await scoped(ctx.db, tenantId)
      .selectFrom('group_members')
      .select('id')
      .where('group_id', '=', id)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (existing === undefined) {
      throw new NotFoundError();
    }
    await scoped(ctx.db, tenantId)
      .deleteFrom('group_members')
      .where('group_id', '=', id)
      .where('user_id', '=', userId)
      .execute();
    return {};
  },
});

export const groupsMembersService = defineService({
  name: 'groups.members',
  description: 'Lists the members of a group of the current tenant.',
  input: z.object({ id: idSchema }),
  output: z.object({ members: z.array(groupMemberSchema) }),
  permission: { action: 'tenantAdmin' },
  http: { method: 'GET', path: '/api/admin/groups/:id/members' },
  mcp: { tool: 'list_group_members' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx);
    await requireGroup(ctx.db, tenantId, id);
    return { members: await membersOfGroup(ctx.db, tenantId, id) };
  },
});

/** Admin group services registered with every instance. */
export const adminGroupServices = [
  groupsListService,
  groupsCreateService,
  groupsRenameService,
  groupsDeleteService,
  groupsAddMemberService,
  groupsRemoveMemberService,
  groupsMembersService,
];
