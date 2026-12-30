import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import type { Database } from '../../../../src/server/db/schema.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import {
  errorCode,
  hashOf,
  jsonOf,
  openTest,
  seedNode,
  seedVault,
  seedWorld,
  setVaultsEnabled,
  signIn,
  type TestApp,
} from './helpers.js';

/**
 * Card V3 acceptance: the central `vaultsEnabled` switch, vault create/
 * list/rename, visibility by role (users and groups), the tree, file read/
 * write with the base-hash conflict rule (two writers, same base hash —
 * exactly one wins), and the name and path rules of spec 13 §2.
 */

let handle: DatabaseHandle;
let db: Kysely<Database>;
let app: TestApp;
let world: Awaited<ReturnType<typeof seedWorld>>;
let cookies: Record<string, string>;

beforeEach(async () => {
  resetLoginRateLimiter();
  ({ handle, db, app } = await openTest());
  world = await seedWorld(db);
  cookies = {
    tenantAdmin: await signIn(app, 'admin@example.com'),
    vaultAdmin: await signIn(app, 'vaultadmin@example.com'),
    editor: await signIn(app, 'editor@example.com'),
    reader: await signIn(app, 'reader@example.com'),
    groupReader: await signIn(app, 'groupreader@example.com'),
    nobody: await signIn(app, 'nobody@example.com'),
    otherAdmin: await signIn(app, 'other@example.com'),
  };
});

async function afterAllHook(): Promise<void> {
  await handle.destroy();
}

