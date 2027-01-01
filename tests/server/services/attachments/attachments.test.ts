import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, ObjectRole, TenantRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { engineChecker } from '../../../../src/server/permissions/engine.js';
import { FsStorage } from '../../../../src/server/storage/fs.js';
import { createRegistry } from '../../../../src/server/services/registry.js';
import { createInvoker } from '../../../../src/server/services/invoke.js';
import type { ServiceContext } from '../../../../src/server/services/define.js';
import {
  attachmentServices,
  sanitizeFilename,
} from '../../../../src/server/services/attachments/attachments.js';
import { testDb } from '../../../db/helpers.js';
import { makeContext, testEnv, testUser } from '../helpers.js';

const PASSWORD = 'correct-' + 'horse-22';

/** A byte-identical-to-real minimal PNG header; `file-type` detects it. */
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0,
  0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
]);
const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
);

interface AttachmentJson {
  id: string;
  pageId: string;
  filename: string;
  mime: string;
  size: number;
}

/** Opens a migrated database plus an app over it with a private DATA_DIR. */
async function openTest(extraEnv: Record<string, string> = {}) {
  const handle: DatabaseHandle = await testDb();
  const dataDir = await mkdtemp(join(tmpdir(), 'moniki-attachments-'));
  const app = buildApp(loadConfig({ ...testEnv(), DATA_DIR: dataDir, ...extraEnv }), {
    db: handle,
    migrate: false,
  });
  return { handle, db: handle.db, app, dataDir };
}

type TestApp = Awaited<ReturnType<typeof openTest>>['app'];

