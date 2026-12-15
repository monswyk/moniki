import { createHash, randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { hashPassword } from '../../auth/password.js';
import {
  SESSION_COOKIE_NAME,
  createSession,
  sessionCookieAttributes,
} from '../../auth/sessions.js';
import { listTenantMemberships } from '../../auth/services.js';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import { defineService, type ServiceContext } from '../define.js';
import {
  AlreadyMemberError,
  ForbiddenError,
  InvalidInvitationError,
  NotFoundError,
  UnauthorizedError,
} from '../errors.js';

/**
 * One-time invitation links (card U11). Moniki sends no e-mails: an admin
 * creates an invitation, copies the returned link once and passes it on
 * out of band. The link carries the raw token; the database only ever sees
 * its SHA-256 hash (same scheme as sessions and API tokens). A token is
 * single-use and valid for 7 days; accepting creates the account (or adds
 * the existing account with that e-mail as a member) and starts a session.
 *
 * `invitations` is tenant data — everything behind the hash lookup runs
 * through `scoped()`; the lookup itself is a capability read like
 * `findSession`/`findApiTokenByHash` (the hash is the secret and discovering
 * the row is what discovers its tenant, so no `scoped()` filter can exist).
 */

const EMAIL_MAX = 255;
const NAME_MAX = 200;
const PASSWORD_MIN = 12;
const PASSWORD_MAX = 1024;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** Validity of every invitation link — shared with `tenants.create` (card
 * U13), which creates its first-admin invitation through the same table. */
export const INVITATION_TTL_MS = 7 * MS_PER_DAY;

/** Fresh invitation token: 32 random bytes as uncompressed base64url — the
 * same shape as session secrets. It only ever travels in the link. */
export function newInvitationToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Stored form of an invitation token: SHA-256 hex digest. */
export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Timestamps leave the API as ISO-8601 strings; the columns store epoch ms. */
function iso(ms: number | string): string {
  return new Date(Number(ms)).toISOString();
}

/** Requires an identified caller with a selected tenant; keeps the admin
 * handlers total for session contexts that have not chosen a tenant yet. */
function requireTenantContext(ctx: ServiceContext): { userId: string; tenantId: string } {
  if (ctx.user === null) {
    // The pipeline pre-check already rejects; this keeps the type honest.
    throw new UnauthorizedError();
  }
  if (ctx.tenantId === null) {
    throw new ForbiddenError('Invitation management requires a selected tenant.');
  }
  return { userId: ctx.user.id, tenantId: ctx.tenantId };
}

const invitationSummarySchema = z.object({
  id: z.string(),
  email: z.string(),
  role: z.enum(['admin', 'user']),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

/** The tenant of the invitation as the auth services report memberships. */
const tenantSummarySchema = z.object({
  key: z.string(),
  name: z.string(),
  role: z.enum(['admin', 'user']),
});

const authUserOutputSchema = z.object({
  user: z.object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    isInstanceAdmin: z.boolean(),
  }),
  tenant: tenantSummarySchema.nullable(),
  tenants: z.array(tenantSummarySchema),
});

export const invitationsCreateService = defineService({
  name: 'invitations.create',
  description:
    'Creates a one-time invitation link for a tenant admin; the link is returned only once.',
  input: z.object({
    email: z.string().trim().min(1).max(EMAIL_MAX).check(z.email()),
    role: z.enum(['admin', 'user']),
  }),
  output: z.object({
    id: z.string(),
    email: z.string(),
    role: z.enum(['admin', 'user']),
    /** Absolute accept link; the raw token appears in no other response. */
    url: z.string(),
    expiresAt: z.iso.datetime(),
  }),
  permission: { action: 'tenantAdmin' },
  http: { method: 'POST', path: '/api/admin/invitations' },
  mcp: { tool: 'create_invitation' },
  handler: async (ctx, { email, role }) => {
    const { userId, tenantId } = requireTenantContext(ctx);
    const normalizedEmail = email.trim().toLowerCase();
    const created = ctx.now().getTime();
    const expiresAt = created + INVITATION_TTL_MS;
    const invitationId = newId();
    const token = newInvitationToken();
    await scoped(ctx.db, tenantId)
      .insertInto('invitations', {
        id: invitationId,
        email: normalizedEmail,
        role,
        token_hash: hashInvitationToken(token),
        invited_by: userId,
        expires_at: expiresAt,
        created_at: created,
      })
      .execute();
    ctx.logger.info({ invitationEmail: normalizedEmail, role }, 'invitation created');
    return {
      id: invitationId,
      email: normalizedEmail,
      role,
      url: `${ctx.runtime.baseUrl}/invite/${token}`,
      expiresAt: iso(expiresAt),
    };
  },
});

/** Open invitations of a tenant (unexpired and not yet accepted), newest
 * first. `token_hash` is never selected: the list answers without tokens. */
async function openInvitations(db: Kysely<Database>, tenantId: string, nowMs: number) {
  return await scoped(db, tenantId)
    .selectFrom('invitations')
    .select(['id', 'email', 'role', 'created_at', 'expires_at'])
    .where('accepted_at', 'is', null)
    .where('expires_at', '>', nowMs)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
}

export const invitationsListService = defineService({
  name: 'invitations.list',
  description: 'Lists the open invitations of the current tenant without their tokens.',
  input: z.object({}),
  output: z.object({ invitations: z.array(invitationSummarySchema) }),
  permission: { action: 'tenantAdmin' },
  http: { method: 'GET', path: '/api/admin/invitations' },
  mcp: { tool: 'list_invitations' },
  handler: async (ctx) => {
    const { tenantId } = requireTenantContext(ctx);
    const rows = await openInvitations(ctx.db, tenantId, ctx.now().getTime());
    return {
      invitations: rows.map((row) => ({
        id: row.id,
        email: row.email,
        role: row.role,
        createdAt: iso(row.created_at),
        expiresAt: iso(row.expires_at),
      })),
    };
  },
});

export const invitationsRevokeService = defineService({
  name: 'invitations.revoke',
  description: 'Deletes an invitation of the current tenant so its link stops working.',
  input: z.object({ id: z.string().min(1).max(64) }),
  output: z.object({}),
  permission: { action: 'tenantAdmin' },
  http: { method: 'DELETE', path: '/api/admin/invitations/:id' },
  mcp: { tool: 'revoke_invitation' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx);
    const deleted = await scoped(ctx.db, tenantId)
      .deleteFrom('invitations')
      .where('id', '=', id)
      .executeTakeFirst();
    if (Number(deleted.numDeletedRows) === 0) {
      // Another tenant's invitation or already gone — one 404 for both, so
      // revoking never probes which ids exist elsewhere.
      throw new NotFoundError();
    }
    return {};
  },
});

