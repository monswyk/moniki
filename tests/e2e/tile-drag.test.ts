/**
 * Tile interaction in the page editor (card B3, docs/spec/10 §5). Real
 * browser, real pointer sequences exactly like a user performs them (mouse
 * down, hold, travel, release in a slot; grip hover, grab, drag) — no
 * handler is ever invoked directly. Each scenario asserts the rendered
 * order immediately after the drop, again after a reload, and — for the
 * persistence-bearing scenarios — the stored `pages.content_json` once the
 * debounced store has run. The grip tests double as the reproduction of
 * the reported bug ("grip shows but drags nothing"): they drive the exact
 * user sequence hover → cross onto the grip → grab → drag → release.
 */
import * as Y from 'yjs';
import { yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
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

import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';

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
const heading = (text: string, level = 2): Node => ({
  type: 'heading',
  attrs: { level },
  content: [{ type: 'text', text }],
});
const bullet = (...items: string[]): Node => ({
  type: 'bulletList',
  content: items.map((item) => ({
    type: 'listItem',
    content: [para(item)],
  })),
});
const tasks = (...checked: boolean[]): Node => ({
  type: 'taskList',
  content: checked.map((state) => ({
    type: 'taskItem',
    attrs: { checked: state },
    content: [para(`TASK-${state ? 'done' : 'open'}`)],
  })),
});
const table = (cellA: string, cellB: string): Node => ({
  type: 'table',
  content: [
    {
      type: 'tableRow',
      content: [
        { type: 'tableCell', content: [para(cellA)] },
        { type: 'tableCell', content: [para(cellB)] },
      ],
    },
  ],
});
const image = (): Node => ({
  type: 'image',
  attrs: { src: '/favicon-32.png', alt: 'Tile img' },
});
const code = (text: string): Node => ({
  type: 'codeBlock',
  content: [{ type: 'text', text }],
});
const panel = (text: string): Node => ({
  type: 'panel',
  attrs: { kind: 'info' },
  content: [para(text)],
});
const section = (summary: string, body: string): Node => ({
  type: 'details',
  attrs: { open: true },
  content: [
    { type: 'detailsSummary', content: [{ type: 'text', text: summary }] },
    { type: 'detailsContent', content: [para(body)] },
  ],
});
const toc = (): Node => ({ type: 'toc' });
const mermaid = (): Node => ({
  type: 'mermaid',
  attrs: { code: 'graph TD; A-->B;' },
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
    consoleErrors.length = 0; // login-phase noise (anonymous /api/auth/me probe) is not app state
    return { origin, env, context, page, consoleErrors, tenantId: tenant.id };
  } catch (error) {
    // A half-built fixture must not leak its isolated schema (rule u).
    await env.shutdown().catch(() => undefined);
    throw error;
  }
}

beforeAll(async () => {
  // Dedicated dist dir (B2 convention): the shared 'moniki-e2e-web' belongs to
  // tree-dnd.test.ts, whose concurrent `vite build --emptyOutDir` wiped this
  // suite's served bundle mid-run in the first full gate (6 fixture failures).
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-b3');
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
const GRID_SHOT = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-tile-grid.png');

let pageCounter = 0;

/** Insert a page with the given blocks straight into the database and open
 * it in the editor. One page per scenario keeps the scenarios isolated. */
async function openTilePage(fx: Fixture, nodes: Node[]): Promise<string> {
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
      title: `Tiles ${String(pageCounter)}`,
      slug: 'tiles',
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

/** One readable text per top-level editor child: the texts of its blocks
 * (paragraphs, headings, summary lines) joined with single spaces, in DOM
 * order. Objects without block text (image, TOC, mermaid) yield "".
 * Empty top-level paragraphs are SKIPPED: y-prosemirror appends one empty
 * paragraph to the shared fragment whenever the first structural local
 * transaction lands (pre-existing card-independent defect, documented in
 * docs/development.md); it shows up once per page after the first move and
 * must not make ordering assertions flaky. */
async function topBlocks(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.page-editor .tiptap > *'))
      .filter((el) => el.tagName !== 'P' || (el.textContent ?? '').trim() !== '')
      .map((el) => {
        const selector = 'p, h1, h2, h3, h4, summary';
        const parts = el.matches(selector)
          ? [el, ...Array.from(el.querySelectorAll(selector))]
          : Array.from(el.querySelectorAll(selector));
        if (parts.length === 0) {
          // code blocks, images, embeds: no paragraph/summary children —
          // the raw text content is the block's identity.
          return (el.textContent ?? '').trim();
        }
        return parts
          .map((part) => (part.textContent ?? '').replace(/\s+/g, ' ').trim())
          .filter((part) => part !== '')
          .join(' ');
      }),
  );
}

/** Expected order: one entry per top-level object; `null` accepts any
 * object at that position (used for textless ones like the image). */
async function expectOrder(page: Page, expected: (string | null)[]): Promise<void> {
  await expect
    .poll(
      async () => {
        const blocks = await topBlocks(page);
        return (
          blocks.length === expected.length &&
          expected.every((text, i) => text === null || (blocks[i] ?? '').includes(text))
        );
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

/** Recursively flatten a stored ProseMirror doc into its text leaves. */
function docTexts(node: unknown): string[] {
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (typeof n.text === 'string') {
    return [n.text];
  }
  return (n.content ?? []).flatMap((child) => docTexts(child));
}

/** True once the persisted shared fragment starts with the image node. */
async function storedImageFirst(fx: Fixture, pageId: string): Promise<boolean> {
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
      content?: { type?: string }[];
    };
    const children = stored.content ?? [];
    return children.length === 3 && children[0]?.type === 'image';
  } finally {
    scratch.destroy();
  }
}

async function storedOrder(fx: Fixture, pageId: string): Promise<string[]> {
  // The collab write-back stores the Y.Doc in page_collab_state (the plain
  // pages.content_json column keeps the pre-edit seed for collab pages), so
  // persistence is proven by decoding the shared fragment — same idiom as
  // the server's live-read path in src/server/collab/live.ts.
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
    return (
      (stored.content ?? [])
        .map((child) => ({
          type: child.type ?? '',
          text: docTexts(child).join(' ').replace(/\s+/g, ' '),
        }))
        // Same rule as topBlocks(): the known stray empty paragraph is ignored.
        .filter((child) => child.type === 'image' || child.text !== '')
        .map((child) => child.text)
    );
  } finally {
    scratch.destroy();
  }
}

/** The debounced collab store writes page_collab_state (2 s, cap 10 s);
 * poll the row until the expected top-level order is persisted. */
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

async function boxOf(fx: Fixture, selector: string): Promise<Box> {
  const box = await fx.page.locator(selector).first().boundingBox();
  if (box === null) {
    throw new Error(`no bounding box for ${selector}`);
  }
  return box;
}

/** Press and HOLD (real wait) on the object at the selector. The press
 * point defaults to the first text line, centred; pass an offset for
 * NodeViews whose chrome (bars, toolbars) must be avoided. */
async function pressHold(
  fx: Fixture,
  selector: string,
  holdMs = 3_300,
  at: { xf?: number; y?: number } = {},
): Promise<{ x: number; y: number }> {
  const box = await boxOf(fx, selector);
  const x = box.x + (at.xf ?? 0.5) * box.width;
  const y = box.y + (at.y ?? 12);
  await fx.page.mouse.move(x, y);
  await fx.page.mouse.down();
  await fx.page.waitForTimeout(holdMs);
  return { x, y };
}

async function expectTileMode(fx: Fixture, minSlots = 1): Promise<void> {
  await expect.poll(() => fx.page.locator('.tile-source').count(), { timeout: 5_000 }).toBe(1);
  await expect.poll(() => fx.page.locator('.tile-ghost').count(), { timeout: 5_000 }).toBe(1);
  await expect
    .poll(() => fx.page.locator('.tile-grid .tile-slot').count(), { timeout: 5_000 })
    .toBeGreaterThanOrEqual(minSlots);
}

async function expectNoTileMode(fx: Fixture): Promise<void> {
  await expect
    .poll(
      async () =>
        (await fx.page.locator('.tile-source').count()) === 0 &&
        (await fx.page.locator('.tile-grid').count()) === 0,
      { timeout: 5_000 },
    )
    .toBe(true);
}

async function expectActiveSlot(fx: Fixture): Promise<void> {
  await expect
    .poll(() => fx.page.locator('.tile-slot--active').count(), { timeout: 5_000 })
    .toBe(1);
}

async function expectGripVisible(fx: Fixture): Promise<void> {
  await expect
    .poll(
      async () =>
        (await fx.page.locator('.block-handle.is-visible').count()) === 1 &&
        (await fx.page.locator('.block-handle').first().isVisible()),
      { timeout: 5_000 },
    )
    .toBe(true);
}

async function travel(fx: Fixture, x: number, y: number): Promise<void> {
  await fx.page.mouse.move(x, y, { steps: 10 });
  await fx.page.waitForTimeout(120);
}

/** Drag the lifted tile so it snaps into the slot that sits just BEFORE
 * the object at the selector (the band centred 6 px above its top edge). */
async function dropBefore(fx: Fixture, selector: string): Promise<void> {
  const box = await boxOf(fx, selector);
  await travel(fx, box.x + 0.5 * box.width, box.y - 6);
  await expectActiveSlot(fx);
  await fx.page.mouse.up();
}

/** … or just AFTER the object at the selector (band 6 px above its bottom
 * edge — inside the container when that object is the container's last
 * child, after the whole page for the document's last object). */
async function dropAfter(fx: Fixture, selector: string): Promise<void> {
  const box = await boxOf(fx, selector);
  await travel(fx, box.x + 0.5 * box.width, box.y + box.height - 6);
  await expectActiveSlot(fx);
  await fx.page.mouse.up();
}

function assertClean(fx: Fixture): void {
  expect(fx.consoleErrors).toEqual([]);
}

// --- the flow itself -------------------------------------------------------------

// Real 3 s holds plus a fresh environment per scenario need generous task
// budgets; the default (5 s) cuts the pointer sequences off.
describe('tile interaction (docs/spec/10 §5, card B3)', () => {
  beforeEach(async () => {
    fixture = await freshFixture();
  }, 180_000);

  test('holding shorter than 3 s shows neither tile nor grid', async () => {
    const fx = fixture as Fixture;
    await openTilePage(fx, [para('Alpha'), para('Beta')]);
    await expectOrder(fx.page, ['Alpha', 'Beta']);
    await pressHold(fx, `${EDITOR} > p`, 1_200);
    await expectNoTileMode(fx);
    await fx.page.mouse.up();
    await expectOrder(fx.page, ['Alpha', 'Beta']);
    assertClean(fx);
  }, 180_000);

  test('moving before 3 s selects text instead of lifting a tile', async () => {
    const fx = fixture as Fixture;
    await openTilePage(fx, [para('Select these words now')]);
    const box = await boxOf(fx, `${EDITOR} > p`);
    await fx.page.mouse.move(box.x + 4, box.y + 12);
    await fx.page.mouse.down();
    await fx.page.mouse.move(box.x + 140, box.y + 12, { steps: 8 });
    await expectNoTileMode(fx);
    await fx.page.mouse.up();
    const selected = await fx.page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(selected.length).toBeGreaterThan(3);
    assertClean(fx);
  }, 180_000);

  test('a 3 s hold lifts the tile and draws the slot grid; Esc cancels', async () => {
    const fx = fixture as Fixture;
    await openTilePage(fx, [heading('Head up'), para('Body below')]);
    await pressHold(fx, `${EDITOR} h2`, 3_300, { y: 10 });
    await expectTileMode(fx, 3); // before Head up, between, after Body below
    // Drag a bit so a slot highlights and the ghost has moved — this is
    // the grid state the run metadata asks to screenshot.
    const body = await boxOf(fx, `${EDITOR} > p`);
    await travel(fx, body.x + 0.5 * body.width, body.y + body.height - 6);
    await fx.page.screenshot({ path: GRID_SHOT });
    await fx.page.keyboard.press('Escape');
    await expectNoTileMode(fx);
    await expectOrder(fx.page, ['Head up', 'Body below']);
    await reloadAndExpect(fx, ['Head up', 'Body below']);
    assertClean(fx);
  }, 180_000);

  test('release outside the page cancels', async () => {
    const fx = fixture as Fixture;
    await openTilePage(fx, [para('Alpha'), para('Beta')]);
    await pressHold(fx, `${EDITOR} > p:nth-of-type(2)`);
    await expectTileMode(fx);
    const editor = await boxOf(fx, EDITOR);
    await travel(fx, editor.x - 160, editor.y + 40); // far into the left margin
    await fx.page.mouse.up();
    await expectNoTileMode(fx);
    await expectOrder(fx.page, ['Alpha', 'Beta']);
    assertClean(fx);
  }, 180_000);

  test('dragging a heading above a paragraph snaps and survives reload', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [para('Body below'), heading('Head up')]);
    await expectOrder(fx.page, ['Body below', 'Head up']);
    await pressHold(fx, `${EDITOR} h2`, 3_300, { y: 10 });
    await expectTileMode(fx);
    await dropBefore(fx, `${EDITOR} > p`);
    await expectOrder(fx.page, ['Head up', 'Body below']);
    await expectPersisted(fx, pageId, ['Head up', 'Body below']);
    await reloadAndExpect(fx, ['Head up', 'Body below']);
    assertClean(fx);
  }, 180_000);

  test('dragging a paragraph to the slot after the last object', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [para('One'), para('Two'), para('Three')]);
    await pressHold(fx, `${EDITOR} > p:nth-of-type(1)`);
    await expectTileMode(fx);
    await dropAfter(fx, `${EDITOR} > p:nth-of-type(3)`);
    await expectOrder(fx.page, ['Two', 'Three', 'One']);
    await expectPersisted(fx, pageId, ['Two', 'Three', 'One']);
    await reloadAndExpect(fx, ['Two', 'Three', 'One']);
    assertClean(fx);
  }, 180_000);

  test('a list item reorders inside its list and moves into another list', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [bullet('L1a', 'L1b', 'L1c'), bullet('L2x', 'L2y')]);
    // Reorder: L1c to the front of its own list.
    await pressHold(fx, 'ul li:nth-child(3) p');
    await expectTileMode(fx, 4); // gaps inside BOTH lists are drawn
    await dropBefore(fx, 'ul li:nth-child(1) p');
    await expectOrder(fx.page, ['L1c L1a L1b', 'L2x L2y']);
    // Cross-list: the item now second in L1 (L1a) into L2 between x and y.
    await pressHold(fx, 'ul li:nth-child(2) p');
    await expectTileMode(fx);
    await dropBefore(fx, 'ul:nth-of-type(2) li:nth-child(2) p');
    await expectOrder(fx.page, ['L1c L1b', 'L2x L1a L2y']);
    await expectPersisted(fx, pageId, ['L1c L1b', 'L2x L1a L2y']);
    await reloadAndExpect(fx, ['L1c L1b', 'L2x L1a L2y']);
    assertClean(fx);
  }, 180_000);

  test('a task item moves', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [tasks(false, true), para('After list')]);
    const second = 'ul[data-type="taskList"] > li:nth-child(2) p';
    const first = 'ul[data-type="taskList"] > li:nth-child(1) p';
    await pressHold(fx, second);
    await expectTileMode(fx);
    await dropBefore(fx, first);
    await expectOrder(fx.page, ['TASK-done TASK-open', 'After list']);
    await expectPersisted(fx, pageId, ['TASK-done TASK-open', 'After list']);
    await reloadAndExpect(fx, ['TASK-done TASK-open', 'After list']);
    assertClean(fx);
  }, 180_000);

  test('a table moves (press inside a cell targets the table)', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [
      para('Lead in'),
      table('Cell A', 'Cell B'),
      para('Tail'),
    ]);
    await pressHold(fx, '.page-editor td p', 3_300, { y: 8 });
    await expectTileMode(fx);
    await dropBefore(fx, `${EDITOR} > p:first-of-type`);
    await expectOrder(fx.page, ['Cell A Cell B', 'Lead in', 'Tail']);
    await expectPersisted(fx, pageId, ['Cell A Cell B', 'Lead in', 'Tail']);
    await reloadAndExpect(fx, ['Cell A Cell B', 'Lead in', 'Tail']);
    assertClean(fx);
  }, 180_000);

  test('an image moves', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [para('Before img'), image(), para('After img')]);
    await pressHold(fx, '.editor-image-view__img', 3_300, { y: 14 });
    await expectTileMode(fx);
    await dropBefore(fx, `${EDITOR} > p:first-of-type`);
    await expectOrder(fx.page, [null, 'Before img', 'After img']);
    // The image NodeView renders as a react-renderer wrapper whose class
    // carries the node type; the component root inside is .editor-image-view.
    const firstClass = await fx.page.locator(`${EDITOR} > *:first-child`).getAttribute('class');
    expect(firstClass ?? '').toContain('node-image');
    expect(await fx.page.locator(`${EDITOR} > *:first-child .editor-image-view__img`).count()).toBe(
      1,
    );
    await reloadAndExpect(fx, [null, 'Before img', 'After img']);
    await expect
      .poll(() => storedOrder(fx, pageId).then((order) => order.length === 3), {
        timeout: 30_000,
        interval: 1_000,
      })
      .toBe(true);
    await expect
      .poll(() => storedImageFirst(fx, pageId), { timeout: 30_000, interval: 1_000 })
      .toBe(true);
    assertClean(fx);
  }, 180_000);

  test('a code block moves', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [code('const x = 42'), para('After code')]);
    await pressHold(fx, '.editor-code pre', 3_300, { y: 14 });
    await expectTileMode(fx);
    await dropAfter(fx, `${EDITOR} > p`);
    await expectOrder(fx.page, ['After code', 'const x = 42']);
    await expectPersisted(fx, pageId, ['After code', 'const x = 42']);
    await reloadAndExpect(fx, ['After code', 'const x = 42']);
    assertClean(fx);
  }, 180_000);

  test('an info panel moves', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [panel('Panel info'), para('Plain after')]);
    // Press on the panel's own frame (above its first paragraph): the
    // pointer position resolves to the panel, not to the nested paragraph.
    await pressHold(fx, '.editor-panel', 3_300, { y: 2 });
    await expectTileMode(fx);
    await dropAfter(fx, `${EDITOR} > p`);
    await expectOrder(fx.page, ['Plain after', 'Panel info']);
    await expectPersisted(fx, pageId, ['Plain after', 'Panel info']);
    await reloadAndExpect(fx, ['Plain after', 'Panel info']);
    assertClean(fx);
  }, 180_000);

  test('an object moves into a panel and back out', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [panel('Panel body'), para('Moving in')]);
    // Into the panel: the band right under the panel's only paragraph.
    await pressHold(fx, `${EDITOR} > p`);
    await expectTileMode(fx);
    await dropAfter(fx, '.editor-panel p');
    await expectOrder(fx.page, ['Panel body Moving in']);
    const movedInside = await fx.page.evaluate(
      () => document.querySelector('.editor-panel')?.textContent ?? '',
    );
    expect(movedInside).toContain('Moving in');
    await reloadAndExpect(fx, ['Panel body Moving in']);
    // Back out: from the panel interior to the document slot after it.
    await pressHold(fx, '.editor-panel p:nth-of-type(2)');
    await expectTileMode(fx);
    await dropAfter(fx, `${EDITOR} > .editor-panel`);
    await expectOrder(fx.page, ['Panel body', 'Moving in']);
    await expectPersisted(fx, pageId, ['Panel body', 'Moving in']);
    await reloadAndExpect(fx, ['Panel body', 'Moving in']);
    assertClean(fx);
  }, 180_000);

  test('sections, TOC and mermaid move as tiles', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [
      section('Sec open', 'Sec body'),
      toc(),
      mermaid(),
      para('Trailing para'),
    ]);
    await fx.page.waitForSelector('.editor-mermaid svg', { timeout: 15_000 });
    // The trailing paragraph moves to the very front — past section, TOC
    // and mermaid; the slot count proves all four document gaps are drawn.
    await pressHold(fx, `${EDITOR} > p`);
    await expectTileMode(fx, 4);
    await dropBefore(fx, `${EDITOR} > details`);
    await expectOrder(fx.page, ['Trailing para', 'Sec open Sec body', null, null]);
    await expectPersisted(fx, pageId, ['Trailing para', 'Sec open Sec body']);
    await reloadAndExpect(fx, ['Trailing para', 'Sec open Sec body', null, null]);
    assertClean(fx);
  }, 180_000);

  test('the grip drags a paragraph without the long press (bug reproduction)', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [para('Stay'), para('Grab me')]);
    await expectOrder(fx.page, ['Stay', 'Grab me']);
    const target = await boxOf(fx, `${EDITOR} > p:nth-of-type(2)`);
    await fx.page.mouse.move(target.x + 0.5 * target.width, target.y + 12); // hover the block
    await expectGripVisible(fx);
    const grip = await boxOf(fx, '.block-handle');
    // The bug: crossing from the block onto the grip cleared the hover and
    // the grip vanished — every drag died at dragstart.
    await fx.page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await expectGripVisible(fx);
    await fx.page.mouse.down(); // drag starts at once — no 3 s hold
    await expectTileMode(fx);
    await dropBefore(fx, `${EDITOR} > p:nth-of-type(1)`);
    await expectOrder(fx.page, ['Grab me', 'Stay']);
    await expectPersisted(fx, pageId, ['Grab me', 'Stay']);
    await reloadAndExpect(fx, ['Grab me', 'Stay']);
    assertClean(fx);
  }, 180_000);

  test('the grip works on a nested list item', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [bullet('N1', 'N2', 'N3')]);
    const item = await boxOf(fx, 'ul li:nth-child(2) p');
    await fx.page.mouse.move(item.x + 0.5 * item.width, item.y + 8);
    // Nested objects get a grip at all (top-level-only grip was the bug).
    await expectGripVisible(fx);
    const grip = await boxOf(fx, '.block-handle');
    await fx.page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await fx.page.mouse.down();
    await expectTileMode(fx);
    await dropAfter(fx, 'ul li:nth-child(3) p');
    await expectOrder(fx.page, ['N1 N3 N2']);
    await expectPersisted(fx, pageId, ['N1 N3 N2']);
    await reloadAndExpect(fx, ['N1 N3 N2']);
    assertClean(fx);
  }, 180_000);

  test('one undo step reverts a tile move', async () => {
    const fx = fixture as Fixture;
    await openTilePage(fx, [para('First'), para('Second')]);
    await pressHold(fx, `${EDITOR} > p:nth-of-type(1)`);
    await expectTileMode(fx);
    await dropAfter(fx, `${EDITOR} > p:nth-of-type(2)`);
    await expectOrder(fx.page, ['Second', 'First']);
    await fx.page.keyboard.press('Control+z');
    await expectOrder(fx.page, ['First', 'Second']);
    assertClean(fx);
  }, 180_000);

  test('a tile move syncs to a second connected editor', async () => {
    const fx = fixture as Fixture;
    const pageId = await openTilePage(fx, [para('Sync A'), para('Sync B')]);
    const second = await fx.context.newPage();
    await second.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${pageId}`, {
      waitUntil: 'domcontentloaded',
    });
    await second.waitForSelector(EDITOR);
    await expectOrder(second, ['Sync A', 'Sync B']);
    await pressHold(fx, `${EDITOR} > p:nth-of-type(1)`);
    await expectTileMode(fx);
    await dropAfter(fx, `${EDITOR} > p:nth-of-type(2)`);
    await expectOrder(fx.page, ['Sync B', 'Sync A']);
    await expectOrder(second, ['Sync B', 'Sync A']);
    await second.close();
    assertClean(fx);
  }, 180_000);

  test('Alt-Shift-Arrow keys keep moving the current block', async () => {
    const fx = fixture as Fixture;
    await openTilePage(fx, [heading('Key head'), para('Key body')]);
    await fx.page.click(`${EDITOR} h2`);
    await fx.page.keyboard.press('Alt+Shift+ArrowDown');
    await expectOrder(fx.page, ['Key body', 'Key head']);
    await fx.page.keyboard.press('Alt+Shift+ArrowUp');
    await expectOrder(fx.page, ['Key head', 'Key body']);
    assertClean(fx);
  }, 180_000);
});