async function seedTenant(db: Kysely<Database>, key: string): Promise<string> {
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

async function seedUser(db: Kysely<Database>, email: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name: email,
      password_hash: await hashPassword(PASSWORD),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedMembership(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
  role: TenantRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

async function seedNode(
  db: Kysely<Database>,
  tenantId: string,
): Promise<{ bookId: string; projectId: string }> {
  const projectId = newId();
  const spaceId = newId();
  await scoped(db, tenantId)
    .insertInto('spaces', {
      id: spaceId,
      key: `org-${projectId.slice(0, 8)}`,
      name: 'Org',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id: projectId,
      space_id: spaceId,
      key: `proj-${projectId.slice(0, 8)}`,
      name: 'Project',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  const bookId = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id: bookId,
      project_id: projectId,
      name: 'Book',
      position: 1024,
      is_public: false,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return { bookId, projectId };
}

async function seedPage(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  options: { status?: 'draft' | 'published'; title?: string } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('pages', {
      id,
      book_id: bookId,
      chapter_id: null,
      parent_page_id: null,
      title: options.title ?? 'Seeded page',
      slug: `page-${id.slice(0, 8)}`,
      content_json: '{"type":"doc","content":[]}',
      version: 1,
      status: options.status ?? 'published',
      position: 1024,
      deleted_at: null,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedGrant(
  db: Kysely<Database>,
  tenantId: string,
  objectId: string,
  userId: string,
  role: ObjectRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('permissions', {
      id: newId(),
      object_type: 'book',
      object_id: objectId,
      principal_type: 'user',
      principal_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

/** Signs in and hands back the ready-to-use Cookie request header. */
async function signIn(app: TestApp, email: string): Promise<string> {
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

/** Hand-rolled single-file multipart body (no form-data dependency). */
function multipartFile(filename: string, contentType: string, bytes: Buffer) {
  const boundary = '----monikiAttachmentTestBoundary';
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, bytes, tail]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

interface World {
  handle: DatabaseHandle;
  db: Kysely<Database>;
  app: TestApp;
  dataDir: string;
  tenantId: string;
  bookId: string;
  pageId: string;
  draftPageId: string;
  editorCookie: string;
  readerCookie: string;
  outsiderCookie: string;
  editorId: string;
}

async function seedWorld(extraEnv: Record<string, string> = {}): Promise<World> {
  const t = await openTest(extraEnv);
  const tenantId = await seedTenant(t.db, 'alpha');
  const otherTenantId = await seedTenant(t.db, 'beta');
  const { bookId } = await seedNode(t.db, tenantId);
  const pageId = await seedPage(t.db, tenantId, bookId);
  const draftPageId = await seedPage(t.db, tenantId, bookId, {
    status: 'draft',
    title: 'Draft page',
  });
  const editorId = await seedUser(t.db, 'editor@example.com');
  const readerId = await seedUser(t.db, 'reader@example.com');
  const outsiderId = await seedUser(t.db, 'outsider@example.com');
  await seedMembership(t.db, tenantId, editorId, 'user');
  await seedMembership(t.db, tenantId, readerId, 'user');
  await seedMembership(t.db, otherTenantId, outsiderId, 'user');
  await seedGrant(t.db, tenantId, bookId, editorId, 'editor');
  await seedGrant(t.db, tenantId, bookId, readerId, 'reader');
  const editorCookie = await signIn(t.app, 'editor@example.com');
  const readerCookie = await signIn(t.app, 'reader@example.com');
  const outsiderCookie = await signIn(t.app, 'outsider@example.com');
  return {
    ...t,
    tenantId,
    bookId,
    pageId,
    draftPageId,
    editorCookie,
    readerCookie,
    outsiderCookie,
    editorId,
  };
}

async function upload(
  world: World,
  pageId: string,
  cookie: string,
  filename: string,
  contentType: string,
  bytes: Buffer,
) {
  const part = multipartFile(filename, contentType, bytes);
  return world.app.inject({
    method: 'POST',
    url: `/api/pages/${pageId}/attachments`,
    headers: { ...part.headers, cookie },
    payload: part.payload,
  });
}

beforeEach(() => {
  resetLoginRateLimiter();
});

describe('attachments over HTTP', () => {
  let world: World;

  beforeEach(async () => {
    world = await seedWorld();
  });

  afterEach(async () => {
    await world.handle.destroy();
    await rm(world.dataDir, { recursive: true, force: true });
  });

  async function storagePathOf(attachmentId: string): Promise<string> {
    const row = await world.db
      .selectFrom('attachments')
      .select(['storage_key'])
      .where('id', '=', attachmentId)
      .executeTakeFirst();
    if (row === undefined) {
      throw new Error('attachment row is gone');
    }
    return join(world.dataDir, 'files', row.storage_key);
  }

  it('runs the full upload → list → get → delete lifecycle', async () => {
    const created = await upload(
      world,
      world.pageId,
      world.editorCookie,
      'diagram.png',
      'image/png',
      PNG,
    );
    expect(created.statusCode).toBe(200);
    const attachment = created.json() as AttachmentJson;
    expect(attachment).toMatchObject({
      pageId: world.pageId,
      filename: 'diagram.png',
      mime: 'image/png',
      size: PNG.length,
    });

    const list = await world.app.inject({
      method: 'GET',
      url: `/api/pages/${world.pageId}/attachments`,
      headers: { cookie: world.editorCookie },
    });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { attachments: AttachmentJson[] }).attachments).toEqual([attachment]);

    const fetched = await world.app.inject({
      method: 'GET',
      url: `/api/attachments/${attachment.id}/diagram.png`,
      headers: { cookie: world.readerCookie },
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.headers['content-type']).toBe('image/png');
    expect(fetched.headers['content-disposition']).toBe(
      `inline; filename="diagram.png"; filename*=UTF-8''diagram.png`,
    );
    expect(fetched.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(fetched.headers['x-content-type-options']).toBe('nosniff');
    expect(fetched.rawPayload.equals(PNG)).toBe(true);

    // The book cover pointing at the row is cleared when the row goes away.
    await world.db
      .updateTable('books')
      .set({ cover_attachment_id: attachment.id })
      .where('id', '=', world.bookId)
      .execute();
    const filePath = await storagePathOf(attachment.id);

    const removed = await world.app.inject({
      method: 'DELETE',
      url: `/api/attachments/${attachment.id}`,
      headers: { cookie: world.editorCookie },
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ id: attachment.id });

    const cover = await world.db
      .selectFrom('books')
      .select('cover_attachment_id')
      .where('id', '=', world.bookId)
      .executeTakeFirst();
    expect(cover?.cover_attachment_id).toBeNull();

    const gone = await world.app.inject({
      method: 'GET',
      url: `/api/attachments/${attachment.id}/diagram.png`,
      headers: { cookie: world.readerCookie },
    });
    expect(gone.statusCode).toBe(404);
    // Last row referenced the key, so the stored file is gone as well.
    await expect(readFile(filePath)).rejects.toThrow();
  });

  it('returns the existing attachment when the same bytes hit the same page', async () => {
    const first = await upload(
      world,
      world.pageId,
      world.editorCookie,
      'copy.png',
      'image/png',
      PNG,
    );
    const second = await upload(
      world,
      world.pageId,
      world.editorCookie,
      'renamed.png',
      'image/png',
      PNG,
    );
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());

    const list = await world.app.inject({
      method: 'GET',
      url: `/api/pages/${world.pageId}/attachments`,
      headers: { cookie: world.editorCookie },
    });
    expect((list.json() as { attachments: unknown[] }).attachments).toHaveLength(1);
  });

  it('shares one stored file between identical bytes on different pages and deletes it only with the last row', async () => {
    const onFirst = (
      await upload(world, world.pageId, world.editorCookie, 'a.png', 'image/png', PNG)
    ).json() as AttachmentJson;
    const otherPageId = await seedPage(world.db, world.tenantId, world.bookId, { title: 'Second' });
    const onSecond = (
      await upload(world, otherPageId, world.editorCookie, 'b.png', 'image/png', PNG)
    ).json() as AttachmentJson;
    expect(onSecond.id).not.toBe(onFirst.id);
    expect(onSecond.size).toBe(PNG.length);

    const firstPath = await storagePathOf(onFirst.id);
    const secondPath = await storagePathOf(onSecond.id);
    expect(secondPath).toBe(firstPath); // same storage key → same file

    const firstDelete = await world.app.inject({
      method: 'DELETE',
      url: `/api/attachments/${onFirst.id}`,
      headers: { cookie: world.editorCookie },
    });
    expect(firstDelete.statusCode).toBe(200);
    // Another row still references the key — the file must survive.
    await expect(readFile(firstPath)).resolves.toBeTruthy();
    const stillServed = await world.app.inject({
      method: 'GET',
      url: `/api/attachments/${onSecond.id}/b.png`,
      headers: { cookie: world.readerCookie },
    });
    expect(stillServed.statusCode).toBe(200);
    expect(stillServed.rawPayload.equals(PNG)).toBe(true);

    await world.app.inject({
      method: 'DELETE',
      url: `/api/attachments/${onSecond.id}`,
      headers: { cookie: world.editorCookie },
    });
    await expect(readFile(firstPath)).rejects.toThrow();
  });

  it('sniffs the MIME type from magic bytes and keeps the declared type as fallback', async () => {
    // PNG bytes lying about being plain text: sniffing wins.
    const sniffed = await upload(
      world,
      world.pageId,
      world.editorCookie,
      'lie.png',
      'text/plain',
      PNG,
    );
    expect((sniffed.json() as AttachmentJson).mime).toBe('image/png');
    // Text bytes declared as PNG: no magic bytes, so the declared type is kept.
    const fallback = await upload(
      world,
      world.pageId,
      world.editorCookie,
      'fallback.png',
      'image/png',
      Buffer.from('just text, no magic'),
    );
    expect((fallback.json() as AttachmentJson).mime).toBe('image/png');
    // Junk with no usable declared type: generic binary.
    const junk = await upload(
      world,
      world.pageId,
      world.editorCookie,
      'junk.bin',
      'not a mime',
      Buffer.from('random bytes'),
    );
    expect((junk.json() as AttachmentJson).mime).toBe('application/octet-stream');
  });

  it('serves SVG as attachment even though it is an image MIME type', async () => {
    const created = (
      await upload(world, world.pageId, world.editorCookie, 'icon.svg', 'image/svg+xml', SVG)
    ).json() as AttachmentJson;
    expect(created.mime).toBe('image/svg+xml');
    const fetched = await world.app.inject({
      method: 'GET',
      url: `/api/attachments/${created.id}/icon.svg`,
      headers: { cookie: world.readerCookie },
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.headers['content-disposition']).toContain('attachment;');
    expect(fetched.headers['content-disposition']).toContain("filename*=UTF-8''icon.svg");
  });

  it('encodes non-ASCII filenames per RFC 5987 in Content-Disposition', async () => {
    const created = (
      await upload(world, world.pageId, world.editorCookie, 'Übersicht.png', 'image/png', PNG)
    ).json() as AttachmentJson;
    expect(created.filename).toBe('Übersicht.png');
    const fetched = await world.app.inject({
      method: 'GET',
      url: `/api/attachments/${created.id}/${encodeURIComponent(created.filename)}`,
      headers: { cookie: world.readerCookie },
    });
    const disposition = fetched.headers['content-disposition'] as string;
    expect(disposition).toContain('filename="_bersicht.png"');
    expect(disposition).toContain("filename*=UTF-8''%C3%9Cbersicht.png");
  });

  it('sanitises hostile filenames to a single safe segment', async () => {
    const created = await upload(
      world,
      world.pageId,
      world.editorCookie,
      '../../../etc/passwd.png',
      'image/png',
      PNG,
    );
    const attachment = created.json() as AttachmentJson;
    expect(attachment.filename).toBe('passwd.png');
  });

  it('strips control characters, quotes and leading path segments from names', () => {
    // Quotes cannot survive a multipart header, so they are asserted where
    // they can actually arrive: the direct service input.
    expect(sanitizeFilename('p"ath/na<>me|.png')).toBe('name.png');
    expect(sanitizeFilename('  ../..secret.txt  ')).toBe('secret.txt');
    expect(sanitizeFilename('')).toBe('file');
    expect(sanitizeFilename('***')).toBe('file'); // '*' is a reserved character
    expect(sanitizeFilename('x'.repeat(300))).toHaveLength(200);
  });

  it('answers 413 when the file exceeds MAX_UPLOAD_MB', async () => {
    const small = await seedWorld({ MAX_UPLOAD_MB: '1' });
    try {
      const response = await upload(
        small,
        small.pageId,
        small.editorCookie,
        'big.png',
        'image/png',
        Buffer.alloc(1.5 * 1024 * 1024, 7),
      );
      expect(response.statusCode).toBe(413);
      expect((response.json() as { error: { code: string } }).error.code).toBe('file_too_large');
      const list = await small.app.inject({
        method: 'GET',
        url: `/api/pages/${small.pageId}/attachments`,
        headers: { cookie: small.editorCookie },
      });
      expect((list.json() as { attachments: unknown[] }).attachments).toHaveLength(0);
    } finally {
      await small.handle.destroy();
      await rm(small.dataDir, { recursive: true, force: true });
    }
  });

  it('lets readers get and list but not upload', async () => {
    const created = (
      await upload(world, world.pageId, world.editorCookie, 'doc.png', 'image/png', PNG)
    ).json() as AttachmentJson;

    const list = await world.app.inject({
      method: 'GET',
      url: `/api/pages/${world.pageId}/attachments`,
      headers: { cookie: world.readerCookie },
    });
    expect(list.statusCode).toBe(200);

    const fetched = await world.app.inject({
      method: 'GET',
      url: `/api/attachments/${created.id}/doc.png`,
      headers: { cookie: world.readerCookie },
    });
    expect(fetched.statusCode).toBe(200);

    const denied = await upload(
      world,
      world.pageId,
      world.readerCookie,
      'nope.png',
      'image/png',
      PNG,
    );
    expect(denied.statusCode).toBe(403);
    expect((denied.json() as { error: { code: string } }).error.code).toBe('forbidden');

    const deniedDelete = await world.app.inject({
      method: 'DELETE',
      url: `/api/attachments/${created.id}`,
      headers: { cookie: world.readerCookie },
    });
    expect(deniedDelete.statusCode).toBe(403);
  });

  it('hides attachments of draft pages from readers but not editors', async () => {
    const created = (
      await upload(world, world.draftPageId, world.editorCookie, 'secret.png', 'image/png', PNG)
    ).json() as AttachmentJson;

    const readerList = await world.app.inject({
      method: 'GET',
      url: `/api/pages/${world.draftPageId}/attachments`,
      headers: { cookie: world.readerCookie },
    });
    expect(readerList.statusCode).toBe(404);

    const readerGet = await world.app.inject({
      method: 'GET',
      url: `/api/attachments/${created.id}/secret.png`,
      headers: { cookie: world.readerCookie },
    });
    expect(readerGet.statusCode).toBe(404);

    const editorList = await world.app.inject({
      method: 'GET',
      url: `/api/pages/${world.draftPageId}/attachments`,
      headers: { cookie: world.editorCookie },
    });
    expect(editorList.statusCode).toBe(200);
    expect((editorList.json() as { attachments: AttachmentJson[] }).attachments).toHaveLength(1);
  });

  it('answers 404 for attachments of another tenant', async () => {
    const created = (
      await upload(world, world.pageId, world.editorCookie, 'private.png', 'image/png', PNG)
    ).json() as AttachmentJson;

    const outsider = world.outsiderCookie;
    const fetched = await world.app.inject({
      method: 'GET',
      url: `/api/attachments/${created.id}/private.png`,
      headers: { cookie: outsider },
    });
    expect(fetched.statusCode).toBe(404);

    const list = await world.app.inject({
      method: 'GET',
      url: `/api/pages/${world.pageId}/attachments`,
      headers: { cookie: outsider },
    });
    expect(list.statusCode).toBe(404);

    const posted = await upload(world, world.pageId, outsider, 'stowaway.png', 'image/png', PNG);
    expect(posted.statusCode).toBe(404);
  });

  it('aborts startup when STORAGE=s3 is configured', () => {
    expect(() =>
      buildApp(
        loadConfig({
          ...testEnv(),
          DATA_DIR: world.dataDir,
          STORAGE: 's3',
          S3_ENDPOINT: 'https://s3.example.invalid',
          S3_BUCKET: 'attachments',
          S3_ACCESS_KEY: 'key',
          S3_SECRET_KEY: 'secret',
          S3_REGION: 'eu-central-1',
        }),
        { db: world.handle, migrate: false },
      ),
    ).toThrow('S3 storage is not available in this version');
  });
});

describe('attachments through the service pipeline (MCP shape)', () => {
  let world: World;
  let invoke: (name: string, ctx: ServiceContext, input: unknown) => Promise<unknown>;

  beforeEach(async () => {
    world = await seedWorld();
    const registry = createRegistry();
    for (const service of attachmentServices) {
      registry.register(service);
    }
    invoke = createInvoker(registry, { checker: engineChecker });
  });

  afterEach(async () => {
    await world.handle.destroy();
    await rm(world.dataDir, { recursive: true, force: true });
  });

  function mcpContext() {
    return makeContext({
      db: world.db,
      tenantId: world.tenantId,
      user: { ...testUser, id: world.editorId },
      source: 'mcp',
      runtime: {
        storage: new FsStorage(world.dataDir),
        maxUploadBytes: 50 * 1024 * 1024,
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
  }

  it('accepts base64 uploads and returns metadata plus base64 content for small files', async () => {
    const ctx = mcpContext();
    const uploaded = (await invoke('attachments.upload', ctx, {
      pageId: world.pageId,
      filename: 'tool.png',
      contentBase64: PNG.toString('base64'),
    })) as AttachmentJson;
    expect(uploaded).toMatchObject({ filename: 'tool.png', mime: 'image/png', size: PNG.length });

    const listed = (await invoke('attachments.list', ctx, { pageId: world.pageId })) as {
      attachments: AttachmentJson[];
    };
    expect(listed.attachments.map((a) => a.id)).toEqual([uploaded.id]);

    const fetched = (await invoke('attachments.get', ctx, {
      id: uploaded.id,
    })) as AttachmentJson & {
      content?: string;
      url?: string;
    };
    expect(Buffer.from(fetched.content ?? '', 'base64').equals(PNG)).toBe(true);
    expect(fetched.url).toBeUndefined();
  });

  it('inlines MCP files up to the runtime cap whatever their size', async () => {
    const ctx = mcpContext();
    const big = Buffer.alloc(6 * 1024 * 1024, 7);
    const uploaded = (await invoke('attachments.upload', ctx, {
      pageId: world.pageId,
      filename: 'big.bin',
      contentBase64: big.toString('base64'),
    })) as AttachmentJson;
    const fetched = (await invoke('attachments.get', ctx, {
      id: uploaded.id,
    })) as AttachmentJson & { content?: string; url?: string };
    // Card D3 point 3 replaced the old 5 MB URL escape: up to
    // runtime.maxUploadBytes (50 MB here) the bytes ride inline.
    expect(Buffer.from(fetched.content ?? '', 'base64').equals(big)).toBe(true);
    expect(fetched.url).toBeUndefined();
  });

  it('rejects MCP reads above the runtime cap naming the size', async () => {
    const ctx = mcpContext();
    const big = Buffer.alloc(3000, 9);
    const uploaded = (await invoke('attachments.upload', ctx, {
      pageId: world.pageId,
      filename: 'large.bin',
      contentBase64: big.toString('base64'),
    })) as AttachmentJson;
    // Same world, tiny cap: the get answers file_too_large stating the size.
    const tight = makeContext({
      db: world.db,
      tenantId: world.tenantId,
      user: { ...testUser, id: world.editorId },
      source: 'mcp',
      runtime: {
        storage: new FsStorage(world.dataDir),
        maxUploadBytes: 1024,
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
    const err = (await invoke('attachments.get', tight, { id: uploaded.id }).catch((e) => e)) as {
      code?: string;
      statusCode?: number;
      message?: string;
    };
    expect(err).toMatchObject({ code: 'file_too_large', statusCode: 413 });
    expect(String(err.message)).toContain('3000 bytes');
  });

  it('serves the ui channel as metadata plus a readable stream', async () => {
    const ctx = mcpContext();
    const uploaded = (await invoke('attachments.upload', ctx, {
      pageId: world.pageId,
      filename: 'ui.png',
      contentBase64: PNG.toString('base64'),
    })) as AttachmentJson;
    const uiCtx = { ...mcpContext(), source: 'ui' as const };
    const fetched = (await invoke('attachments.get', uiCtx, {
      id: uploaded.id,
    })) as AttachmentJson & {
      headers: Record<string, string>;
      stream: Readable;
    };
    expect(fetched.headers['content-type']).toBe('image/png');
    const chunks: Buffer[] = [];
    for await (const chunk of fetched.stream) {
      chunks.push(chunk as Buffer);
    }
    expect(Buffer.concat(chunks).equals(PNG)).toBe(true);
  });

  it('enforces the size limit on base64 input as well', async () => {
    const ctx = mcpContext();
    const oversized = {
      ...ctx,
      runtime: { ...ctx.runtime, maxUploadBytes: 1024 },
    };
    await expect(
      invoke('attachments.upload', oversized, {
        pageId: world.pageId,
        filename: 'big.png',
        contentBase64: Buffer.alloc(2048, 7).toString('base64'),
      }),
    ).rejects.toMatchObject({ code: 'file_too_large' });
  });

  it('refuses uploads from users without edit rights', async () => {
    const strangerCtx = makeContext({
      db: world.db,
      tenantId: world.tenantId,
      user: { ...testUser, id: 'stranger-without-grants' },
      source: 'mcp',
    });
    // A user without any grant on the page's book must not upload.
    await expect(
      invoke('attachments.upload', strangerCtx, {
        pageId: world.pageId,
        filename: 'nope.png',
        contentBase64: PNG.toString('base64'),
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });
});