export const invitationsAcceptService = defineService({
  name: 'invitations.accept',
  description:
    'Accepts a one-time invitation token: creates the account or adds the existing one as a member, then signs in.',
  input: z.object({
    token: z.string().min(1).max(128),
    name: z.string().trim().min(1).max(NAME_MAX),
    password: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX),
  }),
  output: authUserOutputSchema,
  permission: { action: 'public' },
  http: { method: 'POST', path: '/api/invitations/accept' },
  mcp: { tool: 'accept_invitation' },
  handler: async (ctx, { token, name, password }) => {
    const now = ctx.now().getTime();
    const row = await ctx.db
      .selectFrom('invitations')
      .select(['id', 'tenant_id', 'email', 'role', 'expires_at', 'accepted_at'])
      .where('token_hash', '=', hashInvitationToken(token))
      .executeTakeFirst();
    if (
      row === undefined ||
      row.accepted_at !== null ||
      Number(row.expires_at) <= now ||
      !(await consumeInvitation(ctx.db, row.id, row.tenant_id, now))
    ) {
      // Unknown, used, expired and lost-in-a-race answer alike: the response
      // must not reveal which tokens exist or what state they are in.
      throw new InvalidInvitationError();
    }

    const tenantId = row.tenant_id;
    // `users` is instance-wide (docs/spec/03): the e-mail lookup is the same
    // identity-level read as login and `users.invite`, never tenant-filtered.
    const existing = await ctx.db
      .selectFrom('users')
      .select(['id', 'name', 'is_instance_admin'])
      .where('email', '=', row.email)
      .executeTakeFirst();

    let userId: string;
    let userName: string;
    let isInstanceAdmin = false;
    if (existing !== undefined) {
      const membership = await scoped(ctx.db, tenantId)
        .selectFrom('tenant_members')
        .select('id')
        .where('user_id', '=', existing.id)
        .executeTakeFirst();
      if (membership !== undefined) {
        // The account joined this tenant another way in the meantime —
        // same answer as `users.invite` gives the admin.
        throw new AlreadyMemberError();
      }
      userId = existing.id;
      userName = existing.name;
      isInstanceAdmin = Boolean(existing.is_instance_admin);
    } else {
      userId = newId();
      userName = name;
      await ctx.db
        .insertInto('users')
        .values({
          id: userId,
          email: row.email,
          name,
          password_hash: await hashPassword(password),
          created_at: now,
          updated_at: now,
        })
        .execute();
    }
    await scoped(ctx.db, tenantId)
      .insertInto('tenant_members', {
        id: newId(),
        user_id: userId,
        role: row.role,
        created_at: now,
        updated_at: now,
      })
      .execute();

    // Log in right away: the invitation only exists for this one person,
    // so the accept is also their first sign-in (the tenant is selected —
    // they just joined it deliberately, unlike the login auto-selection).
    const session = await createSession(ctx.db, {
      userId,
      tenantId,
      selected: true,
      nowMs: now,
    });
    ctx.setCookie?.(SESSION_COOKIE_NAME, session.id, sessionCookieAttributes());

    const memberships = await listTenantMemberships(ctx.db, userId);
    const current = memberships.find((m) => m.tenantId === tenantId) ?? null;
    return {
      user: { id: userId, email: row.email, name: userName, isInstanceAdmin },
      tenant:
        current === null ? null : { key: current.key, name: current.name, role: current.role },
      tenants: memberships.map((m) => ({ key: m.key, name: m.name, role: m.role })),
    };
  },
});

/** Marks an invitation accepted. True only when this call flipped the row:
 * the where clause (unaccepted, unexpired) is what makes the token single-use
 * even against a concurrent second accept. */
async function consumeInvitation(
  db: Kysely<Database>,
  invitationId: string,
  tenantId: string,
  nowMs: number,
): Promise<boolean> {
  const updated = await scoped(db, tenantId)
    .updateTable('invitations')
    .set({ accepted_at: nowMs })
    .where('id', '=', invitationId)
    .where('accepted_at', 'is', null)
    .where('expires_at', '>', nowMs)
    .executeTakeFirst();
  return Number(updated.numUpdatedRows) > 0;
}

/** Invitation services registered with every instance. */
export const invitationServices = [
  invitationsCreateService,
  invitationsListService,
  invitationsRevokeService,
  invitationsAcceptService,
];
