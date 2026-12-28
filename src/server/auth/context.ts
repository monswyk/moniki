import type { FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { scoped } from '../db/repositories/scoped.js';
import type { Database, TenantRole } from '../db/schema.js';
import type { BuildContext } from '../http/routes.js';
import type { ServiceContext } from '../services/define.js';
import { InvalidTokenError } from '../services/errors.js';
import {
  SESSION_COOKIE_NAME,
  deleteSession,
  findSession,
  hashSessionId,
  parseCookieHeader,
  renewSession,
  sessionIsSelected,
} from './sessions.js';
import { extractBearerToken, findApiTokenByHash, hashApiToken, touchApiToken } from './tokens.js';

/**
 * Builds the ServiceContext of an HTTP request from an API bearer token in
 * the `Authorization` header (card 10b) or the session cookie (card 10):
 * user, tenant and tenant role come from the `api_tokens`, `sessions` and
 * `tenant_members` rows, never from anything the client sends directly.
 * When both credentials are present the bearer token wins.
 *
 * Tenant states: a session row always carries a tenant (sessions.tenant_id is
 * NOT NULL), but it becomes the request's tenant only once the user has
 * selected it (`data.selected`, done automatically when they have exactly one
 * tenant). While unselected — and for a disabled tenant or a meanwhile lost
 * membership — the request runs without a tenant, so every tenant service
 * answers 401 until `auth.selectTenant` runs. An API token instead carries a
 * fixed tenant that no request can change; an unusable token (unknown,
 * revoked, expired, disabled tenant, lost membership) throws 401 outright.
 *
 * Every authenticated request renews the sliding expiry; an expired session is
 * deleted on sight.
 */
export function createAuthContextBuilder(db: Kysely<Database>): BuildContext {
  return async (request): Promise<Omit<ServiceContext, 'runtime'>> => {
    const anonymous: Omit<ServiceContext, 'runtime'> = {
      tenantId: null,
      user: null,
      db,
      logger: request.log,
      t: request.t,
      now: () => new Date(),
      source: 'ui',
      ip: request.ip,
      sessionId: null,
      tokenName: null,
      tokenAccess: null,
      setCookie: null,
    };

    // Bearer wins over the cookie (card 10b): a client that presents both is
    // authenticated by the token alone; there is no fallback to the cookie
    // when the token turns out invalid.
    const bearer = extractBearerToken(request.headers.authorization);
    if (bearer !== null) {
      return await tokenContext(db, request, bearer);
    }

    const cookies = parseCookieHeader(request.headers.cookie);
    const cookieValue = cookies[SESSION_COOKIE_NAME];
    if (cookieValue === undefined) {
      return anonymous;
    }

    const nowMs = Date.now();
    const session = await findSession(db, hashSessionId(cookieValue));
    if (session === null) {
      return anonymous;
    }
    if (session.expiresAt <= nowMs) {
      await deleteSession(db, session.id);
      return anonymous;
    }
    await renewSession(db, session, nowMs);

    // `users` is instance-wide (docs/spec/03); the FK cascade usually removes
    // session rows together with their user, this probe covers the race.
    const userRow = await db
      .selectFrom('users')
      .select(['id', 'email', 'name', 'is_instance_admin'])
      .where('id', '=', session.userId)
      .executeTakeFirst();
    if (userRow === undefined) {
      return anonymous;
    }

    let tenantId: string | null = null;
    let tenantRole: TenantRole | null = null;
    if (sessionIsSelected(session.data)) {
      // Disabled tenant -> no tenant; membership must still exist.
      const tenant = await db
        .selectFrom('tenants')
        .select('status')
        .where('id', '=', session.tenantId)
        .executeTakeFirst();
      if (tenant?.status === 'active') {
        const membership = await scoped(db, session.tenantId)
          .selectFrom('tenant_members')
          .select('role')
          .where('user_id', '=', userRow.id)
          .executeTakeFirst();
        if (membership !== undefined) {
          tenantId = session.tenantId;
          tenantRole = membership.role;
        }
      }
    }

    return {
      ...anonymous,
      tenantId,
      sessionId: session.id,
      user: {
        id: userRow.id,
        email: userRow.email,
        name: userRow.name,
        // Drivers hand booleans back as 0/1 — normalise for the checker.
        isInstanceAdmin: Boolean(userRow.is_instance_admin),
        tenantRole,
      },
    };
  };
}

/**
 * Context for a bearer API token: the token row decides user and tenant, and
 * that tenant is fixed for the request — token calls cannot select or switch
 * tenants. Unknown, revoked, expired and disabled-tenant tokens all answer
 * the same `InvalidTokenError` 401; the response never reveals which of the
 * four it was. A membership that vanished since creation is refused the same
 * way. Usage is recorded through `touchApiToken` (throttled).
 */
async function tokenContext(
  db: Kysely<Database>,
  request: FastifyRequest,
  rawToken: string,
): Promise<Omit<ServiceContext, 'runtime'>> {
  const nowMsValue = Date.now();
  const token = await findApiTokenByHash(db, hashApiToken(rawToken));
  if (token === null || (token.expiresAt !== null && token.expiresAt <= nowMsValue)) {
    throw new InvalidTokenError();
  }

  // `users` is instance-wide (docs/spec/03); the FK cascade usually removes
  // token rows together with their user, this probe covers the race.
  const userRow = await db
    .selectFrom('users')
    .select(['id', 'email', 'name', 'is_instance_admin'])
    .where('id', '=', token.userId)
    .executeTakeFirst();
  if (userRow === undefined) {
    throw new InvalidTokenError();
  }

  // Disabled tenant -> the same 401: the token cannot run outside the tenant
  // it was minted for.
  const tenant = await db
    .selectFrom('tenants')
    .select('status')
    .where('id', '=', token.tenantId)
    .executeTakeFirst();
  if (tenant?.status !== 'active') {
    throw new InvalidTokenError();
  }

  const membership = await scoped(db, token.tenantId)
    .selectFrom('tenant_members')
    .select('role')
    .where('user_id', '=', userRow.id)
    .executeTakeFirst();
  if (membership === undefined) {
    throw new InvalidTokenError();
  }

  await touchApiToken(db, token, nowMsValue);

  return {
    tenantId: token.tenantId,
    user: {
      id: userRow.id,
      email: userRow.email,
      name: userRow.name,
      // Drivers hand booleans back as 0/1 — normalise for the checker.
      isInstanceAdmin: Boolean(userRow.is_instance_admin),
      tenantRole: membership.role,
    },
    db,
    logger: request.log,
    t: request.t,
    now: () => new Date(),
    source: 'ui',
    ip: request.ip,
    sessionId: null,
    tokenName: token.name,
    tokenAccess: token.access,
    setCookie: null,
  };
}
