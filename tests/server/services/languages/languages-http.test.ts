import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { loadConfig } from '../../../../src/server/config.js';
import { version } from '../../../../src/server/version.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { Database, TenantRole } from '../../../../src/server/db/schema.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { countRows, testDb } from '../../../db/helpers.js';
import { testEnv } from '../../services/helpers.js';

/**
 * Language services over HTTP (card E1). Pack fixtures are written into a
 * temporary DATA_DIR per test: installed packs live under `<dataDir>/addons`,
 * exactly like in a real instance. The bundled packs under `<packageRoot>/
 * addons/lang-*` (de, es, fr) are part of every listing too — read-only.
 */

const PASSWORD = 'hunter2-hunter2';
const dataDirs: string[] = [];

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'moniki-lang-test-'));
  dataDirs.push(dir);
  return dir;
}

/** Writes one installed pack directory: manifest plus optional locale files. */
function writeInstalledPack(
  dataDir: string,
  directory: string,
  manifest: unknown,
  locales: Record<string, unknown> = {},
): void {
  const dir = join(dataDir, 'addons', directory);
  mkdirSync(join(dir, 'locales'), { recursive: true });
  writeFileSync(
    join(dir, 'manifest.json'),
    typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
  );
  for (const [namespace, content] of Object.entries(locales)) {
    writeFileSync(join(dir, 'locales', `${namespace}.json`), JSON.stringify(content));
  }
}

