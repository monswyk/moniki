/**
 * The BPMN block in the browser (card D7, docs/spec/12). Real Chromium,
 * real keyboard and mouse exactly like a user: inserted through the slash
 * menu, a coordinate-free source TYPED into the draft, validated through
 * the real `POST /api/diagrams/validate`, previewed by the lazily loaded
 * bpmn-js viewer (its license watermark asserted visible inside the box),
 * persisted normalized (auto layout) in the collab room, surviving a
 * reload, readable by a second user on the read view in BOTH themes
 * (screenshots for the card), seen live by a second editor client, and
 * draggable as a tile via the grip.
 */
import * as Y from 'yjs';
import { yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import { mkdirSync } from 'node:fs';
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
  login,
  openE2eEnvironment,
  type E2eEnvironment,
} from './harness.js';
import { hashPassword } from '../../src/server/auth/password.js';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../src/server/db/util.js';

const VIEWER_EMAIL = 'dora@e2e.example';
const EDITOR = '.page-editor .tiptap';
const TOGGLE = '[data-testid="publish-toggle"]';
const BLOCK_ID = '01987abc-0000-7000-8000-0000000000d7';
const SHOTS = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-d7');

const NAMESPACES =
  'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" ' +
  'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
  'xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" ' +
  'xmlns:dc="https://bpmn.io/schema/bpmn" ' +
  'xmlns:di="http://www.omg.org/spec/DD/20100524/DI" ' +
  'xsi:schemaLocation="http://www.omg.org/spec/BPMN/20100524/MODEL BPMN20.xsd"';

/** A plain model WITHOUT any diagram interaction — the server lays it out. */
const source = (taskName: string): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  `<bpmn:definitions ${NAMESPACES} id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn">` +
  '<bpmn:process id="Process_1" isExecutable="false">' +
  `<bpmn:task id="Task_1" name="${taskName}" />` +
  '</bpmn:process>' +
  '</bpmn:definitions>';

const para = (text: string) => ({
  type: 'paragraph',
  content: [{ type: 'text', text }],
});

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

/** Signing a second user in (same harness password) in its own context. */
async function loginViewer(origin: string, context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await login(page, origin, VIEWER_EMAIL);
  return page;
}

