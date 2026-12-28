/**
 * Browser e2e harness (card B1: tree drag & drop). Boots the real stack:
 * a real Fastify app (own migrations, seeded world, built SPA bundle served
 * from a temporary dist) listening on an ephemeral 127.0.0.1 port, driven by
 * headless Chromium through Playwright. Database isolation follows rule u:
 * one `test_<timestamp>_<random>` schema inside the `moniki` database of the
 * development server; CREATE/DROP DATABASE never appears here (guard-checked
 * like the db harness). The Playwright browsers are installed under the
 * profile's `~/.cache/ms-playwright`; the test file points
 * PLAYWRIGHT_BROWSERS_PATH there before importing playwright, because the
 * host default (/opt/hermes/tools) is read-only.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import type { Browser, Locator, Page } from 'playwright';
import type { Kysely } from 'kysely';
import { buildApp } from '../../src/server/app.js';
import { hashPassword } from '../../src/server/auth/password.js';
import { loadConfig } from '../../src/server/config.js';
import { createDb, type DatabaseHandle } from '../../src/server/db/index.js';
import { migrateToLatest } from '../../src/server/db/migrate.js';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import type { Database, TenantRole } from '../../src/server/db/schema.js';
import { newId, nowMs } from '../../src/server/db/util.js';
import { guardTestSql, requiredDatabaseUrl } from '../db/helpers.js';

const execFileAsync = promisify(execFile);

export const E2E_PASSWORD = 'e2e-stream-panther-42';

/** The seeded fixture world: ids of every node plus the login identity. */
export interface SeededWorld {
  tenantKey: string;
  adminEmail: string;
  org1: string;
  org2: string;
  prj1: string;
  bk1: string;
  bk2: string;
  c1: string;
  c2: string;
  c3: string;
  p1: string;
  p2: string;
  pTop: string;
}

/** A migrated, seeded schema plus the handles that own it. */
export interface E2eEnvironment {
  /** Kysely handle pinned to the test schema (server-state assertions). */
  db: Kysely<Database>;
  /** Data directory handed to the app (uploads land here). */
  dataDir: string;
  world: SeededWorld;
  /** Starts the app over this schema, serving `webDist`; returns its origin.
   * `env` (card D10) overrides config variables for one serve, e.g.
   * `STT_URL`/`STT_MODEL` against a mock speech endpoint. */
  serve(webDist: string, env?: Record<string, string>): Promise<string>;
  /** Stops the app and closes every handle of this environment. */
  shutdown(): Promise<void>;
}

// --- isolated schema (rule u) ---------------------------------------------

function quotedIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Copy of `baseUrl` whose every connection pins its search_path. */
function withSearchPath(baseUrl: string, schemaName: string): string {
  const url = new URL(baseUrl);
  url.searchParams.set('options', `-csearch_path=${schemaName}`);
  return url.toString();
}

interface TestSchema {
  schemaName: string;
  appUrl: string;
  ddl: Pool;
  drop(): Promise<void>;
}

async function openTestSchema(): Promise<TestSchema> {
  const baseUrl = requiredDatabaseUrl();
  const ddlUrl = new URL(baseUrl);
  ddlUrl.searchParams.set('options', '-clock_timeout=5000');
  const ddl = new Pool({ connectionString: ddlUrl.toString(), max: 1 });
  const schemaName = `test_${Date.now()}_${randomBytes(3).toString('hex')}`;
  const create = `create schema ${quotedIdentifier(schemaName)}`;
  guardTestSql(create);
  await ddl.query(create);
  return {
    schemaName,
    appUrl: withSearchPath(baseUrl, schemaName),
    ddl,
    drop: async () => {
      const dropStatement = `drop schema if exists ${quotedIdentifier(schemaName)} cascade`;
      guardTestSql(dropStatement);
      await ddl.query(dropStatement);
    },
  };
}

// --- seeding ---------------------------------------------------------------

async function seedTenant(db: Kysely<Database>, key: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({ id, key, name: `Tenant ${key}`, created_at: nowMs(), updated_at: nowMs() })
    .execute();
  return id;
}

