/**
 * Collaboration caret lifecycle (card B4, docs/spec/04 presence): a remote
 * session's caret and presence entry must vanish as soon as that session is
 * gone — on sign out and in-app navigation immediately (the client clears
 * its awareness and destroys the provider), on tab close at the latest when
 * the collab server garbage-collects the awareness state (y-protocols
 * outdatedTimeout 30 s, sweep every 3 s — the server removes the states of
 * a closed connection right away, the timeout only covers half-open
 * sockets).
 *
 * Two real browser contexts, two DIFFERENT users (an admin and a book
 * editor) on the same page: context A is the measuring instrument for what
 * context B's awareness does. Different user names matter: the presence row
 * deduplicates by user id (peersFromAwareness) while the caret is rendered
 * per Yjs client id, so only two distinct users can observe both the caret
 * and the avatar of the other session.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Browser, BrowserContext, BrowserServer, Page } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite installs and loads Playwright browsers from the profile cache.
// Set before playwright is imported (its registry reads the variable on
// import; a static value import would be hoisted past this line).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

import {
  buildWebBundle,
  E2E_PASSWORD,
  login,
  openE2eEnvironment,
  type E2eEnvironment,
} from './harness.js';
import { hashPassword } from '../../src/server/auth/password.js';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../src/server/db/util.js';

// --- fixture ----------------------------------------------------------------

const BEN_EMAIL = 'ben@e2e.example';
const BEN_NAME = 'Ben Editor';
const ADMIN_NAME = 'E2e Admin';
const EDITOR = '.page-editor .tiptap';
const PRESENCE = (name: string): string =>
  `[data-testid="presence-avatars"] .presence-avatar[title="${name}"]`;
const CARET_LABEL = (name: string): string => `.collab-caret__label:text-is("${name}")`;

interface Fixture {
  origin: string;
  env: E2eEnvironment;
  contextA: BrowserContext;
  contextB: BrowserContext;
  pageA: Page; // admin — the observer
  pageB: Page; // book editor — the session that leaves
  consoleErrors: string[];
  tenantId: string;
}

/**
 * Console noise that is app behaviour, not breakage:
 *  - 403: Ben (book editor without org/project grants) cannot expand the
 *    tree's org/project roots — the known tree.get root-gate behaviour.
 *  - 401: the login page's anonymous /api/auth/me probe after sign out.
 */
function isExpectedNoise(text: string): boolean {
  return text.includes('403 (Forbidden)') || text.includes('401 (Unauthorized)');
}

let webDist = '';
let browser: Browser;
const killedServers: BrowserServer[] = [];
let fixture: Fixture | null = null;

