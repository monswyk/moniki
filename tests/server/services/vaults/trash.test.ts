import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  errorCode,
  jsonOf,
  openTest,
  seedWorld,
  setVaultsEnabled,
  signIn,
  type TestApp,
} from './helpers.js';

/**
 * Card V3b point 4: the vault trash — soft delete of nodes (with subtrees)
 * and vaults, restore with a numbered name on a clash, purge for vault
 * admins including the stored attachment bytes, and the trash list with
 * its role views (docs/spec/13 §8).
 */

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0,
  0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
]);

interface World {
  handle: Awaited<ReturnType<typeof openTest>>['handle'];
  db: Awaited<ReturnType<typeof openTest>>['db'];
  app: TestApp;
  dataDir: string;
  tenantId: string;
  vaultId: string;
  readmeId: string;
  notesId: string;
  alphaId: string;
  contractsId: string;
  archiveId: string;
  keepId: string;
  editorId: string;
  vaultAdminId: string;
}

let world: World;
let adminCookie: string;
let editorCookie: string;
let readerCookie: string;
let nobodyCookie: string;

beforeEach(async () => {
  const t = await openTest();
  const seeded = await seedWorld(t.db);
  world = { ...t, ...seeded };
  adminCookie = await signIn(t.app, 'vaultadmin@example.com');
  editorCookie = await signIn(t.app, 'editor@example.com');
  readerCookie = await signIn(t.app, 'reader@example.com');
  nobodyCookie = await signIn(t.app, 'nobody@example.com');
});

function api(
  cookie: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  payload?: Record<string, unknown>,
) {
  return world.app.inject({
    method,
    url: `/api/vaults/${world.vaultId}${path}`,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload }),
  });
}

