import { beforeEach, describe, expect, it } from 'vitest';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import {
  errorCode,
  jsonOf,
  openTest,
  seedGrant,
  seedVault,
  seedWorld,
  setVaultsEnabled,
  signIn,
  type TestApp,
} from './helpers.js';

/**
 * The Settings > Vaults overview (`vaults.overview`, GET /api/vaults/overview):
 * live file counts, the last change per vault with its author's display name,
 * and the direct user grants without tenant admins. Tenant administration
 * only; every case of the shared world runs through the HTTP route so the
 * static path is proven against the `/api/vaults/:id` neighbours.
 */

/** Stamps in 2100: reliably newer than every seeded row's `nowMs()`. */
const T1 = Date.UTC(2100, 0, 1);
const T2 = Date.UTC(2100, 0, 2);

const iso = (ms: number): string => new Date(ms).toISOString();

interface Row {
  id: string;
  key: string;
  name: string;
  fileCount: number;
  lastChangeAt: string | null;
  lastChangeBy: string | null;
  lastChangeByName: string | null;
  agents: { id: string; name: string }[];
}

type World = Awaited<ReturnType<typeof openTest>> & Awaited<ReturnType<typeof seedWorld>>;

let world: World;
let adminCookie: string;
let editorCookie: string;

beforeEach(async () => {
  const t = await openTest();
  const seeded = await seedWorld(t.db);
  world = { ...t, ...seeded };
  adminCookie = await signIn(t.app, 'admin@example.com');
  editorCookie = await signIn(t.app, 'editor@example.com');
});

function requestOverview(cookie: string) {
  return world.app.inject({ method: 'GET', url: '/api/vaults/overview', headers: { cookie } });
}

async function overviewRows(cookie: string): Promise<Row[]> {
  const response = await requestOverview(cookie);
  expect(response.statusCode).toBe(200);
  return jsonOf<{ vaults: Row[] }>(response).vaults;
}

function rowOf(rows: Row[], id: string): Row {
  const row = rows.find((candidate) => candidate.id === id);
  if (row === undefined) {
    throw new Error(`no overview row for vault ${id}`);
  }
  return row;
}

async function changeNode(nodeId: string, stamp: number, authorId: string | null): Promise<void> {
  await scoped(world.db, world.tenantId)
    .updateTable('vault_nodes')
    .set({ updated_at: stamp, updated_by: authorId })
    .where('id', '=', nodeId)
    .execute();
}

async function trashNode(nodeId: string): Promise<void> {
  await scoped(world.db, world.tenantId)
    .updateTable('vault_nodes')
    .set({ deleted_at: T1 })
    .where('id', '=', nodeId)
    .execute();
}

describe('vaults.overview (Settings > Vaults)', () => {
  it('counts live files and attachments — folders and trashed nodes excluded', async () => {
    const before = rowOf(await overviewRows(adminCookie), world.vaultId);
    expect(before).toMatchObject({ key: 'notes', name: 'Notes', fileCount: 3 });
    // trashing one file and one folder leaves the 2 remaining live files
    await trashNode(world.keepId);
    await trashNode(world.notesId);
    const after = rowOf(await overviewRows(adminCookie), world.vaultId);
    expect(after.fileCount).toBe(2);
  });

  it('last change comes from the newest live node and names its author', async () => {
    await changeNode(world.readmeId, T1, world.readerId);
    await changeNode(world.alphaId, T2, world.editorId);
    await changeNode(world.keepId, T1, world.vaultAdminId);
    const row = rowOf(await overviewRows(adminCookie), world.vaultId);
    expect(row).toMatchObject({
      lastChangeAt: iso(T2),
      lastChangeBy: world.editorId,
      lastChangeByName: 'Editor',
    });
  });

  it('an empty vault falls back to its own row and keeps the list order', async () => {
    const emptyId = await seedVault(world.db, world.tenantId, 'inbox', 'Inbox', 512);
    await scoped(world.db, world.tenantId)
      .updateTable('vaults')
      .set({ updated_at: T1, updated_by: world.readerId })
      .where('id', '=', emptyId)
      .execute();
    const rows = await overviewRows(adminCookie);
    // same order as vaults.list: by position, so the 512 vault comes first
    expect(rows.map((row) => row.id)).toEqual([emptyId, world.vaultId]);
    expect(rows[0]).toMatchObject({
      fileCount: 0,
      lastChangeAt: iso(T1),
      lastChangeBy: world.readerId,
      lastChangeByName: 'Reader',
      agents: [],
    });
  });

  it('agents lists direct user grants sorted and excludes tenant admins', async () => {
    // an explicit grant does not make the tenant admin an agent of the page
    await seedGrant(world.db, world.tenantId, world.vaultId, 'user', world.tenantAdminId, 'admin');
    const row = rowOf(await overviewRows(adminCookie), world.vaultId);
    expect(row.agents).toEqual([
      { id: world.editorId, name: 'Editor' },
      { id: world.readerId, name: 'Reader' },
      { id: world.vaultAdminId, name: 'Vault Admin' },
    ]);
    expect(row.agents.map((agent) => agent.id)).not.toContain(world.tenantAdminId);
  });

  it('a plain tenant member is refused', async () => {
    const denied = await requestOverview(editorCookie);
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied)).toBe('forbidden');
  });

  it('answers vaults_disabled while the tenant switch is off', async () => {
    await setVaultsEnabled(world.db, world.tenantId, false);
    const disabled = await requestOverview(adminCookie);
    expect(disabled.statusCode).toBe(403);
    expect(errorCode(disabled)).toBe('vaults_disabled');
  });

  it('a soft-deleted vault has no row', async () => {
    await scoped(world.db, world.tenantId)
      .updateTable('vaults')
      .set({ deleted_at: T1 })
      .where('id', '=', world.vaultId)
      .execute();
    expect(await overviewRows(adminCookie)).toEqual([]);
  });

  it('the static overview path wins over the /api/vaults/:id routes', async () => {
    // hitting a :id route with `overview` as the vault id would answer 404
    // not_found; `fileCount` exists only on the overview rows
    const response = await requestOverview(adminCookie);
    expect(response.statusCode).toBe(200);
    const body = jsonOf<{ vaults: Row[] }>(response);
    expect(body.vaults).not.toHaveLength(0);
    expect(typeof body.vaults[0]!.fileCount).toBe('number');
  });
});