async function freshFixture(): Promise<Fixture> {
  if (fixture !== null) {
    await fixture.contextB.close().catch(() => undefined);
    await fixture.contextA.close().catch(() => undefined);
    await fixture.env.shutdown();
  }
  const env = await openE2eEnvironment();
  let contextA: BrowserContext | null = null;
  let contextB: BrowserContext | null = null;
  try {
    const origin = await env.serve(webDist);
    const tenant = await env.db
      .selectFrom('tenants')
      .select('id')
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    const tenantId = tenant.id;
    // Ben: plain member with an `editor` grant on Book One, so both users
    // open the seeded draft pages as editors and both run a collab session.
    const benId = newId();
    await env.db
      .insertInto('users')
      .values({
        id: benId,
        email: BEN_EMAIL,
        name: BEN_NAME,
        password_hash: await hashPassword(E2E_PASSWORD),
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    await scoped(env.db, tenantId)
      .insertInto('tenant_members', {
        id: newId(),
        user_id: benId,
        role: 'user',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    await scoped(env.db, tenantId)
      .insertInto('permissions', {
        id: newId(),
        object_type: 'book',
        object_id: env.world.bk1,
        principal_type: 'user',
        principal_id: benId,
        role: 'editor',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();

    const consoleErrors: string[] = [];
    const watch = (page: Page, label: string): void => {
      page.on('pageerror', (error) => consoleErrors.push(`${label} pageerror: ${error.message}`));
      page.on('console', (message) => {
        if (message.type() === 'error' && !isExpectedNoise(message.text())) {
          consoleErrors.push(`${label} console: ${message.text()}`);
        }
      });
      page.on('response', (response) => {
        if (response.url().includes('/api/') && response.status() >= 500) {
          consoleErrors.push(`${label} http ${String(response.status())}: ${response.url()}`);
        }
      });
    };
    contextA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageA = await contextA.newPage();
    watch(pageA, 'A');
    await login(pageA, origin, env.world.adminEmail);
    contextB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageB = await contextB.newPage();
    watch(pageB, 'B');
    await login(pageB, origin, BEN_EMAIL);
    consoleErrors.length = 0; // login-phase noise is not app state
    return { origin, env, contextA, contextB, pageA, pageB, consoleErrors, tenantId };
  } catch (error) {
    await contextB?.close().catch(() => undefined);
    await contextA?.close().catch(() => undefined);
    await env.shutdown().catch(() => undefined);
    throw error;
  }
}

beforeAll(async () => {
  // Dedicated dist dir (B3 convention): every e2e file builds into its own
  // directory so concurrent `vite build --emptyOutDir` runs cannot wipe a
  // sibling suite's served bundle.
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-b4');
  await buildWebBundle(webDist);
  browser = await chromium.launch();
}, 420_000);

afterAll(async () => {
  if (fixture !== null) {
    const fx = fixture;
    fixture = null;
    await fx.contextB.close().catch(() => undefined);
    await fx.contextA.close().catch(() => undefined);
    await fx.env.shutdown().catch(() => undefined);
  }
  for (const extra of killedServers.splice(0)) {
    await Promise.race([
      extra.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]);
  }
  await browser?.close().catch(() => undefined);
}, 180_000);

// --- helpers ------------------------------------------------------------------

let pageCounter = 0;

/** A seeded draft page with one recognizable paragraph (own row per
 * scenario keeps the scenarios isolated). */
async function insertDraftPage(fx: Fixture): Promise<string> {
  pageCounter += 1;
  const pageId = crypto.randomUUID();
  const now = Date.now();
  await fx.env.db
    .insertInto('pages')
    .values({
      id: pageId,
      tenant_id: fx.tenantId,
      book_id: fx.env.world.bk1,
      chapter_id: null,
      parent_page_id: null,
      title: `Caret ${String(pageCounter)}`,
      slug: 'caret',
      content_json: JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'CARET PROBE' }] }],
      }),
      version: 0,
      status: 'draft',
      position: 9300 + pageCounter,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  return pageId;
}

/** Opens the page in one browser and waits for the booted collab editor. */
async function openEditor(fx: Fixture, page: Page, pageId: string): Promise<void> {
  await page.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${pageId}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector(EDITOR, { timeout: 20_000 });
}

/** Clicks into the first paragraph so the caret plugin publishes a cursor. */
async function placeCaret(page: Page): Promise<void> {
  await page.locator(`${EDITOR} p`).first().click();
}

/** Both users on the page, B focused in the editor, A sees B's caret and
 * avatar. Returns after every precondition was observed in A. */
async function twoVisibleEditors(fx: Fixture, pageId: string): Promise<void> {
  await openEditor(fx, fx.pageA, pageId);
  await openEditor(fx, fx.pageB, pageId);
  // The presence avatar proves B's awareness state (its `user`) arrived in A.
  await fx.pageA.waitForSelector(PRESENCE(BEN_NAME), { timeout: 15_000 });
  await placeCaret(fx.pageB);
  // The caret proves B's state also carries a cursor in A.
  await fx.pageA.waitForSelector(CARET_LABEL(BEN_NAME), { timeout: 15_000 });
}

/** Clicks the avatar menu and picks one menu item by exact label. */
async function menuClick(page: Page, label: string): Promise<void> {
  await page.click('.app-topbar__avatar');
  await page.click(`.user-menu__item:text-is("${label}")`);
}

// --- scenarios ---------------------------------------------------------------

describe('collaboration caret lifecycle (card B4)', () => {
  test('sign out in context B removes B caret and presence from A within 2 s', async () => {
    const fx = (fixture = await freshFixture());
    const pageId = await insertDraftPage(fx);
    await twoVisibleEditors(fx, pageId);
    // A's own tab never shows its own caret even when A has focus: with
    // both editors focused A still renders exactly ONE caret — B's.
    await placeCaret(fx.pageA);
    await fx.pageB.waitForSelector(CARET_LABEL(ADMIN_NAME), { timeout: 15_000 });
    expect(await fx.pageA.locator('.collab-caret').count()).toBe(1);

    await menuClick(fx.pageB, 'Sign out');
    await fx.pageB.waitForURL('**/login', { timeout: 15_000 });

    // Required behaviour (spec 04): sign-out clears the awareness state
    // explicitly, so every other editor loses the caret and the presence
    // entry immediately — 2 s is the card's assertion window.
    await fx.pageA.waitForSelector(CARET_LABEL(BEN_NAME), { state: 'hidden', timeout: 2_000 });
    await fx.pageA.waitForSelector(PRESENCE(BEN_NAME), { state: 'hidden', timeout: 2_000 });
    expect(fx.consoleErrors).toEqual([]);
  }, 240_000);

  test('in-app navigation away from the page removes B caret and presence from A within 2 s', async () => {
    const fx = (fixture = await freshFixture());
    const pageId = await insertDraftPage(fx);
    await twoVisibleEditors(fx, pageId);

    await menuClick(fx.pageB, 'Settings');
    // The /settings index route replaces to /settings/appearance (App.tsx,
    // card U1-era theme work), so the bare /settings URL exists only for a
    // render tick. Accept both URLs: the assertion keeps its full meaning
    // (B left the page for the settings area) without racing the redirect.
    await fx.pageB.waitForURL(/\/settings(\/|$)/, { timeout: 15_000 });

    await fx.pageA.waitForSelector(CARET_LABEL(BEN_NAME), { state: 'hidden', timeout: 2_000 });
    await fx.pageA.waitForSelector(PRESENCE(BEN_NAME), { state: 'hidden', timeout: 2_000 });
    expect(fx.consoleErrors).toEqual([]);
  }, 240_000);

  test('closing context B removes B caret and presence from A by the awareness timeout at the latest', async () => {
    const fx = (fixture = await freshFixture());
    const pageId = await insertDraftPage(fx);
    await twoVisibleEditors(fx, pageId);

    // Tab close: the socket goes away without any client-side farewell
    // guarantee. A graceful browser close reaches the server right away;
    // a half-open socket is covered by the server awareness timeout
    // (30 s) plus its 3 s sweep — the card allows timeout + margin.
    await fx.contextB.close();

    await fx.pageA.waitForSelector(CARET_LABEL(BEN_NAME), { state: 'hidden', timeout: 45_000 });
    await fx.pageA.waitForSelector(PRESENCE(BEN_NAME), { state: 'hidden', timeout: 45_000 });
    expect(fx.consoleErrors).toEqual([]);
  }, 240_000);

  test('sign out in a second tab of the SAME user removes the caret from the first tab within 2 s', async () => {
    // The reported production scenario: one support account open twice.
    // Same user means the presence row deduplicates (peersFromAwareness
    // skips own user id), so the caret is the only instrument — exactly
    // what the report described as the surviving artefact.
    const fx = (fixture = await freshFixture());
    const pageId = await insertDraftPage(fx);
    await openEditor(fx, fx.pageA, pageId);
    const tabB = await fx.contextA.newPage(); // same cookie: one session, two tabs
    await openEditor(fx, tabB, pageId);
    await placeCaret(tabB);
    await fx.pageA.waitForSelector(CARET_LABEL(ADMIN_NAME), { timeout: 15_000 });
    // Own tab never renders its own caret: A shows exactly one caret — tab B's.
    expect(await fx.pageA.locator('.collab-caret').count()).toBe(1);
    // Same-user presence row is deduplicated by user id, never doubled.
    expect(await fx.pageA.locator('.presence-avatars').count()).toBe(0);

    await menuClick(tabB, 'Sign out');
    await tabB.waitForURL('**/login', { timeout: 15_000 });

    await fx.pageA.waitForSelector(CARET_LABEL(ADMIN_NAME), { state: 'hidden', timeout: 2_000 });
    expect(fx.consoleErrors).toEqual([]);
  }, 240_000);

  test('an abruptly killed browser removes the caret from A promptly', async () => {
    const fx = (fixture = await freshFixture());
    const pageId = await insertDraftPage(fx);
    // A dedicated browser in its own driver process: launchServer exposes
    // the real OS process, so SIGKILL tears the sockets down without any
    // pagehide or provider teardown running — the abrupt-crash case.
    const serverB = await chromium.launchServer();
    killedServers.push(serverB);
    const browserB = await chromium.connect({ wsEndpoint: serverB.wsEndpoint() });
    const contextK = await browserB.newContext({ viewport: { width: 1280, height: 900 } });
    const pageK = await contextK.newPage();
    await login(pageK, fx.origin, BEN_EMAIL);
    await openEditor(fx, fx.pageA, pageId);
    await openEditor(fx, pageK, pageId);
    await fx.pageA.waitForSelector(PRESENCE(BEN_NAME), { timeout: 15_000 });
    await placeCaret(pageK);
    await fx.pageA.waitForSelector(CARET_LABEL(BEN_NAME), { timeout: 15_000 });

    // SIGKILL: nothing sends an awareness removal — the server must reap
    // the state from the now-dead connection and broadcast the removal.
    serverB.process()?.kill('SIGKILL');
    await fx.pageA.waitForSelector(CARET_LABEL(BEN_NAME), { state: 'hidden', timeout: 45_000 });
    await fx.pageA.waitForSelector(PRESENCE(BEN_NAME), { state: 'hidden', timeout: 45_000 });
    expect(fx.consoleErrors).toEqual([]);
  }, 240_000);

  test('losing B network removes the caret from A within the awareness timeout plus margin', async () => {
    const fx = (fixture = await freshFixture());
    const pageId = await insertDraftPage(fx);
    await openEditor(fx, fx.pageA, pageId);
    await openEditor(fx, fx.pageB, pageId);
    await fx.pageA.waitForSelector(PRESENCE(BEN_NAME), { timeout: 15_000 });
    await placeCaret(fx.pageB);
    await fx.pageA.waitForSelector(CARET_LABEL(BEN_NAME), { timeout: 15_000 });

    // Chromium drops established sockets on going offline; the latest the
    // state may survive is the y-protocols awareness timeout (30 s) plus
    // its sweep period (3 s) — asserted with margin below.
    await fx.contextB.setOffline(true);
    await fx.pageA.waitForSelector(CARET_LABEL(BEN_NAME), { state: 'hidden', timeout: 45_000 });
    await fx.pageA.waitForSelector(PRESENCE(BEN_NAME), { state: 'hidden', timeout: 45_000 });
    expect(fx.consoleErrors).toEqual([]);
  }, 240_000);
});