async function trashList(cookie: string) {
  const response = await world.app.inject({
    method: 'GET',
    url: '/api/vaults/trash',
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  return jsonOf<{
    vaults: { id: string }[];
    nodes: { id: string; name: string; kind: string }[];
  }>(response);
}

async function write(cookie: string, body: Record<string, unknown>) {
  return api(cookie, 'POST', '/files', body);
}

async function createFolder(
  cookie: string,
  parentId: string | null,
  name: string,
): Promise<string> {
  const response = await api(cookie, 'POST', '/folders', { parentId, name });
  expect(response.statusCode).toBe(200);
  return (response.json() as { id: string }).id;
}

async function treeIds(cookie: string): Promise<Set<string>> {
  const response = await api(cookie, 'GET', '/tree');
  expect(response.statusCode).toBe(200);
  const body = jsonOf<{ nodes: { id: string }[] }>(response);
  return new Set(body.nodes.map((n) => n.id));
}

async function uploadAttachment(cookie: string, parentId: string | null, filename: string) {
  const boundary = '----monikiVaultTrashBoundary';
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: image/png\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const response = await world.app.inject({
    method: 'POST',
    url:
      `/api/vaults/${world.vaultId}/attachments` +
      (parentId === null ? '' : `?parentId=${parentId}`),
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      cookie,
    },
    payload: Buffer.concat([head, PNG, tail]),
  });
  expect(response.statusCode).toBe(200);
  return jsonOf<{ id: string }>(response).id;
}

async function storageFileExists(nodeId: string): Promise<boolean> {
  const row = await world.db
    .selectFrom('vault_nodes')
    .select('storage_key')
    .where('id', '=', nodeId)
    .executeTakeFirst();
  if (row?.storage_key === null || row === undefined) {
    return false;
  }
  try {
    await access(join(world.dataDir, 'files', row.storage_key!));
    return true;
  } catch {
    return false;
  }
}

describe('vault trash (card V3b)', () => {
  it('deletes a folder tree, lists it and restores it whole', async () => {
    await write(editorCookie, { parentId: null, name: 'early.md', content: 'see [[alpha]]\n' });
    const del = await api(editorCookie, 'DELETE', `/nodes/${world.notesId}`);
    expect(del.statusCode).toBe(200);
    expect(jsonOf<{ deletedNodes: number }>(del).deletedNodes).toBe(2);

    const tree = await treeIds(editorCookie);
    expect(tree.has(world.notesId)).toBe(false);
    expect(tree.has(world.alphaId)).toBe(false);
    const trash = await trashList(editorCookie);
    expect(trash.nodes.map((n) => n.name).sort()).toEqual(['alpha.md', 'notes']);

    const rest = await api(editorCookie, 'POST', `/nodes/${world.notesId}/trash/restore`);
    expect(rest.statusCode).toBe(200);
    const body = jsonOf<{ name: string; path: string; renamed: boolean; restoredNodes: number }>(
      rest,
    );
    expect(body).toMatchObject({ name: 'notes', path: 'notes', renamed: false, restoredNodes: 2 });
    const back = await treeIds(editorCookie);
    expect(back.has(world.notesId)).toBe(true);
    expect(back.has(world.alphaId)).toBe(true);
    expect((await trashList(editorCookie)).nodes).toEqual([]);
  });

  it('restore puts a trashed child back through its restored parent', async () => {
    const del = await api(editorCookie, 'DELETE', `/nodes/${world.notesId}`);
    expect(del.statusCode).toBe(200);
    // restoring the direct file also brings its trashed ancestor folder back
    const rest = await api(editorCookie, 'POST', `/nodes/${world.alphaId}/trash/restore`);
    expect(rest.statusCode).toBe(200);
    const body = jsonOf<{ path: string; restoredNodes: number }>(rest);
    expect(body.path).toBe('notes/alpha.md');
    expect(body.restoredNodes).toBe(2);
    expect((await treeIds(editorCookie)).has(world.notesId)).toBe(true);
  });

  it('a name a live sibling took meanwhile yields a numbered name', async () => {
    const del = await api(editorCookie, 'DELETE', `/nodes/${world.notesId}`);
    expect(del.statusCode).toBe(200);
    await createFolder(editorCookie, null, 'notes');
    const rest = await api(editorCookie, 'POST', `/nodes/${world.notesId}/trash/restore`);
    expect(rest.statusCode).toBe(200);
    const body = jsonOf<{ name: string; path: string; renamed: boolean }>(rest);
    expect(body.name).toBe('notes (1)');
    expect(body.path).toBe('notes (1)');
    expect(body.renamed).toBe(true);
    const alpha = await world.db
      .selectFrom('vault_nodes')
      .select(['id', 'parent_id', 'deleted_at'])
      .where('id', '=', world.alphaId)
      .executeTakeFirstOrThrow();
    expect(alpha.deleted_at).toBeNull();
  });

  it('trashed targets count as broken and resolve again after restore', async () => {
    await write(editorCookie, { parentId: null, name: 'early.md', content: 'see [[alpha]]\n' });
    expect(
      jsonOf<{ links: unknown[] }>(await api(editorCookie, 'GET', '/broken-links')).links,
    ).toEqual([]);
    await api(editorCookie, 'DELETE', `/nodes/${world.alphaId}`);
    const broken = jsonOf<{ links: { targetPath: string }[] }>(
      await api(editorCookie, 'GET', '/broken-links'),
    );
    expect(broken.links.map((l) => l.targetPath)).toContain('alpha');
    await api(editorCookie, 'POST', `/nodes/${world.alphaId}/trash/restore`);
    expect(
      jsonOf<{ links: unknown[] }>(await api(editorCookie, 'GET', '/broken-links')).links,
    ).toEqual([]);
  });

  it('roles: reader cannot delete; protected content needs admin', async () => {
    expect((await api(readerCookie, 'DELETE', `/nodes/${world.alphaId}`)).statusCode).toBe(403);
    expect((await api(nobodyCookie, 'DELETE', `/nodes/${world.alphaId}`)).statusCode).toBe(403);
    // a file below the protected folder
    expect((await api(editorCookie, 'DELETE', `/nodes/${world.keepId}`)).statusCode).toBe(403);
    expect((await api(adminCookie, 'DELETE', `/nodes/${world.keepId}`)).statusCode).toBe(200);
    // an editor may delete a plain folder, but not one that CONTAINS
    // protected content: a subfolder becomes protected, its parent stays plain
    const wrapId = await createFolder(editorCookie, null, 'wrap');
    const innerId = await createFolder(editorCookie, wrapId, 'inner');
    expect(
      (await api(adminCookie, 'POST', `/nodes/${innerId}/protect`, { protected: true })).statusCode,
    ).toBe(200);
    const denied = await api(editorCookie, 'DELETE', `/nodes/${wrapId}`);
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied)).toBe('forbidden');
    expect((await api(adminCookie, 'DELETE', `/nodes/${wrapId}`)).statusCode).toBe(200);
  });

  it('purge needs vault admin and removes rows, versions and stored bytes', async () => {
    const picId = await uploadAttachment(editorCookie, world.notesId, 'pic.png');
    expect(await storageFileExists(picId)).toBe(true);
    const del = await api(editorCookie, 'DELETE', `/nodes/${world.notesId}`);
    expect(del.statusCode).toBe(200);

    expect(
      (await api(editorCookie, 'POST', `/nodes/${world.notesId}/trash/purge`)).statusCode,
    ).toBe(403);
    expect(
      (await api(readerCookie, 'POST', `/nodes/${world.notesId}/trash/purge`)).statusCode,
    ).toBe(403);

    const purge = await api(adminCookie, 'POST', `/nodes/${world.notesId}/trash/purge`);
    expect(purge.statusCode).toBe(200);
    expect(jsonOf<{ purgedNodes: number }>(purge).purgedNodes).toBe(3);
    const nodes = await world.db
      .selectFrom('vault_nodes')
      .select('id')
      .where('id', 'in', [world.notesId, world.alphaId, picId])
      .execute();
    expect(nodes).toEqual([]);
    const versions = await world.db
      .selectFrom('vault_file_versions')
      .select('id')
      .where('node_id', 'in', [world.alphaId, picId])
      .execute();
    expect(versions).toEqual([]);
    const row = await world.db
      .selectFrom('vault_nodes')
      .select('id')
      .where('id', '=', picId)
      .executeTakeFirst();
    expect(row).toBeUndefined();
    // the stored bytes are gone (row gone -> the path cannot be read any more)
    expect(await storageFileExists(picId)).toBe(false);
  });

  it('purge leaves link rows unresolved and purging a live node is refused', async () => {
    await write(editorCookie, { parentId: null, name: 'early.md', content: 'see [[alpha]]\n' });
    await api(editorCookie, 'DELETE', `/nodes/${world.alphaId}`);
    const purge = await api(adminCookie, 'POST', `/nodes/${world.alphaId}/trash/purge`);
    expect(purge.statusCode).toBe(200);
    const link = await world.db
      .selectFrom('vault_links')
      .select(['target_path', 'target_node_id'])
      .where('target_path', '=', 'alpha')
      .executeTakeFirstOrThrow();
    expect(link.target_node_id).toBeNull(); // the link stays and stays broken
    expect(
      (await api(adminCookie, 'POST', `/nodes/${world.readmeId}/trash/purge`)).statusCode,
    ).toBe(400);
  });

  it('live nodes cannot be restored; trashed nodes cannot be deleted twice', async () => {
    expect(
      (await api(editorCookie, 'POST', `/nodes/${world.readmeId}/trash/restore`)).statusCode,
    ).toBe(404);
    await api(editorCookie, 'DELETE', `/nodes/${world.alphaId}`);
    expect((await api(editorCookie, 'DELETE', `/nodes/${world.alphaId}`)).statusCode).toBe(404);
  });

  it('whole-vault delete, restore and purge with roles', async () => {
    const picId = await uploadAttachment(editorCookie, null, 'pic.png');
    expect((await api(editorCookie, 'DELETE', '')).statusCode).toBe(403);
    const del = await api(adminCookie, 'DELETE', '');
    expect(del.statusCode).toBe(200);

    const listAfterDelete = jsonOf<{ vaults: { id: string }[] }>(
      await world.app.inject({
        method: 'GET',
        url: '/api/vaults',
        headers: { cookie: adminCookie },
      }),
    );
    expect(listAfterDelete.vaults.map((v) => v.id)).not.toContain(world.vaultId);
    // the trash shows the vault to its admins, not to its editors
    expect((await trashList(adminCookie)).vaults.map((v) => v.id)).toContain(world.vaultId);
    expect((await trashList(editorCookie)).vaults).toEqual([]);
    // reading inside a trashed vault is impossible
    expect((await api(editorCookie, 'GET', '/tree')).statusCode).toBe(404);

    const restore = await api(adminCookie, 'POST', '/restore');
    expect(restore.statusCode).toBe(200);
    expect((await treeIds(editorCookie)).has(world.readmeId)).toBe(true);
    expect(await storageFileExists(picId)).toBe(true);

    // purge only applies to the trashed state: delete once more first
    expect((await api(adminCookie, 'DELETE', '')).statusCode).toBe(200);
    const picKey = (
      await world.db
        .selectFrom('vault_nodes')
        .select('storage_key')
        .where('id', '=', picId)
        .executeTakeFirstOrThrow()
    ).storage_key!;
    expect(await exists(join(world.dataDir, 'files', picKey))).toBe(true);
    const purge = await api(adminCookie, 'POST', '/purge');
    expect(purge.statusCode).toBe(200);
    expect(jsonOf<{ purgedNodes: number }>(purge).purgedNodes).toBeGreaterThan(0);
    // a purged vault is gone: neither restore nor purge finds it any more
    expect((await api(adminCookie, 'POST', '/restore')).statusCode).toBe(404);
    const vault = await world.db
      .selectFrom('vaults')
      .select('id')
      .where('id', '=', world.vaultId)
      .executeTakeFirst();
    expect(vault).toBeUndefined();
    // attachment bytes of the purged vault are gone as well
    expect(await exists(join(world.dataDir, 'files', picKey))).toBe(false);
  });

  async function exists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  }

  it('the trash list is role-bound', async () => {
    await api(editorCookie, 'DELETE', `/nodes/${world.alphaId}`);
    expect((await trashList(readerCookie)).nodes.map((n) => n.name)).toEqual(['alpha.md']);
    expect((await trashList(nobodyCookie)).nodes).toEqual([]);
    const groupReader = await signIn(world.app, 'groupreader@example.com');
    expect((await trashList(groupReader)).nodes.map((n) => n.name)).toEqual(['alpha.md']);
  });

  it('trash services answer 403 while vaults are disabled', async () => {
    await api(editorCookie, 'DELETE', `/nodes/${world.alphaId}`);
    await setVaultsEnabled(world.db, world.tenantId, false);
    const disabled = await world.app.inject({
      method: 'GET',
      url: '/api/vaults/trash',
      headers: { cookie: editorCookie },
    });
    expect(disabled.statusCode).toBe(403);
    expect(errorCode(disabled)).toBe('vaults_disabled');

    expect(
      (await api(editorCookie, 'POST', `/nodes/${world.alphaId}/trash/restore`)).statusCode,
    ).toBe(403);
    expect((await api(adminCookie, 'POST', `/nodes/${world.alphaId}/trash/purge`)).statusCode).toBe(
      403,
    );
    expect((await api(adminCookie, 'DELETE', '')).statusCode).toBe(403);
    expect((await api(adminCookie, 'POST', '/restore')).statusCode).toBe(403);
    expect((await api(adminCookie, 'POST', '/purge')).statusCode).toBe(403);
  });

  it('the trash list is tenant-bound: other tenants see nothing', async () => {
    await api(editorCookie, 'DELETE', `/nodes/${world.alphaId}`);
    const otherCookie = await signIn(world.app, 'other@example.com');
    // the foreign tenant gets refused wholesale: its own vaults are switched
    // off, so it does not even reach an empty list
    const response = await world.app.inject({
      method: 'GET',
      url: '/api/vaults/trash',
      headers: { cookie: otherCookie },
    });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response)).toBe('vaults_disabled');
  });
});
