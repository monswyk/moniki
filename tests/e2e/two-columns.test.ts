/**
 * Two columns — the U3 layout block in a real browser (card U3,
 * docs/spec/04). Every interaction is a real user action: slash typing,
 * clicking, 3 s tile presses with the pointer (the B3 doctrine), viewport
 * resizes and reloads. Screenshots of the edit view and the read view in
 * both themes land in the scratch dir listed in SCRATCH_SHOTS.
 */
import * as Y from 'yjs';
import { yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite installs and loads Playwright browsers from the profile cache.
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

import {
  buildWebBundle,
  login,
  openE2eEnvironment,
  E2E_PASSWORD,
  type E2eEnvironment,
} from './harness.js';
import { hashPassword } from '../../src/server/auth/password.js';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../src/server/db/util.js';

// --- content JSON builders ---------------------------------------------------

interface Node {
  type: string;
  attrs?: Record<string, unknown>;
  content?: Node[];
  text?: string;
}

const para = (text: string): Node => ({
  type: 'paragraph',
  content: [{ type: 'text', text }],
});
const column = (...blocks: Node[]): Node => ({ type: 'column', content: blocks });
const columns = (left: Node[], right: Node[]): Node => ({
  type: 'columns',
  content: [column(...left), column(...right)],
});

// --- fixture ------------------------------------------------------------------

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
    await login(page, origin, env.world.adminEmail);
    const tenant = await env.db
      .selectFrom('tenants')
      .select('id')
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    consoleErrors.length = 0; // login-phase noise is not app state
    return { origin, env, context, page, consoleErrors, tenantId: tenant.id };
  } catch (error) {
    // A half-built fixture must not leak its isolated schema (rule u).
    await env.shutdown().catch(() => undefined);
    throw error;
  }
}

beforeAll(async () => {
  // Dedicated dist dir (B2/B3 convention) so no sibling suite can wipe it.
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-u3');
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
}, 180_000);

// --- page helpers --------------------------------------------------------------

const EDITOR = '.page-editor .tiptap';
const SHOT_DIR = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-u3-shots');
export const SHOT_PATHS = {
  editLight: join(SHOT_DIR, 'u3-edit-light.png'),
  editDark: join(SHOT_DIR, 'u3-edit-dark.png'),
  readLight: join(SHOT_DIR, 'u3-read-light.png'),
  readDark: join(SHOT_DIR, 'u3-read-dark.png'),
};

let pageCounter = 0;

/** Insert a page straight into the database and open it. `published` marks
 * the row published (the reader's read view needs published content). */