async function buildFixture(): Promise<Fixture> {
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
    // A plain tenant member; book bk1 becomes public so the member reads
    // published pages without any object role (spec 03, publish-toggle's
    // proven fixture).
    const viewerId = newId();
    await env.db
      .insertInto('users')
      .values({
        id: viewerId,
        email: VIEWER_EMAIL,
        name: 'Dora Viewer',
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

    const context_ = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    context = context_;
    const page = await context_.newPage();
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

    viewerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const viewerPage = await loginViewer(origin, viewerContext);

    consoleErrors.length = 0; // login-phase noise is not app state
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
  // Dedicated dist dir (B3 convention): concurrent suites never wipe it.
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-d7');
  await buildWebBundle(webDist);
  mkdirSync(SHOTS, { recursive: true });
  browser = await chromium.launch();
  fixture = await buildFixture();
}, 420_000);

afterAll(async () => {
  if (fixture !== null) {
    await fixture.viewerContext.close().catch(() => undefined);
    await fixture.context.close().catch(() => undefined);
    await fixture.env.shutdown().catch(() => undefined);
    fixture = null;
  }
  await browser?.close().catch(() => undefined);
}, 180_000);

// --- helpers -------------------------------------------------------------------

let pageCounter = 0;

async function openBpmnPage(fx: Fixture, nodes: unknown[]): Promise<string> {
  pageCounter += 1;
  const pageId = crypto.randomUUID();
  const now = nowMs();
  await fx.env.db
    .insertInto('pages')
    .values({
      id: pageId,
      tenant_id: fx.tenantId,
      book_id: fx.env.world.bk1,
      chapter_id: null,
      parent_page_id: null,
      title: `BPMN ${String(pageCounter)}`,
      slug: 'bpmn-d7',
      content_json: JSON.stringify({ type: 'doc', content: nodes }),
      version: 0,
      status: 'draft',
      position: 9700 + pageCounter,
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

/** Top-level types of the stored Y.Doc, in order (tile-drag decode idiom). */
async function storedTypes(fx: Fixture, pageId: string): Promise<string[]> {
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
  Y.applyUpdate(scratch, new Uint8Array(encoded as Uint8Array));
  const stored = yXmlFragmentToProsemirrorJSON(scratch.getXmlFragment('default')) as {
    content?: { type?: string }[];
  };
  return (stored.content ?? []).map((child) => child.type ?? '');
}

/** The collab write-back holds the live Y.Doc (page_collab_state.ydoc) —
 * decode it exactly like the server's live-read path (tile-drag idiom). */
async function storedBpmnXml(fx: Fixture, pageId: string): Promise<string | null> {
  const row = await fx.env.db
    .selectFrom('page_collab_state')
    .select('ydoc')
    .where('page_id', '=', pageId)
    .executeTakeFirst();
  const encoded = row?.ydoc;
  if (encoded === null || encoded === undefined) {
    return null;
  }
  const scratch = new Y.Doc();
  Y.applyUpdate(scratch, new Uint8Array(encoded as Uint8Array));
  const stored = yXmlFragmentToProsemirrorJSON(scratch.getXmlFragment('default')) as {
    content?: { type?: string; attrs?: Record<string, unknown> }[];
  };
  const block = (stored.content ?? []).find((child) => child.type === 'bpmn');
  const xml = block?.attrs?.['xml'];
  return typeof xml === 'string' ? xml : null;
}

const svgText = (page: Page, selector: string): Promise<string> =>
  page
    .locator(`${selector} svg`)
    .first()
    .evaluate((el: Element) => el.textContent ?? '');

/** Watermark geometry: fully inside the diagram box, non-degenerate size. */
const watermarkBox = (page: Page, root: string) =>
  page.evaluate((sel: string) => {
    const box = document.querySelector(sel)?.getBoundingClientRect();
    const mark = document
      .querySelector(sel)
      ?.querySelector('a.bjs-powered-by')
      ?.getBoundingClientRect();
    if (box === undefined || mark === undefined) {
      return { present: false, inside: false, width: 0, height: 0 };
    }
    return {
      present: true,
      inside:
        mark.left >= box.left - 1 &&
        mark.right <= box.right + 1 &&
        mark.top >= box.top - 1 &&
        mark.bottom <= box.bottom + 1,
      width: mark.width,
      height: mark.height,
    };
  }, root);

const paintedTheme = (page: Page): Promise<string | undefined> =>
  page.evaluate(() => document.documentElement.dataset.theme);

// --- the flow itself -------------------------------------------------------------

describe('bpmn block in the browser (card D7)', () => {
  let pageId = '';

  test('slash insert, typed coordinate-free source, validated preview, reload', async () => {
    const fx = fixture as Fixture;
    pageId = await openBpmnPage(fx, [para('Start editor')]);
    await fx.page.click(`${EDITOR} > p`);
    await fx.page.keyboard.press('End');
    await fx.page.keyboard.press('Enter');
    await fx.page.keyboard.type('/bpmn');
    await expect
      .poll(() => fx.page.locator('.slash-menu .slash-menu__item').count(), { timeout: 5_000 })
      .toBeGreaterThanOrEqual(1);
    await fx.page.keyboard.press('Enter');
    // The split view (card point 3): local draft textarea left, preview right.
    const textarea = fx.page.locator('.editor-bpmn__source');
    await textarea.waitFor({ timeout: 10_000 });
    await textarea.fill(source('Ship'));
    // Debounced validation + viewer import: the diagram shows the task.
    await fx.page.waitForSelector('.editor-bpmn__preview svg', { timeout: 30_000 });
    await expect
      .poll(() => svgText(fx.page, '.editor-bpmn__preview'), { timeout: 30_000 })
      .toContain('Ship');
    // License condition: watermark fully visible inside the preview box.
    const mark = await watermarkBox(fx.page, '.editor-bpmn__preview');
    expect(mark).toEqual({
      present: true,
      inside: true,
      width: expect.any(Number),
      height: expect.any(Number),
    });
    expect(mark.width).toBeGreaterThan(20);
    expect(mark.height).toBeGreaterThan(8);
    // Validation wrote the NORMALIZED source (server auto layout) into
    // the document — proven in the collab room the editor stores into.
    await expect
      .poll(() => storedBpmnXml(fx, pageId), { timeout: 30_000, interval: 1_000 })
      .toContain('BPMNDiagram');
    // Reload: the diagram comes back from the stored document alone.
    await fx.page.reload({ waitUntil: 'domcontentloaded' });
    await fx.page.waitForSelector(`${EDITOR} .editor-bpmn__preview svg`, { timeout: 30_000 });
    await expect
      .poll(() => svgText(fx.page, '.editor-bpmn__preview'), { timeout: 30_000 })
      .toContain('Ship');
    expect(fx.consoleErrors).toEqual([]);
  }, 300_000);

  test('read view shows the diagram, watermark visible, both themes (screenshots)', async () => {
    const fx = fixture as Fixture;
    await fx.page.bringToFront();
    await fx.page.locator(TOGGLE).waitFor({ timeout: 15_000 });
    await fx.page.locator(TOGGLE).click();
    await expect
      .poll(() => fx.page.locator(TOGGLE).textContent(), { timeout: 30_000 })
      .toContain('Published'); // F3: the switch label reads the state
    // The viewer opens the same URL and sees a DIAGRAM, not source code.
    await fx.viewerPage.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${pageId}`, {
      waitUntil: 'domcontentloaded',
    });
    await fx.viewerPage.waitForSelector('.page-content .editor-bpmn__canvas svg', {
      timeout: 30_000,
    });
    await expect
      .poll(() => svgText(fx.viewerPage, '.page-content .editor-bpmn__canvas'), {
        timeout: 30_000,
      })
      .toContain('Ship');
    const mark = await watermarkBox(fx.viewerPage, '.page-content .editor-bpmn__canvas');
    expect(mark.present).toBe(true);
    expect(mark.inside).toBe(true);
    // Pixel evidence counts only on the ASSERTED theme (review lesson).
    expect(await paintedTheme(fx.viewerPage)).toBe('monikihell');
    await fx.viewerPage.screenshot({ path: join(SHOTS, 'bpmn-read-light.png') });
    await fx.viewerPage.getByRole('button', { name: /theme/i }).click();
    await expect.poll(() => paintedTheme(fx.viewerPage)).toBe('moniki');
    // The viewer was re-created with the dark palette and re-imported.
    await expect
      .poll(() => svgText(fx.viewerPage, '.page-content .editor-bpmn__canvas'), {
        timeout: 30_000,
      })
      .toContain('Ship');
    const darkMark = await watermarkBox(fx.viewerPage, '.page-content .editor-bpmn__canvas');
    expect(darkMark.inside).toBe(true);
    await fx.viewerPage.screenshot({ path: join(SHOTS, 'bpmn-read-dark.png') });
    expect(fx.consoleErrors).toEqual([]);
  }, 300_000);

  test('a second client sees the change while the first keeps its view', async () => {
    const fx = fixture as Fixture;
    const editorB = await fx.context.newPage();
    await editorB.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${pageId}`, {
      waitUntil: 'domcontentloaded',
    });
    await editorB.waitForSelector('.editor-bpmn__source', { timeout: 20_000 });
    await editorB.locator('.editor-bpmn__source').fill(source('Deliver'));
    await expect
      .poll(() => svgText(editorB, '.editor-bpmn__preview'), { timeout: 30_000 })
      .toContain('Deliver');
    // Client A (clean, no open draft) follows: preview AND textarea update.
    await expect
      .poll(() => svgText(fx.page, '.editor-bpmn__preview'), { timeout: 30_000 })
      .toContain('Deliver');
    expect(await fx.page.locator('.editor-bpmn__source').inputValue()).toContain('Deliver');
    await editorB.close();
    expect(fx.consoleErrors).toEqual([]);
  }, 300_000);

  test('the block drags as a tile (grip)', async () => {
    const fx = fixture as Fixture;
    const dragPageId = await openBpmnPage(fx, [
      para('Lead text'),
      { type: 'bpmn', attrs: { xml: source('Ship'), blockId: BLOCK_ID } },
    ]);
    await fx.page.waitForSelector(`${EDITOR} .editor-bpmn__preview svg`, { timeout: 30_000 });
    const block = await fx.page.locator(`${EDITOR} .editor-bpmn`).first().boundingBox();
    if (block === null) {
      throw new Error('no bpmn bounding box');
    }
    await fx.page.mouse.move(block.x + 0.5 * block.width, block.y + 8); // hover the block
    await expect
      .poll(() => fx.page.locator('.block-handle.is-visible').count(), { timeout: 5_000 })
      .toBe(1);
    const grip = await fx.page.locator('.block-handle').first().boundingBox();
    if (grip === null) {
      throw new Error('no grip bounding box');
    }
    await fx.page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await fx.page.mouse.down(); // the grip lifts the tile at once
    await expect.poll(() => fx.page.locator('.tile-source').count(), { timeout: 5_000 }).toBe(1);
    const paraBox = await fx.page.locator(`${EDITOR} > p`).first().boundingBox();
    if (paraBox === null) {
      throw new Error('no paragraph bounding box');
    }
    await fx.page.mouse.move(paraBox.x + 0.5 * paraBox.width, paraBox.y - 6, { steps: 10 });
    await fx.page.waitForTimeout(120);
    await expect
      .poll(() => fx.page.locator('.tile-slot--active').count(), { timeout: 5_000 })
      .toBe(1);
    await fx.page.mouse.up();
    // Order flipped: diagram block first, then the paragraph.
    const texts = await fx.page.evaluate(() =>
      Array.from(document.querySelectorAll('.page-editor .tiptap > *')).map(
        (el) => el.textContent ?? '',
      ),
    );
    const nonEmpty = texts.filter((text) => text.trim() !== ''); // y-prosemirror spare paragraph
    expect(nonEmpty.length).toBe(2);
    expect(nonEmpty[0]).toContain('Ship');
    expect(nonEmpty[1]).toContain('Lead text');
    // Persisted in the collab room as well: diagram block before the text.
    // (y-prosemirror may append a spare empty paragraph at the tail.)
    await expect
      .poll(async () => (await storedTypes(fx, dragPageId)).slice(0, 2).join(','), {
        timeout: 30_000,
        interval: 1_000,
      })
      .toBe('bpmn,paragraph');
    expect(fx.consoleErrors).toEqual([]);
  }, 300_000);
});
