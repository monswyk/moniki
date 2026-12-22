/**
 * The Publish/Unpublish toggle (card U1, docs/spec/04 "Publish and
 * versions"). Real browser, real clicks, two distinct users:
 *
 *  - an editor (the seeded admin) publishes a draft and takes it back to
 *    draft again through the ONE toggle button in the page header;
 *  - a plain tenant member (viewer) is the measuring instrument: the page
 *    must appear in their tree and answer their direct URL exactly while it
 *    is published, and must be gone from both once it is back to draft;
 *  - editing a published page flips the toggle back to "Publish" (the live
 *    Yjs state differs from the published content), and publishing again
 *    flips it to "Unpublish" — where it stays even after the debounced
 *    collab store has run, because live and published content are equal.
 *
 * Version semantics are asserted against the database: unpublishing creates
 * no version, every publish creates exactly one.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright';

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
  expandRow,
  login,
  openE2eEnvironment,
  renderedRows,
  type E2eEnvironment,
} from './harness.js';
import { hashPassword } from '../../src/server/auth/password.js';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../src/server/db/util.js';

// --- fixture ----------------------------------------------------------------

const VIEWER_EMAIL = 'vera@e2e.example';
const EDITOR = '.page-editor .tiptap';
const TOGGLE = '[data-testid="publish-toggle"]';
const BADGE = '.page-editor-actions .page-status';

interface Fixture {
  origin: string;
  env: E2eEnvironment;
  context: BrowserContext;
  viewerContext: BrowserContext;
  page: Page; // the editor (admin)
  viewerPage: Page; // a plain tenant member — reads published content only
  consoleErrors: string[];
  tenantId: string;
}

let webDist = '';
let browser: Browser;
let fixture: Fixture | null = null;

/** Signs a second user in (same harness password) in its own context. */
async function loginViewer(origin: string, context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await login(page, origin, VIEWER_EMAIL);
  return page;
}

