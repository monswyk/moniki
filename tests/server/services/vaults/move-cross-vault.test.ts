import { beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import type { Database } from '../../../../src/server/db/schema.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import {
  errorCode,
  jsonOf,
  openTest,
  seedGrant,
  seedNode,
  seedVault,
  seedWorld,
  signIn,
  type TestApp,
} from './helpers.js';

/**
 * Card V7: the optional `targetVaultId` of vaults.move_node. The node (and
 * its whole subtree) relocates into another vault — the actor needs write
 * access on BOTH sides, the destination root enforces the free-sibling-name
 * rule, and a protected source subtree stays vault-admin-only exactly as for
 * same-vault moves (spec 13 §6).
 */

let handle: DatabaseHandle;
let db: Kysely<Database>;
let app: TestApp;
let world: Awaited<ReturnType<typeof seedWorld>>;
let cookies: { tenantAdmin: string; vaultAdmin: string; editor: string; reader: string };
let destId: string;

beforeEach(async () => {
  resetLoginRateLimiter();
  ({ handle, db, app } = await openTest());
  world = await seedWorld(db);
  // a second live vault in the same tenant (V7's destination side)
  destId = await seedVault(db, world.tenantId, 'team', 'Team', 2048);
  cookies = {
    tenantAdmin: await signIn(app, 'admin@example.com'),
    vaultAdmin: await signIn(app, 'vaultadmin@example.com'),
    editor: await signIn(app, 'editor@example.com'),
    reader: await signIn(app, 'reader@example.com'),
  };
});

async function done(): Promise<void> {
  await handle.destroy();
}

/** Paths of one vault's live tree (breadth-first rows). */
async function treePaths(vaultId: string, cookie: string): Promise<string[]> {
  const tree = await app.inject({
    method: 'GET',
    url: `/api/vaults/${vaultId}/tree`,
    headers: { cookie },
  });
  expect(tree.statusCode).toBe(200);
  return jsonOf<{ nodes: { path: string }[] }>(tree).nodes.map((node) => node.path);
}