async function openTest(dataDir: string, monikiLanguages?: string) {
  const handle: DatabaseHandle = await testDb();
  const app = buildApp(
    loadConfig({
      ...testEnv(),
      DATA_DIR: dataDir,
      ...(monikiLanguages === undefined ? {} : { MONIKI_LANGUAGES: monikiLanguages }),
    }),
    { db: handle, migrate: false },
  );
  return { handle, db: handle.db, app };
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

async function seedUser(
  db: Kysely<Database>,
  email: string,
  options: { instanceAdmin?: boolean } = {},
): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name: 'Test User',
      password_hash: await hashPassword(PASSWORD),
      is_instance_admin: options.instanceAdmin ?? false,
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

/** Instance-wide table: no scoped() applies to `addons` (docs/spec/02). */
async function seedAddonRow(db: Kysely<Database>, code: string, enabled: boolean): Promise<void> {
  await db
    .insertInto('addons')
    .values({
      id: newId(),
      type: 'language',
      code,
      version: '1.0.0',
      enabled,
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

interface LanguageEntry {
  code: string;
  name: string;
  version: string;
  status: 'built-in' | 'enabled' | 'disabled';
  builtIn: boolean;
}

interface LanguagesBody {
  defaultLanguage: string | null;
  languages: LanguageEntry[];
}

async function listLanguages(app: TestApp, cookie: string): Promise<LanguagesBody> {
  const response = await app.inject({ method: 'GET', url: '/api/languages', headers: { cookie } });
  expect(response.statusCode).toBe(200);
  return response.json() as LanguagesBody;
}

/** An installed pack plus one with a broken manifest and one without any. */
function seedPackFixtures(dataDir: string): void {
  writeInstalledPack(dataDir, 'xx', {
    type: 'language',
    code: 'xx',
    name: 'Testish',
    version: '9.9.9',
    moniki: '>=0.1.0',
  });
  writeInstalledPack(dataDir, 'broken', '{not json');
  mkdirSync(join(dataDir, 'addons', 'empty'), { recursive: true });
}

afterEach(() => {
  for (const dir of dataDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('languages.list over HTTP (card E1)', () => {
  it('lists built-in English first, then installed packs sorted, skipping invalid manifests', async () => {
    const dataDir = makeDataDir();
    seedPackFixtures(dataDir);
    const { app, db } = await openTest(dataDir);
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');

    // Authenticated permission: anonymous callers are rejected.
    const anon = await app.inject({ method: 'GET', url: '/api/languages' });
    expect(anon.statusCode).toBe(401);

    const cookie = await signIn(app, 'ada@example.com');
    const body = await listLanguages(app, cookie);
    expect(body.defaultLanguage).toBeNull();

    // Built-in entry first, app version from package.json at packageRoot.
    expect(body.languages[0]).toEqual({
      code: 'en',
      name: 'English',
      version: version,
      status: 'built-in',
      builtIn: true,
    });
    // Bundled packs (de, es, fr) plus the installed fixture, code ascending.
    expect(body.languages.map((language) => language.code)).toEqual(['en', 'de', 'es', 'fr', 'xx']);
    const xx = body.languages.find((language) => language.code === 'xx')!;
    expect(xx).toEqual({
      code: 'xx',
      name: 'Testish',
      version: '9.9.9',
      status: 'disabled',
      builtIn: false,
    });
    // Invalid or missing manifests are skipped, the response still succeeds.
    const codes = body.languages.map((language) => language.code);
    expect(codes).not.toContain('broken');
    expect(codes).not.toContain('empty');

    await app.close();
  }, 30_000);

  it('enables a pack via the runtime MONIKI_LANGUAGES flag', async () => {
    const dataDir = makeDataDir();
    seedPackFixtures(dataDir);
    const { app, db } = await openTest(dataDir, 'xx,de');
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');
    const cookie = await signIn(app, 'ada@example.com');

    const body = await listLanguages(app, cookie);
    const status = new Map(body.languages.map((l) => [l.code, l.status]));
    expect(status.get('xx')).toBe('enabled');
    expect(status.get('de')).toBe('enabled');
    expect(status.get('es')).toBe('disabled');
    expect(status.get('fr')).toBe('disabled');
    // The built-in entry keeps its own status even though 'en' is always active.
    expect(status.get('en')).toBe('built-in');

    await app.close();
  }, 30_000);

  it('enables a pack via an enabled addons table row', async () => {
    const dataDir = makeDataDir();
    seedPackFixtures(dataDir);
    const { app, db } = await openTest(dataDir);
    const tenantId = await seedTenant(db, 'default');
    const userId = await seedUser(db, 'ada@example.com');
    await seedMembership(db, tenantId, userId, 'user');
    await seedAddonRow(db, 'xx', true);
    await seedAddonRow(db, 'es', false);
    const cookie = await signIn(app, 'ada@example.com');

    const body = await listLanguages(app, cookie);
    const status = new Map(body.languages.map((l) => [l.code, l.status]));
    expect(status.get('xx')).toBe('enabled');
    expect(status.get('es')).toBe('disabled');

    await app.close();
  }, 30_000);
});

describe('languages.setDefault over HTTP (card E1)', () => {
  async function setDefault(app: TestApp, cookie: string, code: string | null) {
    return app.inject({
      method: 'PUT',
      url: '/api/languages/default',
      payload: { code },
      headers: { cookie },
    });
  }

  it('stores, returns and clears the instance default; rejects unknown codes', async () => {
    const dataDir = makeDataDir();
    seedPackFixtures(dataDir);
    const { app, db } = await openTest(dataDir);
    const tenantId = await seedTenant(db, 'default');
    const instanceAdminId = await seedUser(db, 'root@example.com', { instanceAdmin: true });
    const plainId = await seedUser(db, 'bob@example.com');
    await seedMembership(db, tenantId, instanceAdminId, 'admin');
    await seedMembership(db, tenantId, plainId, 'user');
    const adminCookie = await signIn(app, 'root@example.com');
    const plainCookie = await signIn(app, 'bob@example.com');

    // instanceAdmin permission.
    const forbidden = await setDefault(app, plainCookie, 'en');
    expect(forbidden.statusCode).toBe(403);

    // The built-in code is always acceptable; it lands in languages.list and
    // in the extended auth.me payload.
    const setEn = await setDefault(app, adminCookie, 'en');
    expect(setEn.statusCode).toBe(200);
    expect(setEn.json()).toEqual({ defaultLanguage: 'en' });
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: adminCookie },
    });
    expect((me.json() as { instanceUiLanguage: string | null }).instanceUiLanguage).toBe('en');

    // An installed pack code works too and overwrites the stored value.
    const setXx = await setDefault(app, adminCookie, 'xx');
    expect(setXx.statusCode).toBe(200);
    expect(setXx.json()).toEqual({ defaultLanguage: 'xx' });
    const row = await db
      .selectFrom('instance_settings')
      .select(['key', 'value'])
      .where('key', '=', 'uiLanguage')
      .executeTakeFirst();
    expect(row).toEqual({ key: 'uiLanguage', value: 'xx' });
    const listing = await listLanguages(app, adminCookie);
    expect(listing.defaultLanguage).toBe('xx');

    // A code that is neither 'en' nor on disk is a validation error; the
    // stored value survives.
    const unknown = await setDefault(app, adminCookie, 'zz');
    expect(unknown.statusCode).toBe(400);
    expect((unknown.json() as { error: { code: string } }).error.code).toBe('validation_error');
    expect(await countRows(db, 'instance_settings')).toBe(1);

    // null clears the setting again.
    const cleared = await setDefault(app, adminCookie, null);
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ defaultLanguage: null });
    expect(await countRows(db, 'instance_settings')).toBe(0);
    const afterClear = await listLanguages(app, adminCookie);
    expect(afterClear.defaultLanguage).toBeNull();
    const meAfter = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: adminCookie },
    });
    expect((meAfter.json() as { instanceUiLanguage: string | null }).instanceUiLanguage).toBeNull();

    await app.close();
  }, 30_000);
});

