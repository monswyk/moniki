import type { Kysely } from 'kysely';
import { z } from 'zod';
import {
  readInstanceSetting,
  UI_LANGUAGE_SETTING_KEY,
} from '../db/repositories/instance-settings.js';
import type { Database } from '../db/schema.js';
import { defineService } from '../services/define.js';
import {
  ForbiddenError,
  InvalidCredentialsError,
  TooManyRequestsError,
  UnauthorizedError,
} from '../services/errors.js';
import { verifyPassword } from './password.js';
import { createLoginRateLimiter } from './rate-limit.js';
import {
  SESSION_COOKIE_NAME,
  createSession,
  deleteSession,
  moveSessionToTenant,
  sessionCookieAttributes,
} from './sessions.js';

/** Failure counters shared by all `auth.login` calls
 * (docs/spec/03: 10 failures per IP per 15 minutes). */
const loginRateLimiter = createLoginRateLimiter();

/** Clears the login failure counters. */
export function resetLoginRateLimiter(): void {
  loginRateLimiter.reset();
}

const userSummarySchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  isInstanceAdmin: z.boolean(),
});

const tenantSummarySchema = z.object({
  key: z.string(),
  name: z.string(),
  role: z.enum(['admin', 'user']),
});

/** User plus tenant set, returned by login and me: `tenant` is the tenant the
 * session carries, null while the user still has to choose. */
const authUserOutputSchema = z.object({
  user: userSummarySchema,
  tenant: tenantSummarySchema.nullable(),
  tenants: z.array(tenantSummarySchema),
});

/** `auth.me` additionally reports the profile language so the web can apply
 * the spec 07 order (user setting, else browser, else English).
 * `instanceUiLanguage` (card E1) carries the instance default stored on the
 * settings page; null means no instance default was set. */
const meOutputSchema = authUserOutputSchema.extend({
  user: userSummarySchema.extend({ locale: z.string().nullable() }),
  instanceUiLanguage: z.string().nullable(),
});

interface TenantMembership {
  tenantId: string;
  key: string;
  name: string;
  role: 'admin' | 'user';
}

function membershipSummary(membership: TenantMembership): {
  key: string;
  name: string;
  role: 'admin' | 'user';
} {
  return { key: membership.key, name: membership.name, role: membership.role };
}

/**
 * Active tenant memberships of a user ordered by tenant key. Instance-level
 * identity query, deliberately not tenant-scoped: the membership list is what
 * a tenant choice is made from, so no tenant exists to filter it with — the
 * same boundary as the login email lookup and the session capability read.
 * Everything below stays behind `scoped()`.
 */
export async function listTenantMemberships(
  db: Kysely<Database>,
  userId: string,
): Promise<TenantMembership[]> {
  const rows = await db
    .selectFrom('tenant_members')
    .innerJoin('tenants', 'tenants.id', 'tenant_members.tenant_id')
    .where('tenant_members.user_id', '=', userId)
    .where('tenants.status', '=', 'active')
    .select(['tenant_members.tenant_id', 'tenant_members.role', 'tenants.key', 'tenants.name'])
    .orderBy('tenants.key')
    .execute();
  return rows.map((row) => ({
    tenantId: row.tenant_id,
    key: row.key,
    name: row.name,
    role: row.role,
  }));
}

/**
 * Login and session services. All four are plain HTTP services (`mcp: false`):
 * a model must not be able to sign in, end sessions or move them between
 * tenants. Cookie serialization and the Secure flag are applied by the REST
 * layer through the context's cookie sink.
 */

