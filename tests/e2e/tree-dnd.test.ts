/**
 * Real-browser drag & drop in the left tree (card B1). Chromium drives the
 * shipped bundle served by a real app over an isolated dev schema; every
 * move is performed with pointer events exactly like a user (mouse down,
 * activation move, travel, release in the target band) — no handler is ever
 * invoked directly. Each scenario asserts the rendered tree immediately
 * after the drop, again after a reload, and the server rows in the database
 * (docs/spec/10 §2/§3, docs/spec/04 Undo).
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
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
  clickToastAction,
  dragRowOnto,
  expandRow,
  expectRow,
  login,
  openE2eEnvironment,
  renderedRows,
  rowAt,
  rowIndex,
  toastText,
  type E2eEnvironment,
} from './harness.js';

interface Fixture {
  origin: string;
  env: E2eEnvironment;
  context: BrowserContext;
  page: Page;
  consoleErrors: string[];
}

let webDist = '';
let browser: Browser;
let fixture: Fixture | null = null;

async function freshFixture(): Promise<Fixture> {
  if (fixture !== null) {
    await fixture.context.close();
    await fixture.env.shutdown();
  }
  const env = await openE2eEnvironment();
  try {
    const origin = await env.serve(webDist);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(`console: ${message.text()}`);
    });
    page.on('response', (response) => {
      if (response.url().includes('/api/') && response.status() >= 400) {
        consoleErrors.push(`http ${String(response.status())}: ${response.url()}`);
      }
    });
    // Regression witness for card B1: the browser's native drag subsystem
    // used to hijack row drags on the anchors, aborting the dnd-kit sensor
    // before its pointerup. Any native dragstart during a tree drag is a bug.
    await page.addInitScript(() => {
      const w = window as unknown as { __nativeDragstarts: string[] };
      w.__nativeDragstarts = [];
      window.addEventListener(
        'dragstart',
        (event) => {
          const target = event.target as Element | null;
          w.__nativeDragstarts.push(target === null ? '?' : `${target.tagName}`);
        },
        true,
      );
    });
    await login(page, origin, env.world.adminEmail);
    consoleErrors.length = 0; // login-phase noise (anonymous /api/auth/me probe) is not app state
    return { origin, env, context, page, consoleErrors };
  } catch (error) {
    // A half-built fixture must not leak its isolated schema (rule u).
    await env.shutdown().catch(() => undefined);
    throw error;
  }
}

beforeAll(async () => {
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web');
  await buildWebBundle(webDist);
  browser = await chromium.launch();
}, 420_000);

afterAll(async () => {
  if (fixture !== null) {
    await fixture.context.close().catch(() => undefined);
    await fixture.env.shutdown().catch(() => undefined);
    fixture = null;
  }
  await browser?.close().catch(() => undefined);
}, 120_000);

beforeEach(async () => {
  fixture = await freshFixture();
}, 240_000);

/** Tags of elements that a browser-native dragstart reached in this page. */
async function nativeDragstarts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __nativeDragstarts?: string[] };
    return w.__nativeDragstarts ?? [];
  });
}

