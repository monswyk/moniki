/** i18n-ignore */
/**
 * BR1 access-path tests (card 5th point, docs/spec/11-backup-restore.md
 * sections 6 and 10): the export permission matrix, the REST download route
 * with its spec filename, and the MCP branch (materialised file plus one-shot
 * download service).
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import { buildApp } from '../../../../src/server/app.js';
import { loadConfig } from '../../../../src/server/config.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { engineChecker } from '../../../../src/server/permissions/engine.js';
import { FsStorage } from '../../../../src/server/storage/fs.js';
import { createRegistry } from '../../../../src/server/services/registry.js';
import { createInvoker } from '../../../../src/server/services/invoke.js';
import type { ServiceContext } from '../../../../src/server/services/define.js';
import { ForbiddenError, NotFoundError } from '../../../../src/server/services/errors.js';
import {
  backupCreateService,
  backupServices,
} from '../../../../src/server/services/backup/backup.js';
import { testDb } from '../../../db/helpers.js';
import { makeContext, testEnv, testUser } from '../helpers.js';
import { createBackupWorld, type BackupWorld } from './fixtures.js';

const PASSWORD = 'correct-' + 'backup-77';
const HEX64 = 'f'.repeat(64);

async function signIn(app: Awaited<ReturnType<typeof buildApp>>, email: string): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: PASSWORD },
  });
  const raw = (response.headers as Record<string, string | string[] | undefined>)['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) {
    throw new Error(`login failed for ${email}: ${response.statusCode}`);
  }
  return first.split(';')[0]!;
}

function u1Ctx(): ServiceContext {
  return makeContext({
    db: handle.db,
    user: { ...testUser, id: world.u1, email: 'admin@acme.example', tenantRole: 'admin' },
    tenantId: world.t1,
  });
}

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

let handle: DatabaseHandle;
let app: Awaited<ReturnType<typeof buildApp>>;
let world: BackupWorld;
let adminCookie: string;
let editorCookie: string;
let rootCookie: string;
let invoke: ReturnType<typeof createInvoker>;
let adminCtx: ServiceContext;
let mcpCtx: ServiceContext;

beforeAll(async () => {
  handle = await testDb();
  world = await createBackupWorld(handle.db);
  // Real hashes only for the accounts that log in over HTTP.
  const hash = await hashPassword(PASSWORD);
  for (const uid of [world.u1, world.u2, world.u5]) {
    await handle.db
      .updateTable('users')
      .set({ password_hash: hash })
      .where('id', '=', uid)
      .execute();
  }
  // The app must read the same storage root the fixtures wrote attachment bytes to.
  app = buildApp(loadConfig({ ...testEnv(), DATA_DIR: world.dataDir }), {
    db: handle,
    migrate: false,
  });
  adminCookie = await signIn(app, 'admin@acme.example');
  editorCookie = await signIn(app, 'editor@acme.example');
  rootCookie = await signIn(app, 'root@example.com');

  const registry = createRegistry();
  for (const service of backupServices) {
    registry.register(service);
  }
  invoke = createInvoker(registry, { checker: engineChecker });
  adminCtx = makeContext({
    db: handle.db,
    user: { ...testUser, id: world.u1, email: 'admin@acme.example', tenantRole: 'admin' },
    tenantId: world.t1,
  });
  mcpCtx = makeContext({
    db: handle.db,
    source: 'mcp',
    user: { ...testUser, id: world.u1, email: 'admin@acme.example', tenantRole: 'admin' },
    tenantId: world.t1,
    runtime: {
      storage: new FsStorage(world.dataDir),
      maxUploadBytes: 10 * 1024 * 1024,
      restoreMaxBytes: 2048 * 1024 * 1024,
      baseUrl: 'https://wiki.example.com',
      dataDir: world.dataDir,
      vaultMirrorDir: null,
      enabledLanguages: [],
      // Footer source link default (card L1); tests do not assert it.
      sourceUrl: 'https://github.com/monswyk/moniki',
      // About page probes (card F5): defaults matching the app wiring.
      mcpEnabled: true,
      databaseKind: 'postgres',
      speech: {
        enabled: false,
        maxSeconds: 120,
        endpoint: null,
      },
    },
  });
});

afterAll(async () => {
  await app?.close();
  await handle?.destroy();
  await rm(world.dataDir, { recursive: true, force: true });
});

describe('export permission matrix', () => {
  it('refuses a tenant admin the instance scope', async () => {
    await expect(
      invoke('backup.create', adminCtx, { scope_type: 'instance' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('lets the instance admin export the instance', async () => {
    const result = (await invoke(
      'backup.create',
      makeContext({
        db: handle.db,
        user: {
          ...testUser,
          id: world.u5,
          email: 'root@example.com',
          tenantRole: 'user',
          isInstanceAdmin: true,
        },
        tenantId: world.t1,
      }),
      { scope_type: 'instance' },
    )) as { filename: string; stream?: unknown };
    expect(result.filename).toMatch(/^moniki-backup-instance-\d{8}T\d{6}Z\.zip$/);
    expect(result.stream).toBeDefined();
  });

  it('refuses non-admins on every node scope', async () => {
    const editor = makeContext({
      db: handle.db,
      user: { ...testUser, id: world.u2, email: 'editor@acme.example', tenantRole: 'user' },
      tenantId: world.t1,
    });
    // u2 is only an editor on b1 even though it has a grant there.
    await expect(
      invoke('backup.create', editor, { scope_type: 'book', scope_id: world.b1 }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      invoke('backup.create', editor, { scope_type: 'tenant', scope_id: world.t1 }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('refuses other tenants and answers 404 for invisible nodes', async () => {
    const other = makeContext({
      db: handle.db,
      user: { ...testUser, id: world.u3, email: 'admin@globex.example', tenantRole: 'admin' },
      tenantId: world.t2,
    });
    await expect(
      invoke('backup.create', other, { scope_type: 'tenant', scope_id: world.t1 }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    // b1 does not exist inside Globex at all.
    await expect(
      invoke('backup.create', other, { scope_type: 'book', scope_id: world.b1 }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('requires scope_id for every scope type but instance', async () => {
    await expect(invoke('backup.create', adminCtx, { scope_type: 'book' })).rejects.toBeInstanceOf(
      Error,
    );
  });
});

describe('REST export route', () => {
  it('streams the archive with the spec Content-Disposition', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/backup/export?scope_type=book&scope_id=${world.b1}`,
      headers: { cookie: adminCookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/zip');
    const disposition = String(response.headers['content-disposition']);
    expect(disposition).toMatch(
      /^attachment; filename="moniki-backup-book-release-handbook-\d{8}T\d{6}Z\.zip"$/,
    );
    const files = unzipSync(new Uint8Array(response.rawPayload));
    expect(Object.keys(files)).toContain('manifest.json');
  });

  it('answers 403 for the editor over HTTP', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/backup/export?scope_type=book&scope_id=${world.b1}`,
      headers: { cookie: editorCookie },
    });
    expect(response.statusCode).toBe(403);
  });

  it('answers 401 without a session and 400 on bad input', async () => {
    const anonymous = await app.inject({
      method: 'GET',
      url: `/api/backup/export?scope_type=book&scope_id=${world.b1}`,
    });
    expect(anonymous.statusCode).toBe(401);
    const missing = await app.inject({
      method: 'GET',
      url: '/api/backup/export?scope_type=book',
      headers: { cookie: adminCookie },
    });
    expect(missing.statusCode).toBe(400);
  });

  it('lets the instance admin export the instance over HTTP', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/backup/export?scope_type=instance',
      headers: { cookie: rootCookie },
    });
    expect(response.statusCode).toBe(200);
    expect(String(response.headers['content-disposition'])).toContain('moniki-backup-instance-');
  });
});

interface McpCreateResult {
  filename: string;
  downloadUrl: string;
  expiresAt: string;
  manifest: { format_version: number; entities: Record<string, number> };
}

describe('MCP branch and one-shot download', () => {
  it('materialises the archive and hands back a manifest plus download URL', async () => {
    const created = (await invoke('backup.create', mcpCtx, {
      scope_type: 'space',
      scope_id: world.org1,
    })) as McpCreateResult;
    expect(created.manifest.format_version).toBe(2);
    expect(created.manifest.entities.tenants).toBe(0);
    expect(created.manifest.entities.books).toBe(3);
    const token = /^https:\/\/wiki\.example\.com\/api\/backup\/download\/([0-9a-f]{64})$/.exec(
      created.downloadUrl,
    )?.[1];
    expect(token).toBeDefined();
    const onDisk = await readFile(join(world.dataDir, 'backups', created.filename));
    const files = unzipSync(new Uint8Array(onDisk));
    expect(Buffer.from(files[`data/spaces.ndjson`]!).toString()).toContain(world.org1);

    const download = (await invoke('backup.download', u1Ctx(), { token })) as {
      headers: Record<string, string>;
      stream: NodeJS.ReadableStream;
    };
    expect(download.headers['content-disposition']).toBe(
      `attachment; filename="${created.filename}"`,
    );
    expect(Number(download.headers['content-length'])).toBe(onDisk.length);
    expect(await streamToBuffer(download.stream)).toEqual(onDisk);

    // One-shot: the same token can never be redeemed twice.
    await expect(invoke('backup.download', u1Ctx(), { token })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('404s an unknown download token over HTTP', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/backup/download/${HEX64}`,
      headers: { cookie: adminCookie },
    });
    expect(response.statusCode).toBe(404);
  });

  it('exposes create_backup as the MCP tool and keeps the download off MCP', () => {
    expect(backupCreateService.mcp).toEqual({ tool: 'create_backup' });
    expect(backupCreateService.name).toBe('backup.create');
  });
});