describe('vaults tenant switch', () => {
  it('answers 403 vaults_disabled on every endpoint while the setting row is absent', async () => {
    await db.deleteFrom('tenant_settings').execute();
    const list = await app.inject({
      method: 'GET',
      url: '/api/vaults',
      headers: { cookie: cookies.tenantAdmin },
    });
    expect(list.statusCode).toBe(403);
    expect(errorCode(list)).toBe('vaults_disabled');
    const tree = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/tree`,
      headers: { cookie: cookies.vaultAdmin },
    });
    expect(tree.statusCode).toBe(403);
    expect(errorCode(tree)).toBe('vaults_disabled');
    const create = await app.inject({
      method: 'POST',
      url: '/api/vaults',
      headers: { cookie: cookies.tenantAdmin },
      payload: { name: 'Later' },
    });
    expect(create.statusCode).toBe(403);
    expect(errorCode(create)).toBe('vaults_disabled');
    await afterAllHook();
  });

  it('treats an explicit false exactly like absent', async () => {
    await setVaultsEnabled(db, world.tenantId, false);
    const response = await app.inject({
      method: 'GET',
      url: '/api/vaults',
      headers: { cookie: cookies.tenantAdmin },
    });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response)).toBe('vaults_disabled');
    await afterAllHook();
  });

  it('corrupt settings JSON reads as switched off', async () => {
    await setVaultsEnabled(db, world.tenantId, true);
    await db
      .updateTable('tenant_settings')
      .set({ settings: '{not json' })
      .where('tenant_id', '=', world.tenantId)
      .execute();
    const response = await app.inject({
      method: 'GET',
      url: '/api/vaults',
      headers: { cookie: cookies.tenantAdmin },
    });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response)).toBe('vaults_disabled');
    await afterAllHook();
  });
});

describe('vaults.create / vaults.rename', () => {
  it('creates for the tenant admin with generated and explicit keys', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/api/vaults',
      headers: { cookie: cookies.tenantAdmin },
      payload: { name: 'Meeting Notes' },
    });
    expect(first.statusCode).toBe(200);
    expect(jsonOf<{ key: string }>(first).key).toBe('meeting-notes');
    const second = await app.inject({
      method: 'POST',
      url: '/api/vaults',
      headers: { cookie: cookies.tenantAdmin },
      payload: { name: 'Meeting Notes Again' },
    });
    expect(jsonOf<{ key: string }>(second).key).toBe('meeting-notes-again');
    const explicit = await app.inject({
      method: 'POST',
      url: '/api/vaults',
      headers: { cookie: cookies.tenantAdmin },
      payload: { key: 'design', name: 'Design' },
    });
    expect(jsonOf<{ key: string }>(explicit).key).toBe('design');
    await afterAllHook();
  });

  it('rejects a taken key with key_taken', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vaults',
      headers: { cookie: cookies.tenantAdmin },
      payload: { key: 'notes', name: 'Clash' },
    });
    expect(response.statusCode).toBe(409);
    expect(errorCode(response)).toBe('key_taken');
    await afterAllHook();
  });

  it('rejects vault members without tenant administration', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/vaults',
      headers: { cookie: cookies.vaultAdmin },
      payload: { name: 'Nope' },
    });
    expect(response.statusCode).toBe(403);
    await afterAllHook();
  });

  it('renames with vault admin only; the key never changes', async () => {
    const denied = await app.inject({
      method: 'PATCH',
      url: `/api/vaults/${world.vaultId}`,
      headers: { cookie: cookies.editor },
      payload: { name: 'Renamed' },
    });
    expect(denied.statusCode).toBe(403);
    const renamed = await app.inject({
      method: 'PATCH',
      url: `/api/vaults/${world.vaultId}`,
      headers: { cookie: cookies.vaultAdmin },
      payload: { name: 'Renamed' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(jsonOf<{ name: string; key: string }>(renamed)).toMatchObject({
      name: 'Renamed',
      key: 'notes',
    });
    await afterAllHook();
  });
});

describe('vaults.list visibility', () => {
  it('shows every member their vaults with the effective role and hides the rest', async () => {
    const check = async (who: string, expected: { id: string; role?: string }[] | null) => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/vaults',
        headers: { cookie: cookies[who]! },
      });
      expect(response.statusCode, who).toBe(200);
      const vaults = jsonOf<{ vaults: { id: string; role: string }[] }>(response).vaults;
      if (expected === null) {
        expect(vaults, who).toEqual([]);
        return;
      }
      expect(
        vaults.map((vault) => [vault.id, vault.role]),
        who,
      ).toEqual(
        expected.map((entry) => [world[entry.id as keyof typeof world] as string, entry.role]),
      );
    };
    await check('tenantAdmin', [{ id: 'vaultId', role: 'admin' }]);
    await check('vaultAdmin', [{ id: 'vaultId', role: 'admin' }]);
    await check('editor', [{ id: 'vaultId', role: 'editor' }]);
    await check('reader', [{ id: 'vaultId', role: 'reader' }]);
    await check('groupReader', [{ id: 'vaultId', role: 'reader' }]);
    await check('nobody', null);
    // the foreign tenant has not enabled vaults at all: the switch answers first
    const foreignList = await app.inject({
      method: 'GET',
      url: '/api/vaults',
      headers: { cookie: cookies.otherAdmin },
    });
    expect(errorCode(foreignList)).toBe('vaults_disabled');
  });

  it('the foreign tenant cannot read the vault through its own ids', async () => {
    const foreignVault = await seedVault(db, world.otherTenantId, 'other', 'Other');
    const tree = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/tree`,
      headers: { cookie: cookies.otherAdmin },
    });
    expect(tree.statusCode).toBe(404);
    expect(jsonOf<{ error: { message: string } }>(tree).error.message).not.toContain('Readme');
    // once the foreign tenant enables vaults its own vault is visible ...
    await setVaultsEnabled(db, world.otherTenantId, true);
    const list = await app.inject({
      method: 'GET',
      url: '/api/vaults',
      headers: { cookie: cookies.otherAdmin },
    });
    expect(jsonOf<{ vaults: { id: string; role: string }[] }>(list).vaults).toEqual([
      { id: foreignVault, key: 'other', name: 'Other', position: 1024, role: 'admin' },
    ]);
    const foreignTree = await app.inject({
      method: 'GET',
      url: `/api/vaults/${foreignVault}/tree`,
      headers: { cookie: cookies.otherAdmin },
    });
    expect(foreignTree.statusCode).toBe(200);
  });
});

describe('vaults.tree', () => {
  it('lists the live tree with joined paths ordered by position', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/tree`,
      headers: { cookie: cookies.reader },
    });
    expect(response.statusCode).toBe(200);
    const body = jsonOf<{
      vault: { key: string };
      nodes: { path: string; protected: boolean; kind: string }[];
    }>(response);
    expect(body.vault.key).toBe('notes');
    expect(body.nodes.map((node) => [node.path, node.protected])).toEqual([
      ['readme.md', false],
      ['notes', false],
      ['notes/alpha.md', false],
      ['contracts', true],
      ['contracts/archive', false],
      ['contracts/archive/keep.md', false],
    ]);
    await afterAllHook();
  });

  it('rejects members without a role on the vault', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/tree`,
      headers: { cookie: cookies.nobody },
    });
    expect(response.statusCode).toBe(403);
    await afterAllHook();
  });
});