/** Opens the page route so the tree auto-expands the ancestor path. */
async function openPageUrl(f: Fixture, pageId: string): Promise<void> {
  const { origin, page } = f;
  await page.goto(`${origin}/t/wiki/page/${pageId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tree-row[data-node-id]', { timeout: 15_000 });
}

/** Expands the seeded world to the level every scenario drags at. */
async function openTreeToBooks(f: Fixture): Promise<void> {
  const world = f.env.world;
  await expandRow(f.page, world.org1);
  await expandRow(f.page, world.prj1);
}

async function chapterOf(f: Fixture, pageId: string): Promise<Record<string, unknown>> {
  const row = await f.env.db
    .selectFrom('pages')
    .select(['chapter_id', 'parent_page_id', 'book_id', 'position'])
    .where('id', '=', pageId)
    .executeTakeFirstOrThrow();
  return { ...row };
}

describe('tree drag & drop in a real browser', () => {
  test('mounting a page route logs no console errors', async () => {
    // Card B2: the page route used to log a React render-phase warning
    // ("Cannot update a component (`PageView`) while rendering a different
    // component (`PageEditor`)") on every mount — the collaboration caret
    // wrote ydoc awareness while tiptap created the Editor during render.
    const f = fixture!;
    await openPageUrl(f, f.env.world.p1);
    // The warning fired as the editor booted, so wait for the editor itself,
    // then let late collab/console noise settle before reading the gate.
    await f.page.waitForSelector('[data-testid="page-editor"]', { timeout: 15_000 });
    await f.page.waitForTimeout(500);
    expect(f.consoleErrors, f.consoleErrors.join('\n')).toEqual([]);
  }, 90_000);

  test('moves a page into another chapter', async () => {
    const f = fixture!;
    const w = f.env.world;
    await openPageUrl(f, w.p1);
    await openTreeToBooks(f);
    await expectRow(f.page, w.p1);
    await expectRow(f.page, w.c2);
    const before = await renderedRows(f.page);
    expect(rowAt(before, w.p1).depth).toBe(rowAt(before, w.c1).depth + 1);

    await dragRowOnto(f.page, w.p1, w.c2, 'inside');

    // Immediate tree reaction: the row left Chapter One (it now lives
    // under Chapter Two, which is collapsed, so it stops rendering there).
    await expect
      .poll(
        async () => {
          const rows = await renderedRows(f.page);
          const p1 = rows.find((r) => r.id === w.p1);
          const c1 = rows.find((r) => r.id === w.c1);
          if (p1 === undefined || c1 === undefined) return 'left';
          return p1.depth === c1.depth + 1 ? 'still-in-chapter-one' : 'left';
        },
        { timeout: 5_000 },
      )
      .toBe('left');

    // ...and after reload it hangs under Chapter Two.
    await openPageUrl(f, w.p1);
    await openTreeToBooks(f);
    await expectRow(f.page, w.p1);
    await expectRow(f.page, w.c2);
    const rows = await renderedRows(f.page);
    expect(rowIndex(rows, w.p1)).toBeGreaterThan(rowIndex(rows, w.c2));
    expect(rowAt(rows, w.p1).depth).toBe(rowAt(rows, w.c2).depth + 1);

    // Server state matches.
    const stored = await chapterOf(f, w.p1);
    expect(stored.chapter_id).toBe(w.c2);
    expect(stored.parent_page_id).toBeNull();
    // card B1 regression witness: the tree drag never reaches native DnD.
    expect(await nativeDragstarts(f.page)).toEqual([]);
    // Card B2 made this gate strict again: the page-mount React
    // render-phase warning is fixed, so no console line is ignored.
    const surprises = f.consoleErrors;
    expect(surprises, surprises.join('\n')).toEqual([]);
  }, 90_000);

  test('moves a chapter into another book', async () => {
    const f = fixture!;
    const w = f.env.world;
    await openPageUrl(f, w.pTop);
    await openTreeToBooks(f);
    await expandRow(f.page, w.bk2);
    await expectRow(f.page, w.c3);

    await dragRowOnto(f.page, w.c3, w.bk1, 'inside');

    // Both books stay expanded, so "moved" means: c3 renders inside Book
    // One (after it, before Book Two) instead of inside Book Two.
    await expect
      .poll(
        async () => {
          const rows = await renderedRows(f.page);
          const bk1 = rows.findIndex((r) => r.id === w.bk1);
          const c3 = rows.findIndex((r) => r.id === w.c3 && r.type === 'chapter');
          const bk2 = rows.findIndex((r) => r.id === w.bk2);
          return c3 > bk1 && c3 < bk2 && rows[c3]!.depth === rows[bk1]!.depth + 1
            ? 'in-book-one'
            : 'not-there-yet';
        },
        { timeout: 5_000 },
      )
      .toBe('in-book-one');

    await openPageUrl(f, w.pTop);
    await openTreeToBooks(f);
    await expectRow(f.page, w.c3);
    const rows = await renderedRows(f.page);
    expect(rowIndex(rows, w.c3)).toBeGreaterThan(rowIndex(rows, w.bk1));
    expect(rowAt(rows, w.c3).depth).toBe(rowAt(rows, w.bk1).depth + 1);

    const stored = await f.env.db
      .selectFrom('chapters')
      .select(['book_id', 'position'])
      .where('id', '=', w.c3)
      .executeTakeFirstOrThrow();
    expect(stored.book_id).toBe(w.bk1);
    // card B1 regression witness: the tree drag never reaches native DnD.
    expect(await nativeDragstarts(f.page)).toEqual([]);
    // Card B2 made this gate strict again: the page-mount React
    // render-phase warning is fixed, so no console line is ignored.
    const surprises = f.consoleErrors;
    expect(surprises, surprises.join('\n')).toEqual([]);
  }, 90_000);

  test('reorders two pages within the same parent', async () => {
    const f = fixture!;
    const w = f.env.world;
    await openPageUrl(f, w.p2);
    await openTreeToBooks(f);
    await expandRow(f.page, w.c1);
    await expectRow(f.page, w.p1);
    await expectRow(f.page, w.p2);
    let rows = await renderedRows(f.page);
    expect(rowIndex(rows, w.p1)).toBeLessThan(rowIndex(rows, w.p2));

    await dragRowOnto(f.page, w.p2, w.p1, 'before');

    await expect
      .poll(
        async () => {
          const fresh = await renderedRows(f.page);
          const a = fresh.findIndex((r) => r.id === w.p2);
          const b = fresh.findIndex((r) => r.id === w.p1);
          return a >= 0 && b >= 0 && a < b && fresh[a]!.depth === fresh[b]!.depth;
        },
        { timeout: 5_000 },
      )
      .toBe(true);

    await openPageUrl(f, w.p2);
    await openTreeToBooks(f);
    await expandRow(f.page, w.c1);
    await expectRow(f.page, w.p1);
    await expectRow(f.page, w.p2);
    rows = await renderedRows(f.page);
    expect(rowIndex(rows, w.p2)).toBeLessThan(rowIndex(rows, w.p1));

    const positions = await f.env.db
      .selectFrom('pages')
      .select(['id', 'position'])
      .where('id', 'in', [w.p1, w.p2])
      .execute();
    const pos = new Map(positions.map((r) => [r.id, r.position]));
    expect(pos.get(w.p2)!).toBeLessThan(pos.get(w.p1)!);
    // card B1 regression witness: the tree drag never reaches native DnD.
    expect(await nativeDragstarts(f.page)).toEqual([]);
    // Card B2 made this gate strict again: the page-mount React
    // render-phase warning is fixed, so no console line is ignored.
    const surprises = f.consoleErrors;
    expect(surprises, surprises.join('\n')).toEqual([]);
  }, 90_000);

  test('makes a page a sub-page of another page', async () => {
    const f = fixture!;
    const w = f.env.world;
    await openPageUrl(f, w.p2);
    await openTreeToBooks(f);
    await expandRow(f.page, w.c1);
    await expectRow(f.page, w.p1);
    await expectRow(f.page, w.p2);

    await dragRowOnto(f.page, w.p2, w.p1, 'inside');

    await expect
      .poll(
        async () => {
          const rows = await renderedRows(f.page);
          return rows.some((r) => r.id === w.p2) ? 'visible' : 'gone';
        },
        { timeout: 5_000 },
      )
      .toBe('gone');

    await openPageUrl(f, w.p2);
    await openTreeToBooks(f);
    await expandRow(f.page, w.c1);
    await expectRow(f.page, w.p1);
    await expectRow(f.page, w.p2);
    const rows = await renderedRows(f.page);
    expect(rowAt(rows, w.p2).depth).toBe(rowAt(rows, w.p1).depth + 1);

    const stored = await chapterOf(f, w.p2);
    expect(stored.parent_page_id).toBe(w.p1);
    // card B1 regression witness: the tree drag never reaches native DnD.
    expect(await nativeDragstarts(f.page)).toEqual([]);
    // Card B2 made this gate strict again: the page-mount React
    // render-phase warning is fixed, so no console line is ignored.
    const surprises = f.consoleErrors;
    expect(surprises, surprises.join('\n')).toEqual([]);
  }, 90_000);

  test('rejects an invalid drop with visible feedback', async () => {
    const f = fixture!;
    const w = f.env.world;
    await openPageUrl(f, w.p1);
    await openTreeToBooks(f);
    await expectRow(f.page, w.p1);
    await expectRow(f.page, w.org2);

    await dragRowOnto(f.page, w.p1, w.org2, 'inside');

    // A page cannot live under an organization: nothing moved, and the
    // rejection is visible (spec 10 §3 invalid-target language).
    await expect.poll(() => toastText(f.page), { timeout: 5_000 }).not.toBe('');
    const stored = await chapterOf(f, w.p1);
    expect(stored.chapter_id).toBe(w.c1);

    await openPageUrl(f, w.p1);
    await openTreeToBooks(f);
    await expectRow(f.page, w.p1);
    const rows = await renderedRows(f.page);
    expect(rowAt(rows, w.p1).depth).toBe(rowAt(rows, w.c1).depth + 1);
    // card B1 regression witness: the tree drag never reaches native DnD.
    expect(await nativeDragstarts(f.page)).toEqual([]);
    // Card B2 made this gate strict again: the page-mount React
    // render-phase warning is fixed, so no console line is ignored.
    const surprises = f.consoleErrors;
    expect(surprises, surprises.join('\n')).toEqual([]);
  }, 90_000);

  test('the undo toast restores the previous position', async () => {
    const f = fixture!;
    const w = f.env.world;
    await openPageUrl(f, w.p1);
    await openTreeToBooks(f);
    await expectRow(f.page, w.p1);
    await expectRow(f.page, w.c2);

    await dragRowOnto(f.page, w.p1, w.c2, 'inside');
    await expect.poll(() => toastText(f.page), { timeout: 5_000 }).toContain('Undo');
    await clickToastAction(f.page);

    await expect
      .poll(
        async () => {
          const stored = await chapterOf(f, w.p1);
          return String(stored.chapter_id);
        },
        { timeout: 5_000 },
      )
      .toBe(w.c1);

    await openPageUrl(f, w.p1);
    await openTreeToBooks(f);
    await expectRow(f.page, w.p1);
    const rows = await renderedRows(f.page);
    expect(rowAt(rows, w.p1).depth).toBe(rowAt(rows, w.c1).depth + 1);
    // card B1 regression witness: the tree drag never reaches native DnD.
    expect(await nativeDragstarts(f.page)).toEqual([]);
    // Card B2 made this gate strict again: the page-mount React
    // render-phase warning is fixed, so no console line is ignored.
    const surprises = f.consoleErrors;
    expect(surprises, surprises.join('\n')).toEqual([]);
  }, 90_000);
});
