/** i18n-ignore */
/**
 * BR3 access-probe tests (card point 1, docs/spec/11-backup-restore.md
 * sections 6 and 11): `backup.access` must answer exactly the gate's
 * question — who may pick which scope. The node enumeration has to agree
 * with the engine semantics (inheritance down the path, more specific
 * grant levels winning, soft-deleted rows absent) because the settings menu
 * and the picker are built from this single answer.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import { newId } from '../../../../src/server/db/util.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { ObjectRole } from '../../../../src/server/db/schema.js';
import { buildApp } from '../../../../src/server/app.js';
import { loadConfig } from '../../../../src/server/config.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { backupAccessService } from '../../../../src/server/services/backup/access.js';
import { testDb } from '../../../db/helpers.js';
import { makeContext, testEnv, testUser } from '../helpers.js';
import { createBackupWorld, type BackupWorld } from './fixtures.js';

const PASSWORD = 'correct-' + 'access-41';

let handle: DatabaseHandle;
let app: Awaited<ReturnType<typeof buildApp>>;
let world: BackupWorld;
let adminCookie: string;

async function signIn(): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'admin@acme.example', password: PASSWORD },
  });
  const raw = (response.headers as Record<string, string | string[] | undefined>)['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) {
    throw new Error(`login failed: ${response.statusCode}`);
  }
  // inject() takes the bare value: strip both the attributes and the name.
  return first.split(';')[0]!.split('=')[1]!;
}

async function grant(
  tenantId: string,
  principalType: 'user' | 'group',
  principalId: string,
  objectType: 'organization' | 'project' | 'book',
  objectId: string,
  role: ObjectRole,
): Promise<void> {
  await scoped(handle.db, tenantId)
    .insertInto('permissions', {
      id: newId(),
      object_type: objectType,
      object_id: objectId,
      principal_type: principalType,
      principal_id: principalId,
      role,
      created_at: Date.now(),
      updated_at: Date.now(),
      created_by: world.u1,
    })
    .execute();
}

function ctxFor(
  userId: string,
  email: string,
  tenantRole: 'admin' | 'user' | null,
  tenantId: string,
  instanceAdmin = false,
) {
  return makeContext({
    db: handle.db,
    user: {
      ...testUser,
      id: userId,
      email,
      isInstanceAdmin: instanceAdmin,
      tenantRole: tenantRole ?? null,
    },
    tenantId,
  });
}

function accessFor(
  userId: string,
  email: string,
  tenantRole: 'admin' | 'user' | null,
  tenantId: string,
  instanceAdmin = false,
) {
  return backupAccessService.handler(
    ctxFor(userId, email, tenantRole, tenantId, instanceAdmin),
    {},
  );
}

beforeAll(async () => {
  handle = await testDb();
  world = await createBackupWorld(handle.db);
  const hash = await hashPassword(PASSWORD);
  await handle.db
    .updateTable('users')
    .set({ password_hash: hash })
    .where('id', '=', world.u1)
    .execute();
  app = buildApp(loadConfig({ ...testEnv(), DATA_DIR: world.dataDir }), {
    db: handle,
    migrate: false,
  });
  adminCookie = await signIn();
  // u2 is an editor in the fixture world; card BR3's interesting case is a
  // member who administers exactly one organization branch.
  await grant(world.t1, 'user', world.u2, 'organization', world.org2, 'admin');
});

afterAll(async () => {
  await app?.close();
  await handle?.destroy();
});

describe('backup.access probe', () => {
  it('shows nothing for a member without any admin grant', async () => {
    // u4 only ever has a reader grant and no membership.
    const result = await accessFor(world.u4, 'grantee@outside.example', null, world.t1);
    expect(result).toEqual({
      instance: false,
      tenant: false,
      all: false,
      nodes: [],
      tenant_id: world.t1,
      tenant_name: 'Acme',
    });
  });

  it('does not leak a member-editor any node (u2 before the org grant would be empty)', async () => {
    // u2's world grants are reader (b1) + group editor (proj1) only, so the
    // single organization admin grant of beforeAll is the whole answer.
    const result = await accessFor(world.u2, 'editor@acme.example', 'user', world.t1);
    expect(result.instance).toBe(false);
    expect(result.tenant).toBe(false);
    expect(result.all).toBe(false);
    expect(result.nodes).toEqual([
      { type: 'organization', id: world.org2, name: 'Other Org' },
      { type: 'project', id: world.proj2, name: 'Misc Project' },
      { type: 'book', id: world.b3, name: 'Other Book' },
    ]);
  });

  it('never lists soft-deleted nodes even under an inherited admin grant', async () => {
    // 'Trashed Book' (b4) hangs under the administered proj2 and is deleted.
    const result = await accessFor(world.u2, 'editor@acme.example', 'user', world.t1);
    expect(result.nodes.map((node) => node.id)).not.toContain(world.b4);
  });

  it('an explicit `none` grant below an admin grant removes that subtree', async () => {
    await grant(world.t1, 'user', world.u2, 'project', world.proj2, 'none');
    const result = await accessFor(world.u2, 'editor@acme.example', 'user', world.t1);
    expect(result.nodes).toEqual([{ type: 'organization', id: world.org2, name: 'Other Org' }]);
  });

  it('inherits the admin role down the path from a project grant', async () => {
    await grant(world.t1, 'user', world.u6, 'project', world.proj1, 'admin');
    const result = await accessFor(world.u6, 'orphan@example.com', null, world.t1);
    const ids = result.nodes.map((node) => node.id);
    expect(ids).toContain(world.proj1);
    expect(ids).toContain(world.b1); // book below the administered project
    expect(ids).toContain(world.b2);
    expect(ids).not.toContain(world.org1); // grants never point upward
    expect(result.tenant).toBe(false);
  });

  it('a tenant admin gets the whole tenant, not the instance', async () => {
    const result = await accessFor(world.u1, 'admin@acme.example', 'admin', world.t1);
    expect(result).toMatchObject({ instance: false, tenant: true, all: true, nodes: [] });
    expect(result.tenant_id).toBe(world.t1);
    expect(result.tenant_name).toBe('Acme');
  });

  it('an instance admin may pick the instance and everything below', async () => {
    const result = await accessFor(world.u5, 'root@example.com', 'user', world.t1, true);
    expect(result).toMatchObject({ instance: true, tenant: true, all: true, nodes: [] });
  });

  it('the probe speaks for the session tenant only', async () => {
    const inT2 = await accessFor(world.u3, 'admin@globex.example', 'admin', world.t2);
    expect(inT2.tenant_id).toBe(world.t2);
    expect(inT2.tenant_name).toBe('Globex');
    // An Acme session for the same human: u3 has no Acme membership, so the
    // auth context hands the handler tenantRole null — the probe follows the
    // session, never the user's memberships elsewhere.
    const nodeAdmin = await accessFor(world.u3, 'admin@globex.example', null, world.t1);
    expect(nodeAdmin.tenant_id).toBe(world.t1);
    expect(nodeAdmin.tenant_name).toBe('Acme');
    expect(nodeAdmin.tenant).toBe(false);
    expect(nodeAdmin.all).toBe(false);
  });

  it('serves the answer over GET /api/backup/access with the session', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/backup/access',
      cookies: [{ name: 'moniki_session', value: adminCookie }],
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ instance: false, tenant: true, all: true });
  });

  it('refuses the probe without a session', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/backup/access' });
    expect(response.statusCode).toBe(401);
  });
});
