/**
 * REST behaviour of read tokens (card F4): creation accepts and reports the
 * access level, the level defaults to `full` (API compatibility), a `read`
 * token answers every changing endpoint with 403 `token_read_only` whatever
 * roles its owner holds, reading endpoints and full tokens behave as before.
 */
import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../src/server/app.js';
import { hashPassword } from '../../../src/server/auth/password.js';
import { loadConfig } from '../../../src/server/config.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import type { Database, TenantRole } from '../../../src/server/db/schema.js';
import type { DatabaseHandle } from '../../../src/server/db/index.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { testDb } from '../../db/helpers.js';
import { testEnv } from '../services/helpers.js';

const PASSWORD = 'hunter2-hunter2';

async function openTest() {
  const handle: DatabaseHandle = await testDb();
  const app = buildApp(loadConfig(testEnv()), { db: handle, migrate: false });
  return { handle, db: handle.db, app };
}

type TestApp = Awaited<ReturnType<typeof openTest>>['app'];

async function seedTenant(db: Kysely<Database>, key: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({ id, key, name: `Tenant ${key}`, created_at: nowMs(), updated_at: nowMs() })
    .execute();
  return id;
}

async function seedUser(
  db: Kysely<Database>,
  email: string,
  instanceAdmin: boolean,
): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name: 'Test User',
      password_hash: await hashPassword(PASSWORD),
      is_instance_admin: instanceAdmin,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedMembership(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
  role: TenantRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

async function signIn(app: TestApp, email: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
  });
  const raw = (response.headers as Record<string, string | string[] | undefined>)['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) {
    throw new Error('expected a set-cookie header');
  }
  return first.split(';')[0]!;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

interface TokenBody {
  id: string;
  name: string;
  token: string;
  expiresAt: string | null;
  access: string;
}

/** World with an instance admin whose tenant role is `admin`. */
async function openWorld() {
  const test = await openTest();
  const tenantId = await seedTenant(test.db, 'alpha');
  const userId = await seedUser(test.db, 'root@example.com', true);
  await seedMembership(test.db, tenantId, userId, 'admin');
  const cookie = await signIn(test.app, 'root@example.com');
  return { ...test, tenantId, userId, cookie };
}

async function createToken(
  app: TestApp,
  cookie: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: TokenBody }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/tokens',
    payload: { name: 'card-f4', ...payload },
    headers: { cookie },
  });
  return { status: response.statusCode, body: response.json() as TokenBody };
}

describe('read-only API tokens over REST (card F4)', () => {
  it('creation accepts access, defaults to full, and list reports it', async () => {
    const world = await openWorld();

    const read = await createToken(world.app, world.cookie, { access: 'read' });
    expect(read.status).toBe(200);
    expect(read.body.access).toBe('read');

    const legacy = await createToken(world.app, world.cookie, {});
    expect(legacy.status).toBe(200);
    expect(legacy.body.access).toBe('full');

    const invalid = await createToken(world.app, world.cookie, { access: 'root' });
    expect(invalid.status).toBe(400);

    const list = await world.app.inject({
      method: 'GET',
      url: '/api/tokens',
      headers: { cookie: world.cookie },
    });
    expect(list.statusCode).toBe(200);
    const tokens = (list.json() as { tokens: { id: string; access: string }[] }).tokens;
    expect(tokens.find((t) => t.id === read.body.id)?.access).toBe('read');
    expect(tokens.find((t) => t.id === legacy.body.id)?.access).toBe('full');

    await world.handle.destroy();
  });

  it('a read token is refused with 403 token_read_only whatever role its owner holds', async () => {
    const world = await openWorld();
    const read = await createToken(world.app, world.cookie, { access: 'read' });
    const headers = bearer(read.body.token);

    // The owner is tenant admin AND instance admin; `manage` would pass the
    // permission layer — the token level still refuses.
    const denied = await world.app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      payload: { name: 'Never' },
      headers,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({
      error: {
        code: 'token_read_only',
        message: 'This API token is read-only; it cannot change data',
      },
    });

    // A read token may never mint tokens either — the guard fires before the
    // session requirement.
    const mint = await world.app.inject({
      method: 'POST',
      url: '/api/tokens',
      payload: { name: 'escalation' },
      headers,
    });
    expect(mint.statusCode).toBe(403);
    expect((mint.json() as { error: { code: string } }).error.code).toBe('token_read_only');

    await world.handle.destroy();
  });

  it('a read token keeps every reading endpoint and a full token behaves as before', async () => {
    const world = await openWorld();
    const read = await createToken(world.app, world.cookie, { access: 'read' });
    const full = await createToken(world.app, world.cookie, {});

    const listWithRead = await world.app.inject({
      method: 'GET',
      url: '/api/tokens',
      headers: bearer(read.body.token),
    });
    expect(listWithRead.statusCode).toBe(200);

    const groupsWithRead = await world.app.inject({
      method: 'GET',
      url: '/api/admin/groups',
      headers: bearer(read.body.token),
    });
    expect(groupsWithRead.statusCode).toBe(200);

    // Full token: the same write the read token was refused for succeeds.
    const created = await world.app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      payload: { name: 'Allowed' },
      headers: bearer(full.body.token),
    });
    expect(created.statusCode).toBe(200);

    // Session behaviour is untouched: the cookie still writes.
    const viaSession = await world.app.inject({
      method: 'POST',
      url: '/api/admin/groups',
      payload: { name: 'Session-Allowed' },
      headers: { cookie: world.cookie },
    });
    expect(viaSession.statusCode).toBe(200);

    await world.handle.destroy();
  });
});
