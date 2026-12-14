import { createHash, randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import { scoped } from '../db/repositories/scoped.js';
import type { CookieAttributes } from '../services/define.js';
import type { Database } from '../db/schema.js';

/** Session cookie name (docs/spec/03, Authentication). */
export const SESSION_COOKIE_NAME = 'moniki_session';

/** Sliding session lifetime: 14 days, renewed on every authenticated request. */
export const SESSION_TTL_SECONDS = 14 * 24 * 60 * 60;
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;

/** Hourly expired-session housekeeping (card 10). */
export const SESSION_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/** Fresh session secret: 32 random bytes as uncompressed base64url. It only
 * ever travels in the cookie — the database knows just the hash. */
export function newSessionId(): string {
  return randomBytes(32).toString('base64url');
}

/** Stored form of a session id: SHA-256 hex digest. A stolen sessions table
 * therefore never yields a usable cookie value. */
export function hashSessionId(id: string): string {
  return createHash('sha256').update(id, 'utf8').digest('hex');
}

/** Flags of the session cookie (docs/spec/03). `secure` is decided by the HTTP
 * layer from BASE_URL. Pass 0 as Max-Age to clear the cookie. */
export function sessionCookieAttributes(
  maxAgeSeconds: number = SESSION_TTL_SECONDS,
): CookieAttributes {
  return { path: '/', httpOnly: true, sameSite: 'lax', maxAgeSeconds };
}

const SAME_SITE_NAMES = { lax: 'Lax', strict: 'Strict', none: 'None' } as const;

/** Serialises one Set-Cookie header value. */
export function serializeSetCookie(
  name: string,
  value: string,
  attributes: CookieAttributes,
): string {
  const parts = [`${name}=${value}`];
  if (attributes.path !== undefined) parts.push(`Path=${attributes.path}`);
  if (attributes.maxAgeSeconds !== undefined) parts.push(`Max-Age=${attributes.maxAgeSeconds}`);
  if (attributes.httpOnly === true) parts.push('HttpOnly');
  if (attributes.sameSite !== undefined)
    parts.push(`SameSite=${SAME_SITE_NAMES[attributes.sameSite]}`);
  if (attributes.secure === true) parts.push('Secure');
  return parts.join('; ');
}

/** Parses a Cookie request header; the first occurrence of a name wins. */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (header === undefined) {
    return cookies;
  }
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    if (name !== '' && cookies[name] === undefined) {
      cookies[name] = part.slice(separator + 1).trim();
    }
  }
  return cookies;
}

/** Session columns the auth layer reads; `expiresAt` is normalised because
 * some drivers hand bigint columns back as strings. */
export interface SessionRecord {
  id: string;
  tenantId: string;
  userId: string;
  expiresAt: number;
  /** JSON payload (docs/spec/02); see `sessionIsSelected` and `createSession`. */
  data: string;
}

function toSessionRecord(row: {
  id: string;
  tenant_id: string;
  user_id: string;
  expires_at: number | string;
  data: string;
}): SessionRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    expiresAt: Number(row.expires_at),
    data: row.data,
  };
}

export interface CreateSessionInput {
  userId: string;
  /** Tenant the session row carries: the selected one, or the first membership
   * while the user still has to choose (card 10). */
  tenantId: string;
  /** Whether `tenantId` is the user's current selection or only an anchor. */
  selected: boolean;
  nowMs?: number;
}

/** Inserts the session row (tenant-scoped, written through `scoped()`) and
 * returns the raw cookie value together with the expiry timestamp. */
export async function createSession(
  db: Kysely<Database>,
  input: CreateSessionInput,
): Promise<{ id: string; expiresAt: number }> {
  const id = newSessionId();
  const created = input.nowMs ?? Date.now();
  const expiresAt = created + SESSION_TTL_MS;
  await scoped(db, input.tenantId)
    .insertInto('sessions', {
      id: hashSessionId(id),
      user_id: input.userId,
      expires_at: expiresAt,
      data: JSON.stringify({ selected: input.selected }),
      created_at: created,
      updated_at: created,
    })
    .execute();
  return { id, expiresAt };
}

/**
 * Reads a session by its hashed id. This is a capability lookup: the hash is
 * the secret and discovering the row is what discovers its tenant, so a
 * `scoped()` filter cannot exist here (same identity boundary as the login
 * lookup by email). Everything below is tenant-filtered through `scoped()`.
 */
export async function findSession(
  db: Kysely<Database>,
  idHash: string,
): Promise<SessionRecord | null> {
  const row = await db
    .selectFrom('sessions')
    .select(['id', 'tenant_id', 'user_id', 'expires_at', 'data'])
    .where('id', '=', idHash)
    .executeTakeFirst();
  return row ? toSessionRecord(row) : null;
}

