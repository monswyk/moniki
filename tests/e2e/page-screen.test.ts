/**
 * The page screen of card F3 (Editor.dc.html): real-browser geometry.
 *
 *  - the document sits on one rounded surface with the SAME 24 px distance
 *    on all four sides inside the content column (getBoundingClientRect);
 *  - the toolbar docks directly below the page bar and stays visible while
 *    a long page scrolls (sticky);
 *  - a long title wraps in the frameless field instead of being cut off;
 *  - viewers and version views share bar and surface without toolbar and
 *    publish switch;
 *  - at 375 px the distance shrinks to 12 px, the toolbar scrolls
 *    horizontally and the page itself does not overflow.
 *
 * Screenshots (light/dark at 1440x900, plus 1100x800 and 375x800) are
 * written next to this suite's cache dir for attachment to the card.
 */
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright';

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

const EDITOR = '.page-editor .tiptap';
const SHOTS = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-f3');

interface Fixture {
  origin: string;
  env: E2eEnvironment;
  context: BrowserContext;
  viewerContext: BrowserContext;
  page: Page;
  viewerPage: Page;
  consoleErrors: string[];
  tenantId: string;
}

let webDist = '';
let browser: Browser;
let fixture: Fixture | null = null;

async function freshFixture(): Promise<Fixture> {
  const env = await openE2eEnvironment();
  const origin = await env.serve(webDist);
  let context: BrowserContext | null = null;
  let viewerContext: BrowserContext | null = null;
  try {
    const tenantId = await env.db
      .selectFrom('tenants')
      .select('id')
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow()
      .then((row) => row.id);
    // A plain member reads the public book's published pages (card U1's
    // proven pattern, halved: only the read-view checks need a second user).
    const viewerId = newId();
    await env.db
      .insertInto('users')
      .values({
        id: viewerId,
        email: 'f3-viewer@e2e.example',
        name: 'Fera Viewer',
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

    context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(`console: ${message.text()}`);
    });
    await login(page, origin, env.world.adminEmail);

    viewerContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const viewerPage = await viewerContext.newPage();
    await login(viewerPage, origin, 'f3-viewer@e2e.example');
    consoleErrors.length = 0;
    return {
      origin,
      env,
      context,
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
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-f3');
  mkdirSync(SHOTS, { recursive: true });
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

let pageCounter = 0;

/** Draft page with `blocks` paragraphs, opened in the editor browser. */
async function openPage(fx: Fixture, blocks: number, title = 'F3 Page'): Promise<string> {
  pageCounter += 1;
  const pageId = crypto.randomUUID();
  const now = Date.now();
  const content = {
    type: 'doc',
    content: Array.from({ length: blocks }, (_, i) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: `F3-SENTINEL-${String(i)} paragraph body` }],
    })),
  };
  await fx.env.db
    .insertInto('pages')
    .values({
      id: pageId,
      tenant_id: fx.tenantId,
      book_id: fx.env.world.bk1,
      chapter_id: null,
      parent_page_id: null,
      title,
      slug: 'f3',
      content_json: JSON.stringify(content),
      version: 0,
      status: 'draft',
      position: 9500 + pageCounter,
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

/** Distances between the surface box and its padded body container. */
function gaps(page: Page): Promise<{ top: number; right: number; bottom: number; left: number }> {
  return page.evaluate(() => {
    const body = document.querySelector('.page-body');
    const surface = document.querySelector('.page-surface');
    if (body === null || surface === null) throw new Error('screen structure missing');
    const b = body.getBoundingClientRect();
    const s = surface.getBoundingClientRect();
    return {
      top: s.top - b.top,
      right: b.right - s.right,
      bottom: b.bottom - s.bottom,
      left: s.left - b.left,
    };
  });
}

const themeOf = (page: Page): Promise<string> =>
  page.evaluate(() => document.documentElement.dataset.theme ?? '');

describe('page screen geometry (card F3, e2e)', () => {
  test('equal 24 px distance, rounded surface, docked sticky toolbar on a long page', async () => {
    const fx = (fixture ??= await freshFixture());
    // A genuinely long page so the sticky behaviour can be observed.
    const pageId = await openPage(fx, 80);

    // Page bar directly below the 56 px app header, no chrome in between.
    const bar = await fx.page.locator('[data-testid="page-bar"]').boundingBox();
    const header = await fx.page.locator('.app-topbar').boundingBox();
    expect(header).not.toBeNull();
    expect(bar).not.toBeNull();
    expect(Math.abs((bar?.y ?? 0) - (header?.y ?? 0) - (header?.height ?? 0))).toBeLessThanOrEqual(
      1,
    );

    const box = await gaps(fx.page);
    expect(Math.round(box.top)).toBe(24);
    expect(Math.round(box.left)).toBe(24);
    expect(Math.round(box.right)).toBe(24);
    // Bottom: the body's padding below the surface is also 24 (the surface
    // is the last child, so `bottom` measured from the padded box is 24).
    expect(Math.round(box.bottom)).toBe(24);
    const style = await fx.page.evaluate(() => {
      const s = getComputedStyle(document.querySelector('.page-surface') as Element);
      return { radius: s.borderRadius, border: s.borderTopWidth + ' ' + s.borderTopStyle };
    });
    expect(style.radius).toBe('16px');
    expect(style.border).toBe('1px solid');

    // Dock: toolbar between bar and body, with the block groups.
    const dock = fx.page.locator('[data-testid="page-toolbar"]');
    expect(await dock.locator('.editor-topbar').count()).toBe(1);
    expect(await fx.page.locator('.editor-topbar__separator').count()).toBeGreaterThan(2);
    const dockBox = await dock.boundingBox();
    const bodyBox = await fx.page.locator('.page-body').boundingBox();
    expect((dockBox?.y ?? 0) + (dockBox?.height ?? 0)).toBeLessThanOrEqual((bodyBox?.y ?? 0) + 1);

    // Long page: scrolling keeps the toolbar pinned below the header.
    const docHeight = await fx.page.evaluate(
      () => (document.querySelector('.app-main') as HTMLElement).scrollHeight,
    );
    expect(docHeight).toBeGreaterThan(3000);
    // The document scrolls in the window (the shell itself has no own
    // scroll container), which is also what the sticky offsets key off.
    await fx.page.evaluate(() => window.scrollTo(0, 1200));
    await fx.page.waitForTimeout(150);
    const stuck = await fx.page.evaluate(() => {
      const t = document.querySelector('.page-toolbar');
      const h = document.querySelector('.app-topbar');
      if (t === null || h === null) throw new Error('missing');
      return {
        toolbarTop: t.getBoundingClientRect().top,
        headerBottom: h.getBoundingClientRect().bottom,
      };
    });
    expect(Math.abs(stuck.toolbarTop - stuck.headerBottom)).toBeLessThanOrEqual(1);
    // And the document text scrolled underneath it.
    expect(await fx.page.evaluate(() => window.scrollY)).toBeGreaterThan(600);

    // A long title wraps in the frameless field (no cut-off): the field
    // grows instead of scrolling horizontally, and the full text is there.
    const longTitle =
      'Release Notes for the March release covering collaboration, publishing, versioning and search';
    const titleField = fx.page.locator('[data-testid="page-title"]');
    await titleField.fill(longTitle);
    await titleField.blur();
    // Blur saves through the normal rename mutation; poll until the saved
    // title is back from the server in the field.
    await expect.poll(() => titleField.inputValue(), { timeout: 15_000 }).toBe(longTitle);
    const title = await fx.page.evaluate(() => {
      const el = document.querySelector('.page-title-input') as HTMLTextAreaElement;
      return {
        grows: el.scrollHeight <= el.clientHeight + 1,
        frameless: getComputedStyle(el).borderStyle === 'none',
      };
    });
    expect(title.grows).toBe(true); // auto-grows, never cuts off
    expect(title.frameless).toBe(true);
    void pageId;

    expect(fx.consoleErrors).toEqual([]);
  }, 240_000);

  test('viewer and version views keep bar and surface without toolbar or switch', async () => {
    const fx = (fixture ??= await freshFixture());
    // Publish the long page (editor side) so the viewer can open it.
    await fx.page.locator('[data-testid="publish-toggle"]').click();
    await expect
      .poll(() => fx.page.locator('[data-testid="publish-toggle"]').innerText(), {
        timeout: 15_000,
      })
      .toBe('Published');
    const pageId = await currentId(fx.page);

    await fx.viewerPage.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${pageId ?? ''}`, {
      waitUntil: 'domcontentloaded',
    });
    await fx.viewerPage.waitForSelector('.page-content');
    expect(await fx.viewerPage.locator('[data-testid="page-bar"]').count()).toBe(1);
    expect(await fx.viewerPage.locator('.page-body .page-surface').count()).toBe(1);
    expect(await fx.viewerPage.locator('[data-testid="page-toolbar"]').count()).toBe(0);
    expect(await fx.viewerPage.locator('[data-testid="publish-toggle"]').count()).toBe(0);
    // Same 24 px distance for the read view.
    const box = await gaps(fx.viewerPage);
    expect([Math.round(box.top), Math.round(box.left), Math.round(box.right)]).toEqual([
      24, 24, 24,
    ]);

    // Version view: banner ABOVE the surface, still no toolbar/switch.
    // (Opened on the editor's tab — version reads need an object role.)
    await fx.page.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${pageId ?? ''}?version=1`, {
      waitUntil: 'domcontentloaded',
    });
    await fx.page.waitForSelector('.version-banner', { timeout: 15_000 });
    const order = await fx.page.evaluate(() => {
      const banner = document.querySelector('.version-banner');
      const surface = document.querySelector('.page-surface');
      if (banner === null || surface === null) return null;
      return (banner.compareDocumentPosition(surface) & Node.DOCUMENT_POSITION_FOLLOWING) > 0;
    });
    expect(order).toBe(true);
    expect(await fx.page.locator('[data-testid="page-toolbar"]').count()).toBe(0);
    expect(await fx.page.locator('[data-testid="publish-toggle"]').count()).toBe(0);
  }, 240_000);

  test('375 px: 12 px distance, horizontally scrollable toolbar, no page overflow', async () => {
    const fx = (fixture ??= await freshFixture());
    await fx.page.setViewportSize({ width: 375, height: 800 });
    const keep = await currentId(fx.page);
    await fx.page.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${keep}`, {
      waitUntil: 'domcontentloaded',
    });
    await fx.page.waitForSelector(EDITOR);
    const box = await gaps(fx.page);
    expect(Math.round(box.top)).toBe(12);
    expect(Math.round(box.left)).toBe(12);
    expect(Math.round(box.right)).toBe(12);
    const overflow = await fx.page.evaluate(() => ({
      page: document.documentElement.scrollWidth,
      inner: window.innerWidth,
      // The toolbar row itself is the horizontal scroll container at phone
      // width (spec: the toolbar scrolls, the page does not).
      toolbar: (() => {
        const t = document.querySelector('.page-toolbar .editor-topbar');
        return t === null
          ? null
          : {
              scroll: t.scrollWidth,
              client: t.clientWidth,
              style: getComputedStyle(t).overflowX,
            };
      })(),
    }));
    expect(overflow.page).toBeLessThanOrEqual(overflow.inner + 1);
    expect(overflow.toolbar).not.toBeNull();
    expect(overflow.toolbar?.style).toBe('auto');
    expect(overflow.toolbar?.scroll ?? 0).toBeGreaterThan(overflow.toolbar?.client ?? 1e9);
    // The toolbar scrolls its buttons into view.
    await fx.page.evaluate(() => {
      const t = document.querySelector('.page-toolbar .editor-topbar');
      if (t !== null) (t as HTMLElement).scrollLeft = 200;
    });
    expect(
      await fx.page.evaluate(
        () => (document.querySelector('.page-toolbar .editor-topbar') as HTMLElement).scrollLeft,
      ),
    ).toBeGreaterThan(0);
    await fx.page.setViewportSize({ width: 1440, height: 900 });
  }, 240_000);

  test('screenshots light and dark at 1440x900, plus 1100x800 and 375x800', async () => {
    const fx = (fixture ??= await freshFixture());
    await fx.page.setViewportSize({ width: 1440, height: 900 });
    const keep = await currentId(fx.page);
    await fx.page.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${keep}`, {
      waitUntil: 'domcontentloaded',
    });
    await fx.page.waitForSelector(EDITOR);
    await fx.page.waitForTimeout(300);
    // Card E3/F2 lesson: only shoot the theme that was ASSERTED. The
    // theme ids are the token set names (dark `moniki`, light `monikihell`).
    expect(['moniki', 'monikihell']).toContain(await themeOf(fx.page));
    const theme = await themeOf(fx.page);
    await fx.page.screenshot({ path: join(SHOTS, `editor-${theme}-1440x900.png`) });
    await fx.page.getByRole('button', { name: /theme/i }).click();
    await fx.page.waitForTimeout(200);
    expect(await themeOf(fx.page)).not.toBe(theme);
    await fx.page.screenshot({
      path: join(SHOTS, `editor-${await themeOf(fx.page)}-1440x900.png`),
    });
    await fx.page.setViewportSize({ width: 1100, height: 800 });
    await fx.page.waitForTimeout(250);
    await fx.page.screenshot({
      path: join(SHOTS, `editor-${await themeOf(fx.page)}-1100x800.png`),
    });
    await fx.page.setViewportSize({ width: 375, height: 800 });
    await fx.page.waitForTimeout(250);
    await fx.page.screenshot({ path: join(SHOTS, `editor-${await themeOf(fx.page)}-375x800.png`) });
    console.log('F3 screenshots:', SHOTS);
  }, 240_000);
});

/** Id of the page the given tab is currently showing (last URL segment). */
async function currentId(page: Page): Promise<string> {
  return page.evaluate(() => location.pathname.split('/').pop() ?? '');
}
