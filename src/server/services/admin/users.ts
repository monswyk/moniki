import { z } from 'zod';
import { hashPassword } from '../../auth/password.js';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database, TenantRole } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import { FALLBACK_LOCALE } from '../../i18n.js';
import { defineService, type ServiceContext } from '../define.js';
import {
  AlreadyMemberError,
  ForbiddenError,
  LastAdminError,
  NotFoundError,
  UnauthorizedError,
} from '../errors.js';
import type { Kysely } from 'kysely';

/**
 * Tenant member administration (docs/spec/03, Tenants and Roles; card 11b).
 * All four services require the `tenantAdmin` action, so only tenant admins
 * reach the handlers, and all tenant data access runs through `scoped()`.
 * The `users` rows themselves are instance-wide (a user can belong to
 * several tenants); an email that exists already is added as a member here
 * rather than re-created or overwritten.
 */

const EMAIL_MAX = 255;
const NAME_MAX = 200;
const PASSWORD_MIN = 12;
const PASSWORD_MAX = 1024;

/** One tenant member as the admin UI and the MCP tools see it. */
const memberSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  role: z.enum(['admin', 'user']),
  /** NULL = the user has no personal language choice (card E2). */
  locale: z.string().nullable(),
});

type MemberRow = z.infer<typeof memberSchema>;

/** Requires an identified caller with a selected tenant; keeps the handlers
 * total for session contexts that have not chosen a tenant yet. */
function requireTenantContext(ctx: ServiceContext): { tenantId: string } {
  if (ctx.user === null) {
    // The pipeline pre-check already rejects; this keeps the type honest.
    throw new UnauthorizedError();
  }
  if (ctx.tenantId === null) {
    throw new ForbiddenError('User administration requires a selected tenant.');
  }
  return { tenantId: ctx.tenantId };
}

/** One member of `tenantId` joined with its user row, or undefined. */
async function memberRow(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
): Promise<MemberRow | undefined> {
  const row = await scoped(db, tenantId)
    .selectFrom('tenant_members')
    .innerJoin('users', 'users.id', 'tenant_members.user_id')
    .select(['users.id', 'users.email', 'users.name', 'users.locale', 'tenant_members.role'])
    .where('tenant_members.user_id', '=', userId)
    .executeTakeFirst();
  return row === undefined
    ? undefined
    : { id: row.id, email: row.email, name: row.name, role: row.role, locale: row.locale ?? null };
}

/** How many admins the tenant currently has; drives the last-admin lock. */
async function countTenantAdmins(db: Kysely<Database>, tenantId: string): Promise<number> {
  const row = await scoped(db, tenantId)
    .selectFrom('tenant_members')
    .select((eb) => eb.fn.countAll().as('count'))
    .where('role', '=', 'admin')
    .executeTakeFirst();
  return Number(row?.count ?? 0);
}

export const usersListService = defineService({
  name: 'users.list',
  description: 'Lists the members of the current tenant with their tenant role.',
  input: z.object({}),
  output: z.object({ users: z.array(memberSchema) }),
  permission: { action: 'tenantAdmin' },
  http: { method: 'GET', path: '/api/admin/users' },
  mcp: { tool: 'list_users' },
  handler: async (ctx) => {
    const { tenantId } = requireTenantContext(ctx);
    const rows = await scoped(ctx.db, tenantId)
      .selectFrom('tenant_members')
      .innerJoin('users', 'users.id', 'tenant_members.user_id')
      .select(['users.id', 'users.email', 'users.name', 'users.locale', 'tenant_members.role'])
      .orderBy('users.email')
      .execute();
    return {
      users: rows.map((row) => ({
        id: row.id,
        email: row.email,
        name: row.name,
        role: row.role,
        locale: row.locale ?? null,
      })),
    };
  },
});

