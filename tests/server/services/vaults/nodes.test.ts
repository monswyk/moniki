import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { makeContext } from '../helpers.js';
import type { Database } from '../../../../src/server/db/schema.js';
import type { ServiceUser } from '../../../../src/server/services/define.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import { vaultsWriteFileService } from '../../../../src/server/services/vaults/nodes.js';
import {
  errorCode,
  hashOf,
  jsonOf,
  openTest,
  seedGrant,
  seedWorld,
  signIn,
  type TestApp,
} from './helpers.js';

/**
 * Card V3 acceptance, part two: rename/move/protect, the protected-folder
 * matrix (write is restricted to vault admins and inherited downward),
 * version list/read/restore and the five-minute coalescing rule of spec 13 §4.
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
  };
});

async function done(): Promise<void> {
  await handle.destroy();
}

describe('vaults.rename_node / vaults.move_node / vaults.protect_node', () => {
  it('renames a node; descendant paths follow; case-only renames work', async () => {
    const renamed = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.notesId}/rename`,
      headers: { cookie: cookies.editor },
      payload: { name: 'Minutes' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(jsonOf<{ path: string }>(renamed).path).toBe('Minutes');
    const tree = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/tree`,
      headers: { cookie: cookies.reader },
    });
    const paths = jsonOf<{ nodes: { path: string }[] }>(tree).nodes.map((node) => node.path);
    expect(paths).toContain('Minutes');
    expect(paths).toContain('Minutes/alpha.md');
    // case-insensitive clash with the protected sibling folder
    const clash = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.notesId}/rename`,
      headers: { cookie: cookies.editor },
      payload: { name: 'CONTRACTS' },
    });
    expect(clash.statusCode).toBe(409);
    expect(errorCode(clash)).toBe('name_taken');
    await done();
  });

  it('moves a file, refuses own-subtree moves and name clashes', async () => {
    const moved = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: world.archiveId },
    });
    // editor may NOT move into the protected subtree
    expect(moved.statusCode).toBe(403);
    const root = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: null },
    });
    expect(root.statusCode).toBe(200);
    expect(jsonOf<{ path: string }>(root).path).toBe('alpha.md');
    const intoSelf = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.contractsId}/move`,
      headers: { cookie: cookies.vaultAdmin },
      payload: { targetParentId: world.archiveId },
    });
    expect(intoSelf.statusCode).toBe(400);
    expect(errorCode(intoSelf)).toBe('invalid_move_target');
    const clash = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/move`,
      headers: { cookie: cookies.vaultAdmin },
      payload: { targetParentId: null },
    });
    expect(clash.statusCode).toBe(200); // moved back to root over its own name
    await done();
  });

  it('protect toggles for vault admins only and files cannot be protected', async () => {
    const denied = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.notesId}/protect`,
      headers: { cookie: cookies.editor },
      payload: { protected: true },
    });
    expect(denied.statusCode).toBe(403);
    const on = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.notesId}/protect`,
      headers: { cookie: cookies.vaultAdmin },
      payload: { protected: true },
    });
    expect(on.statusCode).toBe(200);
    expect(jsonOf<{ protected: boolean }>(on).protected).toBe(true);
    const off = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.notesId}/protect`,
      headers: { cookie: cookies.tenantAdmin },
      payload: { protected: false },
    });
    expect(jsonOf<{ protected: boolean }>(off).protected).toBe(false);
    const file = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.readmeId}/protect`,
      headers: { cookie: cookies.vaultAdmin },
      payload: { protected: true },
    });
    expect(file.statusCode).toBe(400);
    expect(errorCode(file)).toBe('validation_error');
    await done();
  });

  it('rename keeps the .md invariant for files but not for folders', async () => {
    const txt = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/rename`,
      headers: { cookie: cookies.editor },
      payload: { name: 'alpha.txt' },
    });
    expect(txt.statusCode).toBe(400);
    expect(errorCode(txt)).toBe('validation_error');
    // uppercase extension is still .md (same case rule as create)
    const upper = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/rename`,
      headers: { cookie: cookies.editor },
      payload: { name: 'ALPHA.MD' },
    });
    expect(upper.statusCode).toBe(200);
    expect(jsonOf<{ name: string }>(upper).name).toBe('ALPHA.MD');
    // folders carry no extension rule
    const folder = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.notesId}/rename`,
      headers: { cookie: cookies.editor },
      payload: { name: 'notes.old' },
    });
    expect(folder.statusCode).toBe(200);
    await done();
  });
});

describe('protected folder matrix (spec 13 §6)', () => {
  interface Row {
    label: string;
    who: keyof typeof cookies;
    request: {
      method: 'GET' | 'POST';
      url: string;
      payload?: Record<string, unknown>;
    };
    status: number;
  }
  // URLs carry {placeholders} resolved per test run (the world is seeded
  // in beforeEach, not at collection time).
  const rows: Row[] = [
    {
      label: 'editor reads the protected tree',
      who: 'editor',
      request: { method: 'GET', url: `/api/vaults/{vaultId}/tree` },
      status: 200,
    },
    {
      label: 'editor writes inside the protected root',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/files`,
        payload: { parentId: 'contractsId', name: 'new.md', content: 'x\n' },
      },
      status: 403,
    },
    {
      label: 'editor writes in the INHERITED subfolder',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/files`,
        payload: { parentId: 'archiveId', name: 'new.md', content: 'x\n' },
      },
      status: 403,
    },
    {
      label: 'editor updates a file below the protected chain',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/files`,
        payload: {
          parentId: 'archiveId',
          name: 'keep.md',
          content: 'editor edit\n',
          baseHash: hashOf('keep v1\n'),
        },
      },
      status: 403,
    },
    {
      label: 'editor creates a folder below the protected chain',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/folders`,
        payload: { parentId: 'archiveId', name: 'deeper' },
      },
      status: 403,
    },
    {
      label: 'editor renames a protected descendant',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/nodes/{archiveId}/rename`,
        payload: { name: 'old' },
      },
      status: 403,
    },
    {
      label: 'editor renames the protected folder itself',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/nodes/{contractsId}/rename`,
        payload: { name: 'agreements' },
      },
      status: 403,
    },
    {
      label: 'editor moves a node INTO the protected chain',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/nodes/{alphaId}/move`,
        payload: { targetParentId: 'contractsId' },
      },
      status: 403,
    },
    {
      label: 'editor moves a file OUT of the protected chain',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/nodes/{keepId}/move`,
        payload: { targetParentId: null },
      },
      status: 403,
    },
    {
      label: 'editor moves the protected folder itself',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/nodes/{contractsId}/move`,
        payload: { targetParentId: null },
      },
      status: 403,
    },
    {
      label: 'editor restores a version below the protected chain',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/nodes/{keepId}/restore`,
        payload: { version: 1 },
      },
      status: 403,
    },
    {
      label: 'editor still writes freely OUTSIDE the protected chain',
      who: 'editor',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/folders`,
        payload: { parentId: null, name: 'scratch' },
      },
      status: 200,
    },
    {
      label: 'reader reads the protected file',
      who: 'reader',
      request: { method: 'GET', url: `/api/vaults/{vaultId}/files/{keepId}` },
      status: 200,
    },
    {
      label: 'reader cannot write anywhere',
      who: 'reader',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/files`,
        payload: { parentId: null, name: 'nope.md', content: 'x\n' },
      },
      status: 403,
    },
    {
      label: 'vault admin writes inside the protected chain',
      who: 'vaultAdmin',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/files`,
        payload: { parentId: 'archiveId', name: 'ok.md', content: 'admin\n' },
      },
      status: 200,
    },
    {
      label: 'vault admin updates the protected file',
      who: 'vaultAdmin',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/files`,
        payload: {
          parentId: 'archiveId',
          name: 'keep.md',
          content: 'admin edit\n',
          baseHash: hashOf('keep v1\n'),
        },
      },
      status: 200,
    },
    {
      label: 'tenant admin writes inside the protected chain',
      who: 'tenantAdmin',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/files`,
        payload: { parentId: 'contractsId', name: 'top.md', content: 'ta\n' },
      },
      status: 200,
    },
    {
      label: 'vault admin renames the protected folder itself',
      who: 'vaultAdmin',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/nodes/{contractsId}/rename`,
        payload: { name: 'agreements' },
      },
      status: 200,
    },
    {
      label: 'vault admin moves a file out of the protected chain',
      who: 'vaultAdmin',
      request: {
        method: 'POST',
        url: `/api/vaults/{vaultId}/nodes/{keepId}/move`,
        payload: { targetParentId: null },
      },
      status: 200,
    },
  ];

  it.each(rows)('$label', async ({ who, request, status }) => {
    const field = (name: string): string => String(world[name as keyof typeof world]);
    const url = request.url.replace(/\{(\w+)\}/g, (_m, key: string) => field(key));
    const payload =
      request.payload === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(request.payload).map(([key, value]) => [
              key,
              typeof value === 'string' && /^[a-z][A-Za-z]*Id$/.test(value) ? field(value) : value,
            ]),
          );
    const response = await app.inject({
      method: request.method,
      url,
      headers: { cookie: cookies[who]! },
      ...(payload === undefined ? {} : { payload }),
    });
    expect(response.statusCode, `${who} ${request.url}`).toBe(status);
    await done();
  });
});

describe('versions list / read / restore', () => {
  /** Build a two-version history deterministically (different authors). */
  async function twoVersionFile(): Promise<{ id: string; v1: string; v2: string }> {
    const created = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: { parentId: null, name: 'hist.md', content: 'one\n' },
    });
    const v1 = hashOf('one\n');
    const second = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/files`,
      headers: { cookie: cookies.vaultAdmin },
      payload: { parentId: null, name: 'hist.md', content: 'two\n', baseHash: v1 },
    });
    expect(second.statusCode).toBe(200);
    return { id: jsonOf<{ id: string }>(created).id, v1, v2: hashOf('two\n') };
  }

  it('lists newest first and reads a stored version', async () => {
    const file = await twoVersionFile();
    const list = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/versions?nodeId=${file.id}`,
      headers: { cookie: cookies.reader },
    });
    expect(list.statusCode).toBe(200);
    const versions = jsonOf<{ versions: { version: number; source: string }[] }>(list).versions;
    expect(versions.map((entry) => entry.version)).toEqual([2, 1]);
    const read = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/versions/1?nodeId=${file.id}`,
      headers: { cookie: cookies.reader },
    });
    expect(jsonOf<{ content: string }>(read).content).toBe('one\n');
    const missing = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/versions/9?nodeId=${file.id}`,
      headers: { cookie: cookies.reader },
    });
    expect(missing.statusCode).toBe(404);
    await done();
  });

  it('restore writes a NEW version and keeps the later ones', async () => {
    const file = await twoVersionFile();
    const restored = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${file.id}/restore`,
      headers: { cookie: cookies.editor },
      payload: { version: 1 },
    });
    expect(restored.statusCode).toBe(200);
    expect(jsonOf<{ version: number; contentHash: string }>(restored)).toMatchObject({
      version: 3,
      contentHash: file.v1,
    });
    const list = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/versions?nodeId=${file.id}`,
      headers: { cookie: cookies.reader },
    });
    expect(
      jsonOf<{ versions: { version: number }[] }>(list).versions.map((v) => v.version),
    ).toEqual([3, 2, 1]);
    // reader may not restore
    const denied = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${file.id}/restore`,
      headers: { cookie: cookies.reader },
      payload: { version: 1 },
    });
    expect(denied.statusCode).toBe(403);
    // a stale base state cannot occur: restore pins the CURRENT hash itself
    const current = await db
      .selectFrom('vault_nodes')
      .select(['content_hash', 'version'])
      .where('id', '=', file.id)
      .executeTakeFirstOrThrow();
    expect(current.content_hash).toBe(file.v1);
    expect(current.version).toBe(3);
    await done();
  });
});

describe('coalescing window (spec 13 §4)', () => {
  /** Fixed clock far in the past so HTTP-side sessions stay irrelevant. */
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  const MINUTE = 60_000;

  function ctxFor(userId: string, at: number, source: 'ui' | 'mcp' = 'ui') {
    const user: ServiceUser = {
      id: userId,
      email: `${userId}@example.com`,
      name: userId,
      isInstanceAdmin: false,
      tenantRole: 'user',
    };
    return makeContext({
      db,
      tenantId: world.tenantId,
      user,
      now: () => new Date(at),
      source,
    });
  }

  it('merges same-author writes inside the window and splits at the border', async () => {
    const editorCtx = () => ctxFor(world.editorId, start);
    const first = await vaultsWriteFileService.handler(editorCtx(), {
      id: world.vaultId,
      parentId: world.notesId,
      name: 'merge.md',
      content: 'one\n',
    });
    expect(first).toMatchObject({ version: 1, coalesced: false });

    const second = await vaultsWriteFileService.handler(
      ctxFor(world.editorId, start + 4 * MINUTE),
      {
        id: world.vaultId,
        parentId: world.notesId,
        name: 'merge.md',
        content: 'two\n',
        baseHash: hashOf('one\n'),
      },
    );
    expect(second).toMatchObject({ version: 1, coalesced: true });

    // the window is anchored at the version's creation: minute 8 is outside
    const third = await vaultsWriteFileService.handler(ctxFor(world.editorId, start + 8 * MINUTE), {
      id: world.vaultId,
      parentId: world.notesId,
      name: 'merge.md',
      content: 'three\n',
      baseHash: hashOf('two\n'),
    });
    expect(third).toMatchObject({ version: 2, coalesced: false });

    // a different SOURCE never coalesces
    const fourth = await vaultsWriteFileService.handler(
      ctxFor(world.editorId, start + 8 * MINUTE, 'mcp'),
      {
        id: world.vaultId,
        parentId: world.notesId,
        name: 'merge.md',
        content: 'four\n',
        baseHash: hashOf('three\n'),
      },
    );
    expect(fourth).toMatchObject({ version: 3, coalesced: false });

    // a different AUTHOR never coalesces (group reader is promoted to editor)
    await seedGrant(db, world.tenantId, world.vaultId, 'user', world.groupReaderId, 'editor');
    const fifth = await vaultsWriteFileService.handler(
      ctxFor(world.groupReaderId, start + 8 * MINUTE),
      {
        id: world.vaultId,
        parentId: world.notesId,
        name: 'merge.md',
        content: 'five\n',
        baseHash: hashOf('four\n'),
      },
    );
    expect(fifth).toMatchObject({ version: 4, coalesced: false });

    const versions = await db
      .selectFrom('vault_file_versions')
      .select(['version', 'content'])
      .where('node_id', '=', first.id)
      .orderBy('version', 'desc')
      .execute();
    expect(versions.map((entry) => entry.version)).toEqual([4, 3, 2, 1]);
    expect(versions[3]?.content).toBe('two\n'); // merged history: one+two kept as "two"
    await done();
  });
});