async function seedUser(db: Kysely<Database>, email: string, name: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: email.toLowerCase(),
      name,
      password_hash: await hashPassword(E2E_PASSWORD),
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

async function seedOrganization(
  db: Kysely<Database>,
  tenantId: string,
  key: string,
  name: string,
  position: number,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('organizations', {
      id,
      key,
      name,
      position,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedProject(
  db: Kysely<Database>,
  tenantId: string,
  organizationId: string,
  key: string,
  name: string,
  position: number,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id,
      organization_id: organizationId,
      key,
      name,
      position,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedBook(
  db: Kysely<Database>,
  tenantId: string,
  projectId: string,
  name: string,
  position: number,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id,
      project_id: projectId,
      name,
      position,
      is_public: false,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedChapter(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  title: string,
  position: number,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('chapters', {
      id,
      book_id: bookId,
      title,
      position,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

interface PageSeed {
  chapterId?: string;
  parentPageId?: string;
  position?: number;
}

async function seedPage(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  title: string,
  options: PageSeed = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('pages', {
      id,
      book_id: bookId,
      chapter_id: options.chapterId ?? null,
      parent_page_id: options.parentPageId ?? null,
      title,
      slug: 'e2e-page',
      content_json: '{"type":"doc","content":[]}',
      version: 0,
      status: 'draft',
      position: options.position ?? 1024,
      deleted_at: null,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

/**
 * World of every drag scenario (spec 10 tree levels):
 * org1 { prj1 { bk1 { c1 { p1, p2 }, c2 }, bk2 { c3 } }, org2 }, plus the
 * top-level page pTop under bk1. Ids are returned so each test addresses
 * rows and server state without guessing.
 */
async function seedWorld(db: Kysely<Database>): Promise<SeededWorld> {
  const tenantKey = 'wiki';
  const tenantId = await seedTenant(db, tenantKey);
  const adminId = await seedUser(db, 'admin@e2e.example', 'E2e Admin');
  await seedMembership(db, tenantId, adminId, 'admin');

  const org1 = await seedOrganization(db, tenantId, 'org1', 'Org One', 1024);
  const org2 = await seedOrganization(db, tenantId, 'org2', 'Org Two', 2048);
  const prj1 = await seedProject(db, tenantId, org1, 'prj1', 'Project One', 1024);
  const bk1 = await seedBook(db, tenantId, prj1, 'Book One', 1024);
  const bk2 = await seedBook(db, tenantId, prj1, 'Book Two', 2048);
  const c1 = await seedChapter(db, tenantId, bk1, 'Chapter One', 1024);
  const c2 = await seedChapter(db, tenantId, bk1, 'Chapter Two', 2048);
  const c3 = await seedChapter(db, tenantId, bk2, 'Chapter Three', 1024);
  const p1 = await seedPage(db, tenantId, bk1, 'Alpha', { chapterId: c1, position: 1024 });
  const p2 = await seedPage(db, tenantId, bk1, 'Beta', { chapterId: c1, position: 2048 });
  const pTop = await seedPage(db, tenantId, bk1, 'Top Page', { position: 3072 });
  return {
    tenantKey,
    adminEmail: 'admin@e2e.example',
    org1,
    org2,
    prj1,
    bk1,
    bk2,
    c1,
    c2,
    c3,
    p1,
    p2,
    pTop,
  };
}

// --- environment lifecycle -------------------------------------------------

function appConfig(
  databaseUrl: string,
  baseUrl: string,
  dataDir: string,
  overrides: Record<string, string> = {},
) {
  return loadConfig({
    DATABASE_URL: databaseUrl,
    BASE_URL: baseUrl,
    SECRET_KEY: 'e2e-'.padEnd(32, 'x'),
    LOG_LEVEL: 'fatal',
    STORAGE: 'fs',
    DATA_DIR: dataDir,
    ...overrides,
  });
}

/** Fresh isolated schema, migrated and seeded, plus app start/stop handles. */
export async function openE2eEnvironment(): Promise<E2eEnvironment> {
  const schema = await openTestSchema();
  const config = appConfig(schema.appUrl, 'http://127.0.0.1', '/unused-in-tests');
  const handle: DatabaseHandle = createDb(config);
  await migrateToLatest(handle.db, { kind: handle.kind, schema: schema.schemaName });
  const world = await seedWorld(handle.db);
  const dataDir = await mkdtemp(join(tmpdir(), 'moniki-e2e-data-'));
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  return {
    db: handle.db,
    dataDir,
    world,
    async serve(webDist: string, env?: Record<string, string>): Promise<string> {
      const instance = buildApp(
        appConfig(schema.appUrl, 'http://127.0.0.1:0', dataDir, env ?? {}),
        {
          db: handle,
          migrate: false,
          webDist,
        },
      );
      await instance.listen({ port: 0, host: '127.0.0.1' });
      app = instance;
      const address = instance.server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('e2e app did not bind a TCP port');
      }
      return `http://127.0.0.1:${String(address.port)}`;
    },
    async shutdown(): Promise<void> {
      try {
        if (app !== null) {
          await app.close();
        }
        await handle.destroy();
      } finally {
        try {
          await schema.drop();
        } catch {
          // A lingering lock must not mask the test result; the vitest
          // global setup sweeps the stale schema on the next run.
        }
        await schema.ddl.end().catch(() => undefined);
      }
    },
  };
}

/**
 * sha256 over every input of the web build: the source trees (the SPA
 * entry `src/web/index.html` included), the locale packs, the add-on packs
 * and the lockfile. Directories are walked in sorted
 * order with the relative path hashed alongside the content, so the digest
 * is stable across runs and reacts to renames.
 */
function webSourceFingerprint(root: string): string {
  const hash = createHash('sha256');
  const walk = (abs: string, rel: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const relChild = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(join(abs, entry.name), relChild);
      } else if (entry.isFile()) {
        hash
          .update(relChild)
          .update('\0')
          .update(readFileSync(join(abs, entry.name)))
          .update('\0');
      }
    }
  };
  for (const dir of ['src', 'locales', 'addons']) {
    walk(join(root, dir), dir);
  }
  for (const file of ['vite.config.ts', 'package.json', 'package-lock.json']) {
    const abs = join(root, file);
    if (existsSync(abs)) {
      hash.update(file).update('\0').update(readFileSync(abs)).update('\0');
    }
  }
  return hash.digest('hex');
}

/**
 * Builds the real SPA bundle with vite into `outDir` (absolute). The e2e
 * tests drive the shipped client, never a dev server or a fixture bundle.
 *
 * Every e2e file builds the identical sources, and under the full-gate load
 * each serialised build occupies the lock queue for a minute or more, which
 * starves the timing-tight server tests in the same vitest run (observed on
 * the 4-core development host from card F6 on). So the bundle is built once
 * per source state into a shared cache directory and each caller's `outDir`
 * becomes a symlink to it; the cross-process lock guarantees that only one
 * vite build ever runs and that the stamp is written only after a complete
 * build. The fingerprint covers every input of the web build (sources,
 * locales, add-on packs, entry files, lockfile), so a changed tree always
 * rebuilds — no suite can ever serve a stale bundle.
 */
export async function buildWebBundle(outDir: string): Promise<void> {
  const root = process.cwd();
  const common = join(root, 'node_modules', '.cache', 'moniki-e2e-web-common');
  const stampFile = join(common, '.moniki-e2e-stamp');
  const fingerprint = webSourceFingerprint(root);
  // Multiple e2e files build concurrently in one vitest run; two rollup
  // processes at once under the full-gate load get the build killed
  // (empty-stderr 'Command failed'), so one cross-process lock serialises
  // the builds. A lock older than 3 minutes is treated as leaked.
  const lock = join(root, 'node_modules', '.cache', 'moniki-e2e-build.lock');
  mkdirSync(join(root, 'node_modules', '.cache'), { recursive: true });
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') {
        throw error;
      }
      // The holder may release (rmSync) between the failed mkdir and the
      // age check; a vanished lock just means the next mkdir attempt wins.
      let ageMs = 0;
      try {
        ageMs = statSync(lock).mtimeMs > 0 ? Date.now() - statSync(lock).mtimeMs : 0;
      } catch (statError) {
        if ((statError as { code?: string }).code === 'ENOENT') {
          continue;
        }
        throw statError;
      }
      if (ageMs > 180_000) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for the shared web-bundle lock ${lock}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  try {
    const fresh =
      existsSync(join(common, 'index.html')) &&
      existsSync(stampFile) &&
      readFileSync(stampFile, 'utf8') === fingerprint;
    if (!fresh) {
      await execFileAsync(
        process.execPath,
        [
          join(root, 'node_modules', 'vite', 'bin', 'vite.js'),
          'build',
          '--outDir',
          common,
          '--emptyOutDir',
        ],
        { cwd: root, maxBuffer: 32 * 1024 * 1024 },
      );
      writeFileSync(stampFile, fingerprint);
    }
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
  // Publish the shared build at the caller's path. Symlinking is safe even
  // while another suite keeps serving an earlier outDir: within one vitest
  // run the sources never change, so every symlink points at the one build
  // made for this exact source state.
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(dirname(outDir), { recursive: true });
  symlinkSync(common, outDir, 'dir');
}

// --- browser helpers --------------------------------------------------------

/** Signs in through the real login form. */
export async function login(page: Page, origin: string, email: string): Promise<void> {
  await page.goto(`${origin}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('#login-email', email);
  await page.fill('#login-password', E2E_PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL(/\/t\//, { timeout: 15_000 });
}

/** Waits until the row with this node id is rendered in the tree. */
export async function expectRow(page: Page, nodeId: string): Promise<void> {
  await page.waitForSelector(`.tree-row[data-node-id="${nodeId}"]`, { timeout: 15_000 });
}

function row(page: Page, nodeId: string): Locator {
  return page.locator(`.tree-row[data-node-id="${nodeId}"]`).first();
}

/** Expands a row by its twirl when it is collapsed (no-op when expanded). */
export async function expandRow(page: Page, nodeId: string): Promise<void> {
  const twirl = row(page, nodeId).locator('button.tree-twirl');
  if ((await twirl.getAttribute('aria-expanded')) === 'false') {
    await twirl.click();
    await page.waitForTimeout(150);
  }
}

/**
 * Performs a REAL mouse drag from one tree row onto another and releases in
 * the pointer band that picks the drop position (spec 10 §2: top 25 %
 * before / middle inside / bottom 25 % after). dnd-kit's PointerSensor
 * activates after 6 px, so the sequence starts with a small move before it
 * travels to the target. No handler is ever called directly.
 */
export async function dragRowOnto(
  page: Page,
  sourceId: string,
  targetId: string,
  band: 'before' | 'inside' | 'after',
): Promise<void> {
  const sourceBox = await row(page, sourceId).boundingBox();
  const targetBox = await row(page, targetId).boundingBox();
  if (sourceBox === null || targetBox === null) {
    throw new Error('drag rows are not visible in the tree');
  }
  const startX = sourceBox.x + sourceBox.width * 0.4;
  const startY = sourceBox.y + sourceBox.height / 2;
  const ratio = band === 'before' ? 0.12 : band === 'after' ? 0.88 : 0.5;
  const endX = targetBox.x + targetBox.width * 0.5;
  const endY = targetBox.y + targetBox.height * ratio;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX, startY - 12, { steps: 4 }); // activation > 6 px
  await page.mouse.move(endX, endY, { steps: 12 });
  await page.waitForTimeout(120); // let the final dragover state settle
  await page.mouse.up();
}

/** One rendered tree row (document order = rendered order). */
export interface RenderedRow {
  id: string;
  type: string;
  depth: number;
}

/** Snapshot of all currently rendered tree rows, top to bottom. */
export async function renderedRows(page: Page): Promise<RenderedRow[]> {
  return page.$$eval('.tree-row', (rows) =>
    rows.map((elm) => {
      const html = elm as HTMLElement;
      return {
        id: html.dataset.nodeId ?? '',
        type: html.dataset.type ?? '',
        depth: Number(html.dataset.depth ?? '0'),
      };
    }),
  );
}

/** Index of `id` in a snapshot; throws with the visible rows when absent. */
export function rowIndex(rows: readonly RenderedRow[], id: string): number {
  const at = rows.findIndex((row) => row.id === id);
  if (at < 0) {
    throw new Error(`row ${id} not rendered (visible: ${rows.map((r) => r.id).join(', ')})`);
  }
  return at;
}

export function rowAt(rows: readonly RenderedRow[], id: string): RenderedRow {
  return rows[rowIndex(rows, id)]!;
}

/** Text of the visible toast stack ('' when no toast is up). */
export async function toastText(page: Page): Promise<string> {
  const stack = page.locator('.toast-stack');
  if ((await stack.count()) === 0) {
    return '';
  }
  return (await stack.innerText()).replace(/\s+/g, ' ').trim();
}

/** Clicks the action button (the "Undo") of the current toast stack. */
export async function clickToastAction(page: Page): Promise<void> {
  await page.locator('.toast-stack .toast__action').first().click();
}

export type { Browser };
