import { describe, expect, it } from 'vitest';
import { newId, nowMs } from '../../../src/server/db/util.js';
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  SESSION_TTL_SECONDS,
  createSession,
  deleteExpiredSessions,
  deleteSession,
  findSession,
  hashSessionId,
  moveSessionToTenant,
  newSessionId,
  parseCookieHeader,
  renewSession,
  serializeSetCookie,
  sessionCookieAttributes,
  sessionIsSelected,
  startSessionCleanup,
} from '../../../src/server/auth/sessions.js';
import { countRows, testDb } from '../../db/helpers.js';

async function seededDb() {
  const handle = await testDb();
  const db = handle.db;
  const tenantA = newId();
  const tenantB = newId();
  const userId = newId();
  for (const [id, key] of [
    [tenantA, 'alpha'],
    [tenantB, 'beta'],
  ] as const) {
    await db
      .insertInto('tenants')
      .values({ id, key, name: `Tenant ${key}`, created_at: nowMs(), updated_at: nowMs() })
      .execute();
  }
  await db
    .insertInto('users')
    .values({
      id: userId,
      email: 'user@example.com',
      name: 'User',
      password_hash: 'test-hash',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return { handle, db, tenantA, tenantB, userId };
}

describe('session ids', () => {
  it('cookie value is 32 random bytes as base64url, stored form is a sha256 hex digest', () => {
    const id = newSessionId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newSessionId()).not.toBe(id);
    expect(hashSessionId(id)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSessionId(id)).toBe(hashSessionId(id));
  });
});

describe('session cookie helpers', () => {
  it('serializes the spec flags (path, Max-Age, HttpOnly, SameSite, Secure)', () => {
    const header = serializeSetCookie(SESSION_COOKIE_NAME, 'abc', {
      ...sessionCookieAttributes(),
      secure: true,
    });
    expect(header).toBe(
      `moniki_session=abc; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; SameSite=Lax; Secure`,
    );
    expect(sessionCookieAttributes().sameSite).toBe('lax');
    expect(sessionCookieAttributes().httpOnly).toBe(true);
    expect(sessionCookieAttributes().path).toBe('/');
  });

  it('clears the cookie with Max-Age 0', () => {
    expect(serializeSetCookie('moniki_session', '', sessionCookieAttributes(0))).toBe(
      'moniki_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax',
    );
  });

  it('parses cookie headers; the first occurrence wins', () => {
    expect(parseCookieHeader(undefined)).toEqual({});
    expect(parseCookieHeader('a=1; moniki_session=xyz; b=2').moniki_session).toBe('xyz');
    expect(parseCookieHeader('x=1; x=2').x).toBe('1');
    expect(parseCookieHeader('=broken; other ok; z=9')).toEqual({ z: '9' });
  });

  it('a broken payload counts as not selected', () => {
    expect(sessionIsSelected('{not json')).toBe(false);
    expect(sessionIsSelected('{"selected":false}')).toBe(false);
    expect(sessionIsSelected('{"selected":true}')).toBe(true);
  });
});

describe('session storage', () => {
  it('creates a row findable by the hashed id only', async () => {
    const { handle, db, tenantA, userId } = await seededDb();
    const { id, expiresAt } = await createSession(db, {
      userId,
      tenantId: tenantA,
      selected: true,
    });
    const stored = await findSession(db, hashSessionId(id));
    expect(stored?.userId).toBe(userId);
    expect(stored?.tenantId).toBe(tenantA);
    expect(stored?.expiresAt).toBe(expiresAt);
    expect(sessionIsSelected(stored!.data)).toBe(true);
    // The raw id alone finds nothing.
    expect(await findSession(db, id)).toBeNull();
    await handle.destroy();
  });

  it('renews the sliding expiry', async () => {
    const { handle, db, tenantA, userId } = await seededDb();
    const created = nowMs() - SESSION_TTL_MS + 60_000;
    const { id } = await createSession(db, {
      userId,
      tenantId: tenantA,
      selected: false,
      nowMs: created,
    });
    const before = await findSession(db, hashSessionId(id));
    expect(before?.expiresAt).toBe(created + SESSION_TTL_MS);
    const renewedAt = nowMs();
    await renewSession(db, before!, renewedAt);
    const after = await findSession(db, hashSessionId(id));
    expect(after?.expiresAt).toBe(renewedAt + SESSION_TTL_MS);
    await handle.destroy();
  });

  it('deleteSession removes the row and tolerates a missing one', async () => {
    const { handle, db, tenantA, userId } = await seededDb();
    const { id } = await createSession(db, { userId, tenantId: tenantA, selected: true });
    await deleteSession(db, hashSessionId(id));
    expect(await findSession(db, hashSessionId(id))).toBeNull();
    await deleteSession(db, hashSessionId(id));
    expect(await countRows(db, 'sessions')).toBe(0);
    await handle.destroy();
  });

  it('moveSessionToTenant moves the row, marks it selected and checks the owner', async () => {
    const { handle, db, tenantA, tenantB, userId } = await seededDb();
    const { id } = await createSession(db, { userId, tenantId: tenantA, selected: false });
    const idHash = hashSessionId(id);
    expect(await moveSessionToTenant(db, idHash, 'someone-else', tenantB, nowMs())).toBe(false);
    expect((await findSession(db, idHash))?.tenantId).toBe(tenantA);
    expect(await moveSessionToTenant(db, idHash, userId, tenantB, nowMs())).toBe(true);
    const moved = await findSession(db, idHash);
    expect(moved?.tenantId).toBe(tenantB);
    expect(sessionIsSelected(moved!.data)).toBe(true);
    await handle.destroy();
  });

  it('deleteExpiredSessions removes only expired rows', async () => {
    const { handle, db, tenantA, userId } = await seededDb();
    const live = await createSession(db, { userId, tenantId: tenantA, selected: true });
    const dead = await createSession(db, {
      userId,
      tenantId: tenantA,
      selected: true,
      nowMs: nowMs() - SESSION_TTL_MS - 1000,
    });
    const deleted = await deleteExpiredSessions(db, Date.now());
    expect(deleted).toBe(1);
    expect(await findSession(db, hashSessionId(dead.id))).toBeNull();
    expect(await findSession(db, hashSessionId(live.id))).not.toBeNull();
    await handle.destroy();
  });

  it('the cleanup timer deletes expired rows and stops on demand', async () => {
    const { handle, db, tenantA, userId } = await seededDb();
    const stop = startSessionCleanup(db, { info: () => {}, error: () => {} }, { intervalMs: 10 });
    const doomed = await createSession(db, {
      userId,
      tenantId: tenantA,
      selected: true,
      nowMs: nowMs() - SESSION_TTL_MS - 1000,
    });
    const survivor = await createSession(db, { userId, tenantId: tenantA, selected: true });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await findSession(db, hashSessionId(doomed.id))).toBeNull();
    expect(await findSession(db, hashSessionId(survivor.id))).not.toBeNull();
    await stop();
    const afterStop = await createSession(db, {
      userId,
      tenantId: tenantA,
      selected: true,
      nowMs: nowMs() - SESSION_TTL_MS - 1000,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(await findSession(db, hashSessionId(afterStop.id))).not.toBeNull();
    await handle.destroy();
  });
});