export const usersInviteService = defineService({
  name: 'users.invite',
  description: 'Invites a user into the current tenant, creating the account if the email is new.',
  input: z.object({
    email: z.string().trim().min(1).max(EMAIL_MAX).check(z.email()),
    name: z.string().trim().min(1).max(NAME_MAX),
    role: z.enum(['admin', 'user']),
    /** Only used when the user row is created here; an existing account
     * keeps its password (the admin cannot reset it through an invite). */
    initialPassword: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX),
  }),
  output: memberSchema,
  permission: { action: 'tenantAdmin' },
  http: { method: 'POST', path: '/api/admin/users' },
  mcp: { tool: 'invite_user' },
  handler: async (ctx, { email, name, role, initialPassword }) => {
    const { tenantId } = requireTenantContext(ctx);
    const normalizedEmail = email.trim().toLowerCase();
    const now = ctx.now().getTime();

    // `users` is instance-wide (docs/spec/03): the email lookup must not be
    // tenant-filtered, it is what finds users of other tenants. Membership
    // handling below runs through `scoped()`.
    const existing = await ctx.db
      .selectFrom('users')
      .select(['id', 'name', 'locale'])
      .where('email', '=', normalizedEmail)
      .executeTakeFirst();

    if (existing !== undefined) {
      const membership = await scoped(ctx.db, tenantId)
        .selectFrom('tenant_members')
        .select('id')
        .where('user_id', '=', existing.id)
        .executeTakeFirst();
      if (membership !== undefined) {
        // Already a member of this tenant — nothing to add, and silently
        // changing the existing role would surprise the admin.
        throw new AlreadyMemberError();
      }
      await scoped(ctx.db, tenantId)
        .insertInto('tenant_members', {
          id: newId(),
          user_id: existing.id,
          role,
          created_at: now,
          updated_at: now,
        })
        .execute();
      return {
        id: existing.id,
        email: normalizedEmail,
        name: existing.name,
        role,
        locale: existing.locale ?? null,
      };
    }

    const userId = newId();
    await ctx.db
      .insertInto('users')
      .values({
        id: userId,
        email: normalizedEmail,
        name,
        password_hash: await hashPassword(initialPassword),
        created_at: now,
        updated_at: now,
      })
      .execute();
    await scoped(ctx.db, tenantId)
      .insertInto('tenant_members', {
        id: newId(),
        user_id: userId,
        role,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return { id: userId, email: normalizedEmail, name, role, locale: FALLBACK_LOCALE };
  },
});

export const usersSetRoleService = defineService({
  name: 'users.setRole',
  description: 'Sets the tenant role (admin or user) of a member of the current tenant.',
  input: z.object({
    id: z.string().min(1).max(64),
    role: z.enum(['admin', 'user']),
  }),
  output: memberSchema,
  permission: { action: 'tenantAdmin' },
  http: { method: 'PUT', path: '/api/admin/users/:id/role' },
  mcp: { tool: 'set_user_role' },
  handler: async (ctx, { id, role }) => {
    const { tenantId } = requireTenantContext(ctx);
    const member = await memberRow(ctx.db, tenantId, id);
    if (member === undefined) {
      // Not a member of this tenant (another tenant's user or unknown id) —
      // one 404 for both, so the response never probes membership elsewhere.
      throw new NotFoundError();
    }
    if (member.role === 'admin' && role === 'user') {
      // Demoting the last admin locks everyone out of tenant administration,
      // exactly like removing them — the card 11b lock covers both paths.
      if ((await countTenantAdmins(ctx.db, tenantId)) <= 1) {
        throw new LastAdminError();
      }
    }
    if (member.role !== role) {
      await scoped(ctx.db, tenantId)
        .updateTable('tenant_members')
        .set({ role: role as TenantRole, updated_at: ctx.now().getTime() })
        .where('user_id', '=', id)
        .execute();
    }
    const updated = await memberRow(ctx.db, tenantId, id);
    if (updated === undefined) {
      throw new NotFoundError();
    }
    return updated;
  },
});

export const usersRemoveService = defineService({
  name: 'users.remove',
  description: 'Removes a user from the current tenant without deleting the account.',
  input: z.object({ id: z.string().min(1).max(64) }),
  output: z.object({}),
  permission: { action: 'tenantAdmin' },
  http: { method: 'DELETE', path: '/api/admin/users/:id' },
  mcp: { tool: 'remove_user_from_tenant' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx);
    const member = await memberRow(ctx.db, tenantId, id);
    if (member === undefined) {
      throw new NotFoundError();
    }
    if (member.role === 'admin' && (await countTenantAdmins(ctx.db, tenantId)) <= 1) {
      throw new LastAdminError();
    }
    // Membership only: the user row stays — other tenants and authored
    // content outlive this tenant (docs/spec/03).
    await scoped(ctx.db, tenantId).deleteFrom('tenant_members').where('user_id', '=', id).execute();
    return {};
  },
});

/** Admin user services registered with every instance. */
export const adminUserServices = [
  usersListService,
  usersInviteService,
  usersSetRoleService,
  usersRemoveService,
];
