import { z } from 'zod';
import { hashPassword, verifyPassword } from '../../auth/password.js';
import { invalidateUserSessions } from '../../auth/sessions.js';
import { supportedLocales } from '../../i18n.js';
import { defineService, type ServiceContext } from '../define.js';
import {
  EmailTakenError,
  NotFoundError,
  PasswordMismatchError,
  SessionRequiredError,
  UnauthorizedError,
} from '../errors.js';

/**
 * Own-account services (cards 11b/E2): profile read and update, password
 * change and session list of the caller. All are `authenticated` — every
 * user acts on their own row only; `users` is instance-wide (docs/spec/03),
 * so these handlers address the row by the id the context builder already
 * authenticated, no tenant filter exists or applies.
 *
 * Audit trail (card E2): the schema has no audit table (docs/spec/02 is
 * silent), so every account change is written as one structured log line
 * (`account.audit` with the user id, the invocation source and the changed
 * field names) — the same trail the password change already printed. The
 * lines never contain values: no e-mail, no locale, no password material.
 */

const NAME_MAX = 200;
const EMAIL_MAX = 254;
const PASSWORD_MIN = 12;
const PASSWORD_MAX = 1024;

function requireUser(ctx: ServiceContext): { userId: string } {
  if (ctx.user === null) {
    // The pipeline pre-check already rejects; this keeps the type honest.
    throw new UnauthorizedError();
  }
  return { userId: ctx.user.id };
}

/** One structured audit line per account change — no field values inside. */
function auditAccount(ctx: ServiceContext, changed: string[]): void {
  ctx.logger.info(
    { userId: ctx.user?.id, source: ctx.source, changed },
    'account.audit: own account changed',
  );
}

/** Postgres unique-violation code; a raced e-mail write surfaces as this. */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
  );
}

export const accountGetService = defineService({
  name: 'account.get',
  description:
    'Reads the caller own profile: id, e-mail, display name and personal interface language (null = follow the instance default).',
  input: z.object({}),
  output: z.object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    locale: z.string().nullable(),
    isInstanceAdmin: z.boolean(),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/account' },
  mcp: { tool: 'get_account' },
  handler: async (ctx) => {
    const { userId } = requireUser(ctx);
    const row = await ctx.db
      .selectFrom('users')
      .select(['id', 'email', 'name', 'locale', 'is_instance_admin'])
      .where('id', '=', userId)
      .executeTakeFirst();
    if (row === undefined) {
      throw new NotFoundError();
    }
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      locale: row.locale ?? null,
      // Boolean(): better-sqlite3 hands 0/1 for boolean columns (card t_11b727d5).
      isInstanceAdmin: Boolean(row.is_instance_admin),
    };
  },
});

export const accountChangePasswordService = defineService({
  name: 'account.changePassword',
  description: 'Changes own password; verifies the current one and signs out other sessions.',
  input: z.object({
    current: z.string().min(1).max(PASSWORD_MAX),
    next: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX),
  }),
  output: z.object({}),
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/account/password' },
  mcp: false,
  mcpReason: 'credentials',
  handler: async (ctx, { current, next }) => {
    const { userId } = requireUser(ctx);
    if (ctx.tokenName !== null) {
      // Escalation guard (same boundary as card 10b's token creation): a
      // tenant-bound API token must not change the instance-wide password,
      // which would open every tenant of the account to the token holder.
      throw new SessionRequiredError();
    }

    const row = await ctx.db
      .selectFrom('users')
      .select('password_hash')
      .where('id', '=', userId)
      .executeTakeFirst();
    if (row === undefined) {
      // The context just authenticated this user; the row vanishing mid-
      // request is a race — treat it as gone rather than re-hashing.
      throw new NotFoundError();
    }
    if (!(await verifyPassword(row.password_hash, current))) {
      // 400, not 401: the caller is authenticated and this is the request's
      // payload being wrong; the answer never touches the new password.
      throw new PasswordMismatchError();
    }

    await ctx.db
      .updateTable('users')
      .set({ password_hash: await hashPassword(next), updated_at: ctx.now().getTime() })
      .where('id', '=', userId)
      .execute();
    // Kill every session of this user except the one making the change;
    // includes sessions of the user's other tenants (identity security,
    // see invalidateUserSessions).
    const invalidated = await invalidateUserSessions(ctx.db, userId, ctx.sessionId);
    auditAccount(ctx, ['password']);
    ctx.logger.info({ userId, invalidated }, 'password changed; invalidated other sessions');
    return {};
  },
});