/** Sliding expiry: pushes the session a full lifetime into the future. */
export async function renewSession(
  db: Kysely<Database>,
  session: SessionRecord,
  nowMs: number,
): Promise<void> {
  await scoped(db, session.tenantId)
    .updateTable('sessions')
    .set({ expires_at: nowMs + SESSION_TTL_MS, updated_at: nowMs })
    .where('id', '=', session.id)
    .execute();
}

/** Invalidates a session by hashed id; a missing row is not an error (logout
 * via the route layer must stay idempotent). Capability delete, see `findSession`. */
export async function deleteSession(db: Kysely<Database>, idHash: string): Promise<void> {
  await db.deleteFrom('sessions').where('id', '=', idHash).execute();
}

/**
 * Moves a session to another tenant and marks that tenant as selected
 * (`auth.selectTenant`). The owner check lives in the where clause; false
 * means the session is gone or belongs to someone else. Raw access because
 * the row deliberately leaves the tenant it was written under.
 */
export async function moveSessionToTenant(
  db: Kysely<Database>,
  idHash: string,
  userId: string,
  tenantId: string,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .updateTable('sessions')
    .set({ tenant_id: tenantId, data: JSON.stringify({ selected: true }), updated_at: nowMs })
    .where('id', '=', idHash)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) > 0;
}

/** The current tenant selection lives in the session's JSON payload
 * (docs/spec/02); an unreadable payload counts as not selected. */
export function sessionIsSelected(data: string): boolean {
  try {
    const parsed: unknown = JSON.parse(data);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as { selected?: unknown }).selected === true
    );
  } catch {
    return false;
  }
}

/** Deletes every expired session; returns how many rows went away.
 * Instance-wide maintenance job — by design without a tenant filter. */
export async function deleteExpiredSessions(db: Kysely<Database>, nowMs: number): Promise<number> {
  const result = await db
    .deleteFrom('sessions')
    .where('expires_at', '<=', nowMs)
    .executeTakeFirst();
  return Number(result.numDeletedRows);
}

/**
 * Invalidates all sessions of one user except `exceptSessionId` (the caller's
 * own session on `account.changePassword`, card 11b); returns how many rows
 * went away. Raw access by design: when a password changes, the user's
 * sessions in *other* tenants must go too, so the boundary is the user
 * identity, not a tenant — the same identity/capability boundary as
 * `findSession` and `deleteSession`. `exceptSessionId` null (a call without a
 * live session) invalidates every session of the user.
 */
export async function invalidateUserSessions(
  db: Kysely<Database>,
  userId: string,
  exceptSessionId: string | null = null,
): Promise<number> {
  let query = db.deleteFrom('sessions').where('user_id', '=', userId);
  if (exceptSessionId !== null) {
    query = query.where('id', '<>', exceptSessionId);
  }
  const result = await query.executeTakeFirst();
  return Number(result.numDeletedRows);
}

/** Minimal logger surface; pino and the Fastify logger satisfy it. */
export interface CleanupLogger {
  info(message: string): void;
  error(error: unknown, message: string): void;
}

export interface SessionCleanupOptions {
  /** Override the hourly interval (tests). */
  intervalMs?: number;
}

/**
 * Starts the periodic cleanup of expired sessions and returns its stop
 * function. The timer is unref'd — it never keeps the process alive — and the
 * app closes it on shutdown (src/server/app.ts).
 *
 * Two guarantees for shutdown correctness (card 08d review): at most one
 * cleanup DELETE runs at a time (a slow query on a network database never
 * overlaps with the next tick), and `stop()` resolves only after a DELETE that
 * was already in flight has settled — nothing touches the database after the
 * returned promise resolves, which matters because `onClose` then closes the
 * pool.
 */
export function startSessionCleanup(
  db: Kysely<Database>,
  log: CleanupLogger,
  options: SessionCleanupOptions = {},
): () => Promise<void> {
  const intervalMs = options.intervalMs ?? SESSION_CLEANUP_INTERVAL_MS;
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (stopped || inFlight !== null) return;
    inFlight = deleteExpiredSessions(db, Date.now())
      .then((deleted) => {
        if (deleted > 0) {
          log.info(`Removed ${deleted} expired session(s).`);
        }
      })
      .catch((err: unknown) => {
        log.error(err, 'session cleanup failed');
      })
      .finally(() => {
        inFlight = null;
      });
  }, intervalMs);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await inFlight;
  };
}
