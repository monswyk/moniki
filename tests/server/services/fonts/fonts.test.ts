import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, TenantRole } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { testDb } from '../../../db/helpers.js';
import { testEnv } from '../helpers.js';

const PASSWORD = 'correct-' + 'horse-22';

/** Minimal files with the exact magic bytes of the accepted font kinds. */
const WOFF2 = Buffer.concat([Buffer.from('wOF2', 'latin1'), Buffer.alloc(64, 0x2a)]);
const WOFF = Buffer.concat([Buffer.from('wOFF', 'latin1'), Buffer.alloc(64, 0x2a)]);
const TTF = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00]), Buffer.alloc(64, 0x2a)]);
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

/** One face block of a css2 response (the shape Google serves today). */
function cssBlock(subset: string, family: string, weight: string, url: string): string {
  return (
    `/* ${subset} */\n@font-face {\n  font-family: '${family}';\n  font-style: normal;` +
    `\n  font-weight: ${weight};\n  src: url(${url}) format('woff2');` +
    `\n  unicode-range: U+0000-00FF;\n}\n`
  );
}

/** css2 body for heading/body families: latin and latin-ext at 400/700
 * plus one cyrillic block that must never be downloaded. */
const CSS2_BODY = [
  cssBlock('cyrillic', 'Test Serif', '400', 'https://fonts.gstatic.com/t/serif-cyr.woff2'),
  cssBlock('latin', 'Test Serif', '400', 'https://fonts.gstatic.com/t/serif-400-lat.woff2'),
  cssBlock('latin-ext', 'Test Serif', '400', 'https://fonts.gstatic.com/t/serif-400-ext.woff2'),
  cssBlock('latin', 'Test Serif', '700', 'https://fonts.gstatic.com/t/serif-700-lat.woff2'),
  cssBlock('latin-ext', 'Test Serif', '700', 'https://fonts.gstatic.com/t/serif-700-ext.woff2'),
  cssBlock('latin', 'Test Sans', '400', 'https://fonts.gstatic.com/t/sans-400-lat.woff2'),
  cssBlock('latin', 'Test Sans', '700', 'https://fonts.gstatic.com/t/sans-700-lat.woff2'),
].join('\n');

interface FontJson {
  id: string;
  name: string;
  shared: boolean;
  mine: boolean;
  headingFamily: string;
  bodyFamily: string;
  headingFile: string;
  bodyFile: string;
  codeFile: string | null;
  files: Array<{ name: string; role: string; family: string; url: string; weight: string }>;
}

interface ErrorJson {
  error: { code: string; message: string; details?: Array<{ path: string; message: string }> };
}

type TestApp = ReturnType<typeof buildApp>;

/** Opens a migrated database plus an app over it with a private DATA_DIR. */
async function openTest() {
  const handle: DatabaseHandle = await testDb();
  const dataDir = await mkdtemp(join(tmpdir(), 'moniki-fonts-'));
  const app = buildApp(loadConfig({ ...testEnv(), DATA_DIR: dataDir }), {
    db: handle,
    migrate: false,
  });
  return { handle, db: handle.db, app, dataDir };
}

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

interface Part {
  name: string;
  filename?: string;
  contentType?: string;
  bytes: Buffer;
}

