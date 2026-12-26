/**
 * The slash menu as a multi-column grid (card U2). Runs at exactly
 * 1280×720 — the viewport the card names — and proves the properties the
 * card requires: opening `/` shows EVERY entry without the popup ever
 * scrolling (light and dark theme, screenshots written for the review),
 * a mouse click inserts a heading and a panel (persisted, verified after
 * reload), the live filter "/tab" leaves only the table, arrow navigation
 * moves in 2D and Enter inserts, and a caret near the viewport bottom
 * opens the grid ABOVE the caret line instead of clipping it. Review
 * round 1 adds the narrow-window middle-band case at 820×720: the wrapped
 * grid is never clipped at the viewport bottom and every row stays
 * reachable (fully visible, or clamped with internal scroll-following).
 */
import { homedir, tmpdir } from 'node:os';
import * as Y from 'yjs';
import { yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite loads Playwright browsers from the profile cache. Set before
// playwright is imported (its registry reads the variable on import).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';

// --- fixture -----------------------------------------------------------------

interface Fixture {
  origin: string;
  env: E2eEnvironment;
  context: BrowserContext;
  page: Page;
  consoleErrors: string[];
  tenantId: string;
}

let webDist = '';
let browser: Browser;
let fixture: Fixture | null = null;

function watch(page: Page, sink: string[]): void {
  page.on('pageerror', (error) => sink.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') sink.push(`console: ${message.text()}`);
  });
  page.on('response', (response) => {
    if (response.url().includes('/api/') && response.status() >= 400) {
      sink.push(`http ${String(response.status())}: ${response.url()}`);
    }
  });
}

async function freshFixture(): Promise<Fixture> {
  const env = await openE2eEnvironment();
  try {
    const origin = await env.serve(webDist);
    // 1280×720: the window the card demands zero scrolling for.
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    watch(page, consoleErrors);
    await login(page, origin, env.world.adminEmail);
    const tenant = await env.db
      .selectFrom('tenants')
      .select('id')
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    // Login-phase noise (anonymous /api/auth/me probe) is not app state.
    consoleErrors.length = 0;
    return { origin, env, context, page, consoleErrors, tenantId: tenant.id };
  } catch (error) {
    await env.shutdown().catch(() => undefined);
    throw error;
  }
}

beforeAll(async () => {
  // Dedicated dist dir (B3 convention): concurrent suites must not wipe a
  // bundle another suite is serving (see docs/development.md).
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-u2');
  await buildWebBundle(webDist);
  browser = await chromium.launch();
  fixture = await freshFixture();
}, 420_000);

afterAll(async () => {
  if (fixture !== null) {
    await fixture.context.close().catch(() => undefined);
    await fixture.env.shutdown().catch(() => undefined);
    fixture = null;
  }
  await browser?.close().catch(() => undefined);
}, 180_000);

// --- page helpers -------------------------------------------------------------

const EDITOR = '.page-editor .tiptap';
const POPUP = '.slash-menu';
const ROW = '.slash-menu .slash-menu__item';

interface Node {
  type: string;
  attrs?: Record<string, unknown>;
  content?: Node[];
  text?: string;
}

const para = (text: string): Node => ({ type: 'paragraph', content: [{ type: 'text', text }] });

let pageCounter = 0;

/** Insert a page with the given blocks straight into the database and open
 * it in the editor. One page per scenario keeps them isolated. */
async function openGridPage(fx: Fixture, nodes: Node[]): Promise<string> {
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
      title: `Slash grid ${String(pageCounter)}`,
      slug: 'slash-grid',
      content_json: JSON.stringify({ type: 'doc', content: nodes }),
      version: 0,
      status: 'draft',
      position: 9000 + pageCounter,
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

/**
 * Open the grid on a FRESH line: the suggestion only activates where the
 * default allowedPrefixes permit the `/` (empty prefix or after a space),
 * so every scenario starts the slash on its own new paragraph — which is
 * also how users actually invoke it.
 */
async function openSlash(fx: Fixture): Promise<void> {
  const { page } = fx;
  await page.locator(EDITOR).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('/');
  await expect.poll(() => page.locator(ROW).count(), { timeout: 5_000 }).toBeGreaterThan(0);
}

/** Geometry of the grid popup plus every row, in viewport coordinates. */
interface GridGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
  rows: { x: number; y: number; right: number; bottom: number }[];
  categories: string[];
}

