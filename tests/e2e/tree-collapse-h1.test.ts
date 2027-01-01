/**
 * Real-browser checks for card H1 (docs/spec 10 §11). Same stack as the
 * other shell e2e suites (isolated dev schema per rule u, real app, built
 * SPA bundle): the header no longer carries a navigation toggle and its
 * wordmark starts at the left edge; the tree collapses via the icon in the
 * tree header row, expands again via the 24 px rail at the left edge, the
 * collapsed state survives a reload, and at a 390 px viewport the rail
 * opens the drawer and the tree icon closes it again. Screenshots of the
 * header plus tree (expanded and collapsed) and of the small-screen drawer
 * land in SHOTS.
 */
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Browser, Page } from 'playwright';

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

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/h1-shots';

let webDist = '';
let browser: Browser;
let env: E2eEnvironment;
let origin = '';

/** Shell class list of the live app (proves collapse/expand reached React). */
async function shellClasses(page: Page): Promise<string[]> {
  return page.evaluate(() => Array.from(document.querySelector('.app-shell')?.classList ?? []));
}

/** Width and left edge of the content column, for the freed-width checks. */
async function mainBox(page: Page): Promise<{ width: number; x: number }> {
  const box = await page.locator('.app-main').boundingBox();
  if (box === null) {
    throw new Error('missing .app-main');
  }
  return { width: box.width, x: box.x };
}

beforeAll(async () => {
  await mkdir(SHOTS, { recursive: true });
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-h1');
  await buildWebBundle(webDist);
  browser = await chromium.launch();
  env = await openE2eEnvironment();
  origin = await env.serve(webDist);
}, 420_000);

afterAll(async () => {
  await env?.shutdown().catch(() => undefined);
  await browser?.close().catch(() => undefined);
}, 120_000);

describe('card H1: tree collapse toggle at the tree edge', () => {
  test('header is toggle-free; collapse via tree icon; rail expands; state survives reload', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await login(page, origin, env.world.adminEmail);
      await page.goto(`${origin}/t/${env.world.tenantKey}`, { waitUntil: 'domcontentloaded' });
      await expectRow(page, env.world.org1);

      // DONE CHECK in the browser: no header control toggles the navigation
      // any more, and the wordmark link is the header's first element.
      const headerProbe = await page.evaluate(() => {
        const topbar = document.querySelector<HTMLElement>('.app-topbar');
        if (topbar === null) {
          throw new Error('missing .app-topbar');
        }
        const toggles = Array.from(topbar.querySelectorAll('button')).filter((button) =>
          /navigation/i.test(button.getAttribute('aria-label') ?? ''),
        );
        return {
          firstIsHome: topbar.firstElementChild?.classList.contains('app-topbar__home') ?? false,
          toggleCount: toggles.length,
        };
      });
      expect(headerProbe.toggleCount).toBe(0);
      expect(headerProbe.firstIsHome).toBe(true);

      // Expanded tree: collapse icon in the tree header row, no rail.
      expect(await page.locator('.tree-header .tree-collapse').count()).toBe(1);
      expect(await page.locator('.app-left-rail').count()).toBe(0);
      const expanded = await mainBox(page);
      await page.screenshot({ path: join(SHOTS, 'h1-tree-expanded.png') });

      // Collapse via the tree icon: panel gone, 24 px rail in its place,
      // content takes the freed width.
      await page.locator('.tree-header .tree-collapse').click();
      await page.waitForSelector('.app-left-rail');
      expect(await shellClasses(page)).toContain('is-left-collapsed');
      const railBox = await page.locator('.app-left-rail').boundingBox();
      expect(railBox?.width).toBe(24);
      const collapsed = await mainBox(page);
      expect(collapsed.width - expanded.width).toBeGreaterThanOrEqual(200);
      expect(collapsed.x).toBeCloseTo(24, 0);
      await page.screenshot({ path: join(SHOTS, 'h1-tree-collapsed.png') });

      // Reload keeps the collapsed state (localStorage-backed).
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.app-left-rail');
      expect(await shellClasses(page)).toContain('is-left-collapsed');

      // Clicking the rail (icon included) expands the tree again.
      await page.getByRole('button', { name: 'Expand tree' }).click();
      await page.waitForSelector('.tree-header .tree-collapse');
      expect(await shellClasses(page)).not.toContain('is-left-collapsed');
      expect(await page.locator('.app-left-rail').count()).toBe(0);
      const reexpanded = await mainBox(page);
      expect(Math.abs(reexpanded.width - expanded.width)).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  }, 180_000);

  test('390 px viewport: rail opens the drawer, the tree icon closes it', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    try {
      await login(page, origin, env.world.adminEmail);
      await page.goto(`${origin}/t/${env.world.tenantKey}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.app-shell.is-narrow');

      // Rail stands in for the removed header button.
      await page.getByRole('button', { name: 'Expand tree' }).click();
      await page.waitForSelector('.app-sidebar.is-drawer.is-open');
      await page.screenshot({ path: join(SHOTS, 'h1-small-drawer.png') });

      // The tree's own collapse icon closes the drawer; the rail returns.
      await page.locator('.tree-header .tree-collapse').click();
      await page.waitForFunction(
        () => !document.querySelector('.app-sidebar')?.classList.contains('is-open'),
        undefined,
        { timeout: 10_000 },
      );
      expect(await page.locator('.app-left-rail').count()).toBe(1);
    } finally {
      await context.close();
    }
  }, 120_000);
});
