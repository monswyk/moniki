/**
 * Real-browser checks for card B2 (docs/spec/10 §8). Same stack as the tree
 * e2e suite (isolated dev schema per rule u, real app, built SPA bundle):
 * the settings-header wordmark leaves /settings/* for the tenant home, and
 * at a 1600 px viewport the page content (in-place editor incl. title) and
 * the book overview fill the content column instead of a reading measure.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Browser } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite loads Playwright browsers from the profile cache. Set before
// playwright is imported (its registry reads the variable on import).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

import {
  buildWebBundle,
  expectRow,
  login,
  openE2eEnvironment,
  type E2eEnvironment,
} from './harness.js';

/** A fresh 1600 px-wide browser page inside its own context. */
async function openPage(): Promise<{
  close: () => Promise<void>;
  page: import('playwright').Page;
}> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await context.newPage();
  return { page, close: () => context.close() };
}

interface ColumnWidths {
  columnInner: number;
  content: number;
  contentMaxWidth: string;
}

/** Inner width of the center column vs. the rendered .app-content box. */
const measureColumn = async (page: import('playwright').Page): Promise<ColumnWidths> => {
  return page.evaluate<ColumnWidths>(() => {
    const required = (selector: string): HTMLElement => {
      const element = document.querySelector<HTMLElement>(selector);
      if (element === null) {
        throw new Error(`missing ${selector}`);
      }
      return element;
    };
    const main = required('.app-main');
    const mainStyle = getComputedStyle(main);
    const content = required('.app-content');
    return {
      columnInner:
        main.clientWidth - parseFloat(mainStyle.paddingLeft) - parseFloat(mainStyle.paddingRight),
      content: content.getBoundingClientRect().width,
      contentMaxWidth: getComputedStyle(content).maxWidth,
    };
  });
};

let webDist = '';
let browser: Browser;
let env: E2eEnvironment;
let origin = '';

beforeAll(async () => {
  // Own output directory: parallel e2e files must not rebuild over each other.
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-b2');
  await buildWebBundle(webDist);
  browser = await chromium.launch();
  env = await openE2eEnvironment();
  origin = await env.serve(webDist);
}, 420_000);

afterAll(async () => {
  await env?.shutdown().catch(() => undefined);
  await browser?.close().catch(() => undefined);
}, 120_000);

describe('card B2: way out of the settings, full-width content', () => {
  test('the settings wordmark navigates to the tenant home', async () => {
    const { page, close } = await openPage();
    try {
      await login(page, origin, env.world.adminEmail);
      await page.goto(`${origin}/settings/appearance`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.settings-header__home .wordmark');
      await page.click('.settings-header__home');
      await page.waitForURL(`${origin}/t/${env.world.tenantKey}`, { timeout: 15_000 });
      // The home page is really there: the tree rooted at the tenant renders
      // its first organization.
      await expectRow(page, env.world.org1);
    } finally {
      await close();
    }
  }, 120_000);

  test('the page editor and the book overview fill the content column at 1600 px', async () => {
    const { page, close } = await openPage();
    try {
      await login(page, origin, env.world.adminEmail);

      // In-place editing (spec 10 §4): admin lands in the editor. Title and
      // editor surface live inside .app-content; none may stop at a measure.
      await page.goto(`${origin}/t/${env.world.tenantKey}/page/${env.world.p1}`, {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForSelector('.page-title-input', { timeout: 30_000 });
      await page.waitForSelector('.page-content.page-editor', { timeout: 30_000 });
      const editing = await measureColumn(page);
      expect(editing.contentMaxWidth).toBe('none');
      expect(Math.abs(editing.content - editing.columnInner)).toBeLessThanOrEqual(1);
      const inner = await page.evaluate<{ editor: number; title: number; surface: number }>(() => {
        const width = (selector: string): number => {
          const element = document.querySelector<HTMLElement>(selector);
          if (element === null) {
            throw new Error(`missing ${selector}`);
          }
          const s = getComputedStyle(element);
          const pad =
            selector === '.page-surface'
              ? parseFloat(s.paddingLeft) + parseFloat(s.paddingRight) + 2
              : 0;
          return element.getBoundingClientRect().width - pad;
        };
        return {
          editor: width('.page-content.page-editor'),
          title: width('.page-title-input'),
          // F3: the editor fills the ROUNDED SURFACE (card F3 overrides the
          // old bare-column layout); inside = border box minus 2x64 padding.
          surface: width('.page-surface'),
        };
      });
      expect(Math.abs(inner.editor - inner.surface)).toBeLessThanOrEqual(1);
      expect(Math.abs(inner.title - inner.surface)).toBeLessThanOrEqual(1);
      // Wider than any plausible reading measure (~72ch is far below 900 px
      // at these font sizes) — the constraint is really gone.
      expect(inner.surface).toBeGreaterThan(900);

      // Book overview content in the same column (spec 10 §8).
      await page.goto(`${origin}/t/${env.world.tenantKey}/b/${env.world.bk1}`, {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForSelector('.app-content', { timeout: 30_000 });
      const overview = await measureColumn(page);
      expect(overview.contentMaxWidth).toBe('none');
      expect(Math.abs(overview.content - overview.columnInner)).toBeLessThanOrEqual(1);
      expect(overview.content).toBeGreaterThan(900);
    } finally {
      await close();
    }
  }, 180_000);
});