function gridGeometry(page: Page): Promise<GridGeometry> {
  return page.evaluate(() => {
    const el = document.querySelector('.slash-menu') as HTMLElement | null;
    if (el === null) {
      throw new Error('no slash popup');
    }
    const box = el.getBoundingClientRect();
    const rows = Array.from(el.querySelectorAll<HTMLElement>('.slash-menu__item')).map((row) => {
      const r = row.getBoundingClientRect();
      return { x: r.x, y: r.y, right: r.right, bottom: r.bottom };
    });
    const categories = Array.from(el.querySelectorAll<HTMLElement>('.slash-menu__category')).map(
      (h) => h.textContent ?? '',
    );
    return {
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      scrollWidth: el.scrollWidth,
      scrollHeight: el.scrollHeight,
      clientWidth: el.clientWidth,
      clientHeight: el.clientHeight,
      rows,
      categories,
    };
  });
}

/** True when the selected row sits fully inside the popup's visible box.
 * Review round 1: at a short window the clamped popup may scroll internally,
 * and "reachable" is only proven by the SELECTED row being visible. */
function selectedInsidePopup(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const el = document.querySelector('.slash-menu') as HTMLElement | null;
    if (el === null) {
      throw new Error('no slash popup');
    }
    const selected = el.querySelector<HTMLElement>('.slash-menu__item.is-selected');
    if (selected === null) {
      throw new Error('no selected row');
    }
    const box = el.getBoundingClientRect();
    const r = selected.getBoundingClientRect();
    return r.y >= box.y - 1 && r.bottom <= box.bottom + 1;
  });
}

/** True once the collab write-back holds the H2 and the panel as top-level
 * blocks (decoded from page_collab_state.ydoc, tile-drag idiom). */
async function storedHasHeadingAndPanel(fx: Fixture, pageId: string): Promise<boolean> {
  const row = await fx.env.db
    .selectFrom('page_collab_state')
    .select('ydoc')
    .where('page_id', '=', pageId)
    .executeTakeFirst();
  const encoded = row?.ydoc;
  if (encoded === null || encoded === undefined) {
    return false;
  }
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, new Uint8Array(encoded as Uint8Array));
    const stored = yXmlFragmentToProsemirrorJSON(scratch.getXmlFragment('default')) as {
      content?: { type?: string; attrs?: Record<string, unknown> }[];
    };
    const children = stored.content ?? [];
    return (
      children.some((node) => node.type === 'heading' && node.attrs?.['level'] === 2) &&
      children.some((node) => node.type === 'panel')
    );
  } finally {
    scratch.destroy();
  }
}

const shotsDir = process.env['MONIKI_U2_SHOTS'] ?? join(tmpdir(), 'moniki-u2');

// --- scenarios ----------------------------------------------------------------

