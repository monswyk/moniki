import { beforeEach, describe, expect, it } from 'vitest';
import {
  errorCode,
  hashOf,
  jsonOf,
  openTest,
  seedWorld,
  setVaultsEnabled,
  signIn,
  type TestApp,
} from './helpers.js';

/**
 * Card V3b point 1 + 2: link extraction and resolution on every write,
 * backlinks and broken links, and the byte-precise link rewrites of rename
 * and move (docs/spec/13 §7). Assertions that care about untouched bytes
 * compare whole file contents — the rewrite may only touch the link text.
 */

interface World {
  handle: Awaited<ReturnType<typeof openTest>>['handle'];
  db: Awaited<ReturnType<typeof openTest>>['db'];
  app: TestApp;
  dataDir: string;
  vaultId: string;
  readmeId: string;
  notesId: string;
  alphaId: string;
  contractsId: string;
  archiveId: string;
  keepId: string;
  tenantId: string;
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

async function write(
  cookie: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: <T>() => T }> {
  const response = await world.app.inject({
    method: 'POST',
    url: `/api/vaults/${world.vaultId}/files`,
    headers: { cookie },
    payload: body,
  });
  return { status: response.statusCode, json: <T>() => response.json() as T };
}

async function createFolder(
  cookie: string,
  parentId: string | null,
  name: string,
): Promise<string> {
  const response = await world.app.inject({
    method: 'POST',
    url: `/api/vaults/${world.vaultId}/folders`,
    headers: { cookie },
    payload: { parentId, name },
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { id: string }).id;
}

async function readContent(cookie: string, nodeId: string): Promise<string> {
  const response = await world.app.inject({
    method: 'GET',
    url: `/api/vaults/${world.vaultId}/files/${nodeId}`,
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { content: string }).content;
}

async function rename(cookie: string, nodeId: string, name: string) {
  return world.app.inject({
    method: 'POST',
    url: `/api/vaults/${world.vaultId}/nodes/${nodeId}/rename`,
    headers: { cookie },
    payload: { name },
  });
}

async function move(cookie: string, nodeId: string, targetParentId: string | null) {
  return world.app.inject({
    method: 'POST',
    url: `/api/vaults/${world.vaultId}/nodes/${nodeId}/move`,
    headers: { cookie },
    payload: { targetParentId },
  });
}

async function brokenLinks(cookie: string): Promise<{ filePath: string; targetPath: string }[]> {
  const response = await world.app.inject({
    method: 'GET',
    url: `/api/vaults/${world.vaultId}/broken-links`,
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { links: { filePath: string; targetPath: string }[] }).links;
}

async function backlinks(cookie: string, nodeId: string) {
  return world.app.inject({
    method: 'GET',
    url: `/api/vaults/${world.vaultId}/nodes/${nodeId}/backlinks`,
    headers: { cookie },
  });
}

/** The link rows of one source file, keyed by the written target text. */
async function linkRows(fromNodeId: string) {
  return world.db
    .selectFrom('vault_links')
    .select(['target_path', 'anchor', 'target_node_id'])
    .where('from_node_id', '=', fromNodeId)
    .execute();
}

async function nodeIdByPath(folderId: string | null, name: string): Promise<string> {
  const rows = await world.db
    .selectFrom('vault_nodes')
    .select(['id', 'name'])
    .where('vault_id', '=', world.vaultId)
    .where('parent_id', folderId === null ? 'is' : '=', folderId)
    .where('deleted_at', 'is', null)
    .execute();
  const hit = rows.find((row) => row.name === name);
  if (hit === undefined) {
    throw new Error(`node ${name} not found`);
  }
  return hit.id;
}

describe('vault links (card V3b)', () => {
  it('extracts every link form and resolves per spec 13 on write', async () => {
    const imgId = await createFolder(editorCookie, null, 'img');
    await write(editorCookie, { parentId: imgId, name: 'f3.md', content: 'f3\n' });
    const res = await write(editorCookie, {
      parentId: null,
      name: 'forms.md',
      content:
        'wiki [[alpha]] and embed ![[alpha]]\n\n' +
        'heading [[alpha#Heading]]\n\n' +
        '![p](img/f3.md)\n\n' +
        '[f](img/f3.md)\n\n' +
        '[a](img/f3.md#sec)\n\n' +
        'bare [t](#top) and ext [x](https://example.com/a.md)\n',
      baseHash: undefined,
    });
    expect(res.status).toBe(200);
    const formsId = await nodeIdByPath(null, 'forms.md');
    const rows = await linkRows(formsId);
    const byTarget = rows.filter((row) => row.target_path === 'alpha');
    // the wiki link and the embed are two link rows; the anchored wiki link
    // is a third one — it resolves to the node and stores its anchor apart
    expect(byTarget.length).toBe(3);
    expect(byTarget.filter((row) => row.target_node_id === world.alphaId).length).toBe(3);
    expect(byTarget.find((row) => row.anchor === 'Heading')?.target_node_id).toBe(world.alphaId);
    const f3Id = await nodeIdByPath(imgId, 'f3.md');
    const f3Rows = rows.filter((row) => row.target_path === 'img/f3.md');
    expect(f3Rows.length).toBe(3); // image, markdown link, anchored link
    expect(f3Rows.every((row) => row.target_node_id === f3Id)).toBe(true);
    expect(f3Rows.find((row) => row.anchor === 'sec')).toBeDefined();
    // bare "#top" and the absolute URL are not vault links
    expect(
      rows.some((row) => row.target_path === '' || row.target_path === 'https://example.com/a.md'),
    ).toBe(false);
    expect(rows.length).toBe(6);
  });

  it('a target created later resolves without touching the source again', async () => {
    await write(editorCookie, { parentId: null, name: 'early.md', content: 'see [[need]]\n' });
    expect((await brokenLinks(editorCookie)).map((l) => l.targetPath)).toContain('need');
    await write(editorCookie, { parentId: null, name: 'need.md', content: 'here\n' });
    expect(await brokenLinks(editorCookie)).toEqual([]);
    const needId = await nodeIdByPath(null, 'need.md');
    const response = await backlinks(readerCookie, needId);
    expect(response.statusCode).toBe(200);
    const links = (response.json() as { links: { path: string }[] }).links;
    expect(links.map((l) => l.path)).toEqual(['early.md']);
  });

  it('a deleted target counts as broken and resolves again after restore', async () => {
    await write(editorCookie, { parentId: null, name: 'early.md', content: 'see [[alpha]]\n' });
    expect(await brokenLinks(editorCookie)).toEqual([]);
    const del = await world.app.inject({
      method: 'DELETE',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}`,
      headers: { cookie: editorCookie },
    });
    expect(del.statusCode).toBe(200);
    expect((await brokenLinks(editorCookie)).map((l) => l.targetPath)).toContain('alpha');
    const rest = await world.app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/trash/restore`,
      headers: { cookie: editorCookie },
    });
    expect(rest.statusCode).toBe(200);
    expect(await brokenLinks(editorCookie)).toEqual([]);
  });

  it('ambiguous names resolve to the nearest target and survive its loss', async () => {
    await write(editorCookie, { parentId: null, name: 'dup.md', content: 'root dup\n' });
    await write(editorCookie, { parentId: world.notesId, name: 'dup.md', content: 'notes dup\n' });
    await write(editorCookie, { parentId: null, name: 'chooser.md', content: 'x [[dup]]\n' });
    const chooserId = await nodeIdByPath(null, 'chooser.md');
    const rows = await linkRows(chooserId);
    expect(rows.length).toBe(1);
    const rootDupId = await nodeIdByPath(null, 'dup.md');
    expect(rows[0]?.target_node_id).toBe(rootDupId); // distance wins
    // when the nearer target disappears the other one is picked
    const del = await world.app.inject({
      method: 'DELETE',
      url: `/api/vaults/${world.vaultId}/nodes/${rootDupId}`,
      headers: { cookie: editorCookie },
    });
    expect(del.statusCode).toBe(200);
    const after = await linkRows(chooserId);
    const notesDupId = await nodeIdByPath(world.notesId, 'dup.md');
    expect(after[0]?.target_node_id).toBe(notesDupId);
  });

  it('rename rewrites only the link text in three files with other byte forms', async () => {
    const imgId = await createFolder(editorCookie, null, 'img');
    await write(editorCookie, { parentId: null, name: 'f1.md', content: 'see [[alpha]] end\n' });
    await write(editorCookie, {
      parentId: null,
      name: 'f2.md',
      content: 'link [[notes/alpha]]!\n- bullet [[alpha]] keep\n',
    });
    await write(editorCookie, {
      parentId: imgId,
      name: 'f3.md',
      content: '![pic](../notes/alpha.md)',
    });
    const f1 = await nodeIdByPath(null, 'f1.md');
    const f2 = await nodeIdByPath(null, 'f2.md');
    const f3 = await nodeIdByPath(imgId, 'f3.md');

    const response = await rename(editorCookie, world.alphaId, 'alpha2.md');
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      name: string;
      linksUpdated: { id: string }[];
      linksSkipped: unknown[];
    };
    expect(body.name).toBe('alpha2.md');
    expect(body.linksSkipped).toEqual([]);
    expect(body.linksUpdated.map((l) => l.id).sort()).toEqual([f1, f2, f3].sort());

    expect(await readContent(editorCookie, f1)).toBe('see [[alpha2]] end\n');
    expect(await readContent(editorCookie, f2)).toBe(
      'link [[notes/alpha2]]!\n- bullet [[alpha2]] keep\n',
    );
    expect(await readContent(editorCookie, f3)).toBe('![pic](../notes/alpha2.md)');
    expect(await readContent(editorCookie, world.alphaId)).toBe('alpha one\n');

    // every changed file got a version by the acting user
    for (const fileId of [f1, f2, f3]) {
      const versions = await world.db
        .selectFrom('vault_file_versions')
        .select(['version', 'author_id'])
        .where('node_id', '=', fileId)
        .orderBy('version', 'desc')
        .execute();
      expect(versions.length).toBe(2);
      expect(versions[0]?.author_id).toBe(world.editorId);
    }
  });

  it('files the actor may not write are untouched and listed', async () => {
    // a protected file naming the target: only admins may write there
    await write(adminCookie, {
      parentId: world.archiveId,
      name: 'keep-link.md',
      content: 'see [[notes/alpha]]\n',
    });
    const keepLinkId = await nodeIdByPath(world.archiveId, 'keep-link.md');
    await write(editorCookie, { parentId: null, name: 'f1.md', content: 'see [[alpha]] end\n' });
    const f1 = await nodeIdByPath(null, 'f1.md');

    const response = await rename(editorCookie, world.alphaId, 'alpha3.md');
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      linksUpdated: { id: string }[];
      linksSkipped: { id: string; path: string }[];
    };
    expect(body.linksUpdated.map((l) => l.id)).toEqual([f1]);
    expect(body.linksSkipped.map((l) => l.id)).toEqual([keepLinkId]);
    expect(body.linksSkipped[0]?.path).toBe('contracts/archive/keep-link.md');
    expect(await readContent(adminCookie, keepLinkId)).toBe('see [[notes/alpha]]\n');

    // an admin reaches the protected file too
    const adminRename = await rename(adminCookie, world.alphaId, 'alpha4.md');
    expect(adminRename.statusCode).toBe(200);
    const adminBody = adminRename.json() as { linksUpdated: { id: string }[] };
    expect(adminBody.linksUpdated.map((l) => l.id).sort()).toEqual([f1, keepLinkId].sort());
    expect(await readContent(adminCookie, keepLinkId)).toBe('see [[notes/alpha4]]\n');
  });

  it('moving a folder rewrites the links pointing into it', async () => {
    const imgId = await createFolder(editorCookie, null, 'img');
    await write(editorCookie, {
      parentId: null,
      name: 'f2.md',
      content: 'link [[notes/alpha]]!\n',
    });
    await write(editorCookie, {
      parentId: imgId,
      name: 'f3.md',
      content: '![pic](../notes/alpha.md)',
    });
    const docsId = await createFolder(editorCookie, null, 'docs');

    const response = await move(editorCookie, world.notesId, docsId);
    expect(response.statusCode).toBe(200);
    const body = response.json() as { path: string; linksUpdated: { id: string }[] };
    expect(body.path).toBe('docs/notes');
    const f2 = await nodeIdByPath(null, 'f2.md');
    const f3 = await nodeIdByPath(imgId, 'f3.md');
    expect(body.linksUpdated.map((l) => l.id).sort()).toEqual([f2, f3].sort());
    expect(await readContent(editorCookie, f2)).toBe('link [[docs/notes/alpha]]!\n');
    expect(await readContent(editorCookie, f3)).toBe('![pic](../docs/notes/alpha.md)');
    expect(await brokenLinks(editorCookie)).toEqual([]);
  });

  it('a folder rename rewrites path references too', async () => {
    await write(editorCookie, { parentId: null, name: 'f2.md', content: 'link [[notes/alpha]]\n' });
    const response = await rename(editorCookie, world.notesId, 'memos');
    expect(response.statusCode).toBe(200);
    const body = response.json() as { linksUpdated: { id: string }[] };
    expect(body.linksUpdated.length).toBe(1);
    const f2 = await nodeIdByPath(null, 'f2.md');
    expect(await readContent(editorCookie, f2)).toBe('link [[memos/alpha]]\n');
  });

  it('backlinks and broken links need reader', async () => {
    const back = await backlinks(nobodyCookie, world.alphaId);
    expect(back.statusCode).toBe(403);
    expect(errorCode(back)).toBe('forbidden');
    const broken = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/broken-links`,
      headers: { cookie: nobodyCookie },
    });
    expect(broken.statusCode).toBe(403);
    const readerBroken = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/broken-links`,
      headers: { cookie: readerCookie },
    });
    expect(readerBroken.statusCode).toBe(200);
  });