describe('vaults.read_file / vaults.write_file', () => {
  it('reads with reader; the hash matches the content', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/files/${world.readmeId}`,
      headers: { cookie: cookies.reader },
    });
    expect(response.statusCode).toBe(200);
    const body = jsonOf<{ content: string; contentHash: string; path: string }>(response);
    expect(body).toMatchObject({ content: '# Readme\n', path: 'readme.md' });
    expect(body.contentHash).toBe(hashOf('# Readme\n'));
    await afterAllHook();
  });

  it('creates, updates and refuses missing or wrong base hashes', async () => {
    const created = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: { parentId: world.notesId, name: 'beta.md', content: 'beta one\n' },
    });
    expect(created.statusCode).toBe(200);
    const first = jsonOf<{ id: string; contentHash: string; version: number }>(created);
    expect(first.version).toBe(1);

    const staleCreate = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: {
        parentId: world.notesId,
        name: 'gamma.md',
        content: 'x\n',
        baseHash: hashOf('x\n'),
      },
    });
    expect(staleCreate.statusCode).toBe(400);
    expect(errorCode(staleCreate)).toBe('validation_error');

    const missingBase = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: { parentId: world.notesId, name: 'beta.md', content: 'beta two\n' },
    });
    expect(missingBase.statusCode).toBe(400);
    expect(errorCode(missingBase)).toBe('validation_error');

    // same author inside the five-minute window: coalesced onto version 1
    const coalesced = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: {
        parentId: world.notesId,
        name: 'beta.md',
        content: 'beta two\n',
        baseHash: first.contentHash,
      },
    });
    expect(coalesced.statusCode).toBe(200);
    expect(jsonOf<{ version: number; contentHash: string }>(coalesced)).toMatchObject({
      version: 1,
      contentHash: hashOf('beta two\n'),
    });
    // another author breaks the window and raises version 2
    const updated = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.vaultAdmin },
      payload: {
        parentId: world.notesId,
        name: 'beta.md',
        content: 'beta three\n',
        baseHash: hashOf('beta two\n'),
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(jsonOf<{ version: number; contentHash: string }>(updated)).toMatchObject({
      version: 2,
      contentHash: hashOf('beta three\n'),
    });

    const staleUpdate = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: {
        parentId: world.notesId,
        name: 'beta.md',
        content: 'beta four\n',
        baseHash: first.contentHash,
      },
    });
    expect(staleUpdate.statusCode).toBe(409);
    expect(errorCode(staleUpdate)).toBe('version_conflict');
    // Card V8: the loser learns who won ("Changed by <name>"). The name is
    // resolved after the write transaction, never on the shared SQLite
    // connection from inside it (review round 1, nodes.ts).
    expect(
      jsonOf<{ error: { details?: Record<string, unknown> } }>(staleUpdate).error.details,
    ).toEqual({ current_version: 2, changed_by: 'Vault Admin' });
    // the file still carries the winner's content
    const after = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/files/${first.id}`,
      headers: { cookie: cookies.reader },
    });
    expect(jsonOf<{ content: string }>(after).content).toBe('beta three\n');
    await afterAllHook();
  });

  it('rejects reader writes and writes into foreign vaults', async () => {
    const denied = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.reader },
      payload: { parentId: null, name: 'x.md', content: 'nope\n' },
    });
    expect(denied.statusCode).toBe(403);
    const foreign = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.otherAdmin },
      payload: { parentId: null, name: 'x.md', content: 'nope\n' },
    });
    expect(foreign.statusCode).toBe(404);
    await afterAllHook();
  });

  it('two writers with the same base hash: exactly one wins', async () => {
    const base = hashOf('alpha one\n');
    const [a, b] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/vaults/${world.vaultId}/files`,
        headers: { cookie: cookies.editor },
        payload: {
          parentId: world.notesId,
          name: 'alpha.md',
          content: 'from editor\n',
          baseHash: base,
        },
      }),
      app.inject({
        method: 'POST',
        url: `/api/vaults/${world.vaultId}/files`,
        headers: { cookie: cookies.vaultAdmin },
        payload: {
          parentId: world.notesId,
          name: 'alpha.md',
          content: 'from vault admin\n',
          baseHash: base,
        },
      }),
    ]);
    const statuses = [a.statusCode, b.statusCode].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = a.statusCode === 409 ? a : b;
    expect(errorCode(loser)).toBe('version_conflict');
    const versions = await db
      .selectFrom('vault_file_versions')
      .select('version')
      .where('node_id', '=', world.alphaId)
      .execute();
    expect(versions).toHaveLength(1);
    const file = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/files/${world.alphaId}`,
      headers: { cookie: cookies.reader },
    });
    expect(jsonOf<{ content: string }>(file).content).toBe(
      a.statusCode === 200 ? 'from editor\n' : 'from vault admin\n',
    );
    await afterAllHook();
  });

  it('rejects non-.md names, oversized content and illegal node names', async () => {
    const noMd = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: { parentId: null, name: 'notes.txt', content: 'x\n' },
    });
    expect(noMd.statusCode).toBe(400);
    const tooBig = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: { parentId: null, name: 'big.md', content: 'x'.repeat(5 * 1024 * 1024 + 1) },
    });
    expect(tooBig.statusCode).toBe(413);
    expect(errorCode(tooBig)).toBe('file_too_large');
    await afterAllHook();
  });
});