describe('slash grid at 1280×720 (card U2)', () => {
  test('every entry is visible without scrolling in light and dark theme', async () => {
    const fx = fixture as Fixture;
    mkdirSync(shotsDir, { recursive: true });

    // Headless Chromium reports a light system preference, and a fresh user
    // carries the default "system" preference — the page starts light.
    await openGridPage(fx, [para('Alpha'), para('Beta')]);
    expect(await fx.page.evaluate(() => document.documentElement.dataset.theme)).toBe('monikihell');
    await openSlash(fx);
    const light = await gridGeometry(fx.page);
    // The real editor offers 23 entries across all five category columns
    // (card U3 added "Two columns", card D7 added "BPMN diagram" to Blocks).
    expect(light.rows).toHaveLength(23);
    expect(light.categories).toEqual(['Text', 'Lists', 'Blocks', 'Panels', 'Media']);
    // No scrollbar in either axis — the grid content fits the popup...
    expect(light.scrollHeight).toBeLessThanOrEqual(light.clientHeight);
    expect(light.scrollWidth).toBeLessThanOrEqual(light.clientWidth);
    // ...and the popup plus every row fit inside the 1280×720 viewport.
    expect(light.x).toBeGreaterThanOrEqual(0);
    expect(light.y).toBeGreaterThanOrEqual(0);
    expect(light.x + light.width).toBeLessThanOrEqual(1280);
    expect(light.y + light.height).toBeLessThanOrEqual(720);
    for (const row of light.rows) {
      expect(row.x).toBeGreaterThanOrEqual(0);
      expect(row.y).toBeGreaterThanOrEqual(0);
      expect(row.right).toBeLessThanOrEqual(1280);
      expect(row.bottom).toBeLessThanOrEqual(720);
    }
    await fx.page.screenshot({ path: join(shotsDir, 'slash-grid-light.png') });
    await fx.page.keyboard.press('Escape');

    // Dark theme through the real header toggle (manual preference, no
    // reload needed — the provider repaints <html data-theme> live).
    await fx.page.getByRole('button', { name: /theme/i }).click();
    await expect
      .poll(() => fx.page.evaluate(() => document.documentElement.dataset.theme))
      .toBe('moniki');
    await openSlash(fx);
    const dark = await gridGeometry(fx.page);
    expect(dark.rows).toHaveLength(23);
    expect(dark.scrollHeight).toBeLessThanOrEqual(dark.clientHeight);
    expect(dark.scrollWidth).toBeLessThanOrEqual(dark.clientWidth);
    expect(dark.y + dark.height).toBeLessThanOrEqual(720);
    expect(dark.x).toBeGreaterThanOrEqual(0);
    for (const row of dark.rows) {
      expect(row.right).toBeLessThanOrEqual(1280);
      expect(row.bottom).toBeLessThanOrEqual(720);
    }
    await fx.page.screenshot({ path: join(shotsDir, 'slash-grid-dark.png') });
    console.log(`U2 screenshot: ${join(shotsDir, 'slash-grid-light.png')}`);
    console.log(`U2 screenshot: ${join(shotsDir, 'slash-grid-dark.png')}`);
    await fx.page.keyboard.press('Escape');
  }, 180_000);

  test('mouse clicks insert a heading and a panel, persisted', async () => {
    const fx = fixture as Fixture;
    const pageId = await openGridPage(fx, [para('Alpha')]);
    // The insertion idiom: the slash opens on its own fresh line, and the
    // click turns that slash line into the chosen block.
    await fx.page.locator(EDITOR).click();
    await fx.page.keyboard.press('End');
    await fx.page.keyboard.press('Enter');
    await fx.page.keyboard.press('/');
    await expect
      .poll(() => fx.page.getByRole('option', { name: 'Heading 2' }).count(), { timeout: 5_000 })
      .toBe(1);
    await fx.page.getByRole('option', { name: 'Heading 2' }).click();
    // No grid leaked into the document, and the slash line became an H2.
    await expect.poll(() => fx.page.locator(POPUP).count()).toBe(0);
    await expect.poll(() => fx.page.locator(`${EDITOR} h2`).count()).toBe(1);

    // The panel goes onto its own fresh line below the heading.
    await fx.page.keyboard.press('End');
    await fx.page.keyboard.press('Enter');
    await fx.page.keyboard.press('/');
    await expect.poll(() => fx.page.locator(ROW).count(), { timeout: 5_000 }).toBeGreaterThan(0);
    await fx.page.getByRole('option', { name: 'Info panel' }).click();
    await expect
      .poll(() => fx.page.locator(`${EDITOR} .editor-panel[data-kind="info"]`).count())
      .toBe(1);

    // Autosave persists both inserts. Collab pages write their document
    // back as a Y.Doc into page_collab_state — pages.content_json keeps the
    // pre-edit seed by design — so the proof is the decoded shared fragment
    // (same idiom as tile-drag and the server's live-read path).
    await expect.poll(() => storedHasHeadingAndPanel(fx, pageId), { timeout: 15_000 }).toBe(true);
    await fx.page.reload({ waitUntil: 'domcontentloaded' });
    await fx.page.waitForSelector(EDITOR);
    await expect.poll(() => fx.page.locator(`${EDITOR} h2`).count()).toBe(1);
    await expect
      .poll(() => fx.page.locator(`${EDITOR} .editor-panel[data-kind="info"]`).count())
      .toBe(1);
  }, 180_000);

  test('filtering "/tab" leaves only the table and hides empty categories', async () => {
    const fx = fixture as Fixture;
    await openGridPage(fx, [para('Alpha')]);
    await fx.page.locator(EDITOR).click();
    await fx.page.keyboard.press('End');
    await fx.page.keyboard.press('Enter');
    await fx.page.keyboard.type('/tab');
    await expect
      .poll(() => fx.page.locator(`${POPUP} .slash-menu__category`).count(), { timeout: 5_000 })
      .toBe(1);
    expect(await fx.page.locator(ROW).count()).toBe(1);
    expect(await fx.page.locator(`${ROW} .slash-menu__title`).textContent()).toBe('Table');
    expect(await fx.page.locator(`${POPUP} .slash-menu__category`).textContent()).toBe('Blocks');
    await fx.page.keyboard.press('Escape');
  }, 120_000);

  test('arrow keys navigate in 2D and Enter inserts', async () => {
    const fx = fixture as Fixture;
    await openGridPage(fx, [para('Alpha')]);
    await openSlash(fx);
    // Down inside the Text column, right across into the Lists column.
    await fx.page.keyboard.press('ArrowDown');
    await fx.page.keyboard.press('ArrowRight');
    expect(
      await fx.page
        .locator('.slash-menu [role="option"][aria-selected="true"] .slash-menu__title')
        .textContent(),
    ).toBe('Ordered list');
    await fx.page.keyboard.press('Enter');
    await expect.poll(() => fx.page.locator(`${EDITOR} ol`).count()).toBe(1);
    await expect.poll(() => fx.page.locator(POPUP).count()).toBe(0);

    // From the Text column right twice and up reaches the table row.
    await fx.page.keyboard.press('End');
    await fx.page.keyboard.press('Enter');
    await fx.page.keyboard.press('/');
    await expect.poll(() => fx.page.locator(ROW).count(), { timeout: 5_000 }).toBeGreaterThan(0);
    await fx.page.keyboard.press('ArrowDown');
    await fx.page.keyboard.press('ArrowRight');
    await fx.page.keyboard.press('ArrowRight');
    await fx.page.keyboard.press('ArrowUp');
    expect(
      await fx.page
        .locator('.slash-menu [role="option"][aria-selected="true"] .slash-menu__title')
        .textContent(),
    ).toBe('Table');
    await fx.page.keyboard.press('Enter');
    await expect.poll(() => fx.page.locator(`${EDITOR} table`).count()).toBe(1);
  }, 120_000);

  test('near the viewport bottom the grid opens above the caret line', async () => {
    const fx = fixture as Fixture;
    await openGridPage(fx, [para('Alpha')]);
    await fx.page.locator(EDITOR).click();
    await fx.page.keyboard.press('End');
    // Grow paragraphs (each measured with a probe character, so the rect is
    // real) until the last line sits in the bottom band of the viewport.
    let lineTop = 0;
    for (let i = 0; i < 30; i += 1) {
      await fx.page.keyboard.press('Enter');
      await fx.page.keyboard.type('x');
      const box = await fx.page.evaluate(() => {
        const blocks = document.querySelectorAll('.page-editor .tiptap > *');
        const el = blocks[blocks.length - 1];
        if (el === undefined) {
          return { top: -1, bottom: -1 };
        }
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      });
      await fx.page.keyboard.press('Backspace'); // line empty again
      if (box.bottom > 640) {
        lineTop = box.top;
        break;
      }
    }
    expect(lineTop).toBeGreaterThan(320); // bottom band: <80px of room below
    await fx.page.keyboard.press('/');
    await expect.poll(() => fx.page.locator(ROW).count(), { timeout: 5_000 }).toBeGreaterThan(0);
    const grid = await gridGeometry(fx.page);
    // Flipped: the whole grid sits above the caret line, nothing clipped.
    expect(grid.y + grid.height).toBeLessThanOrEqual(lineTop + 16);
    expect(grid.y).toBeGreaterThanOrEqual(0);
    expect(grid.scrollHeight).toBeLessThanOrEqual(grid.clientHeight);
    for (const row of grid.rows) {
      expect(row.y).toBeGreaterThanOrEqual(0);
      expect(row.bottom).toBeLessThanOrEqual(720);
    }
    await fx.page.keyboard.press('Escape');
  }, 120_000);

  // Review round 1: the card's "narrower windows" clause. At 820×720 the
  // five columns wrap into two row bands; the wrapped grid MUST never grow
  // past the viewport edge — and when even flipping finds no side that fits
  // the whole grid (exactly the reviewer's measured middle-band caret),
  // the popup is clamped and scrolls internally as the last resort with
  // EVERY row still reachable by keyboard and mouse.
  test('narrow 820×720: wrapped grid is never clipped, every row stays reachable', async () => {
    const fx = fixture as Fixture;
    mkdirSync(shotsDir, { recursive: true });
    try {
      await fx.page.setViewportSize({ width: 820, height: 720 });
      await openGridPage(fx, [para('Alpha')]);
      await openSlash(fx);
      const grid = await gridGeometry(fx.page);
      const columnTops = await fx.page.$$eval(`${POPUP} .slash-menu__column`, (cols) =>
        cols.map((c) => Math.round(c.getBoundingClientRect().top)),
      );
      // Wrap actually happened: five columns on more than one row band.
      expect(columnTops).toHaveLength(5);
      expect(new Set(columnTops).size).toBeGreaterThan(1);
      // "Never clipped": the popup sits fully inside the 820×720 viewport
      // on all four edges (the reviewer measured bottom 932 before the fix)
      // and never overflows horizontally either.
      expect(grid.x).toBeGreaterThanOrEqual(0);
      expect(grid.y).toBeGreaterThanOrEqual(0);
      expect(grid.x + grid.width).toBeLessThanOrEqual(821);
      expect(grid.y + grid.height).toBeLessThanOrEqual(721);
      expect(grid.scrollWidth).toBeLessThanOrEqual(grid.clientWidth + 1);
      expect(grid.rows).toHaveLength(23);
      // "Scroll only as a last resort": either the whole grid fits inside
      // the popup, or the popup is scrollable — the walk below then proves
      // every row stays reachable.
      const fitsInside = grid.rows.every(
        (r) => r.y >= grid.y - 1 && r.bottom <= grid.y + grid.height + 1,
      );
      const scrollable = grid.scrollHeight > grid.clientHeight;
      expect(fitsInside || scrollable).toBe(true);
      // Keyboard walk over EVERY row: Down inside a column, back to the top
      // and Right across each column boundary; after every key the selected
      // row is fully visible inside the popup box (scroll-following).
      const counts = await fx.page.$$eval(`${POPUP} .slash-menu__column`, (cols) =>
        cols.map((c) => c.querySelectorAll('.slash-menu__item').length),
      );
      expect(counts.reduce((a, b) => a + b, 0)).toBe(23);
      for (let c = 0; c < counts.length; c += 1) {
        for (let r = 1; r < counts[c]!; r += 1) {
          await fx.page.keyboard.press('ArrowDown');
          expect(await selectedInsidePopup(fx.page)).toBe(true);
        }
        if (c + 1 < counts.length) {
          for (let r = counts[c]! - 1; r > 0; r -= 1) {
            await fx.page.keyboard.press('ArrowUp');
            expect(await selectedInsidePopup(fx.page)).toBe(true);
          }
          await fx.page.keyboard.press('ArrowRight');
          expect(await selectedInsidePopup(fx.page)).toBe(true);
        }
      }
      // Mouse reachability of the LAST row (file): scroll the popup to its
      // end — it must come fully into view (trivial when nothing scrolls).
      const lastRow = await fx.page.evaluate(() => {
        const el = document.querySelector('.slash-menu') as HTMLElement;
        el.scrollTop = el.scrollHeight;
        const rows = el.querySelectorAll<HTMLElement>('.slash-menu__item');
        const box = el.getBoundingClientRect();
        const r = (rows[rows.length - 1] as HTMLElement).getBoundingClientRect();
        return r.y >= box.y - 1 && r.bottom <= box.bottom + 1;
      });
      expect(lastRow).toBe(true);
      await fx.page.screenshot({ path: join(shotsDir, 'slash-grid-narrow-820.png') });
      console.log(`U2 screenshot: ${join(shotsDir, 'slash-grid-narrow-820.png')}`);
      await fx.page.keyboard.press('Escape');
    } finally {
      await fx.page.setViewportSize({ width: 1280, height: 720 });
    }
  }, 180_000);

  test('no console errors across the suite', () => {
    const fx = fixture as Fixture;
    expect(fx.consoleErrors).toEqual([]);
  });
});