describe('vaults.move_node with targetVaultId (card V7)', () => {
  it('lands the node in the destination root and away from the source', async () => {
    await seedGrant(db, world.tenantId, destId, 'user', world.editorId, 'editor');
    const moved = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.readmeId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: null, targetVaultId: destId },
    });
    expect(moved.statusCode).toBe(200);
    expect(jsonOf<{ path: string; parentId: null }>(moved)).toMatchObject({
      path: 'readme.md',
      parentId: null,
    });
    // the row itself belongs to the destination vault now
    const row = await db
      .selectFrom('vault_nodes')
      .select(['vault_id', 'parent_id'])
      .where('id', '=', world.readmeId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ vault_id: destId, parent_id: null });
    expect(await treePaths(world.vaultId, cookies.reader)).not.toContain('readme.md');
    expect(await treePaths(destId, cookies.editor)).toContain('readme.md');
    await done();
  });

  it('relocates a whole subtree (every descendant follows the vault id)', async () => {
    await seedGrant(db, world.tenantId, destId, 'user', world.editorId, 'editor');
    const moved = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.notesId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: null, targetVaultId: destId },
    });
    expect(moved.statusCode).toBe(200);
    const destTree = await treePaths(destId, cookies.editor);
    expect(destTree).toContain('notes');
    expect(destTree).toContain('notes/alpha.md');
    const sourceTree = await treePaths(world.vaultId, cookies.reader);
    expect(sourceTree).not.toContain('notes');
    expect(sourceTree).not.toContain('notes/alpha.md');
    const vaultIds = await db
      .selectFrom('vault_nodes')
      .select(['id', 'vault_id'])
      .where('id', 'in', [world.notesId, world.alphaId])
      .execute();
    expect(vaultIds.map((entry) => entry.vault_id)).toEqual([destId, destId]);
    await done();
  });

  it('denies the move when the caller cannot write in the destination vault', async () => {
    // no grant at all on the destination
    const ungranted = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: null, targetVaultId: destId },
    });
    expect(ungranted.statusCode).toBe(403);
    // a reader grant on the destination is still not a write
    await seedGrant(db, world.tenantId, destId, 'user', world.editorId, 'reader');
    const asReader = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: null, targetVaultId: destId },
    });
    expect(asReader.statusCode).toBe(403);
    // unchanged on the source side: nothing moved during the refusals
    expect(await treePaths(world.vaultId, cookies.reader)).toContain('notes/alpha.md');
    // the same call succeeds once the editor also holds editor on the destination
    await seedGrant(db, world.tenantId, destId, 'user', world.editorId, 'editor');
    const granted = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: null, targetVaultId: destId },
    });
    expect(granted.statusCode).toBe(200);
    expect(jsonOf<{ path: string }>(granted).path).toBe('alpha.md');
    await done();
  });

  it('answers name_taken for a clash in the destination root', async () => {
    await seedGrant(db, world.tenantId, destId, 'user', world.editorId, 'editor');
    // case-insensitive sibling in the destination root (spec 13 §3)
    await seedNode(db, world.tenantId, destId, {
      parentId: null,
      kind: 'file',
      name: 'ALPHA.md',
      content: 'other alpha\n',
    });
    const clash = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: null, targetVaultId: destId },
    });
    expect(clash.statusCode).toBe(409);
    expect(errorCode(clash)).toBe('name_taken');
    // the node stayed in the source vault
    const row = await db
      .selectFrom('vault_nodes')
      .select('vault_id')
      .where('id', '=', world.alphaId)
      .executeTakeFirstOrThrow();
    expect(row.vault_id).toBe(world.vaultId);
    // without the clash the identical move goes through
    await seedNode(db, world.tenantId, destId, { parentId: null, kind: 'folder', name: 'inbox' });
    const folderTarget = await db
      .selectFrom('vault_nodes')
      .select('id')
      .where('vault_id', '=', destId)
      .where('name', '=', 'inbox')
      .executeTakeFirstOrThrow();
    const moved = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: folderTarget.id, targetVaultId: destId },
    });
    expect(moved.statusCode).toBe(200);
    expect(jsonOf<{ path: string }>(moved).path).toBe('inbox/alpha.md');
    await done();
  });

  it('keeps a protected source subtree admin-only across vaults', async () => {
    await seedGrant(db, world.tenantId, destId, 'user', world.editorId, 'editor');
    await seedGrant(db, world.tenantId, destId, 'user', world.vaultAdminId, 'editor');
    // editor: the source chain is protected -> 403 even with write on both sides
    const denied = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.keepId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: null, targetVaultId: destId },
    });
    expect(denied.statusCode).toBe(403);
    expect(await treePaths(world.vaultId, cookies.reader)).toContain('contracts/archive/keep.md');
    // vault admin owns the protected chain and may move it into the other vault
    const allowed = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.keepId}/move`,
      headers: { cookie: cookies.vaultAdmin },
      payload: { targetParentId: null, targetVaultId: destId },
    });
    expect(allowed.statusCode).toBe(200);
    expect(jsonOf<{ path: string }>(allowed).path).toBe('keep.md');
    expect(await treePaths(destId, cookies.vaultAdmin)).toContain('keep.md');
    expect(await treePaths(world.vaultId, cookies.reader)).not.toContain(
      'contracts/archive/keep.md',
    );
    await done();
  });

  it('answers not_found for a foreign or missing destination vault', async () => {
    const missing = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: null, targetVaultId: 'does-not-exist' },
    });
    expect(missing.statusCode).toBe(404);
    // the foreign tenant's vault is not even visible as a destination
    const foreignVault = await seedVault(db, world.otherTenantId, 'secret', 'Secret');
    const foreign = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${world.alphaId}/move`,
      headers: { cookie: cookies.tenantAdmin },
      payload: { targetParentId: null, targetVaultId: foreignVault },
    });
    expect(foreign.statusCode).toBe(404);
    expect(errorCode(foreign)).toBe('not_found');
    await done();
  });
});
