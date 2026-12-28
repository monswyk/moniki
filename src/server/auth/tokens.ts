import { createHash, randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import { scoped } from '../db/repositories/scoped.js';
import type { ApiTokenAccess, Database } from '../db/schema.js';
import { newId, nowMs as currentNowMs } from '../db/util.js';

/** Every API token starts with this prefix so leaks are recognisable. */
export const API_TOKEN_PREFIX = 'mk_';

/** `last_used_at` is refreshed at most once per minute per token: a busy
 * integration must not turn every request into a write (card 10b). */
export const TOKEN_LAST_USED_THROTTLE_MS = 60 * 1000;

/** Fresh API token: `mk_` + 32 random bytes as uncompressed base64url. The
 * raw value is returned exactly once at creation — the database only ever
 * sees the hash (docs/spec/03, Authentication). */
export function newApiToken(): string {
  return `${API_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/** Stored form of an API token: SHA-256 hex digest, same scheme as sessions. */
export function hashApiToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Extracts the credential of an `Authorization: Bearer <value>` header
 * (scheme matched case-insensitively); null when the header is absent or
 * names another scheme. The value is deliberately not prefix-checked here:
 * anything handed as a bearer credential goes through the token lookup, and
 * an unknown one answers 401 like every other invalid token. */
export function extractBearerToken(header: string | undefined): string | null {
  if (header === undefined) {
    return null;
  }
  const separator = header.indexOf(' ');
  if (separator <= 0) {
    return null;
  }
  if (header.slice(0, separator).toLowerCase() !== 'bearer') {
    return null;
  }
  const value = header.slice(separator + 1).trim();
  return value === '' ? null : value;
}

/** API token row with normalised numbers (some drivers hand bigint back as
 * strings, see `SessionRecord`). */
export interface ApiTokenRecord {
  id: string;
  tenantId: string;
  userId: string;
  name: string;
  /** Absolute epoch-ms expiry; null means the token never expires. */
  expiresAt: number | null;
  lastUsedAt: number | null;
  /** Access level (card F4): a `read` token can never change data. */
  access: ApiTokenAccess;
}

function toApiTokenRecord(row: {
  id: string;
  tenant_id: string;
  user_id: string;
  name: string;
  expires_at: number | string | null;
  last_used_at: number | string | null;
  access: string;
}): ApiTokenRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    name: row.name,
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
    access: row.access === 'read' ? 'read' : 'full',
  };
}

export interface CreateApiTokenInput {
  userId: string;
  /** Tenant the token is bound to: the caller's current tenant. Requests
   * authenticated with this token always run in exactly this tenant. */
  tenantId: string;
  name: string;
  /** Absolute epoch-ms expiry; null for a token without expiry. */
  expiresAt: number | null;
  /** Access level; omitted means `full` (card F4: API compatibility). */
  access?: ApiTokenAccess;
  nowMs?: number;
}

/** Inserts the token row (tenant-scoped, written through `scoped()`) and
 * returns the raw token — the only place it exists outside the requester. */
export async function createApiToken(
  db: Kysely<Database>,
  input: CreateApiTokenInput,
): Promise<{ id: string; token: string; expiresAt: number | null }> {
  const token = newApiToken();
  const id = newId();
  const created = input.nowMs ?? currentNowMs();
  await scoped(db, input.tenantId)
    .insertInto('api_tokens', {
      id,
      user_id: input.userId,
      name: input.name,
      token_hash: hashApiToken(token),
      expires_at: input.expiresAt,
      access: input.access ?? 'full',
      created_at: created,
      updated_at: created,
    })
    .execute();
  return { id, token, expiresAt: input.expiresAt };
}

/**
 * Reads a token by its hash. Capability lookup like `findSession`: the hash
 * is the secret and discovering the row is what discovers its tenant, so no
 * `scoped()` filter can exist here. Everything downstream is tenant-filtered.
 */
export async function findApiTokenByHash(
  db: Kysely<Database>,
  tokenHash: string,
): Promise<ApiTokenRecord | null> {
  const row = await db
    .selectFrom('api_tokens')
    .select(['id', 'tenant_id', 'user_id', 'name', 'expires_at', 'last_used_at', 'access'])
    .where('token_hash', '=', tokenHash)
    .executeTakeFirst();
  return row ? toApiTokenRecord(row) : null;
}

/** Records token usage, throttled to one write per minute: the stored
 * `last_used_at` may lag reality by up to that window, never more. */
export async function touchApiToken(
  db: Kysely<Database>,
  token: ApiTokenRecord,
  atMs: number,
): Promise<void> {
  if (token.lastUsedAt !== null && atMs - token.lastUsedAt < TOKEN_LAST_USED_THROTTLE_MS) {
    return;
  }
  await scoped(db, token.tenantId)
    .updateTable('api_tokens')
    .set({ last_used_at: atMs, updated_at: atMs })
    .where('id', '=', token.id)
    .execute();
}

/** Deletes one token by id. The owner and tenant checks live in the where
 * clause (scoped + user filter); false means wrong owner, wrong tenant or a
 * token that is already gone. `userId: null` skips the owner filter and
 * deletes within the tenant alone — the tenant-admin revoke path (card E1),
 * where the caller is validated by the caller, not by this query. */
export async function deleteApiToken(
  db: Kysely<Database>,
  tenantId: string,
  tokenId: string,
  userId: string | null,
): Promise<boolean> {
  let query = scoped(db, tenantId).deleteFrom('api_tokens').where('id', '=', tokenId);
  if (userId !== null) {
    query = query.where('user_id', '=', userId);
  }
  const result = await query.executeTakeFirst();
  return Number(result.numDeletedRows) > 0;
}