describe('GET /api/locales over HTTP (card E1)', () => {
  it('serves only enabled languages and only namespaces that exist in locales/en', async () => {
    const dataDir = makeDataDir();
    // Installed pack 'xx' with one known and one unknown namespace file.
    writeInstalledPack(
      dataDir,
      'xx',
      { type: 'language', code: 'xx', name: 'Testish', version: '9.9.9', moniki: '>=0.1.0' },
      { settings: { greeting: 'XX' }, 'zzz-unknown-namespace': { nope: true } },
    );
    // Installed 'de' overriding the bundled pack file for one namespace.
    writeInstalledPack(
      dataDir,
      'de',
      {
        type: 'language',
        code: 'de',
        name: 'Deutsch Override',
        version: '2.0.0',
        moniki: '>=0.1.0',
      },
      { settings: { overriddenByData: true } },
    );
    // es/fr packs stay disabled: no MONIKI_LANGUAGES entry, no addons row.
    const { app } = await openTest(dataDir, 'de,xx');

    // Public: the login page fetches this without a session.
    const response = await app.inject({ method: 'GET', url: '/api/locales' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { resources: Record<string, Record<string, unknown>> };

    expect(Object.keys(body.resources).sort()).toEqual(['de', 'xx']);
    // 'en' is core, never served from here; disabled packs are absent.
    expect(body.resources).not.toHaveProperty('en');
    expect(body.resources).not.toHaveProperty('es');
    expect(body.resources).not.toHaveProperty('fr');

    // Unknown namespace files are skipped; 'settings' exists in locales/en.
    expect(Object.keys(body.resources.xx!).sort()).toEqual(['settings']);
    expect(body.resources.xx!.settings).toEqual({ greeting: 'XX' });

    // Data files override bundle files per namespace file; untouched bundled
    // namespaces (editor) are still served.
    expect(body.resources.de!.settings).toEqual({ overriddenByData: true });
    expect(body.resources.de!.editor).toBeDefined();
    expect(typeof body.resources.de!.editor).toBe('object');

    await app.close();
  }, 30_000);
});
