import { readFileSync } from 'node:fs';
import { mkdtempSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../src/server/app.js';
import { hashPassword } from '../../../src/server/auth/password.js';
import { loadConfig } from '../../../src/server/config.js';
import {
  DATABASE_PROBE_TIMEOUT_MS,
  databaseConnected,
  databaseProduct,
  databaseServerVersion,
  memoryLimitBytes,
  parseMemoryLimit,
} from '../../../src/server/instance-info.js';
import type { Database } from '../../../src/server/db/schema.js';
import { loadStackManifest } from '../../../src/server/stack-manifest.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { testDb } from '../../db/helpers.js';
import { noopDb, testEnv } from './helpers.js';

// Card F5: About backend — stack manifest loader, instance probes, and the
// two services over HTTP with their roles.

const PASSWORD = 'correct-' + 'horse-22';

const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};
const lock = JSON.parse(
  readFileSync(new URL('../../../package-lock.json', import.meta.url), 'utf8'),
) as { packages: Record<string, { version?: string; license?: string | false }> };

describe('stack manifest loader', () => {
  it('reads the build output or generates on demand from the lockfile', () => {
    // Repository root: build output when present, script+lockfile otherwise.
    const groups = loadStackManifest();
    expect(groups.map((g) => g.id)).toEqual(['server', 'web', 'editor', 'build']);
    for (const group of groups) {
      for (const c of group.components) {
        expect(c.version).toBe(lock.packages[`node_modules/${c.package}`]?.version);
      }
    }

    // A root without dist/ exercises the on-demand path through the script.
    const root = mkdtempSync(join(tmpdir(), 'moniki-stack-root-'));
    try {
      mkdirSync(join(root, 'scripts'));
      copyFileSync(
        new URL('../../../scripts/build-stack.mjs', import.meta.url),
        join(root, 'scripts', 'build-stack.mjs'),
      );
      copyFileSync(
        new URL('../../../package-lock.json', import.meta.url),
        join(root, 'package-lock.json'),
      );
      const generated = loadStackManifest(root);
      expect(generated.flatMap((g) => g.components).length).toBe(17);
      expect(
        generated.find((g) => g.id === 'editor')?.components.find((c) => c.package === 'bpmn-js')
          ?.license,
      ).toBe('bpmn.io');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('instance probes', () => {
  it('parses cgroup memory limits: v2 value, v1 value, unlimited, unreadable', () => {
    expect(parseMemoryLimit('536870912\n')).toBe(536870912); // v2: 512 MiB
    expect(parseMemoryLimit('1073741824')).toBe(1073741824); // v1: 1 GiB
    expect(parseMemoryLimit('max')).toBeNull(); // v2 unlimited marker
    expect(parseMemoryLimit('9223372036854771712')).toBeNull(); // v1 unlimited sentinel
    expect(parseMemoryLimit('0')).toBeNull();
    expect(parseMemoryLimit('not-a-number')).toBeNull();
    expect(parseMemoryLimit('')).toBeNull();

    const throwAt = (path: string): never => {
      throw new Error(`no ${path}`);
    };
    // cgroup v2 is preferred over v1.
    expect(memoryLimitBytes((p) => (p.includes('memory.max') ? '268435456\n' : throwAt(p)))).toBe(
      268435456,
    );
    // v2 absent falls through to v1.
    expect(memoryLimitBytes((p) => (p.includes('memory.max') ? throwAt(p) : '1073741824\n'))).toBe(
      1073741824,
    );
    // v2 says "max": decisive, v1 is not consulted.
    expect(
      memoryLimitBytes((p) => (p.includes('memory.max') ? 'max\n' : '1073741824\n')),
    ).toBeNull();
    // Nothing readable (plain host): null.
    expect(memoryLimitBytes(throwAt)).toBeNull();
  });

  it('names the database product per dialect and keeps unknown dialects product-only', async () => {
    expect(databaseProduct('postgres')).toBe('PostgreSQL');
    expect(databaseProduct('mysql')).toBe('MySQL');
    expect(databaseProduct('sqlite')).toBe('SQLite');
    expect(databaseProduct('oracle')).toBe('Oracle');
    // Unknown dialect: no version probe, answer stays product-only.
    await expect(databaseServerVersion(noopDb, 'oracle')).resolves.toBeNull();
  });

  it('degrades to null/false when the database is gone or too slow', async () => {
    // Broken handle: the query cannot even run.
    await expect(databaseConnected(noopDb)).resolves.toBe(false);
    await expect(databaseServerVersion(noopDb, 'postgres')).resolves.toBe(null);
    // Hanging handle: a value must arrive within the probe budget anyway.
    const hanging = { execute: () => new Promise(() => {}) } as unknown as Kysely<Database>; // cast: probe calls .execute only
    const started = Date.now();
    await expect(databaseConnected(hanging, 50)).resolves.toBe(false);
    await expect(databaseServerVersion(hanging, 'postgres', 50)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(DATABASE_PROBE_TIMEOUT_MS);
  });

  it('reports the running PostgreSQL version through the real harness', async () => {
    const handle = await testDb();
    try {
      await expect(databaseConnected(handle.db)).resolves.toBe(true);
      const version = await databaseServerVersion(handle.db, 'postgres');
      expect(version).toMatch(/^\d+(\.\d+)?/);
    } finally {
      await handle.destroy();
    }
  });
});

describe('about services over HTTP', () => {
  async function openTest() {
    const handle = await testDb();
    const app = buildApp(loadConfig(testEnv()), { db: handle, migrate: false });
    return { handle, db: handle.db, app };
  }

  type TestApp = Awaited<ReturnType<typeof openTest>>['app'];

  async function seedUser(
    db: Kysely<Database>,
    email: string,
    instanceAdmin: boolean,
  ): Promise<string> {
    const id = newId();
    await db
      .insertInto('users')
      .values({
        id,
        email: email.toLowerCase(),
        name: 'Test User',
        password_hash: await hashPassword(PASSWORD),
        is_instance_admin: instanceAdmin,
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    return id;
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

  /** Seeds a member and an instance admin, returns their Cookie headers. */
  async function seedRoles() {
    const t = await openTest();
    const tenantId = newId();
    await t.db
      .insertInto('tenants')
      .values({
        id: tenantId,
        key: 'f5',
        name: 'F5',
        status: 'active',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    const memberId = await seedUser(t.db, 'member@f5.test', false);
    const adminId = await seedUser(t.db, 'admin@f5.test', true);
    for (const [userId, role] of [
      [memberId, 'user'],
      [adminId, 'admin'],
    ] as const) {
      await scoped(t.db, tenantId)
        .insertInto('tenant_members', {
          id: newId(),
          user_id: userId,
          role,
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
    }
    const member = await signIn(t.app, 'member@f5.test');
    const admin = await signIn(t.app, 'admin@f5.test');
    return { ...t, member, admin };
  }

  it('system.about: anonymous 401, member sees version, license, repository and the lockfile stack', async () => {
    const t = await seedRoles();
    try {
      const anonymous = await t.app.inject({ method: 'GET', url: '/api/system/about' });
      expect(anonymous.statusCode).toBe(401);

      const response = await t.app.inject({
        method: 'GET',
        url: '/api/system/about',
        headers: { cookie: t.member },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        version: string;
        license: string;
        repositoryUrl: string;
        groups: { id: string; components: { package: string; version: string }[] }[];
      };
      expect(body.version).toBe(pkg.version);
      expect(body.license).toBe('AGPL-3.0-only');
      expect(body.repositoryUrl).toBe('https://github.com/monswyk/moniki');
      expect(body.groups.map((g) => g.id)).toEqual(['server', 'web', 'editor', 'build']);
      for (const group of body.groups) {
        for (const c of group.components) {
          expect(c.version).toBe(lock.packages[`node_modules/${c.package}`]?.version);
        }
      }
    } finally {
      await t.handle.destroy();
    }
  });

  it('system.instance: anonymous 401, member 403, instance admin 200 with live values', async () => {
    const t = await seedRoles();
    try {
      const anonymous = await t.app.inject({ method: 'GET', url: '/api/system/instance' });
      expect(anonymous.statusCode).toBe(401);

      const member = await t.app.inject({
        method: 'GET',
        url: '/api/system/instance',
        headers: { cookie: t.member },
      });
      expect(member.statusCode).toBe(403);

      const response = await t.app.inject({
        method: 'GET',
        url: '/api/system/instance',
        headers: { cookie: t.admin },
      });
      expect(response.statusCode).toBe(200);
      interface InstanceBody {
        nodeVersion: string;
        database: { product: string; serverVersion: string | null; connected: boolean };
        memory: { rssBytes: number; limitBytes: number | null };
        uptimeSeconds: number;
        mcp: { instanceEnabled: boolean; tenantEnabled: boolean | null };
      }
      const body = response.json() as InstanceBody;
      const text = JSON.stringify(body);

      expect(body.nodeVersion).toBe(process.version);
      expect(body.database.product).toBe('PostgreSQL');
      expect(body.database.serverVersion).toMatch(/^\d+/);
      expect(body.database.connected).toBe(true);
      expect(body.memory.rssBytes).toBeGreaterThan(0);
      expect(body.memory.limitBytes === null || body.memory.limitBytes > 0).toBe(true);
      expect(body.uptimeSeconds).toBeGreaterThan(0);
      expect(body.mcp.instanceEnabled).toBe(true); // testEnv leaves MCP_ENABLED at its default
      expect(body.mcp.tenantEnabled).toBe(true); // stored-switch default is on

      // No secrets, hosts, database names or environment values in the answer
      // (checked against the test config values from helpers testEnv()).
      for (const forbidden of [
        'placeholder', // user and database name of the test DATABASE_URL
        '127.0.0.1', // host of the test DATABASE_URL
        'postgres://',
        'wiki.example.com', // BASE_URL
        'a'.repeat(32), // SECRET_KEY
      ]) {
        expect(text, `response leaks ${forbidden}`).not.toContain(forbidden);
      }
    } finally {
      await t.handle.destroy();
    }
  });

  it('system.instance reflects the tenant MCP switch', async () => {
    const t = await seedRoles();
    try {
      const tenantId = (await t.db
        .selectFrom('tenants')
        .select('id')
        .where('key', '=', 'f5')
        .executeTakeFirst())!.id;
      await t.db
        .insertInto('tenant_settings')
        .values({ tenant_id: tenantId, settings: '{"mcpEnabled":false}', updated_at: nowMs() })
        .execute();
      const response = await t.app.inject({
        method: 'GET',
        url: '/api/system/instance',
        headers: { cookie: t.admin },
      });
      expect(response.statusCode).toBe(200);
      expect(
        (response.json() as { mcp: { tenantEnabled: boolean | null } }).mcp.tenantEnabled,
      ).toBe(false);
    } finally {
      await t.handle.destroy();
    }
  });

  it('keeps system.info unchanged for the footer', async () => {
    const t = await openTest();
    try {
      const response = await t.app.inject({ method: 'GET', url: '/api/system/info' });
      expect(response.statusCode).toBe(200);
      expect(Object.keys(response.json() as Record<string, unknown>).sort()).toEqual([
        'commit',
        'sourceUrl',
        'version',
      ]);
    } finally {
      await t.handle.destroy();
    }
  });
});

describe('MCP tool registration', () => {
  it('exposes system.about and system.instance as reading tools', async () => {
    const { systemAboutService, systemInstanceService } =
      await import('../../../src/server/services/system.js');
    const { serviceChangesData } = await import('../../../src/server/services/access.js');
    expect(systemAboutService.mcp).toMatchObject({ tool: 'system_about' });
    expect(systemInstanceService.mcp).toMatchObject({ tool: 'system_instance' });
    expect(serviceChangesData(systemAboutService)).toBe(false);
    expect(serviceChangesData(systemInstanceService)).toBe(false);
  });
});
