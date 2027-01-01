import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../src/server/app.js';
import { loadConfig } from '../../../../src/server/config.js';
import {
  MIRROR_MARKER_FILE,
  mirrorSegmentName,
  syncVaultMirror,
} from '../../../../src/server/services/vaults/mirror.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Kysely } from 'kysely';
import type { Database } from '../../../../src/server/db/schema.js';
import { testEnv } from '../helpers.js';
import {
  jsonOf,
  openTest,
  seedNode,
  seedVault,
  seedWorld,
  signIn,
  type TestApp,
} from './helpers.js';

/**
 * Card V12: the read-only folder mirror. Every scenario of the card's test
 * list runs through the real HTTP services against a real temporary mirror
 * directory: create, change, rename, move, delete, attachment, restart,
 * foreign file, missing marker, folder not writable, full comparison, path
 * tricks, two vaults — plus the 5-second promise and the off switch.
 */

let handle: DatabaseHandle;
let db: Kysely<Database>;
let app: TestApp;
let mirrorDir: string;
let cookies: { admin: string; editor: string };
let tenantId: string;
let vaultId: string;

/** Files below the shared tenant folder of tenant "main". */
function mirrorPath(...segments: string[]): string {
  return join(mirrorDir, 'main', ...segments);
}

async function readMirrored(...segments: string[]): Promise<Buffer> {
  return readFile(mirrorPath('Notes', ...segments));
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path, { bigint: false });
    return true;
  } catch {
    return false;
  }
}

/** The same pass the debounced trigger runs — awaited so tests stay fast. */
async function syncNow(): Promise<void> {
  await syncVaultMirror(tenantId, vaultId, false);
}

async function mirrorState() {
  return db
    .selectFrom('vault_mirror_state')
    .select(['enabled', 'status', 'last_copy_at', 'last_error', 'foreign_changes', 'replaced_json'])
    .where('vault_id', '=', vaultId)
    .executeTakeFirst();
}

async function setMirror(vault: string, enabled: boolean, cookie?: string) {
  return app.inject({
    method: 'POST',
    url: '/api/vaults/mirror',
    headers: { cookie: cookie ?? cookies.admin },
    payload: { vault, enabled },
  });
}

async function writeBody(parentId: string | null, name: string, content: string) {
  return app.inject({
    method: 'POST',
    url: `/api/vaults/${vaultId}/files`,
    headers: { cookie: cookies.editor },
    payload: { parentId, name, content },
  });
}