export const accountUpdateService = defineService({
  name: 'account.update',
  description:
    'Updates own display name, e-mail and interface language (locale null = follow the instance default).',
  input: z.object({
    name: z.string().trim().min(1).max(NAME_MAX).optional(),
    /** Stored lower-case; taken addresses are rejected as `email_taken`.
     * Uniqueness is instance-wide (`users` is one identity across tenants,
     * docs/spec/03), the strictest correct form of "unique per tenant". */
    email: z.string().trim().min(3).max(EMAIL_MAX).email().optional(),
    /** `en` or a language pack present on disk (src/server/i18n.ts);
     * anything else fails validation; `null` clears the personal choice. */
    locale: z
      .string()
      .min(2)
      .max(10)
      .refine((code) => (supportedLocales as readonly string[]).includes(code), {
        message: 'Unsupported language',
      })
      .nullable()
      .optional(),
  }),
  output: z.object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    locale: z.string().nullable(),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'PUT', path: '/api/account' },
  mcp: { tool: 'update_account' },
  handler: async (ctx, { name, email, locale }) => {
    const { userId } = requireUser(ctx);
    const newEmail = email?.toLowerCase();
    if (newEmail !== undefined) {
      const taken = await ctx.db
        .selectFrom('users')
        .select('id')
        .where('email', '=', newEmail)
        .where('id', '<>', userId)
        .executeTakeFirst();
      if (taken !== undefined) {
        throw new EmailTakenError();
      }
    }
    const patch: {
      updated_at: number;
      name?: string;
      email?: string;
      locale?: string | null;
    } = {
      updated_at: ctx.now().getTime(),
    };
    if (name !== undefined) patch.name = name;
    if (newEmail !== undefined) patch.email = newEmail;
    if (locale !== undefined) patch.locale = locale;

    let updated;
    try {
      updated = await ctx.db
        .updateTable('users')
        .set(patch)
        .where('id', '=', userId)
        .executeTakeFirst();
    } catch (error) {
      // Pre-check plus unique index: the index is authoritative, the check
      // only produces the friendly error for the common non-raced case.
      if (isUniqueViolation(error)) {
        throw new EmailTakenError();
      }
      throw error;
    }
    if (Number(updated.numUpdatedRows) === 0) {
      throw new NotFoundError();
    }
    auditAccount(ctx, [
      ...(name !== undefined ? ['name'] : []),
      ...(newEmail !== undefined ? ['email'] : []),
      ...(locale !== undefined ? ['locale'] : []),
    ]);
    const row = await ctx.db
      .selectFrom('users')
      .select(['id', 'email', 'name', 'locale'])
      .where('id', '=', userId)
      .executeTakeFirst();
    if (row === undefined) {
      throw new NotFoundError();
    }
    return { id: row.id, email: row.email, name: row.name, locale: row.locale ?? null };
  },
});

const sessionRowSchema = z.object({
  /** Name of the tenant the session row is anchored on (docs/spec/03). */
  tenant: z.string(),
  /** Whether this is the session answering the request. The hashed session
   * id is a capability and never leaves the server. */
  current: z.boolean(),
  createdAt: z.string(),
  lastActivityAt: z.string(),
  expiresAt: z.string(),
});

export const accountSessionsService = defineService({
  name: 'account.sessions',
  description:
    'Lists the caller own live sessions (tenant, created, last activity, expiry; marks the current one).',
  input: z.object({}),
  output: z.object({ sessions: z.array(sessionRowSchema) }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/account/sessions' },
  mcp: false,
  mcpReason: 'session security',
  handler: async (ctx) => {
    const { userId } = requireUser(ctx);
    // Own sessions across all tenants — raw select for the same identity
    // reason as invalidateUserSessions; the where clause IS the owner check.
    const rows = await ctx.db
      .selectFrom('sessions')
      .innerJoin('tenants', 'tenants.id', 'sessions.tenant_id')
      .select([
        'sessions.id',
        'sessions.created_at',
        'sessions.updated_at',
        'sessions.expires_at',
        'tenants.name',
      ])
      .where('sessions.user_id', '=', userId)
      .where('sessions.expires_at', '>', ctx.now().getTime())
      .orderBy('sessions.created_at', 'desc')
      .execute();
    return {
      sessions: rows.map((row) => ({
        tenant: row.name,
        // ctx.sessionId is already the stored hash (see sessions.ts);
        // equality marks the answering session without leaking ids.
        current: ctx.sessionId !== null && ctx.sessionId === row.id,
        createdAt: new Date(row.created_at).toISOString(),
        lastActivityAt: new Date(row.updated_at).toISOString(),
        expiresAt: new Date(row.expires_at).toISOString(),
      })),
    };
  },
});

export const accountSignOutOthersService = defineService({
  name: 'account.signOutOthers',
  description:
    'Signs out every session of the caller except the current one; answers how many were signed out.',
  input: z.object({}),
  output: z.object({ signedOut: z.number().int().min(0) }),
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/account/sessions/sign-out-others' },
  mcp: false,
  mcpReason: 'session security',
  handler: async (ctx) => {
    const { userId } = requireUser(ctx);
    if (ctx.tokenName !== null || ctx.sessionId === null) {
      // Same escalation guard as the password change: a tenant-bound API
      // token must not be able to log the whole account out of the web.
      throw new SessionRequiredError();
    }
    const signedOut = await invalidateUserSessions(ctx.db, userId, ctx.sessionId);
    auditAccount(ctx, ['sessions']);
    return { signedOut };
  },
});

/** Own-account services registered with every instance. */
export const accountServices = [
  accountGetService,
  accountChangePasswordService,
  accountUpdateService,
  accountSessionsService,
  accountSignOutOthersService,
];
