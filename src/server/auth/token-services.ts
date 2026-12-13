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
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().nullable(),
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
  }),
  output: z.object({
    id: z.string(),
    name: z.string(),
    token: z.string(),
    expiresAt: z.iso.datetime().nullable(),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'POST', path: '/api/tokens' },
  mcp: false,
  mcpReason: 'tokens must not create tokens',
  handler: async (ctx, { name, expiresInDays }) => {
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
      nowMs: created,
    });
    return {
      id: result.id,
      name,
      token: result.token,
      expiresAt: isoOrNull(result.expiresAt),
    };
  },
});

export const tokenListService = defineService({
  name: 'tokens.list',
  description: 'Lists the caller own API tokens in the current tenant without secrets.',
  input: z.object({}),
  output: z.object({ tokens: z.array(tokenSummarySchema) }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/tokens' },
  mcp: { tool: 'list_api_tokens' },
  handler: async (ctx) => {
    const { userId, tenantId } = requireTenantUser(ctx);
    // Never select token_hash: the safe columns are the whole payload.
    const rows = await scoped(ctx.db, tenantId)
      .selectFrom('api_tokens')
      .select(['id', 'name', 'created_at', 'last_used_at', 'expires_at'])
      .where('user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    return {
      tokens: rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: isoOrNull(Number(row.created_at))!,
        lastUsedAt: isoOrNull(row.last_used_at === null ? null : Number(row.last_used_at)),
        expiresAt: isoOrNull(row.expires_at === null ? null : Number(row.expires_at)),
      })),
    };
  },
});

export const tokenRevokeService = defineService({
  name: 'tokens.revoke',
  description: 'Revokes one of the caller own API tokens in the current tenant.',
  input: z.object({ id: z.string().min(1).max(64) }),
  output: z.object({}),
  permission: { action: 'authenticated' },
  http: { method: 'DELETE', path: '/api/tokens/:id' },
  mcp: { tool: 'revoke_api_token' },
  handler: async (ctx, { id }) => {
    const { userId, tenantId } = requireTenantUser(ctx);
    const deleted = await deleteApiToken(ctx.db, tenantId, id, userId);
    if (!deleted) {
      // Someone else's token, another tenant's, or already gone — all 404,
      // so revoking never probes which token ids exist.
      throw new NotFoundError();
    }
    return {};
  },
});

/** Token services registered with every instance. */
export const tokenServices = [tokenCreateService, tokenListService, tokenRevokeService];
