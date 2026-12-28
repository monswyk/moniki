import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import {
  API_TOKEN_PREFIX,
  TOKEN_LAST_USED_THROTTLE_MS,
  createApiToken,
  deleteApiToken,
  extractBearerToken,
  findApiTokenByHash,
  hashApiToken,
  newApiToken,
  touchApiToken,
} from '../../../src/server/auth/tokens.js';
import type { Database } from '../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { testDb } from '../../db/helpers.js';

async function seedTenant(db: Kysely<Database>, key: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({
      id,
      key,
      name: `Tenant ${key}`,
      status: 'active',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedUser(db: Kysely<Database>, email: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email,
      name: 'Test User',
      password_hash: 'not-a-real-hash',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

describe('api token format and hashing', () => {
  it('mints mk_ + 32 random bytes base64url, unique per call', () => {
    const token = newApiToken();
    expect(token.startsWith(API_TOKEN_PREFIX)).toBe(true);
    expect(token).toMatch(/^mk_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token.slice(API_TOKEN_PREFIX.length), 'base64url')).toHaveLength(32);
    expect(newApiToken()).not.toBe(token);
  });

  it('hashes to the SHA-256 hex digest, deterministically', () => {
    const hash = hashApiToken('mk_sample');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(createHash('sha256').update('mk_sample', 'utf8').digest('hex'));
    expect(hashApiToken('mk_sample')).toBe(hash);
    expect(hashApiToken('mk_sample!')).not.toBe(hash);
  });
});

describe('extractBearerToken', () => {
  it('extracts the credential of bearer headers only', () => {
    expect(extractBearerToken(undefined)).toBeNull();
    expect(extractBearerToken('Bearer')).toBeNull();
    expect(extractBearerToken('Bearer ')).toBeNull();
    expect(extractBearerToken('Basic dXNlcjp3cm9uZw==')).toBeNull();
    expect(extractBearerToken('Bearer mk_abc123')).toBe('mk_abc123');
    expect(extractBearerToken('bearer mk_abc123  ')).toBe('mk_abc123');
  });
});

describe('api token storage', () => {
  it('stores only the hash under the bound tenant and returns the raw token once', async () => {
    const handle = await testDb();
    const db = handle.db;
    const tenantId = await seedTenant(db, 'alpha');
    const userId = await seedUser(db, 'ada@example.com');

    const created = await createApiToken(db, {
      userId,
      tenantId,
      name: 'ci',
      expiresAt: null,
      nowMs: 1000,
    });
    expect(created.token).toMatch(/^mk_[A-Za-z0-9_-]{43}$/);
    expect(created.expiresAt).toBeNull();

    const rows = await db.selectFrom('api_tokens').selectAll().execute();
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.token_hash).toBe(hashApiToken(created.token));
    expect(row.tenant_id).toBe(tenantId);
    expect(row.user_id).toBe(userId);
    expect(row.name).toBe('ci');
    expect(row.expires_at).toBeNull();
    expect(row.last_used_at).toBeNull();
    expect(row.created_at).toBe(1000);
    // The raw token appears nowhere in the stored rows.
    expect(JSON.stringify(rows)).not.toContain(created.token);

    const found = await findApiTokenByHash(db, hashApiToken(created.token));
    expect(found).toEqual({
      id: created.id,
      tenantId,
      userId,
      name: 'ci',
      expiresAt: null,
      lastUsedAt: null,
      // Card F4: tokens minted without an explicit level are `full`.
      access: 'full',
    });
    expect(await findApiTokenByHash(db, hashApiToken('mk_never-minted'))).toBeNull();

    await handle.destroy();
  });

  it('throttles last_used_at to at most one write per minute', async () => {
    const handle = await testDb();
    const db = handle.db;
    const tenantId = await seedTenant(db, 'alpha');
    const userId = await seedUser(db, 'ada@example.com');
    const { token } = await createApiToken(db, { userId, tenantId, name: 'ci', expiresAt: null });

    const record = await findApiTokenByHash(db, hashApiToken(token));
    expect(record).not.toBeNull();
    const first = 500_000;
    await touchApiToken(db, record!, first);

    // Reads in between hand back the stored value; a second touch inside the
    // minute window must not move it.
    const recent = await findApiTokenByHash(db, hashApiToken(token));
    expect(recent!.lastUsedAt).toBe(first);
    await touchApiToken(db, recent!, first + TOKEN_LAST_USED_THROTTLE_MS - 1);
    const stillRecent = await findApiTokenByHash(db, hashApiToken(token));
    expect(stillRecent!.lastUsedAt).toBe(first);

    // Exactly one minute later the touch goes through again.
    await touchApiToken(db, stillRecent!, first + TOKEN_LAST_USED_THROTTLE_MS);
    const aged = await findApiTokenByHash(db, hashApiToken(token));
    expect(aged!.lastUsedAt).toBe(first + TOKEN_LAST_USED_THROTTLE_MS);

    await handle.destroy();
  });

  it('deletes only the owner token of the bound tenant', async () => {
    const handle = await testDb();
    const db = handle.db;
    const alphaId = await seedTenant(db, 'alpha');
    const betaId = await seedTenant(db, 'beta');
    const ada = await seedUser(db, 'ada@example.com');
    const bob = await seedUser(db, 'bob@example.com');
    const adaToken = await createApiToken(db, {
      userId: ada,
      tenantId: alphaId,
      name: 'ada-ci',
      expiresAt: null,
    });

    // Wrong owner, wrong tenant: nothing is deleted and the row survives.
    expect(await deleteApiToken(db, alphaId, adaToken.id, bob)).toBe(false);
    expect(await deleteApiToken(db, betaId, adaToken.id, ada)).toBe(false);
    expect(await countTokens(db)).toBe(1);

    expect(await deleteApiToken(db, alphaId, adaToken.id, ada)).toBe(true);
    expect(await countTokens(db)).toBe(0);
    // Revoking twice stays false — the route maps that to 404.
    expect(await deleteApiToken(db, alphaId, adaToken.id, ada)).toBe(false);

    await handle.destroy();
  });
});

async function countTokens(db: Kysely<Database>): Promise<number> {
  // Instance-wide count on purpose: the delete tests assert across tenants.
  const rows = await db.selectFrom('api_tokens').select('id').execute();
  return rows.length;
}