/** Hand-rolled multipart body with named parts (no form-data dependency). */
function multipart(parts: Part[]) {
  const boundary = '----monikiFontTestBoundary';
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition =
      part.filename === undefined
        ? `form-data; name="${part.name}"`
        : `form-data; name="${part.name}"; filename="${part.filename}"`;
    // A part without an explicit Content-Type stays a text field: with a
    // Content-Type header the multipart plugin would count it as a file.
    const typeLine = part.contentType === undefined ? '' : `Content-Type: ${part.contentType}\r\n`;
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: ${disposition}\r\n${typeLine}\r\n`,
        'latin1',
      ),
    );
    chunks.push(part.bytes, Buffer.from('\r\n', 'latin1'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'latin1'));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

/** The upload form as the settings card sends it (files + rights field). */
function uploadForm(
  files: { heading?: Buffer; body?: Buffer; code?: Buffer },
  rights: 'true' | 'false' | 'missing',
) {
  const parts: Part[] = [];
  if (files.heading !== undefined) {
    parts.push({
      name: 'heading',
      filename: 'Brand Heading.woff2',
      contentType: 'font/woff2',
      bytes: files.heading,
    });
  }
  if (files.body !== undefined) {
    parts.push({
      name: 'body',
      filename: 'Brand Body.ttf',
      contentType: 'font/ttf',
      bytes: files.body,
    });
  }
  if (files.code !== undefined) {
    parts.push({
      name: 'code',
      filename: 'Brand Code.woff',
      contentType: 'font/woff',
      bytes: files.code,
    });
  }
  if (rights !== 'missing') {
    parts.push({ name: 'rightsConfirmed', bytes: Buffer.from(rights, 'latin1') });
  }
  return multipart(parts);
}

interface World {
  handle: DatabaseHandle;
  db: Kysely<Database>;
  app: TestApp;
  dataDir: string;
  ownerCookie: string;
  memberCookie: string;
  adminCookie: string;
  outsiderCookie: string;
}

async function seedWorld(): Promise<World> {
  const t = await openTest();
  const tenantId = await seedTenant(t.db, 'alpha');
  const otherTenantId = await seedTenant(t.db, 'beta');
  const ownerId = await seedUser(t.db, 'owner@example.com');
  const memberId = await seedUser(t.db, 'member@example.com');
  const adminId = await seedUser(t.db, 'admin@example.com');
  const outsiderId = await seedUser(t.db, 'outsider@example.com');
  await seedMembership(t.db, tenantId, ownerId, 'user');
  await seedMembership(t.db, tenantId, memberId, 'user');
  await seedMembership(t.db, tenantId, adminId, 'admin');
  await seedMembership(t.db, otherTenantId, outsiderId, 'user');
  return {
    ...t,
    ownerCookie: await signIn(t.app, 'owner@example.com'),
    memberCookie: await signIn(t.app, 'member@example.com'),
    adminCookie: await signIn(t.app, 'admin@example.com'),
    outsiderCookie: await signIn(t.app, 'outsider@example.com'),
  };
}

async function uploadFonts(world: World, cookie: string): Promise<FontJson> {
  const response = await world.app.inject({
    method: 'POST',
    url: '/api/fonts',
    ...authForm(uploadForm({ heading: WOFF2, body: TTF, code: WOFF }, 'true'), cookie),
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as FontJson;
}

const auth = (cookie: string) => ({ cookie });

/** inject options that send a multipart form body with the session cookie —
 * the content-type header from the form must survive the cookie merge. */
function authForm(
  form: { payload: Buffer; headers: Record<string, string> },
  cookie: string,
): { payload: Buffer; headers: Record<string, string> } {
  return { payload: form.payload, headers: { ...form.headers, cookie } };
}

describe('custom fonts (U10)', () => {
  let world: World;

  beforeEach(async () => {
    resetLoginRateLimiter();
    world = await seedWorld();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await world.handle.destroy();
    await rm(world.dataDir, { recursive: true, force: true });
  });

  function storedFile(id: string, name: string): string {
    return join(world.dataDir, 'files', 'fonts', id, name);
  }

  describe('fonts.upload', () => {
    it('stores heading, body and code under fonts/<id>/ and returns the combination', async () => {
      const font = await uploadFonts(world, world.ownerCookie);
      expect(font.name).toBe('Brand Heading');
      expect(font.shared).toBe(false);
      expect(font.mine).toBe(true);
      expect(font.headingFamily).toBe(`moniki-custom-${font.id}-heading`);
      expect(font.files.map((file) => file.name).sort()).toEqual([
        'body.ttf',
        'code.woff',
        'heading.woff2',
      ]);
      expect(font.files.map((file) => file.url)).toContain(`/api/fonts/${font.id}/heading.woff2`);
      await expect(readFile(storedFile(font.id, 'heading.woff2'))).resolves.toEqual(WOFF2);
      await expect(readFile(storedFile(font.id, 'body.ttf'))).resolves.toEqual(TTF);
      await expect(readFile(storedFile(font.id, 'code.woff'))).resolves.toEqual(WOFF);
      const manifest = JSON.parse(await readFile(storedFile(font.id, 'manifest.json'), 'utf8')) as {
        files: Array<{ name: string; role: string; mime: string }>;
      };
      expect(manifest.files.map((file) => `${file.role}:${file.name}`)).toEqual([
        'heading:heading.woff2',
        'body:body.ttf',
        'code:code.woff',
      ]);
    });

    it('rejects a file whose magic bytes are not a font', async () => {
      const response = await world.app.inject({
        method: 'POST',
        url: '/api/fonts',
        ...authForm(uploadForm({ heading: PNG, body: TTF }, 'true'), world.ownerCookie),
      });
      expect(response.statusCode).toBe(400);
      const body = response.json() as ErrorJson;
      expect(body.error.code).toBe('validation_error');
      expect(body.error.details?.[0]?.message).toContain('magic bytes');
    });

    it('rejects a font whose extension does not match its content', async () => {
      const response = await world.app.inject({
        method: 'POST',
        url: '/api/fonts',
        ...authForm(
          multipart([
            { name: 'heading', filename: 'heading.ttf', bytes: WOFF2 },
            { name: 'body', filename: 'body.ttf', bytes: TTF },
            { name: 'rightsConfirmed', bytes: Buffer.from('true', 'latin1') },
          ]),
          world.ownerCookie,
        ),
      });
      expect(response.statusCode).toBe(400);
      const details = (response.json() as ErrorJson).error.details ?? [];
      expect(details[0]?.message).toContain('wrong extension');
    });

    it('rejects a missing rights confirmation and a declined one', async () => {
      const missing = await world.app.inject({
        method: 'POST',
        url: '/api/fonts',
        ...authForm(uploadForm({ heading: WOFF2, body: TTF }, 'missing'), world.ownerCookie),
      });
      expect(missing.statusCode).toBe(400);

      // The string 'false' must not pass a boolean rights check.
      const declined = await world.app.inject({
        method: 'POST',
        url: '/api/fonts',
        ...authForm(uploadForm({ heading: WOFF2, body: TTF }, 'false'), world.ownerCookie),
      });
      expect(declined.statusCode).toBe(400);
      const details = (declined.json() as ErrorJson).error.details ?? [];
      expect(details.some((detail) => detail.path === 'rightsConfirmed')).toBe(true);
    });

    it('rejects a file above the 2 MB cap', async () => {
      const huge = Buffer.concat([Buffer.from('wOF2', 'latin1'), Buffer.alloc(2 * 1024 * 1024)]);
      const response = await world.app.inject({
        method: 'POST',
        url: '/api/fonts',
        ...authForm(uploadForm({ heading: huge, body: TTF }, 'true'), world.ownerCookie),
      });
      expect(response.statusCode).toBe(413);
      expect((response.json() as ErrorJson).error.code).toBe('file_too_large');
    });
  });

  describe('fonts.importGoogle', () => {
    /** Stubs fetch for the css2 + woff2 round and records the requests. */
    function stubGoogleFetch(cssBody = CSS2_BODY) {
      const requests: string[] = [];
      let cssRequest = '';
      let cssUserAgent = '';
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL, init?: RequestInit) => {
          const url = String(input);
          requests.push(url);
          if (url.startsWith('https://fonts.googleapis.com/css2')) {
            cssRequest = url;
            cssUserAgent = String((init?.headers as Record<string, string>)['user-agent']);
            return new Response(cssBody, { status: 200 });
          }
          if (url.startsWith('https://fonts.gstatic.com/')) {
            return new Response(WOFF2, { status: 200 });
          }
          return new Response('gone', { status: 404 });
        }),
      );
      return { requests, cssRequest: () => cssRequest, cssUserAgent: () => cssUserAgent };
    }

    async function importGoogle(cookie: string) {
      return world.app.inject({
        method: 'POST',
        url: '/api/fonts/google',
        payload: { headingFamily: 'Test Serif', bodyFamily: 'Test Sans' },
        headers: auth(cookie),
      });
    }

    it('parses the css2 answer, stores only latin/latin-ext woff2 files and never refetches', async () => {
      const google = stubGoogleFetch();
      const response = await importGoogle(world.ownerCookie);
      expect(response.statusCode, response.body).toBe(200);
      const font = response.json() as FontJson;

      expect(font.name).toBe('Test Serif / Test Sans');
      expect(font.files.map((file) => file.name).sort()).toEqual([
        'body-400-latin.woff2',
        'body-700-latin.woff2',
        'heading-400-latin-ext.woff2',
        'heading-400-latin.woff2',
        'heading-700-latin-ext.woff2',
        'heading-700-latin.woff2',
      ]);
      // css2 asked once, with the family spec and a modern browser UA.
      expect(google.cssRequest()).toBe(
        'https://fonts.googleapis.com/css2?family=Test%20Serif:wght@400;700' +
          '&family=Test%20Sans:wght@400;700&display=swap',
      );
      expect(google.cssUserAgent()).toContain('Chrome/122');
      // Every gstatic URL downloaded exactly once; cyrillic never fetched.
      const downloads = google.requests.filter((url) => url.includes('gstatic'));
      expect(downloads.length).toBe(new Set(downloads).size);
      expect(downloads.some((url) => url.includes('cyr'))).toBe(false);
      // The bytes are on this instance: a client never hits Google again.
      await expect(readFile(storedFile(font.id, 'heading-400-latin.woff2'))).resolves.toEqual(
        WOFF2,
      );
      expect(font.files.every((file) => file.url.startsWith('/api/fonts/'))).toBe(true);
    });

    it('serves the generated @font-face css from local urls', async () => {
      stubGoogleFetch();
      const font = (await importGoogle(world.ownerCookie)).json() as FontJson;
      const cssResponse = await world.app.inject({
        method: 'GET',
        url: `/api/fonts/css/${font.id}`,
        headers: auth(world.ownerCookie),
      });
      expect(cssResponse.statusCode).toBe(200);
      const { css } = cssResponse.json() as { css: string };
      expect(css).toContain(`font-family: 'moniki-custom-${font.id}-heading';`);
      expect(css).toContain(`src: url('/api/fonts/${font.id}/heading-400-latin.woff2')`);
      expect(css).toContain('font-weight: 400;');
      expect(css).toContain('font-weight: 700;');
      expect((css.match(/@font-face/g) ?? []).length).toBe(6);
    });

    it('rejects families Google does not answer with a readable validation error', async () => {
      stubGoogleFetch('');
      const response = await importGoogle(world.ownerCookie);
      expect(response.statusCode).toBe(400);
      const body = response.json() as ErrorJson;
      expect(body.error.code).toBe('validation_error');
      expect(body.error.details?.[0]?.message).toContain('does not know these families');
    });
  });

  describe('visibility and sharing', () => {
    it('hides a private combination from other members and shares it on admin request', async () => {
      const font = await uploadFonts(world, world.ownerCookie);

      const memberList = await world.app.inject({
        method: 'GET',
        url: '/api/fonts',
        headers: auth(world.memberCookie),
      });
      expect((memberList.json() as { fonts: FontJson[] }).fonts).toHaveLength(0);

      // Only a tenant admin may share.
      const forbidden = await world.app.inject({
        method: 'PUT',
        url: `/api/fonts/${font.id}/share`,
        payload: { shared: true },
        headers: auth(world.memberCookie),
      });
      expect(forbidden.statusCode).toBe(403);

      const shared = await world.app.inject({
        method: 'PUT',
        url: `/api/fonts/${font.id}/share`,
        payload: { shared: true },
        headers: auth(world.adminCookie),
      });
      expect(shared.statusCode).toBe(200);
      expect(shared.json()).toEqual({ id: font.id, shared: true });

      const after = await world.app.inject({
        method: 'GET',
        url: '/api/fonts',
        headers: auth(world.memberCookie),
      });
      const listed = (after.json() as { fonts: FontJson[] }).fonts;
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id: font.id, shared: true, mine: false });

      // Another tenant still sees nothing.
      const outsider = await world.app.inject({
        method: 'GET',
        url: '/api/fonts',
        headers: auth(world.outsiderCookie),
      });
      expect((outsider.json() as { fonts: FontJson[] }).fonts).toHaveLength(0);
    });

    it('serves files with font content types and immutable caching only to visible callers', async () => {
      const font = await uploadFonts(world, world.ownerCookie);

      const hidden = await world.app.inject({
        method: 'GET',
        url: `/api/fonts/${font.id}/heading.woff2`,
        headers: auth(world.memberCookie),
      });
      expect(hidden.statusCode).toBe(404);

      await world.app.inject({
        method: 'PUT',
        url: `/api/fonts/${font.id}/share`,
        payload: { shared: true },
        headers: auth(world.adminCookie),
      });
      const served = await world.app.inject({
        method: 'GET',
        url: `/api/fonts/${font.id}/heading.woff2`,
        headers: auth(world.memberCookie),
      });
      expect(served.statusCode).toBe(200);
      expect(served.headers['content-type']).toContain('font/woff2');
      expect(served.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(served.headers['x-content-type-options']).toBe('nosniff');
      expect(served.rawPayload).toEqual(WOFF2);
    });
  });

  describe('fonts.delete', () => {
    it('removes row, files and manifest; only owner or admin may delete', async () => {
      const font = await uploadFonts(world, world.ownerCookie);

      const forbidden = await world.app.inject({
        method: 'DELETE',
        url: `/api/fonts/${font.id}`,
        headers: auth(world.memberCookie),
      });
      expect(forbidden.statusCode).toBe(403);
      expect(readFile(storedFile(font.id, 'heading.woff2'))).resolves.toEqual(WOFF2);

      const deleted = await world.app.inject({
        method: 'DELETE',
        url: `/api/fonts/${font.id}`,
        headers: auth(world.ownerCookie),
      });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json()).toEqual({ id: font.id });
      const row = await scoped(world.db, await tenantIdOf(world))
        .selectFrom('custom_fonts')
        .selectAll()
        .where('id', '=', font.id)
        .executeTakeFirst();
      expect(row).toBeUndefined();
      await expect(readFile(storedFile(font.id, 'heading.woff2'))).rejects.toThrow();
      await expect(readFile(storedFile(font.id, 'body.ttf'))).rejects.toThrow();
      await expect(readFile(storedFile(font.id, 'code.woff'))).rejects.toThrow();
      await expect(readFile(storedFile(font.id, 'manifest.json'))).rejects.toThrow();
    });
  });
});

async function tenantIdOf(world: World): Promise<string> {
  const row = await world.db
    .selectFrom('tenants')
    .select('id')
    .where('key', '=', 'alpha')
    .executeTakeFirstOrThrow();
  return row.id;
}
