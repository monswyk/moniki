import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, ObjectRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { testDb } from '../../../db/helpers.js';
import { testEnv } from '../helpers.js';

/**
 * Shared fixtures of the V3 vault service tests (card V3). The world:
 * tenant "main" (vaultsEnabled on, except where a test opts out via
 * `setVaultsEnabled`) with vault users of every role — tenant admin, vault
 * admin, editor, reader, group reader and a member without any grant —
 * plus a second tenant with its own admin for the foreign-tenant cases.
 */

export const PASSWORD = 'correct-' + 'horse-22';

export type TestApp = Awaited<ReturnType<typeof buildApp>>;

/** Opens a migrated database plus an app over it; every test gets its own pair. */
export async function openTest(
  extraEnv: Record<string, string> = {},
): Promise<{ handle: DatabaseHandle; db: Kysely<Database>; app: TestApp; dataDir: string }> {
  const handle: DatabaseHandle = await testDb();
  // a private DATA_DIR (card V3b): attachment tests inspect the stored bytes
  const dataDir = await mkdtemp(join(tmpdir(), 'moniki-vaults-'));
  const app = buildApp(loadConfig({ ...testEnv(), DATA_DIR: dataDir, ...extraEnv }), {
    db: handle,
    migrate: false,
  });
  return { handle, db: handle.db, app, dataDir };
}