async function freshFixture(): Promise<Fixture> {
  if (fixture !== null) {
    await fixture.viewerContext.close().catch(() => undefined);
    await fixture.context.close();
    await fixture.env.shutdown();
  }
  const env = await openE2eEnvironment();
  let context: BrowserContext | null = null;
  let viewerContext: BrowserContext | null = null;
  try {
    const origin = await env.serve(webDist);
    const tenant = await env.db
      .selectFrom('tenants')
      .select('id')
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    const tenantId = tenant.id;

    // A plain tenant member and one PUBLIC book: this is exactly how a
    // viewer reads published pages (spec 03) — a member without any object
    // role on a private book could not even see the published page.
    const viewerId = newId();
    await env.db
      .insertInto('users')
      .values({
        id: viewerId,
        email: VIEWER_EMAIL,
        name: 'Vera Viewer',
        password_hash: await hashPassword(E2E_PASSWORD),
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    await scoped(env.db, tenantId)
      .insertInto('tenant_members', {
        id: newId(),
        user_id: viewerId,
        role: 'user',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    await scoped(env.db, tenantId)
      .updateTable('books')
      .set({ is_public: true })
      .where('id', '=', env.world.bk1)
      .execute();
    // p1 becomes the viewer's stable home page for tree checks.
    await scoped(env.db, tenantId)
      .updateTable('pages')
      .set({ status: 'published' })
      .where('id', '=', env.world.p1)
      .execute();
    // Navigation containers: tree.get roots an org/project subtree at that
    // object and gates the ROOT by the engine role (main's product
    // behaviour), so a pure public-book reader cannot expand an org or
    // project row. The scenarios only need a READ-ONLY reader, so the
    // fixture grants `reader` on the two containers it navigates through —
    // page-level visibility still hinges on draft/published alone.
    for (const [objectType, objectId] of [
      ['organization', env.world.org1],
      ['project', env.world.prj1],
    ] as const) {
      await scoped(env.db, tenantId)
        .insertInto('permissions', {
          id: newId(),
          object_type: objectType,
          object_id: objectId,
          principal_type: 'user',
          principal_id: viewerId,
          role: 'reader',
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
    }

    const context_ = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    context = context_;
    const page = await context_.newPage();
    const consoleErrors: string[] = [];
    page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(`console: ${message.text()}`);
    });
    page.on('response', (response) => {
      // The viewer's direct-URL checks intentionally hit a 404; those are
      // the assertion, not app noise.
      if (response.url().includes('/api/') && response.status() >= 500) {
        consoleErrors.push(`http ${String(response.status())}: ${response.url()}`);
      }
    });
    await login(page, origin, env.world.adminEmail);

    viewerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const viewerPage = await loginViewer(origin, viewerContext);

    consoleErrors.length = 0; // login-phase noise (anonymous /api/auth/me probe) is not app state
    return {
      origin,
      env,
      context: context_,
      viewerContext,
      page,
      viewerPage,
      consoleErrors,
      tenantId,
    };
  } catch (error) {
    await viewerContext?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await env.shutdown().catch(() => undefined);
    throw error;
  }
}

beforeAll(async () => {
  // Dedicated dist dir (B3 convention): every e2e file builds into its own
  // directory so concurrent `vite build --emptyOutDir` runs cannot wipe a
  // sibling suite's served bundle.
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-u1');
  await buildWebBundle(webDist);
  browser = await chromium.launch();
}, 420_000);

afterAll(async () => {
  if (fixture !== null) {
    const fx = fixture;
    await fx.viewerContext.close().catch(() => undefined);
    await fx.context.close().catch(() => undefined);
    await fx.env.shutdown().catch(() => undefined);
    fixture = null;
  }
  await browser?.close().catch(() => undefined);
}, 180_000);

// --- helpers ------------------------------------------------------------------

let pageCounter = 0;

/** A seeded draft page with one recognizable paragraph, opened in the
 * editor's browser. One page per scenario keeps the scenarios isolated. */
async function openDraftPage(fx: Fixture, text: string): Promise<string> {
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
      title: `Toggle ${String(pageCounter)}`,
      slug: 'toggle',
      content_json: JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
      }),
      version: 0,
      status: 'draft',
      position: 9100 + pageCounter,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await fx.page.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${pageId}`, {
    waitUntil: 'domcontentloaded',
  });
  await fx.page.waitForSelector(EDITOR);
  return pageId;
}

const toggleLabel = (fx: Fixture): Promise<string> => fx.page.locator(TOGGLE).innerText();

const badgeLabel = (fx: Fixture): Promise<string> => fx.page.locator(BADGE).innerText();

/** True when the page row is rendered in the viewer's tree. The tree lives
 * in the sidebar of the page view, so the viewer travels on a stable,
 * published home page (p1, published by the fixture) and expands the whole
 * path (org1 > prj1 > Book One) from there; each check is a fresh load, so
 * the answer comes from a fresh fetch, not from a stale React cache. */
async function viewerTreeShows(fx: Fixture, pageId: string): Promise<boolean> {
  await fx.viewerPage.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${fx.env.world.p1}`, {
    waitUntil: 'domcontentloaded',
  });
  await fx.viewerPage.waitForSelector('.tree-row');
  await expandRow(fx.viewerPage, fx.env.world.org1);
  await expandRow(fx.viewerPage, fx.env.world.prj1);
  await expandRow(fx.viewerPage, fx.env.world.bk1);
  await fx.viewerPage.waitForTimeout(250);
  const rows = await renderedRows(fx.viewerPage);
  return rows.some((row) => row.id === pageId);
}

/** Opens the direct URL as the viewer and reports the outcome: 'content'
 * when the page rendered, 'not-found' when the app answered with the
 * error panel (pages.get's 404 for a hidden draft, spec 04). */
async function viewerDirectUrl(fx: Fixture, pageId: string): Promise<'content' | 'not-found'> {
  await fx.viewerPage.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${pageId}`, {
    waitUntil: 'domcontentloaded',
  });
  // Readers get the read-only rendering (PageContent's `.page-content`);
  // a hidden page answers with the error panel instead (pages.get 404).
  await fx.viewerPage.waitForSelector('.page-content, .error-text', { timeout: 15_000 });
  return (await fx.viewerPage.locator('.page-content').count()) > 0 ? 'content' : 'not-found';
}

const versionRows = (fx: Fixture, pageId: string): Promise<number> =>
  fx.env.db
    .selectFrom('page_versions')
    .select('id')
    .where('page_id', '=', pageId)
    .execute()
    .then((rows) => rows.length);

const pageStatus = (fx: Fixture, pageId: string): Promise<string> =>
  fx.env.db
    .selectFrom('pages')
    .select('status')
    .where('id', '=', pageId)
    .executeTakeFirstOrThrow()
    .then((row) => row.status);

// --- scenarios ---------------------------------------------------------------

describe('publish/unpublish toggle (e2e, card U1)', () => {
  test('publish shows the page to a viewer; unpublish hides it again (tree + direct URL)', async () => {
    const fx = (fixture ??= await freshFixture());
    const pageId = await openDraftPage(fx, 'TOGGLE-CONTENT');

    // Draft: the toggle offers "Publish"; the viewer sees nothing anywhere.
    await expect.poll(() => toggleLabel(fx), { timeout: 10_000 }).toBe('Publish');
    await expect.poll(() => badgeLabel(fx), { timeout: 10_000 }).toBe('Draft');
    expect(await viewerTreeShows(fx, pageId)).toBe(false);
    expect(await viewerDirectUrl(fx, pageId)).toBe('not-found');
    expect(await versionRows(fx, pageId)).toBe(0);

    // Publish: header follows immediately (badge + toggle).
    await fx.page.locator(TOGGLE).click();
    await expect.poll(() => badgeLabel(fx), { timeout: 15_000 }).toBe('Published');
    await expect.poll(() => toggleLabel(fx), { timeout: 10_000 }).toBe('Unpublish');
    expect(await pageStatus(fx, pageId)).toBe('published');
    expect(await versionRows(fx, pageId)).toBe(1);

    // The viewer now sees the page in the tree and its content on the URL.
    await expect.poll(async () => viewerTreeShows(fx, pageId), { timeout: 15_000 }).toBe(true);
    expect(await viewerDirectUrl(fx, pageId)).toBe('content');
    expect(await fx.viewerPage.locator('.page-content').innerText()).toContain('TOGGLE-CONTENT');

    // Unpublish: back to draft — no second version was created.
    await fx.page.locator(TOGGLE).click();
    await expect.poll(() => badgeLabel(fx), { timeout: 15_000 }).toBe('Draft');
    await expect.poll(() => toggleLabel(fx), { timeout: 10_000 }).toBe('Publish');
    expect(await pageStatus(fx, pageId)).toBe('draft');
    expect(await versionRows(fx, pageId)).toBe(1);

    // Gone for the viewer — tree row and direct URL alike.
    await expect.poll(async () => viewerTreeShows(fx, pageId), { timeout: 15_000 }).toBe(false);
    expect(await viewerDirectUrl(fx, pageId)).toBe('not-found');

    // Republishing works and creates the NEXT version (spec 04).
    await fx.page.locator(TOGGLE).click();
    await expect.poll(() => badgeLabel(fx), { timeout: 15_000 }).toBe('Published');
    expect(await versionRows(fx, pageId)).toBe(2);

    expect(fx.consoleErrors).toEqual([]);
  }, 180_000);

  test('editing a published page demands "Publish" again; publishing restores "Unpublish" durably', async () => {
    const fx = (fixture ??= await freshFixture());
    const pageId = await openDraftPage(fx, 'BEFORE-EDIT');

    // Publish the untouched draft.
    await fx.page.locator(TOGGLE).click();
    await expect.poll(() => toggleLabel(fx), { timeout: 15_000 }).toBe('Unpublish');

    // Type into the editor. The dirty verdict is a server computation and
    // the client refetches debounced; the collab store is debounced too —
    // so poll generously. "Unpublished changes" must also appear.
    await fx.page.locator(EDITOR).click();
    await fx.page.keyboard.press('End');
    await fx.page.keyboard.type(' + AFTER-EDIT');
    await expect.poll(() => toggleLabel(fx), { timeout: 30_000, interval: 1_000 }).toBe('Publish');
    await expect
      .poll(() => fx.page.locator('[data-testid="unpublished-chip"]').count(), { timeout: 15_000 })
      .toBe(1);

    // Publishing the live state creates version 2 and earns "Unpublish".
    await fx.page.locator(TOGGLE).click();
    await expect.poll(() => toggleLabel(fx), { timeout: 15_000 }).toBe('Unpublish');
    await expect
      .poll(() => fx.page.locator('[data-testid="unpublished-chip"]').count(), { timeout: 15_000 })
      .toBe(0);
    expect(await versionRows(fx, pageId)).toBe(2);

    // Durability check: the debounced collab store moves the persisted
    // state's timestamp AFTER the publish — content-equality must keep the
    // toggle on "Unpublish" anyway (that is the whole point of U1's
    // comparison being content-based).
    await fx.page.waitForTimeout(4_000);
    await fx.page.reload({ waitUntil: 'domcontentloaded' });
    await fx.page.waitForSelector(EDITOR);
    await expect.poll(() => toggleLabel(fx), { timeout: 15_000 }).toBe('Unpublish');
    const body = await fx.page.locator(EDITOR).innerText();
    expect(body).toContain('AFTER-EDIT');

    expect(fx.consoleErrors).toEqual([]);
  }, 180_000);
});