describe('name and path rules (spec 13 §2)', () => {
  const illegal: [string, string][] = [
    ['dot', '.'],
    ['dotdot', '..'],
    ['slash', 'a/b'],
    ['backslash', 'a\\b'],
    ['control', 'a\u0001b'],
    ['empty', ''],
    ['too long', 'x'.repeat(201)],
  ];

  it.each(illegal)('refuses the folder name %s', async (_label, name) => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/folders`,
      headers: { cookie: cookies.editor },
      payload: { parentId: null, name },
    });
    expect(response.statusCode, name).toBe(400);
    expect(errorCode(response), name).toBe('validation_error');
  });

  it('accepts a 200-character name at the limit', async () => {
    const name = `${'x'.repeat(197)}.md`;
    const response = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: { parentId: null, name, content: 'ok\n' },
    });
    expect(response.statusCode).toBe(200);
    await afterAllHook();
  });

  it('compares sibling names case-insensitively for folders and files', async () => {
    const takenFolder = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/folders`,
      headers: { cookie: cookies.editor },
      payload: { parentId: null, name: 'NOTES' },
    });
    expect(takenFolder.statusCode).toBe(409);
    expect(errorCode(takenFolder)).toBe('name_taken');
    // a folder occupies the name: the file write reports name_taken
    const blocker = await seedNode(db, world.tenantId, world.vaultId, {
      parentId: world.notesId,
      kind: 'folder',
      name: 'delta.md',
    });
    expect(blocker).toBeTruthy();
    const takenFile = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: { parentId: world.notesId, name: 'delta.md', content: 'clash\n' },
    });
    expect(takenFile.statusCode).toBe(409);
    expect(errorCode(takenFile)).toBe('name_taken');
    // writing the SAME file with a different case updates it — name_key matches
    const updatedOtherCase = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.vaultAdmin },
      payload: {
        parentId: null,
        name: 'README.md',
        content: 'upper case write\n',
        baseHash: hashOf('# Readme\n'),
      },
    });
    expect(updatedOtherCase.statusCode).toBe(200);
    expect(jsonOf<{ id: string; name: string }>(updatedOtherCase)).toMatchObject({
      id: world.readmeId,
      name: 'readme.md',
    });
    await afterAllHook();
  });

  it('refuses path traversal attempts through name and parent id', async () => {
    const viaName = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/folders`,
      headers: { cookie: cookies.editor },
      payload: { parentId: null, name: '../escape' },
    });
    expect(viaName.statusCode).toBe(400);
    const viaParent = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/folders`,
      headers: { cookie: cookies.editor },
      payload: { parentId: world.otherTenantId, name: 'escape' },
    });
    expect(viaParent.statusCode).toBe(404);
    // traversal-shaped ids do not resolve: a folder id from another vault
    const foreignFolder = await seedVault(db, world.otherTenantId, 'v2', 'V2');
    const foreignNode = await seedNode(db, world.otherTenantId, foreignFolder, {
      parentId: null,
      kind: 'folder',
      name: 'elsewhere',
    });
    const viaForeignFolder = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/folders`,
      headers: { cookie: cookies.editor },
      payload: { parentId: foreignNode, name: 'through' },
    });
    expect(viaForeignFolder.statusCode).toBe(404);
    await afterAllHook();
  });

  it('refuses writes whose resulting path would exceed 1000 characters', async () => {
    // five 200-character folders reach 1004 already; seed the deepest chain
    let parent: string | null = null;
    for (let depth = 0; depth < 5; depth += 1) {
      parent = await seedNode(db, world.tenantId, world.vaultId, {
        parentId: parent,
        kind: 'folder',
        name: 'x'.repeat(200),
      });
    }
    const response = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: { parentId: parent, name: 'deep.md', content: 'x\n' },
    });
    expect(response.statusCode).toBe(400);
    expect(errorCode(response)).toBe('validation_error');
    await afterAllHook();
  });
});
