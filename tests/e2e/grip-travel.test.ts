/**
 * Grip hover travel (card B6, docs/spec/10 §5): the ⋮⋮ grip must survive a
 * REAL pointer journey from the block's text to the grip. The reported bug:
 * crossing the corridor between a flush edge block and its grip left the
 * container's box, the container mouseleave (with the real relatedTarget)
 * nulled the hover, and the grip vanished before it could be grabbed. The
 * B3 tests reached the grip in ONE mouse step, which jumps the corridor,
 * so they never exercised this. Every scenario here travels with at least
 * 25 mouse steps — enough samples that the corridor between block edge and
 * grip is walked through, exactly like a real hand moves the mouse.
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

import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';

// --- content JSON builders (same idiom as tile-drag.test.ts) ---------------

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
  content: items.map((item) => ({ type: 'listItem', content: [para(item)] })),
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
  attrs: { src: '/favicon-32.png', alt: 'Grip img' },
});
const code = (text: string): Node => ({
  type: 'codeBlock',
  content: [{ type: 'text', text }],
});
const panel = (...texts: string[]): Node => ({
  type: 'panel',
  attrs: { kind: 'info' },
  content: texts.map(para),
});

// --- fixture (same lifecycle as tile-drag.test.ts) --------------------------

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
  // Dedicated dist dir (B3 convention): concurrent e2e files build their own.
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-b6');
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

// --- page helpers -------------------------------------------------------------

const EDITOR = '.page-editor .tiptap';

let pageCounter = 0;

async function openGripPage(fx: Fixture, nodes: Node[]): Promise<string> {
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
      title: `Grip ${String(pageCounter)}`,
      slug: 'grip',
      content_json: JSON.stringify({ type: 'doc', content: nodes }),
      version: 0,
      status: 'draft',
      position: 9200 + pageCounter,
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
          return (el.textContent ?? '').trim();
        }
        return parts
          .map((part) => (part.textContent ?? '').replace(/\s+/g, ' ').trim())
          .filter((part) => part !== '')
          .join(' ');
      }),
  );
}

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

// --- pointer helpers -----------------------------------------------------------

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

/**
 * REAL pointer travel from (startX, startY) to a point: at least 25 mouse
 * steps AND at most 1 px per step, so every point of the path — including
 * the corridor between a flush-edge block and its grip — receives its own
 * mousemove, like a real hand moving the mouse. Never jump to the grip.
 */
async function travel(
  fx: Fixture,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): Promise<void> {
  const dist = Math.hypot(endX - startX, endY - startY);
  await fx.page.mouse.move(endX, endY, { steps: Math.max(25, Math.ceil(dist)) });
}

/** Hover the block at selector, walk densely to the grip, assert it kept. */
async function hoverAndTravelToGrip(
  fx: Fixture,
  selector: string,
  hover: { xf?: number; y?: number } = {},
): Promise<Box> {
  const block = await boxOf(fx, selector);
  const startX = block.x + (hover.xf ?? 0.5) * block.width;
  const startY = block.y + (hover.y ?? 12);
  await fx.page.mouse.move(startX, startY);
  await expectGripVisible(fx);
  const grip = await boxOf(fx, '.block-handle');
  await travel(fx, startX, startY, grip.x + grip.width / 2, grip.y + grip.height / 2);
  await expectGripVisible(fx); // THE BUG: the grip is gone before it is reached
  return grip;
}

/** Grab at the grip, drag with steps, release into the slot before/after
 * the object at selector. (fromX, fromY) is where the pointer currently is
 * — the grip centre after hoverAndTravelToGrip. */
async function gripDragTo(
  fx: Fixture,
  slotSelector: string,
  band: 'before' | 'after',
  fromX: number,
  fromY: number,
): Promise<void> {
  await fx.page.mouse.down();
  await expect.poll(() => fx.page.locator('.tile-source').count(), { timeout: 5_000 }).toBe(1);
  const box = await boxOf(fx, slotSelector);
  const x = box.x + 0.5 * box.width;
  const y = band === 'before' ? box.y - 6 : box.y + box.height - 6;
  await travel(fx, fromX, fromY, x, y);
  await fx.page.waitForTimeout(120);
  await expect
    .poll(() => fx.page.locator('.tile-slot--active').count(), { timeout: 5_000 })
    .toBe(1);
  await fx.page.mouse.up();
}