export const loginService = defineService({
  name: 'auth.login',
  description: 'Signs in with email and password and starts a session cookie.',
  input: z.object({
    email: z.string().trim().min(1).max(255).check(z.email()),
    password: z.string().min(1).max(1024),
  }),
  output: authUserOutputSchema,
  permission: { action: 'public' },
  http: { method: 'POST', path: '/api/auth/login' },
  mcp: false,
  mcpReason: 'session management',
  handler: async (ctx, { email, password }) => {
    const ip = ctx.ip;
    if (ip !== null && loginRateLimiter.isBlocked(ip)) {
      throw new TooManyRequestsError();
    }

    const normalizedEmail = email.trim().toLowerCase();
    // `users` is instance-wide (docs/spec/03) and the login lookup happens
    // before any tenant exists, so no tenant filter can apply here.
    const userRow = await ctx.db
      .selectFrom('users')
      .select(['id', 'email', 'name', 'password_hash', 'is_instance_admin'])
      .where('email', '=', normalizedEmail)
      .executeTakeFirst();

    const passwordValid =
      userRow !== undefined && (await verifyPassword(userRow.password_hash, password));
    if (userRow === undefined || !passwordValid) {
      if (ip !== null) {
        loginRateLimiter.recordFailure(ip);
      }
      // One message for both failures: the response must not reveal whether
      // the email exists (card 10).
      throw new InvalidCredentialsError();
    }
    if (ip !== null) {
      loginRateLimiter.recordSuccess(ip);
    }

    const memberships = await listTenantMemberships(ctx.db, userRow.id);
    if (memberships.length === 0) {
      // sessions.tenant_id is NOT NULL: without a tenant no session row can
      // exist. Report like bad credentials — the client has nothing to act on.
      throw new InvalidCredentialsError();
    }

    // Exactly one tenant -> selected right away (docs/spec/03). More than one
    // -> the session anchors on the first membership and stays unselected
    // until auth.selectTenant; `null` tells the client to show the picker.
    const autoSelected = memberships.length === 1 ? memberships[0]! : null;
    const session = await createSession(ctx.db, {
      userId: userRow.id,
      tenantId: memberships[0]!.tenantId,
      selected: autoSelected !== null,
      nowMs: ctx.now().getTime(),
    });
    ctx.setCookie?.(SESSION_COOKIE_NAME, session.id, sessionCookieAttributes());

    return {
      user: {
        id: userRow.id,
        email: userRow.email,
        name: userRow.name,
        isInstanceAdmin: Boolean(userRow.is_instance_admin),
      },
      tenant: autoSelected === null ? null : membershipSummary(autoSelected),
      tenants: memberships.map(membershipSummary),
    };
  },
});

export const logoutService = defineService({
  name: 'auth.logout',
  description: 'Ends the current session and clears the session cookie.',
  input: z.object({}),
  output: z.object({}),
  permission: { action: 'public' },
  http: { method: 'POST', path: '/api/auth/logout' },
  mcp: false,
  mcpReason: 'session management',
  handler: async (ctx) => {
    // Public by design: calling logout without a live session is not an
    // error, it just ensures there is none.
    if (ctx.sessionId !== null) {
      await deleteSession(ctx.db, ctx.sessionId);
    }
    ctx.setCookie?.(SESSION_COOKIE_NAME, '', sessionCookieAttributes(0));
    return {};
  },
});

export const meService = defineService({
  name: 'auth.me',
  description: 'Returns the signed-in user, the current tenant and the tenant choices.',
  input: z.object({}),
  output: meOutputSchema,
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/auth/me' },
  mcp: false,
  mcpReason: 'session management',
  handler: async (ctx) => {
    const user = ctx.user;
    if (user === null) {
      // The pipeline pre-check already rejects; this keeps the type honest.
      throw new UnauthorizedError();
    }
    const memberships = await listTenantMemberships(ctx.db, user.id);
    const current =
      ctx.tenantId === null ? null : (memberships.find((m) => m.tenantId === ctx.tenantId) ?? null);
    // `users` is instance-wide (docs/spec/03); like listTenantMemberships this
    // is an identity-level read with no tenant to filter by.
    const profile = await ctx.db
      .selectFrom('users')
      .select('locale')
      .where('id', '=', user.id)
      .executeTakeFirst();
    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        isInstanceAdmin: user.isInstanceAdmin,
        locale: profile?.locale ?? null,
      },
      tenant: current === null ? null : membershipSummary(current),
      tenants: memberships.map(membershipSummary),
      instanceUiLanguage: await readInstanceSetting(ctx.db, UI_LANGUAGE_SETTING_KEY),
    };
  },
});

export const selectTenantService = defineService({
  name: 'auth.selectTenant',
  description: 'Switches the session to another tenant the user is a member of.',
  input: z.object({ tenantKey: z.string().min(1).max(50) }),
  output: tenantSummarySchema,
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/auth/tenant' },
  mcp: false,
  mcpReason: 'session management',
  handler: async (ctx, { tenantKey }) => {
    const user = ctx.user;
    if (user === null) {
      throw new UnauthorizedError();
    }
    if (ctx.sessionId === null) {
      // API token calls already carry a fixed tenant and have no session to
      // move (tokens arrive with card 10b).
      throw new ForbiddenError('Tenant selection requires a session cookie.');
    }
    const memberships = await listTenantMemberships(ctx.db, user.id);
    const target = memberships.find((m) => m.key === tenantKey);
    if (target === undefined) {
      // Not a member, or the tenant is disabled — same answer either way.
      throw new ForbiddenError();
    }
    const moved = await moveSessionToTenant(
      ctx.db,
      ctx.sessionId,
      user.id,
      target.tenantId,
      ctx.now().getTime(),
    );
    if (!moved) {
      throw new UnauthorizedError('The session was invalidated.');
    }
    return membershipSummary(target);
  },
});

/** Session services registered with every instance. */
export const authServices = [loginService, logoutService, meService, selectTenantService];
