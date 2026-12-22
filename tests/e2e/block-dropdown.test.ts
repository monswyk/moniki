/**
 * Block-type dropdown in the page format toolbar (card B5). The bug (Torsten,
 * deployed instance): clicking the "Paragraph" dropdown and choosing an entry
 * never changed the block at the cursor. Every interaction here is a REAL
 * mouse action — page.mouse.click at element coordinates for the trigger and
 * for each option row; no handler is ever invoked directly.
 *
 * On v0.1.76 this suite is RED by construction: the toolbar rendered the
 * dropdown as a native <select> whose mousedown default was preventDefault'ed
 * (copied from the icon buttons), so a real mouse click neither opens the
 * picker nor focuses the control in shipped Chromium — no list of entries
 * ever appears in the page and the value can never change.
 *
 * Covered per card: mouse-choose Heading 1 (immediate + after reload), back
 * to Paragraph, Heading 2–4, a selection spanning two blocks (real mouse
 * drag), one undo step reverting, sync to a second connected editor, and the
 * trigger always displaying the block type at the cursor (after mouse clicks
 * and after keyboard cursor moves).
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite loads Playwright browsers from the profile cache. Set before
// playwright is imported (its registry reads the variable on import).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';

// --- fixture ----------------------------------------------------------------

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
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    watch(page, consoleErrors);
    await login(page, origin, env.world.adminEmail);
    const tenant = await env.db
      .selectFrom('tenants')
      .select('id')
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    // Login-phase noise (anonymous /api/auth/me probe on the login page) is
    // not app state — same convention as tile-drag.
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
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-b5');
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

// --- page helpers ------------------------------------------------------------

const EDITOR = '.page-editor .tiptap';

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
const heading = (text: string, level: number): Node => ({
  type: 'heading',
  attrs: { level },
  content: [{ type: 'text', text }],
});
const bullet = (...items: string[]): Node => ({
  type: 'bulletList',
  content: items.map((item) => ({ type: 'listItem', content: [para(item)] })),
});

let pageCounter = 0;

/** Insert a page with the given blocks straight into the database and open
 * it in the editor. One page per scenario keeps the scenarios isolated. */
async function openBlockPage(fx: Fixture, nodes: Node[]): Promise<string> {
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
      title: `Block dropdown ${String(pageCounter)}`,
      slug: 'block-dropdown',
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

/** Tag name of the top-level editor block that contains this exact text.
 * Caret/presence widgets can split text nodes (B4) — the walker rejects
 * everything inside a .collab-caret so the needle stays contiguous. */
function blockTag(page: Page, text: string): Promise<string> {
  return page.evaluate((needle) => {
    const root = document.querySelector('.page-editor .tiptap');
    if (root === null) return 'NO-EDITOR';
    const blockText = (elm: Element): string => {
      let out = '';
      const walker = document.createTreeWalker(elm, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) =>
          node.parentElement?.closest('.collab-caret') !== null
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT,
      });
      for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        out += n.textContent ?? '';
      }
      return out;
    };
    for (const block of Array.from(root.children)) {
      if (blockText(block).includes(needle)) {
        return block.tagName;
      }
    }
    return 'TEXT-MISSING';
  }, text);
}

/** Real mouse click into the text of a block: caret lands there. Non-exact
 * match on purpose — a peer's caret widget can prepend its label text. */
async function clickIntoText(page: Page, text: string): Promise<void> {
  const box = await page.locator(EDITOR).getByText(text).first().boundingBox();
  if (box === null) throw new Error(`text ${text} is not visible`);
  await page.mouse.click(box.x + 8, box.y + box.height / 2);
}

/** The dropdown trigger (native <select> before the fix, role=combobox
 * button after). */
function trigger(page: Page): Locator {
  return page.getByRole('combobox', { name: 'Block type' });
}

/** The label the trigger currently shows (visible value for the user). */
async function triggerLabel(page: Page): Promise<string> {
  const handle = await trigger(page).elementHandle();
  if (handle === null) throw new Error('block-type trigger is not rendered');
  const label = await handle.evaluate((elm) => {
    if (elm instanceof HTMLSelectElement) {
      return elm.options[elm.selectedIndex]?.textContent ?? '';
    }
    return elm.textContent ?? '';
  });
  return label.trim();
}