function assertClean(fx: Fixture): void {
  expect(fx.consoleErrors).toEqual([]);
}

// --- the scenarios ----------------------------------------------------------------

// Every case travels with >= 25 dense mouse steps, then grabs, drags with
// steps and releases into a slot (card B6 acceptance).
describe('grip hover travel keeps its target (docs/spec/10 §5, card B6)', () => {
  beforeEach(async () => {
    fixture = await freshFixture();
  }, 180_000);

  test('travelling to the grip keeps it on a top-level paragraph', async () => {
    const fx = fixture as Fixture;
    const pageId = await openGripPage(fx, [para('Stay'), para('Grab me across the gutter')]);
    await expectOrder(fx.page, ['Stay', 'Grab me across the gutter']);
    const grip = await hoverAndTravelToGrip(fx, `${EDITOR} > p:nth-of-type(2)`);
    await gripDragTo(
      fx,
      `${EDITOR} > p:nth-of-type(1)`,
      'before',
      grip.x + grip.width / 2,
      grip.y + grip.height / 2,
    );
    await expectOrder(fx.page, ['Grab me across the gutter', 'Stay']);
    const pageRow = await fx.env.db
      .selectFrom('page_collab_state')
      .select('page_id')
      .where('page_id', '=', pageId)
      .executeTakeFirst();
    expect(pageRow).toBeDefined();
    await fx.page.reload({ waitUntil: 'domcontentloaded' });
    await fx.page.waitForSelector(EDITOR);
    await expectOrder(fx.page, ['Grab me across the gutter', 'Stay']);
    assertClean(fx);
  }, 180_000);

  test('travelling to the grip keeps it on a heading', async () => {
    const fx = fixture as Fixture;
    await openGripPage(fx, [heading('Head move'), para('Para stay')]);
    const grip = await hoverAndTravelToGrip(fx, `${EDITOR} > h2`);
    await gripDragTo(
      fx,
      `${EDITOR} > p`,
      'after',
      grip.x + grip.width / 2,
      grip.y + grip.height / 2,
    );
    await expectOrder(fx.page, ['Para stay', 'Head move']);
    assertClean(fx);
  }, 180_000);

  test('travelling to the grip keeps it on an info panel', async () => {
    const fx = fixture as Fixture;
    await openGripPage(fx, [panel('Panel body one'), para('After panel')]);
    // Anchor the PANEL itself: the hover point sits in the panel's left
    // padding on the body's first line, never inside the body paragraph.
    const box = await boxOf(fx, `${EDITOR} > .editor-panel`);
    await fx.page.mouse.move(box.x + 4, box.y + 26);
    await expectGripVisible(fx);
    const grip = await boxOf(fx, '.block-handle');
    // The grip must point at the panel (its top), not at the body paragraph.
    expect(Math.abs(grip.y - box.y)).toBeLessThanOrEqual(1);
    const startX = box.x + 4;
    const startY = box.y + 26;
    await travel(fx, startX, startY, grip.x + grip.width / 2, grip.y + grip.height / 2);
    await expectGripVisible(fx);
    const gripAfter = await boxOf(fx, '.block-handle');
    expect(Math.abs(gripAfter.x - grip.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(gripAfter.y - grip.y)).toBeLessThanOrEqual(2);
    await gripDragTo(
      fx,
      `${EDITOR} > p`,
      'after',
      grip.x + grip.width / 2,
      grip.y + grip.height / 2,
    );
    await expectOrder(fx.page, ['After panel', 'Panel body one']);
    assertClean(fx);
  }, 180_000);

  test('travelling to the grip keeps it on a code block', async () => {
    const fx = fixture as Fixture;
    await openGripPage(fx, [code('const zz = 1'), para('Para below code')]);
    // The codeBlock node view mounts inside a react-renderer host
    // (.react-renderer.node-codeBlock is the direct child and the grip anchor);
    // hovering its language bar still resolves to the codeBlock (line clamp).
    const grip = await hoverAndTravelToGrip(fx, `${EDITOR} > .node-codeBlock`, { y: 14 });
    await gripDragTo(
      fx,
      `${EDITOR} > p`,
      'after',
      grip.x + grip.width / 2,
      grip.y + grip.height / 2,
    );
    await expectOrder(fx.page, ['Para below code', 'const zz = 1']);
    assertClean(fx);
  }, 180_000);

  test('travelling to the grip keeps it on an image', async () => {
    const fx = fixture as Fixture;
    await openGripPage(fx, [image(), para('Img after')]);
    const grip = await hoverAndTravelToGrip(fx, `${EDITOR} img`, { y: 16 });
    await gripDragTo(
      fx,
      `${EDITOR} > p`,
      'after',
      grip.x + grip.width / 2,
      grip.y + grip.height / 2,
    );
    await expectOrder(fx.page, ['Img after', null]);
    assertClean(fx);
  }, 180_000);

  test('travelling to the grip keeps it on a table', async () => {
    const fx = fixture as Fixture;
    await openGripPage(fx, [table('TA', 'TB'), para('Para first')]);
    const grip = await hoverAndTravelToGrip(fx, `${EDITOR} table td p`, { xf: 0.3 });
    await gripDragTo(
      fx,
      `${EDITOR} > p`,
      'after',
      grip.x + grip.width / 2,
      grip.y + grip.height / 2,
    );
    await expectOrder(fx.page, ['Para first', 'TA TB']);
    assertClean(fx);
  }, 180_000);

  test('travelling left keeps the grip on the INNER paragraph of a panel', async () => {
    const fx = fixture as Fixture;
    await openGripPage(fx, [panel('Upper in panel', 'Inner move'), para('After panel')]);
    const block = await boxOf(fx, '.editor-panel p:nth-of-type(2)');
    const startX = block.x + 0.5 * block.width;
    const startY = block.y + 8;
    await fx.page.mouse.move(startX, startY);
    await expectGripVisible(fx);
    const grip = await boxOf(fx, '.block-handle');
    // The grip points at the inner paragraph, deep inside the panel padding.
    expect(Math.abs(grip.y - block.y)).toBeLessThanOrEqual(1);
    await travel(fx, startX, startY, grip.x + grip.width / 2, grip.y + grip.height / 2);
    await expectGripVisible(fx);
    const gripAfter = await boxOf(fx, '.block-handle');
    // Mid-way the grip must not jump to the parent panel (which would move
    // it out from under the pointer and make the inner object ungrabbable).
    expect(Math.abs(gripAfter.x - grip.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(gripAfter.y - grip.y)).toBeLessThanOrEqual(2);
    await gripDragTo(
      fx,
      '.editor-panel p:nth-of-type(1)',
      'before',
      grip.x + grip.width / 2,
      grip.y + grip.height / 2,
    );
    await expectOrder(fx.page, ['Inner move Upper in panel', 'After panel']);
    assertClean(fx);
  }, 180_000);

  test('travelling to the grip keeps it on a list item (regression)', async () => {
    const fx = fixture as Fixture;
    await openGripPage(fx, [bullet('R1', 'R2', 'R3')]);
    const grip = await hoverAndTravelToGrip(fx, 'ul li:nth-child(2) p', { y: 8 });
    await gripDragTo(
      fx,
      'ul li:nth-child(3) p',
      'after',
      grip.x + grip.width / 2,
      grip.y + grip.height / 2,
    );
    await expectOrder(fx.page, ['R1 R3 R2']);
    assertClean(fx);
  }, 180_000);

  test('a 300 ms pause in the gutter halfway to the grip keeps the grip', async () => {
    const fx = fixture as Fixture;
    await openGripPage(fx, [para('Wait for me in the gutter'), para('Other block')]);
    const block = await boxOf(fx, `${EDITOR} > p:nth-of-type(1)`);
    const startX = block.x + 0.5 * block.width;
    const startY = block.y + 11;
    await fx.page.mouse.move(startX, startY);
    await expectGripVisible(fx);
    const grip = await boxOf(fx, '.block-handle');
    // Halfway: a point inside the corridor between the block edge and the grip.
    const corridorX = (grip.x + grip.width + block.x) / 2;
    await travel(fx, startX, startY, corridorX, startY);
    await fx.page.waitForTimeout(300);
    await expectGripVisible(fx);
    await travel(fx, corridorX, startY, grip.x + grip.width / 2, grip.y + grip.height / 2);
    await expectGripVisible(fx);
    await gripDragTo(
      fx,
      `${EDITOR} > p:nth-of-type(2)`,
      'after',
      grip.x + grip.width / 2,
      grip.y + grip.height / 2,
    );
    await expectOrder(fx.page, ['Other block', 'Wait for me in the gutter']);
    assertClean(fx);
  }, 180_000);
});