async function waitFor(probe: () => Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await probe()) {
      return;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error('condition not met within budget');
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

beforeAll(async () => {
  mirrorDir = await mkdtemp(join(tmpdir(), 'moniki-mirror-'));
  const world = await openTest({ VAULT_MIRROR_DIR: mirrorDir });
  handle = world.handle;
  db = world.db;
  app = world.app;
  const seeded = await seedWorld(db);
  tenantId = seeded.tenantId;
  vaultId = seeded.vaultId;
  // the tenant admin becomes an instance admin: the switch is instance work
  await db
    .updateTable('users')
    .set({ is_instance_admin: true })
    .where('email', '=', 'admin@example.com')
    .execute();
  cookies = {
    admin: await signIn(app, 'admin@example.com'),
    editor: await signIn(app, 'editor@example.com'),
  };
});

afterAll(async () => {
  await app.close();
  await handle.destroy();
});

describe('folder mirror (card V12)', () => {
  it('copies created files and the marker on the first pass', async () => {
    // pre-existing empty target: the marker may be created there (task 4)
    await mkdir(mirrorPath('Notes'), { recursive: true });
    const enable = await setMirror(vaultId, true);
    expect(enable.statusCode).toBe(200);
    expect(jsonOf<{ mirror: { enabled: boolean; status: string } }>(enable).mirror).toMatchObject({
      enabled: true,
      status: 'ok',
    });
    // the seeded world file readme.md is mirrored with exact bytes
    expect((await readMirrored('readme.md')).toString()).toBe('# Readme\n');
    expect((await readMirrored('notes', 'alpha.md')).toString()).toBe('alpha one\n');
    const marker = JSON.parse(
      (await readFile(mirrorPath('Notes', MIRROR_MARKER_FILE))).toString(),
    ) as Record<string, unknown>;
    expect(JSON.stringify(marker)).toContain(vaultId);
  });

  it('writes a created file within five seconds without manual sync', async () => {
    const created = await writeBody(null, 'topic.md', 'topic v1\n');
    expect(created.statusCode).toBe(200);
    // real debounce path: no syncNow() call here, only the live trigger
    await waitFor(async () => {
      try {
        return (await readMirrored('topic.md')).toString() === 'topic v1\n';
      } catch {
        return false;
      }
    }, 4900);
  });

  it('follows change, rename, move and delete', async () => {
    const created = jsonOf<{ id: string }>(await writeBody(null, 'temp.md', 'temp v1\n'));
    await syncNow();
    expect((await readMirrored('temp.md')).toString()).toBe('temp v1\n');
    // change: an update must name the hash it builds on (spec 13 section 5)
    const got = jsonOf<{ contentHash: string }>(
      await app.inject({
        method: 'GET',
        url: `/api/vaults/${vaultId}/files/${created.id}`,
        headers: { cookie: cookies.editor },
      }),
    );
    const updated = await app.inject({
      method: 'POST',
      url: `/api/vaults/${vaultId}/files`,
      headers: { cookie: cookies.editor },
      payload: { parentId: null, name: 'temp.md', content: 'temp v2\n', baseHash: got.contentHash },
    });
    expect(updated.statusCode).toBe(200);
    await syncNow();
    expect((await readMirrored('temp.md')).toString()).toBe('temp v2\n');
    // rename
    await app.inject({
      method: 'POST',
      url: `/api/vaults/${vaultId}/nodes/${created.id}/rename`,
      headers: { cookie: cookies.editor },
      payload: { name: 'renamed.md' },
    });
    await syncNow();
    expect(await exists(mirrorPath('Notes', 'temp.md'))).toBe(false);
    expect((await readMirrored('renamed.md')).toString()).toBe('temp v2\n');
    // move into the notes/ folder
    const nodes = await db
      .selectFrom('vault_nodes')
      .select('id')
      .where('vault_id', '=', vaultId)
      .where('name', '=', 'notes')
      .executeTakeFirstOrThrow();
    await app.inject({
      method: 'POST',
      url: `/api/vaults/${vaultId}/nodes/${created.id}/move`,
      headers: { cookie: cookies.editor },
      payload: { targetParentId: nodes.id },
    });
    await syncNow();
    expect(await exists(mirrorPath('Notes', 'renamed.md'))).toBe(false);
    expect((await readMirrored('notes', 'renamed.md')).toString()).toBe('temp v2\n');
    // delete: the mirrored file goes away, the empty folder stays alive
    await app.inject({
      method: 'DELETE',
      url: `/api/vaults/${vaultId}/nodes/${created.id}`,
      headers: { cookie: cookies.editor },
    });
    await syncNow();
    expect(await exists(mirrorPath('Notes', 'notes', 'renamed.md'))).toBe(false);
  });

  it('mirrors attachment bytes exactly and removes them on delete', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const boundary = '----monikiMirrorBoundary';
    const head = Buffer.from(
      `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="file"; filename="photo.bin"\r\n' +
        'Content-Type: application/octet-stream\r\n\r\n',
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const upload = await app.inject({
      method: 'POST',
      url: `/api/vaults/${vaultId}/attachments`,
      headers: {
        cookie: cookies.editor,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: Buffer.concat([head, bytes, tail]),
    });
    expect(upload.statusCode).toBe(200);
    const node = jsonOf<{ id: string }>(upload);
    await syncNow();
    expect((await readMirrored('photo.bin')).equals(bytes)).toBe(true);
    await app.inject({
      method: 'DELETE',
      url: `/api/vaults/${vaultId}/nodes/${node.id}`,
      headers: { cookie: cookies.editor },
    });
    await syncNow();
    expect(await exists(mirrorPath('Notes', 'photo.bin'))).toBe(false);
  });

  it('full comparison overwrites foreign changes and counts them', async () => {
    await writeFile(mirrorPath('Notes', 'readme.md'), 'hand edit\n');
    // a foreign file that Moniki never indexed: kept, never deleted
    await writeFile(mirrorPath('Notes', 'foreign.txt'), 'not mine\n');
    await syncVaultMirror(tenantId, vaultId, true);
    expect((await readMirrored('readme.md')).toString()).toBe('# Readme\n');
    expect((await readMirrored('foreign.txt')).toString()).toBe('not mine\n');
    const state = await mirrorState();
    expect(state?.status).toBe('ok');
    expect(state?.foreign_changes ?? 0).toBeGreaterThan(0);
  });

  it('replaces impossible names and lists them (task 6)', () => {
    expect(mirrorSegmentName('con.md')).toBe('~con.md');
    expect(mirrorSegmentName('dots.')).toBe('dots');
    expect(mirrorSegmentName('weird: name')).toBe('weird~ name');
    expect(mirrorSegmentName('trailing ')).toBe('trailing');
    expect(mirrorSegmentName('aux')).toBe('~aux');
  });

  it('mirrors reserved names and refuses path tricks over HTTP', async () => {
    const reserved = await writeBody(null, 'con.md', 'reserved\n');
    expect(reserved.statusCode).toBe(200);
    await syncNow();
    expect((await readMirrored('~con.md')).toString()).toBe('reserved\n');
    expect(String((await mirrorState())?.replaced_json)).toContain('con.md');
    // a name with a slash is refused by the service, so no escape exists
    const trick = await writeBody(null, '../escape.md', 'nope\n');
    expect(trick.statusCode).toBe(400);
    expect(await exists(join(mirrorDir, 'escape.md'))).toBe(false);
  });

  it('never touches a foreign folder without marker (task 4)', async () => {
    const blockedId = await seedVault(db, tenantId, 'blocked', 'Blocked');
    await mkdir(mirrorPath('Blocked'), { recursive: true });
    await writeFile(mirrorPath('Blocked', 'foreign.txt'), 'keep me\n');
    const enable = await setMirror(blockedId, true);
    expect(enable.statusCode).toBe(200);
    const body = jsonOf<{ mirror: { status: string; lastError: string | null } }>(enable);
    expect(body.mirror.status).toBe('error');
    expect(body.mirror.lastError).toContain('marker');
    expect((await readFile(mirrorPath('Blocked', 'foreign.txt'))).toString()).toBe('keep me\n');
  });

  it('reports a broken folder path as a visible error without crashing', async () => {
    const brokenId = await seedVault(db, tenantId, 'brokenpath', 'BrokenPath');
    // a plain file sits where the vault folder would be created
    await writeFile(mirrorPath('BrokenPath'), 'in the way\n');
    const enable = await setMirror(brokenId, true);
    expect(enable.statusCode).toBe(200);
    const body = jsonOf<{ mirror: { status: string; lastError: string | null } }>(enable);
    expect(['error', 'unreachable']).toContain(body.mirror.status);
    expect(body.mirror.lastError).not.toBeNull();
    // still serving: the shared vault keeps working
    const after = await writeBody(null, 'after.md', 'fine\n');
    expect(after.statusCode).toBe(200);
  });

  it('keeps two vaults in separate folders with separate indexes', async () => {
    const secondId = await seedVault(db, tenantId, 'second', 'Second');
    const secondNotes = await seedNode(db, tenantId, secondId, {
      parentId: null,
      kind: 'folder',
      name: 'notes',
    });
    const betaId = await seedNode(db, tenantId, secondId, {
      parentId: null,
      kind: 'file',
      name: 'beta.md',
      content: 'beta\n',
    });
    await seedNode(db, tenantId, secondId, {
      parentId: secondNotes,
      kind: 'file',
      name: 'gamma.md',
      content: 'gamma\n',
    });
    const enable = await setMirror(secondId, true);
    expect(jsonOf<{ mirror: { status: string } }>(enable).mirror.status).toBe('ok');
    expect(await exists(mirrorPath('Second', MIRROR_MARKER_FILE))).toBe(true);
    expect((await readFile(mirrorPath('Second', 'beta.md'))).toString()).toBe('beta\n');
    expect((await readFile(mirrorPath('Second', 'notes', 'gamma.md'))).toString()).toBe('gamma\n');
    // the first vault's folder keeps exactly its own files
    expect((await readMirrored('readme.md')).toString()).toBe('# Readme\n');
    expect(await exists(mirrorPath('Second', 'readme.md'))).toBe(false);
    expect(await exists(mirrorPath('Notes', 'beta.md'))).toBe(false);
    // deleting in the second vault must not reach into the first one
    await app.inject({
      method: 'DELETE',
      url: `/api/vaults/${secondId}/nodes/${betaId}`,
      headers: { cookie: cookies.admin },
    });
    await syncVaultMirror(tenantId, secondId, false);
    expect(await exists(mirrorPath('Second', 'beta.md'))).toBe(false);
    expect((await readMirrored('readme.md')).toString()).toBe('# Readme\n');
  });

  it('switching off stops writing and leaves the files (task 7)', async () => {
    const off = await setMirror(vaultId, false);
    expect(jsonOf<{ mirror: { enabled: boolean } }>(off).mirror.enabled).toBe(false);
    const before = (await readMirrored('readme.md')).toString();
    await writeBody(null, 'afteroff.md', 'not mirrored\n');
    await syncNow();
    expect(await exists(mirrorPath('Notes', 'afteroff.md'))).toBe(false);
    expect((await readMirrored('readme.md')).toString()).toBe(before);
    // and back on: everything is there again
    await setMirror(vaultId, true);
    expect((await readMirrored('readme.md')).toString()).toBe('# Readme\n');
  });

  it('restarts over the same folder: startup pass repairs foreign edits', async () => {
    // this test owns the module singleton: it must run before the last test
    await writeFile(mirrorPath('Notes', 'readme.md'), 'broken while offline\n');
    const second = buildApp(loadConfig({ ...testEnv(), VAULT_MIRROR_DIR: mirrorDir }), {
      db: handle,
      migrate: false,
    });
    try {
      // the startup comparison runs immediately: wait for the repair
      await waitFor(async () => {
        try {
          return (await readMirrored('readme.md')).toString() === '# Readme\n';
        } catch {
          return false;
        }
      }, 4000);
    } finally {
      await second.close();
    }
  });

  it('without VAULT_MIRROR_DIR the switch reports a conflict (task 1)', async () => {
    // owns the singleton as well: this test closes the mirror world's handle
    const plain = await openTest();
    try {
      const seeded = await seedWorld(plain.db);
      await plain.db
        .updateTable('users')
        .set({ is_instance_admin: true })
        .where('email', '=', 'admin@example.com')
        .execute();
      const cookie = await signIn(plain.app, 'admin@example.com');
      const response = await plain.app.inject({
        method: 'POST',
        url: '/api/vaults/mirror',
        headers: { cookie },
        payload: { vault: seeded.vaultId, enabled: true },
      });
      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe('conflict');
    } finally {
      await plain.app.close();
    }
  });
});