async function openPage(
  fx: Fixture,
  nodes: Node[],
  target: Page = fx.page,
  published = false,
): Promise<string> {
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
      title: `Two columns ${String(pageCounter)}`,
      slug: 'two-columns',
      content_json: JSON.stringify({ type: 'doc', content: nodes }),
      version: published ? 1 : 0,
      status: published ? 'published' : 'draft',
      position: 9100 + pageCounter,
      deleted_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await target.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${pageId}`, {
    waitUntil: 'domcontentloaded',
  });
  return pageId;
}

async function openEditor(fx: Fixture, nodes: Node[]): Promise<string> {
  const pageId = await openPage(fx, nodes);
  await fx.page.waitForSelector(EDITOR);
  return pageId;
}

/** The read view as a reader without edit permission: seeds a reader user,
 * publishes the page and opens it in a fresh context. */
async function openReaderView(fx: Fixture, nodes: Node[]): Promise<{ page: Page; pageId: string }> {
  const readerId = newId();
  await fx.env.db
    .insertInto('users')
    .values({
      id: readerId,
      email: 'reader@u3.example',
      name: 'Reader',
      password_hash: await hashPassword(E2E_PASSWORD),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(fx.env.db, fx.tenantId)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: readerId,
      role: 'user',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(fx.env.db, fx.tenantId)
    .insertInto('permissions', {
      id: newId(),
      object_type: 'book',
      object_id: fx.env.world.bk1,
      principal_type: 'user',
      principal_id: readerId,
      role: 'reader',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await login(page, fx.origin, 'reader@u3.example');
  const pageId = await openPage(fx, nodes, page, true);
  await page.waitForSelector('.page-content .tiptap');
  return { page, pageId };
}

/** One readable text per top-level editor child (B3 doctrine). Empty
 * top-level paragraphs are skipped (the known y-prosemirror stray). */
async function topBlocks(page: Page, root = EDITOR): Promise<string[]> {
  return page.evaluate((sel) => {
    const strayOk = (el: Element): boolean =>
      el.tagName !== 'P' || (el.textContent ?? '').trim() !== '';
    return Array.from(document.querySelectorAll(`${sel} > *`))
      .filter(strayOk)
      .map((el) => {
        const selector = 'p, h1, h2, h3, h4, summary';
        const parts = el.matches(selector)
          ? [el, ...Array.from(el.querySelectorAll(selector))]
          : Array.from(el.querySelectorAll(selector));
        if (parts.length === 0) {
          return (el.textContent ?? '').trim();
        }
        return parts
          .map((part) => (part.textContent ?? '').replace(/\s+/g, ' ').trim())
          .filter((part) => part !== '')
          .join(' ');
      });
  }, root);
}

async function expectOrder(
  page: Page,
  expected: (string | null)[],
  root: string = EDITOR,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const blocks = await topBlocks(page, root);
        return (
          blocks.length === expected.length &&
          expected.every((text, i) => text === null || (blocks[i] ?? '').includes(text))
        );
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

/** The resolved grid tracks of the columns block — two tracks side by
 * side, ONE track when stacked. */
async function columnTracks(page: Page, root: string): Promise<string[]> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el === null) return [];
    return getComputedStyle(el)
      .gridTemplateColumns.split(/[\s,]+/)
      .filter((part) => part !== '');
  }, root);
}

// --- persistence read-back (collab store, same as B3) ---------------------------

function docTexts(node: unknown): string[] {
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (typeof n.text === 'string') {
    return [n.text];
  }
  return (n.content ?? []).flatMap((child) => docTexts(child));
}

async function storedOrder(fx: Fixture, pageId: string): Promise<string[]> {
  const row = await fx.env.db
    .selectFrom('page_collab_state')
    .select('ydoc')
    .where('page_id', '=', pageId)
    .executeTakeFirst();
  const encoded = row?.ydoc;
  if (encoded === null || encoded === undefined) {
    return [];
  }
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, new Uint8Array(encoded as Uint8Array));
    const stored = yXmlFragmentToProsemirrorJSON(scratch.getXmlFragment('default')) as {
      content?: { type?: string }[];
    };
    return (stored.content ?? [])
      .map((child) => ({
        type: child.type ?? '',
        text: docTexts(child).join(' ').replace(/\s+/g, ' '),
      }))
      .filter((child) => child.text !== '')
      .map((child) => child.text);
  } finally {
    scratch.destroy();
  }
}

async function expectPersisted(fx: Fixture, pageId: string, expected: string[]): Promise<void> {
  await expect
    .poll(() => storedOrder(fx, pageId), { timeout: 30_000, interval: 1_000 })
    .toEqual(expected);
}

async function reloadAndExpect(fx: Fixture, expected: (string | null)[]): Promise<void> {
  await fx.page.reload({ waitUntil: 'domcontentloaded' });
  await fx.page.waitForSelector(EDITOR);
  await expectOrder(fx.page, expected);
}

// --- pointer helpers (a user's hand, nothing else) ------------------------------

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function boxOf(fx: Fixture, selector: string, nth = 0): Promise<Box> {
  const box = await fx.page.locator(selector).nth(nth).boundingBox();
  if (box === null) {
    throw new Error(`no bounding box for ${selector}`);
  }
  return box;
}

async function pressHold(
  fx: Fixture,
  selector: string,
  holdMs = 3_300,
  at: { xf?: number; y?: number; nth?: number } = {},
): Promise<void> {
  const box = await boxOf(fx, selector, at.nth ?? 0);
  const x = box.x + (at.xf ?? 0.5) * box.width;
  const y = box.y + (at.y ?? 12);
  await fx.page.mouse.move(x, y);
  await fx.page.mouse.down();
  await fx.page.waitForTimeout(holdMs);
}

async function expectTileMode(fx: Fixture, minSlots = 1): Promise<void> {
  await expect.poll(() => fx.page.locator('.tile-source').count(), { timeout: 5_000 }).toBe(1);
  await expect.poll(() => fx.page.locator('.tile-ghost').count(), { timeout: 5_000 }).toBe(1);
  await expect
    .poll(() => fx.page.locator('.tile-grid .tile-slot').count(), { timeout: 5_000 })
    .toBeGreaterThanOrEqual(minSlots);
}

async function travel(fx: Fixture, x: number, y: number): Promise<void> {
  await fx.page.mouse.move(x, y, { steps: 10 });
  await fx.page.waitForTimeout(120);
}

async function expectActiveSlot(fx: Fixture): Promise<void> {
  await expect
    .poll(() => fx.page.locator('.tile-slot--active').count(), { timeout: 5_000 })
    .toBe(1);
}

async function dropAfter(fx: Fixture, selector: string): Promise<void> {
  const box = await boxOf(fx, selector);
  await travel(fx, box.x + 0.5 * box.width, box.y + box.height - 6);
  await expectActiveSlot(fx);
  await fx.page.mouse.up();
}

async function dropBefore(fx: Fixture, selector: string): Promise<void> {
  const box = await boxOf(fx, selector);
  await travel(fx, box.x + 0.5 * box.width, box.y - 6);
  await expectActiveSlot(fx);
  await fx.page.mouse.up();
}

function assertClean(fx: Fixture): void {
  expect(fx.consoleErrors).toEqual([]);
}

/** Switch the theme through the REAL header toggle and assert the painted
 * `<html data-theme>` id before anything is captured. A bare localStorage
 * write is dead code: the ThemeProvider owns that key and overwrites it
 * with the server preference on boot, so both "dark" artefacts measured
 * light in review round 1. Same path slash-grid.test.ts uses — the
 * provider repaints live, no reload needed. */
async function setTheme(page: Page, themeId: string): Promise<void> {
  const painted = () => page.evaluate(() => document.documentElement.dataset.theme);
  if ((await painted()) !== themeId) {
    await page.getByRole('button', { name: /theme/i }).click();
  }
  await expect.poll(painted).toBe(themeId);
}

// --- the flow itself -------------------------------------------------------------

describe('two columns (card U3, docs/spec/04)', () => {
  beforeEach(async () => {
    fixture = await freshFixture();
  }, 180_000);

  test('slash insert, typing in both columns, reload', async () => {
    const fx = fixture as Fixture;
    const pageId = await openEditor(fx, [para('Seed')]);
    // The whole point of the tile doctrine: press resolves the innermost
    // object — here the paragraph, never the document.
    await fx.page.click(`${EDITOR} > p`);
    await fx.page.keyboard.press('End');
    await fx.page.keyboard.press('Enter'); // the slash activates on a fresh line
    await fx.page.keyboard.type('/two');
    await expect
      .poll(() => fx.page.locator('.slash-menu .slash-menu__item').count(), { timeout: 5_000 })
      .toBeGreaterThanOrEqual(1);
    await fx.page.keyboard.press('Enter');
    await fx.page.waitForSelector('.editor-columns .editor-column');
    // Both columns are empty: the editing placeholder is shown twice.
    await expect.poll(() => fx.page.locator('.editor-column__placeholder').count()).toBe(2);
    // Caret lands in the LEFT column — typing goes there.
    await fx.page.keyboard.type('IN-LINKS');
    await fx.page.locator('.editor-columns .editor-column').nth(1).click();
    await fx.page.keyboard.type('IN-RECHTS');
    await expect.poll(() => fx.page.locator('.editor-column__placeholder').count()).toBe(0);
    expect(await fx.page.locator('.editor-column').nth(0).textContent()).toContain('IN-LINKS');
    expect(await fx.page.locator('.editor-column').nth(1).textContent()).toContain('IN-RECHTS');
    await expectOrder(fx.page, ['Seed', 'IN-LINKS IN-RECHTS']);
    // Pixel evidence counts only on the asserted theme: light before the
    // light capture, dark before the dark capture (review round 1). The
    // columns menu follows the caret, so park it in the plain "Seed"
    // paragraph above the block — with an empty selection no bubble mark
    // toolbar opens either, and both shots stay free of overlays.
    expect(await fx.page.evaluate(() => document.documentElement.dataset.theme)).toBe('monikihell');
    // Ctrl+Home parks the caret at the very start (plain paragraph, empty
    // selection): the columns menu steps back, no mark toolbar opens, and
    // no pixel click is needed — the open menu would intercept one.
    await fx.page.keyboard.press('Control+Home');
    await expect
      .poll(async () => await fx.page.locator('.bubble-toolbar, .panel-menu').count())
      .toBe(0);
    await fx.page.screenshot({ path: SHOT_PATHS.editLight });
    await setTheme(fx.page, 'moniki');
    await expectOrder(fx.page, ['Seed', 'IN-LINKS IN-RECHTS']);
    await expect
      .poll(async () => await fx.page.locator('.bubble-toolbar, .panel-menu').count())
      .toBe(0);
    await fx.page.screenshot({ path: SHOT_PATHS.editDark });
    await setTheme(fx.page, 'monikihell');
    await expectPersisted(fx, pageId, ['Seed', 'IN-LINKS IN-RECHTS']);
    await reloadAndExpect(fx, ['Seed', 'IN-LINKS IN-RECHTS']);
    assertClean(fx);
  }, 180_000);

  test('tile drag moves a paragraph from the left to the right column and back out', async () => {
    const fx = fixture as Fixture;
    const pageId = await openEditor(fx, [
      para('Oben'),
      columns([para('Weg'), para('BleibtLinks')], [para('RechtsFix')]),
      para('Unten'),
    ]);
    await expectOrder(fx.page, ['Oben', 'Weg BleibtLinks RechtsFix', 'Unten']);
    // The grid draws slots INSIDE both columns (more slots than the three
    // document-level gaps alone would give). The dragging column keeps one
    // block (B3 doctrine: the LAST block of a container never lifts).
    await pressHold(fx, '.editor-columns p:has-text("Weg")');
    await expectTileMode(fx, 4);
    await dropAfter(fx, '.editor-columns p:has-text("RechtsFix")');
    await expectOrder(fx.page, ['Oben', 'BleibtLinks RechtsFix Weg', 'Unten']);
    await reloadAndExpect(fx, ['Oben', 'BleibtLinks RechtsFix Weg', 'Unten']);
    // Out of the block: from the right column to the document slot before
    // the trailing paragraph.
    await pressHold(fx, '.editor-columns p:has-text("Weg")');
    await expectTileMode(fx, 4);
    await dropBefore(fx, `${EDITOR} > p:has-text("Unten")`);
    await expectOrder(fx.page, ['Oben', 'BleibtLinks RechtsFix', 'Weg', 'Unten']);
    await expectPersisted(fx, pageId, ['Oben', 'BleibtLinks RechtsFix', 'Weg', 'Unten']);
    await reloadAndExpect(fx, ['Oben', 'BleibtLinks RechtsFix', 'Weg', 'Unten']);
    assertClean(fx);
  }, 180_000);

  test('the whole columns block moves as one tile', async () => {
    const fx = fixture as Fixture;
    const pageId = await openEditor(fx, [
      para('Vor dem Block'),
      columns([para('L1')], [para('R1')]),
      para('Nach dem Block'),
    ]);
    // Press in the 24 px gap BETWEEN the columns (block centre, top edge):
    // the pointer resolves to the columns block itself, not to a column.
    await pressHold(fx, '.editor-columns', 3_300, { y: 2 });
    await expectTileMode(fx);
    await dropBefore(fx, `${EDITOR} > p:first-of-type`);
    await expectOrder(fx.page, ['L1 R1', 'Vor dem Block', 'Nach dem Block']);
    await expectPersisted(fx, pageId, ['L1 R1', 'Vor dem Block', 'Nach dem Block']);
    await reloadAndExpect(fx, ['L1 R1', 'Vor dem Block', 'Nach dem Block']);
    assertClean(fx);
  }, 180_000);

  test('read view shows two columns; a narrow content width stacks both views', async () => {
    const fx = fixture as Fixture;
    // Editor part first: wide tracks, then stacking below 720 px content.
    await openEditor(fx, [para('Vorher'), columns([para('Links')], [para('Rechts')])]);
    expect(await columnTracks(fx.page, '.editor-columns')).toHaveLength(2);
    await fx.page.setViewportSize({ width: 620, height: 900 });
    await expect.poll(async () => (await columnTracks(fx.page, '.editor-columns')).length).toBe(1);
    await fx.page.setViewportSize({ width: 1280, height: 900 });
    // Read view: a reader without edit permission sees the published page.
    const reader = await openReaderView(fx, [
      para('Vorher'),
      columns([para('Links')], [para('Rechts')]),
    ]);
    await expectOrder(reader.page, ['Vorher', 'Links Rechts'], '.page-content .tiptap');
    expect(await columnTracks(reader.page, '.page-content .editor-columns')).toHaveLength(2);
    // The reader context is a logged-in user too — same real toggle path,
    // same theme assertion before each capture (review round 1).
    expect(await reader.page.evaluate(() => document.documentElement.dataset.theme)).toBe(
      'monikihell',
    );
    await reader.page.screenshot({ path: SHOT_PATHS.readLight });
    await reader.page.setViewportSize({ width: 620, height: 900 });
    await expect
      .poll(async () => (await columnTracks(reader.page, '.page-content .editor-columns')).length)
      .toBe(1);
    await reader.page.setViewportSize({ width: 1280, height: 900 });
    await setTheme(reader.page, 'moniki');
    expect(await columnTracks(reader.page, '.page-content .editor-columns')).toHaveLength(2);
    await reader.page.screenshot({ path: SHOT_PATHS.readDark });
    assertClean(fx);
  }, 180_000);
});
