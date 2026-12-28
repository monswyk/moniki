import { z } from 'zod';
import { scoped } from '../db/repositories/scoped.js';
import { defineService } from '../services/define.js';
import {
  ForbiddenError,
  NotFoundError,
  SessionRequiredError,
  UnauthorizedError,
} from '../services/errors.js';
import { createApiToken, deleteApiToken } from './tokens.js';

/** API tokens (docs/spec/03, card 10b): created through the session UI,
 * then sent as an `Authorization: Bearer` credential against REST and MCP.
 * A token is
 * bound to its creator and to the tenant that was current at creation. */

const MAX_NAME_LENGTH = 80;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Timestamps leave the API as ISO-8601 strings; the columns store epoch ms. */
function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(Number(ms)).toISOString();
}

/** Requires an identified caller with a current tenant; the tenant checks
 * keep handlers total for unselected session contexts. */
function requireTenantUser(ctx: { user: { id: string } | null; tenantId: string | null }): {
  userId: string;
  tenantId: string;
} {
  if (ctx.user === null) {
    // The pipeline pre-check already rejects; this keeps the type honest.
    throw new UnauthorizedError();
  }
  if (ctx.tenantId === null) {
    // Token data is tenant-scoped: without a selected tenant there is no
    // meaningful "own tokens of the current tenant" to act on.
    throw new ForbiddenError('A selected tenant is required for token management.');
  }
  return { userId: ctx.user.id, tenantId: ctx.tenantId };
}

const tokenSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Creator of the token; in the own-token list this is the caller. */
  ownerId: z.string(),
  ownerName: z.string(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  /** Access level (card F4): `read` tokens can never change data. */
  access: z.enum(['read', 'full']),
});

/** The raw token appears only in this one response; list and every other
 * surface expose at most the safe summary fields. */
export const tokenCreateService = defineService({
  name: 'tokens.create',
  description: 'Creates an API token for the current tenant; the token is shown only once.',
  input: z.object({
    name: z.string().trim().min(1).max(MAX_NAME_LENGTH),
    /** Whole days of validity (1–3650); omitted means the token never expires. */
    expiresInDays: z.number().int().min(1).max(3650).optional(),
    /** Access level (card F4); omitted means `full` so existing callers keep
     * their unrestricted tokens. A `read` token can never change data. */
    access: z.enum(['read', 'full']).optional(),
  }),
  output: z.object({
    id: z.string(),
    name: z.string(),
    token: z.string(),
    expiresAt: z.iso.datetime().nullable(),
    access: z.enum(['read', 'full']),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/tokens' },
  mcp: false,
  mcpReason: 'tokens must not create tokens',
  handler: async (ctx, { name, expiresInDays, access }) => {
    const { userId, tenantId } = requireTenantUser(ctx);
    if (ctx.tokenName !== null) {
      // Escalation guard: a bearer token must never mint further tokens.
      throw new SessionRequiredError();
    }
    const created = ctx.now().getTime();
    const expiresAt = expiresInDays === undefined ? null : created + expiresInDays * MS_PER_DAY;
    const result = await createApiToken(ctx.db, {
      userId,
      tenantId,
      name,
      expiresAt,
      access: access ?? 'full',
      nowMs: created,
    });
    return {
      id: result.id,
      name,
      token: result.token,
      expiresAt: isoOrNull(result.expiresAt),
      access: access ?? 'full',
    };
  },
});

export const tokenListService = defineService({
  name: 'tokens.list',
  description:
    'Lists API tokens in the current tenant without secrets; tenant admins see every token of the tenant, everyone else only their own.',
  input: z.object({}),
  output: z.object({ tokens: z.array(tokenSummarySchema) }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/tokens' },
  mcp: { tool: 'list_api_tokens' },
  handler: async (ctx) => {
    const { userId, tenantId } = requireTenantUser(ctx);
    // Card E1: the settings page shows the tenant's token table to tenant
    // admins, so they list all rows of the tenant; everyone else stays on
    // their own tokens.
    const isTenantAdmin = ctx.user !== null && ctx.user.tenantRole === 'admin';
    // Never select token_hash: the safe columns are the whole payload. The
    // users join adds the owner identity for the admin view (and simply
    // names the caller in the own list).
    const query = scoped(ctx.db, tenantId)
      .selectFrom('api_tokens')
      .innerJoin('users', 'users.id', 'api_tokens.user_id')
      .select([
        'api_tokens.id',
        'api_tokens.name',
        'api_tokens.created_at',
        'api_tokens.last_used_at',
        'api_tokens.expires_at',
        'api_tokens.access',
        'api_tokens.user_id as owner_id',
        'users.name as owner_name',
      ])
      .orderBy('api_tokens.created_at', 'desc')
      .orderBy('api_tokens.id', 'desc');
    const rows = await (
      isTenantAdmin ? query : query.where('api_tokens.user_id', '=', userId)
    ).execute();
    return {
      tokens: rows.map((row) => ({
        id: row.id,
        name: row.name,
        ownerId: row.owner_id,
        ownerName: row.owner_name,
        createdAt: isoOrNull(Number(row.created_at))!,
        lastUsedAt: isoOrNull(row.last_used_at === null ? null : Number(row.last_used_at)),
        expiresAt: isoOrNull(row.expires_at === null ? null : Number(row.expires_at)),
        access: row.access === 'read' ? ('read' as const) : ('full' as const),
      })),
    };
  },
});

export const tokenRevokeService = defineService({
  name: 'tokens.revoke',
  description:
    'Revokes an API token in the current tenant; tenant admins may also revoke tokens of other users.',
  input: z.object({ id: z.string().min(1).max(64) }),
  output: z.object({}),
  permission: { action: 'authenticated' },
  http: { method: 'DELETE', path: '/api/tokens/:id' },
  mcp: { tool: 'revoke_api_token' },
  handler: async (ctx, { id }) => {
    const { userId, tenantId } = requireTenantUser(ctx);
    // Card E1: a tenant admin administers the whole tenant token table.
    // Instance admins without the tenant role get no extra right here —
    // tenant admin is what counts, matching the permission engine's model.
    const isTenantAdmin = ctx.user !== null && ctx.user.tenantRole === 'admin';
    const deleted = await deleteApiToken(ctx.db, tenantId, id, isTenantAdmin ? null : userId);
    if (!deleted) {
      // Someone else's token in another tenant (or for a plain user also in
      // this one), or already gone — all 404, so revoking never probes which
      // token ids exist.
      throw new NotFoundError();
    }
    return {};
  },
});

/** Token services registered with every instance. */
export const tokenServices = [tokenCreateService, tokenListService, tokenRevokeService];
