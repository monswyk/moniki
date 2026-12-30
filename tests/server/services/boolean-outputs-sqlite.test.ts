import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../src/server/app.js';
import { resetLoginRateLimiter } from '../../../src/server/auth/services.js';
import { loadConfig } from '../../../src/server/config.js';
import { createDb, type DatabaseHandle } from '../../../src/server/db/index.js';
import { migrateToLatest } from '../../../src/server/db/migrate.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import type { Database } from '../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { testEnv } from './helpers.js';
import { jsonOf, seedNode, seedWorld, signIn, type TestApp } from './vaults/helpers.js';

/**
 * Boolean output shapes on the SQLite dialect (card t_11b727d5).
 *
 * better-sqlite3 returns 0/1 numbers for boolean columns while the whole
 * gate runs on PostgreSQL, where the driver hands real booleans — so every
 * service output that forwarded a raw row boolean passed the gate and would
 * fail its own zod output schema (500 internal_error) on a mode-1 SQLite
 * deployment. The outputs fixed by the card are exercised here over the
 * production SQLite factory: vaults.read_file, vaults.tree, the nodeSummary
 * result of vaults.rename_node, account.get_me and the fonts outputs — the
 * last two also cover the reverse direction, where a shared combination
 * `=== true` check silently hid on that dialect (404 instead of 200).
 */

let handle: DatabaseHandle;
let db: Kysely<Database>;
let app: TestApp;
let world: Awaited<ReturnType<typeof seedWorld>>;
let secretId: string;
let fontId: string;
let cookies: Record<string, string>;

beforeAll(async () => {
  resetLoginRateLimiter();
  const dataDir = await mkdtemp(join(tmpdir(), 'moniki-bool-sqlite-'));
  // production mode-1 shape: an sqlite URL through createDb, migrations with
  // the sqlite column types, the app running over that very same handle
  const config = loadConfig({
    ...testEnv(),
    LOG_LEVEL: 'warn',
    DATABASE_URL: `sqlite:${join(dataDir, 'moniki.db')}`,
    DATA_DIR: dataDir,
  });
  handle = createDb(config);
  db = handle.db;
  await migrateToLatest(db, { kind: 'sqlite' });
  app = buildApp(config, { db: handle, migrate: false });
  world = await seedWorld(db);
  // a protected file (protected flag directly on the node) and one shared
  // custom-font combination owned by the editor, both seeded outside the
  // services so the raw row booleans are the only thing the outputs carry
  secretId = await seedNode(db, world.tenantId, world.vaultId, {
    parentId: world.notesId,
    kind: 'file',
    name: 'secret.md',
    content: 'secret one\n',
    protected: true,
  });
  fontId = newId();
  await scoped(db, world.tenantId)
    .insertInto('custom_fonts', {
      id: fontId,
      owner_user_id: world.editorId,
      name: 'Shared Sans',
      shared: true,
      heading_file: 'heading.woff2',
      body_file: 'body.woff2',
      code_file: null,
      heading_family: 'moniki-shared-heading',
      body_family: 'moniki-shared-body',
      code_family: null,
      created_at: nowMs(),
    })
    .execute();
  cookies = {
    editor: await signIn(app, 'editor@example.com'),
    vaultAdmin: await signIn(app, 'vaultadmin@example.com'),
    reader: await signIn(app, 'reader@example.com'),
  };
}, 120_000);

afterAll(async () => {
  await handle.destroy();
});

interface TreeNode {
  path: string;
  protected: unknown;
}

describe('boolean columns reach service outputs as booleans on SQLite', () => {
  it('vaults.read_file answers 200 with a real boolean protected', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/files/${secretId}`,
      headers: { cookie: cookies.editor },
    });
    // before the coercion this was a 500: the zod output rejected the 1
    expect(response.statusCode).toBe(200);
    const body = jsonOf<Record<string, unknown>>(response);
    expect(typeof body.protected).toBe('boolean');
    expect(body.protected).toBe(true);
    expect(body.name).toBe('secret.md');
  });

  it('vaults.tree answers 200 with schema-valid booleans for every node', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/vaults/${world.vaultId}/tree`,
      headers: { cookie: cookies.editor },
    });
    expect(response.statusCode).toBe(200);
    const nodes = jsonOf<{ nodes: TreeNode[] }>(response).nodes;
    expect(nodes.length).toBeGreaterThan(0);
    for (const node of nodes) {
      expect(typeof node.protected).toBe('boolean');
    }
    const byPath = new Map(nodes.map((node) => [node.path, node.protected]));
    expect(byPath.get('contracts')).toBe(true);
    expect(byPath.get('contracts/archive')).toBe(false);
    expect(byPath.get('notes/secret.md')).toBe(true);
    expect(byPath.get('readme.md')).toBe(false);
  });

  it('vaults.rename_node returns the nodeSummary protected as a boolean', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/vaults/${world.vaultId}/nodes/${secretId}/rename`,
      headers: { cookie: cookies.vaultAdmin },
      payload: { name: 'secret-renamed.md' },
    });
    expect(response.statusCode).toBe(200);
    const body = jsonOf<Record<string, unknown>>(response);
    expect(typeof body.protected).toBe('boolean');
    expect(body.protected).toBe(true);
    expect(body.name).toBe('secret-renamed.md');
  });

  it('account.get_me answers 200 with a real boolean isInstanceAdmin', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/account',
      headers: { cookie: cookies.reader },
    });
    expect(response.statusCode).toBe(200);
    const body = jsonOf<Record<string, unknown>>(response);
    expect(typeof body.isInstanceAdmin).toBe('boolean');
    expect(body.isInstanceAdmin).toBe(false);
  });

  it('fonts.list forwards the shared flag as a real boolean', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/fonts',
      headers: { cookie: cookies.reader },
    });
    expect(response.statusCode).toBe(200);
    const fonts = jsonOf<{ fonts: Record<string, unknown>[] }>(response).fonts;
    const shared = fonts.find((font) => font.id === fontId);
    expect(shared).toBeDefined();
    expect(typeof shared!.shared).toBe('boolean');
    expect(shared!.shared).toBe(true);
    expect(shared!.mine).toBe(false);
  });

  it('a shared combination stays visible to a reader (=== true hid it on 0/1)', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/fonts/css/${fontId}`,
      headers: { cookie: cookies.reader },
    });
    // before the fix the row boolean 1 never equalled true and this was 404
    expect(response.statusCode).toBe(200);
    expect(typeof jsonOf<{ css: unknown }>(response).css).toBe('string');
  });
});