/** Real mouse click on the trigger; returns once the option list is up.
 * RED on v0.1.76 at the waitFor: the preventDefault'ed mousedown keeps the
 * native <select> from ever offering a selectable list in a real browser. */
async function openDropdown(page: Page): Promise<void> {
  const box = await trigger(page).boundingBox();
  if (box === null) throw new Error('block-type trigger is not visible');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page
    .getByRole('listbox', { name: 'Block type' })
    .first()
    .waitFor({ state: 'visible', timeout: 3_000 });
}

/** Real mouse click on an option row of the open list. */
async function pickEntry(page: Page, label: string): Promise<void> {
  const option = page
    .getByRole('listbox', { name: 'Block type' })
    .getByRole('option', { name: label });
  const box = await option.boundingBox();
  if (box === null) throw new Error(`option ${label} is not visible`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

/** Is DOM focus inside the editor (caret kept where it was)? */
function editorHasFocus(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const elm = document.activeElement;
    return elm instanceof Element && elm.closest('.tiptap') !== null;
  });
}

// --- scenarios -----------------------------------------------------------------

const fx = () => {
  if (fixture === null) throw new Error('fixture not built');
  return fixture;
};

describe('block-type dropdown applies to the cursor block (card B5)', () => {
  test('mouse: Heading 1 applies at once, survives reload, back to Paragraph survives too', async () => {
    const f = fx();
    f.consoleErrors.length = 0;
    await openBlockPage(f, [para('DROP ALPHA'), para('DROP BETA')]);

    await clickIntoText(f.page, 'DROP ALPHA');
    expect(await editorHasFocus(f.page)).toBe(true);

    // Mouse-click the trigger: the entries must become selectable (red on
    // v0.1.76: the preventDefault'ed mousedown never lets the control open).
    await openDropdown(f.page);
    const menu = f.page.getByRole('listbox', { name: 'Block type' });
    expect(await menu.getByRole('option').count()).toBe(5);
    expect(
      await menu.getByRole('option', { name: 'Paragraph' }).getAttribute('aria-selected'),
    ).toBe('true');

    // Mouse-click the "Heading 1" row.
    await pickEntry(f.page, 'Heading 1');
    await expect.poll(() => blockTag(f.page, 'DROP ALPHA')).toBe('H1');
    expect(await editorHasFocus(f.page)).toBe(true);
    await expect.poll(() => f.page.getByRole('listbox', { name: 'Block type' }).count()).toBe(0);
    expect(await triggerLabel(f.page)).toBe('Heading 1');

    // Survives a real reload.
    await f.page.reload({ waitUntil: 'domcontentloaded' });
    await f.page.waitForSelector(EDITOR);
    expect(await blockTag(f.page, 'DROP ALPHA')).toBe('H1');

    // And back to Paragraph by mouse, again across a reload.
    await clickIntoText(f.page, 'DROP ALPHA');
    await openDropdown(f.page);
    await pickEntry(f.page, 'Paragraph');
    await expect.poll(() => blockTag(f.page, 'DROP ALPHA')).toBe('P');
    expect(await triggerLabel(f.page)).toBe('Paragraph');
    await f.page.reload({ waitUntil: 'domcontentloaded' });
    await f.page.waitForSelector(EDITOR);
    expect(await blockTag(f.page, 'DROP ALPHA')).toBe('P');

    expect(f.consoleErrors).toEqual([]);
  }, 180_000);

  test('mouse: Heading 2, 3 and 4 apply in sequence', async () => {
    const f = fx();
    f.consoleErrors.length = 0;
    await openBlockPage(f, [para('DROP GAMMA')]);
    for (const level of [2, 3, 4] as const) {
      await clickIntoText(f.page, 'DROP GAMMA');
      await openDropdown(f.page);
      await pickEntry(f.page, `Heading ${String(level)}`);
      await expect.poll(() => blockTag(f.page, 'DROP GAMMA')).toBe(`H${String(level)}`);
      expect(await triggerLabel(f.page)).toBe(`Heading ${String(level)}`);
    }
    expect(f.consoleErrors).toEqual([]);
  }, 180_000);

  test('real drag selection across two blocks: both become Heading 2, one Ctrl+Z reverts both', async () => {
    const f = fx();
    f.consoleErrors.length = 0;
    await openBlockPage(f, [para('DELTA ONE'), para('DELTA TWO')]);

    // Real mouse drag from the first block into the second.
    const first = await f.page
      .locator(EDITOR)
      .getByText('DELTA ONE', { exact: true })
      .boundingBox();
    const second = await f.page
      .locator(EDITOR)
      .getByText('DELTA TWO', { exact: true })
      .boundingBox();
    if (first === null || second === null) throw new Error('seeded paragraphs are not visible');
    await f.page.mouse.move(first.x + first.width * 0.7, first.y + first.height / 2);
    await f.page.mouse.down();
    await f.page.mouse.move(second.x + second.width * 0.5, second.y + second.height / 2, {
      steps: 10,
    });
    await f.page.mouse.up();
    const sel = await f.page.evaluate(() => {
      const s = window.getSelection();
      return { ranges: s?.rangeCount ?? 0, collapsed: s?.isCollapsed ?? true };
    });
    expect(sel).toEqual({ ranges: 1, collapsed: false });

    await openDropdown(f.page);
    await pickEntry(f.page, 'Heading 2');
    await expect.poll(() => blockTag(f.page, 'DELTA ONE')).toBe('H2');
    await expect.poll(() => blockTag(f.page, 'DELTA TWO')).toBe('H2');
    expect(await editorHasFocus(f.page)).toBe(true);

    // One undo step reverts the whole change.
    await f.page.keyboard.press('Control+z');
    await expect.poll(() => blockTag(f.page, 'DELTA ONE')).toBe('P');
    await expect.poll(() => blockTag(f.page, 'DELTA TWO')).toBe('P');
    expect(await triggerLabel(f.page)).toBe('Paragraph');
    expect(f.consoleErrors).toEqual([]);
  }, 180_000);

  test('the trigger shows the block type at the cursor after mouse clicks and key moves', async () => {
    const f = fx();
    f.consoleErrors.length = 0;
    await openBlockPage(f, [heading('DROP HEAD2', 2), para('DROP PLAIN'), bullet('DROP LISTROW')]);

    await clickIntoText(f.page, 'DROP HEAD2');
    expect(await triggerLabel(f.page)).toBe('Heading 2');

    await clickIntoText(f.page, 'DROP PLAIN');
    expect(await triggerLabel(f.page)).toBe('Paragraph');

    // Keyboard cursor move: Down from the paragraph lands in the list item —
    // a type the list does not carry; Paragraph is displayed as fallback.
    await f.page.keyboard.press('ArrowDown');
    expect(await triggerLabel(f.page)).toBe('Paragraph');

    await clickIntoText(f.page, 'DROP LISTROW');
    expect(await triggerLabel(f.page)).toBe('Paragraph');
    expect(f.consoleErrors).toEqual([]);
  }, 180_000);

  test('a second connected editor sees the mouse-applied heading without reload', async () => {
    const f = fx();
    f.consoleErrors.length = 0;
    const pageId = await openBlockPage(f, [para('ECHO BLOCK')]);
    // Let the first editor finish loading the shared document before the
    // second browser joins the same room (a real user opens the second tab
    // after the page has loaded).
    await f.page.getByText('ECHO BLOCK', { exact: true }).first().waitFor({ timeout: 10_000 });
    const second = await f.context.newPage();
    watch(second, f.consoleErrors);
    try {
      await second.goto(`${f.origin}/t/${f.env.world.tenantKey}/page/${pageId}`, {
        waitUntil: 'domcontentloaded',
      });
      await second.waitForSelector(EDITOR);

      await clickIntoText(f.page, 'ECHO BLOCK');
      await openDropdown(f.page);
      await pickEntry(f.page, 'Heading 1');
      await expect.poll(() => blockTag(f.page, 'ECHO BLOCK')).toBe('H1');

      // The other browser shows the same h1 — no reload on that side.
      await expect.poll(() => blockTag(second, 'ECHO BLOCK'), { timeout: 15_000 }).toBe('H1');
      expect(f.consoleErrors).toEqual([]);
    } finally {
      await second.close().catch(() => undefined);
    }
  }, 180_000);
});
