import { z } from 'zod';
import { hashPassword, verifyPassword } from '../../auth/password.js';
import { invalidateUserSessions } from '../../auth/sessions.js';
import { supportedLocales } from '../../i18n.js';
import { defineService, type ServiceContext } from '../define.js';
import {
  NotFoundError,
  PasswordMismatchError,
  SessionRequiredError,
  UnauthorizedError,
} from '../errors.js';

/**
 * Own-account services (card 11b): password change and profile settings of
 * the caller. Both are `authenticated` — every user acts on their own row
 * only; `users` is instance-wide (docs/spec/03), so these handlers address
 * the row by the id the context builder already authenticated, no tenant
 * filter exists or applies.
 */

const NAME_MAX = 200;
const PASSWORD_MIN = 12;
const PASSWORD_MAX = 1024;

function requireUser(ctx: ServiceContext): { userId: string } {
  if (ctx.user === null) {
    // The pipeline pre-check already rejects; this keeps the type honest.
    throw new UnauthorizedError();
  }
  return { userId: ctx.user.id };
}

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
    ctx.logger.info({ userId, invalidated }, 'password changed; invalidated other sessions');
    return {};
  },
});

export const accountUpdateService = defineService({
  name: 'account.update',
  description: 'Updates own display name and interface language.',
  input: z.object({
    name: z.string().trim().min(1).max(NAME_MAX).optional(),
    /** `en` or a language pack present on disk (src/server/i18n.ts);
     * anything else fails validation. */
    locale: z
      .string()
      .min(2)
      .max(10)
      .refine((code) => (supportedLocales as readonly string[]).includes(code), {
        message: 'Unsupported language',
      })
      .optional(),
  }),
  output: z.object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    locale: z.string(),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'PUT', path: '/api/account' },
  mcp: { tool: 'update_account' },
  handler: async (ctx, { name, locale }) => {
    const { userId } = requireUser(ctx);
    const patch: { updated_at: number; name?: string; locale?: string } = {
      updated_at: ctx.now().getTime(),
    };
    if (name !== undefined) patch.name = name;
    if (locale !== undefined) patch.locale = locale;

    const updated = await ctx.db
      .updateTable('users')
      .set(patch)
      .where('id', '=', userId)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) === 0) {
      throw new NotFoundError();
    }
    const row = await ctx.db
      .selectFrom('users')
      .select(['id', 'email', 'name', 'locale'])
      .where('id', '=', userId)
      .executeTakeFirst();
    if (row === undefined) {
      throw new NotFoundError();
    }
    return { id: row.id, email: row.email, name: row.name, locale: row.locale };
  },
});

/** Own-account services registered with every instance. */
export const accountServices = [accountChangePasswordService, accountUpdateService];