export async function seedTenant(db: Kysely<Database>, key: string): Promise<string> {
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

export async function seedUser(db: Kysely<Database>, email: string, name: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name,
      password_hash: await hashPassword(PASSWORD),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

export async function seedMembership(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
  tenantRole: 'admin' | 'user',
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: userId,
      role: tenantRole,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

/** Writes the tenant settings row; `undefined` removes it again. */
export async function setVaultsEnabled(
  db: Kysely<Database>,
  tenantId: string,
  enabled: boolean,
): Promise<void> {
  const settings = JSON.stringify({ vaultsEnabled: enabled });
  const existing = await scoped(db, tenantId)
    .selectFrom('tenant_settings')
    .select('tenant_id')
    .executeTakeFirst();
  if (existing === undefined) {
    await scoped(db, tenantId)
      .insertInto('tenant_settings', { tenant_id: tenantId, settings, updated_at: nowMs() })
      .execute();
  } else {
    await scoped(db, tenantId)
      .updateTable('tenant_settings')
      .set({ settings, updated_at: nowMs() })
      .execute();
  }
}

/** A vault row straight into the table (the create service has its own tests). */
export async function seedVault(
  db: Kysely<Database>,
  tenantId: string,
  key: string,
  name: string,
  position = 1024,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('vaults', {
      id,
      key,
      name,
      position,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

export interface SeedNodeInput {
  parentId: string | null;
  kind: 'folder' | 'file' | 'attachment';
  name: string;
  content?: string;
  protected?: boolean;
  position?: number;
}

/** A vault node row with the derived columns (name_key, hash, version) filled. */
export async function seedNode(
  db: Kysely<Database>,
  tenantId: string,
  vaultId: string,
  input: SeedNodeInput,
): Promise<string> {
  const id = newId();
  const content = input.content ?? null;
  const hash = content === null ? null : createHash('sha256').update(content, 'utf8').digest('hex');
  await scoped(db, tenantId)
    .insertInto('vault_nodes', {
      id,
      vault_id: vaultId,
      parent_id: input.parentId,
      kind: input.kind,
      name: input.name,
      name_key: input.name.toLowerCase(),
      protected: input.protected ?? false,
      content,
      content_hash: hash,
      version: content === null ? 1 : 1,
      mime: input.kind === 'file' ? 'text/markdown' : null,
      size: content === null ? null : Buffer.byteLength(content, 'utf8'),
      storage_key: null,
      sha256: null,
      position: input.position ?? 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

/** A stored version row for a file (the coalescing tests seed histories). */
export async function seedVersion(
  db: Kysely<Database>,
  tenantId: string,
  nodeId: string,
  version: number,
  content: string,
  overrides: {
    authorId?: string | null;
    source?: 'ui' | 'mcp' | 'import';
    createdAt?: number;
  } = {},
): Promise<void> {
  const stamp = overrides.createdAt ?? nowMs();
  await scoped(db, tenantId)
    .insertInto('vault_file_versions', {
      id: newId(),
      node_id: nodeId,
      version,
      content,
      author_id: overrides.authorId ?? null,
      source: overrides.source ?? 'ui',
      token_name: null,
      created_at: stamp,
      updated_at: stamp,
    })
    .execute();
}

export async function seedGrant(
  db: Kysely<Database>,
  tenantId: string,
  vaultId: string,
  principalType: 'user' | 'group',
  principalId: string,
  role: ObjectRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('permissions', {
      id: newId(),
      object_type: 'vault',
      object_id: vaultId,
      principal_type: principalType,
      principal_id: principalId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

export async function seedGroup(
  db: Kysely<Database>,
  tenantId: string,
  name: string,
  memberUserIds: readonly string[],
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('groups', { id, name, created_at: nowMs(), updated_at: nowMs() })
    .execute();
  for (const userId of memberUserIds) {
    await scoped(db, tenantId)
      .insertInto('group_members', {
        id: newId(),
        group_id: id,
        user_id: userId,
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
  }
  return id;
}

/** Signs in and hands back the ready-to-use Cookie request header. */
export async function signIn(app: TestApp, email: string): Promise<string> {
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

export function errorCode(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

export function jsonOf<T = Record<string, unknown>>(response: { json(): unknown }): T {
  return response.json() as T;
}

/** The shared world, enabled tenant included (opt out per test via
 * `setVaultsEnabled`). Nodes: root file `readme.md`, folder `notes` with
 * file `alpha.md`, protected folder `contracts` with subfolder `archive`
 * and file `keep.md` below it. */
export async function seedWorld(db: Kysely<Database>) {
  const tenantId = await seedTenant(db, 'main');
  const tenantAdminId = await seedUser(db, 'admin@example.com', 'Tenant Admin');
  await seedMembership(db, tenantId, tenantAdminId, 'admin');
  const vaultAdminId = await seedUser(db, 'vaultadmin@example.com', 'Vault Admin');
  await seedMembership(db, tenantId, vaultAdminId, 'user');
  const editorId = await seedUser(db, 'editor@example.com', 'Editor');
  await seedMembership(db, tenantId, editorId, 'user');
  const readerId = await seedUser(db, 'reader@example.com', 'Reader');
  await seedMembership(db, tenantId, readerId, 'user');
  const groupReaderId = await seedUser(db, 'groupreader@example.com', 'Group Reader');
  await seedMembership(db, tenantId, groupReaderId, 'user');
  const nobodyId = await seedUser(db, 'nobody@example.com', 'Nobody');
  await seedMembership(db, tenantId, nobodyId, 'user');

  const vaultId = await seedVault(db, tenantId, 'notes', 'Notes');
  await seedGrant(db, tenantId, vaultId, 'user', vaultAdminId, 'admin');
  await seedGrant(db, tenantId, vaultId, 'user', editorId, 'editor');
  await seedGrant(db, tenantId, vaultId, 'user', readerId, 'reader');
  const groupId = await seedGroup(db, tenantId, 'viewers', [groupReaderId]);
  await seedGrant(db, tenantId, vaultId, 'group', groupId, 'reader');

  const readmeId = await seedNode(db, tenantId, vaultId, {
    parentId: null,
    kind: 'file',
    name: 'readme.md',
    content: '# Readme\n',
  });
  const notesId = await seedNode(db, tenantId, vaultId, {
    parentId: null,
    kind: 'folder',
    name: 'notes',
    position: 2048,
  });
  const alphaId = await seedNode(db, tenantId, vaultId, {
    parentId: notesId,
    kind: 'file',
    name: 'alpha.md',
    content: 'alpha one\n',
  });
  const contractsId = await seedNode(db, tenantId, vaultId, {
    parentId: null,
    kind: 'folder',
    name: 'contracts',
    protected: true,
    position: 3072,
  });
  const archiveId = await seedNode(db, tenantId, vaultId, {
    parentId: contractsId,
    kind: 'folder',
    name: 'archive',
  });
  const keepId = await seedNode(db, tenantId, vaultId, {
    parentId: archiveId,
    kind: 'file',
    name: 'keep.md',
    content: 'keep v1\n',
  });

  const otherTenantId = await seedTenant(db, 'foreign');
  const otherAdminId = await seedUser(db, 'other@example.com', 'Other Admin');
  await seedMembership(db, otherTenantId, otherAdminId, 'admin');

  await setVaultsEnabled(db, tenantId, true);

  return {
    tenantId,
    tenantAdminId,
    vaultAdminId,
    editorId,
    readerId,
    groupReaderId,
    nobodyId,
    groupId,
    vaultId,
    readmeId,
    notesId,
    alphaId,
    contractsId,
    archiveId,
    keepId,
    otherTenantId,
    otherAdminId,
  };
}

/** sha-256 hex digest as the services compute it. */
export function hashOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