  it('link services answer 403 while vaults are disabled', async () => {
    await setVaultsEnabled(world.db, world.tenantId, false);
    const response = await world.app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/broken-links`,
      headers: { cookie: readerCookie },
    });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response)).toBe('vaults_disabled');
  });

  it('the write of a file keeps unrelated bytes and hash semantics', async () => {
    // rewriting the links of other files must not disturb the writer's own
    // optimistic-concurrency contract (V3 rule): stale baseHash still 409
    await write(editorCookie, { parentId: null, name: 'a.md', content: 'see [[b]]\n' });
    const bId = await write(editorCookie, { parentId: null, name: 'b.md', content: 'b one\n' });
    expect(bId.status).toBe(200);
    const bNodeId = await nodeIdByPath(null, 'b.md');
    const conflict = await write(editorCookie, {
      parentId: null,
      name: 'b.md',
      content: 'b two\n',
      baseHash: hashOf('wrong'),
    });
    expect(conflict.status).toBe(409);
    const linkRewrite = await rename(editorCookie, bNodeId, 'bb.md');
    expect(linkRewrite.statusCode).toBe(200);
    const aId = await nodeIdByPath(null, 'a.md');
    expect(await readContent(editorCookie, aId)).toBe('see [[bb]]\n');
  });
});
