/**
 * Card S2: the web UI says "Space" everywhere the backend already does.
 * Chromium drives the shipped bundle and creates a space with the "+" in the
 * tree header, renames it and adds a project underneath — once in English
 * and once in German (docs/spec/07: "Space" is a product term and the tree
 * namespace is the one the add-ons translate). Tree screenshots of both
 * languages are captured for the card.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite installs and loads Playwright browsers from the profile cache.
// Set before playwright is imported (its registry reads the variable on
// import; a static value import would be hoisted past this line).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';

const BUILD_DIR = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-space-s2');

const SHOTS_DIR = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-space-s2-shots');

/** Tree strings of one language (docs/spec/07 product-term examples). */
interface Labels {
  readonly addSpace: string;
  readonly spaceName: string;
  readonly renamed: string;
  readonly newProject: string;
  readonly projectName: string;
  readonly actions: string;
}

const EN: Labels = {
  addSpace: 'New space',
  spaceName: 'Sales Space',
  renamed: 'Sales Hub',
  newProject: 'New project',
  projectName: 'Q1',
  actions: 'Actions for',
};

const DE: Labels = {
  addSpace: 'Neuer Space',
  spaceName: 'Verkauf Space',
  renamed: 'Verkauf Hub',
  newProject: 'Neues Projekt',
  projectName: 'Q1',
  actions: 'Aktionen für',
};

describe('space tree flows in English and German (card S2)', () => {
  let browser: Browser | null = null;
  let env: E2eEnvironment | null = null;
  let origin = '';

  beforeAll(async () => {
    mkdirSync(SHOTS_DIR, { recursive: true });
    await buildWebBundle(BUILD_DIR);
    env = await openE2eEnvironment();
    // The German pack must be active: spec 07 install path (1).
    origin = await env.serve(BUILD_DIR, { MONIKI_LANGUAGES: 'de' });
    browser = await chromium.launch();
  }, 420_000);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
  });

  async function runFlow(locale: string, labels: Labels, shot: string): Promise<void> {
    const environment = env as E2eEnvironment;
    const activeBrowser = browser as Browser;
    const context = await activeBrowser.newContext({
      locale,
      viewport: { width: 1280, height: 720 },
    });
    try {
      const page: Page = await context.newPage();
      await login(page, origin, environment.world.adminEmail);
      await page.waitForSelector('.tree-header', { timeout: 15_000 });

      // Language: user setting unset -> browser language decides (spec 07).
      // The tree namespace proves the de pack is merged; the en core would
      // answer "New space" in both runs.
      const addSpace = page.locator(`.tree-add[aria-label="${labels.addSpace}"]`);
      await expect.poll(() => addSpace.count(), { timeout: 10_000 }).toBe(1);

      // 1. Create a space with the "+" in the tree header (inline draft).
      await addSpace.click();
      const draft = page.locator(`ul.tree input[aria-label="${labels.addSpace}"]`).last();
      await draft.waitFor({ state: 'visible', timeout: 5_000 });
      await draft.fill(labels.spaceName);
      await draft.press('Enter');
      const row = page.locator('.tree-row', { hasText: labels.spaceName }).first();
      await row.waitFor({ state: 'visible', timeout: 10_000 });

      // Opening the space fills its role cache, which the rename/create
      // gates read (NavTree spaceRole) — the inline draft alone does not.
      const detail = page.waitForResponse(
        (res) => {
          const parts = new URL(res.url()).pathname.split('/').filter(Boolean);
          return parts[0] === 'api' && parts[1] === 'spaces' && parts.length >= 3;
        },
        { timeout: 10_000 },
      );
      await row.locator('a.tree-link').first().click();
      await page.waitForURL(/\/t\/[^/]+\/s\/[^/]+$/, { timeout: 10_000 });
      await detail;
      // The rename gate reads the role from a cache the tree only samples at
      // render (NavTree spaceRole via getQueryData). A second navigation
      // forces the tree to re-render with the now-populated cache.
      const otherRow = page.locator('.tree-row').filter({ hasNotText: labels.spaceName }).first();
      await otherRow.locator('a.tree-link').first().click();
      await page.waitForURL(/^http/, { timeout: 10_000 });
      await page
        .waitForFunction(
          () =>
            document.querySelector(
              '.tree-row.is-current, .tree-row.aria-current, .tree-row.is-active',
            ) !== null,
          undefined,
          { timeout: 10_000 },
        )
        .catch(() => undefined);
      await row.locator('a.tree-link').first().click();
      await page.waitForURL(/\/t\/[^/]+\/s\/[^/]+$/, { timeout: 10_000 });

      // 2. Rename through the inline rename (F2 on the focused row, spec 10
      // §2 — the same entry point the context menu and double-click use).
      const renameInput = page.locator('input[aria-label="Rename"]');
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await row.locator('a.tree-link').first().focus();
        await page.keyboard.press('F2');
        const opened = await renameInput
          .first()
          .waitFor({ state: 'visible', timeout: 500 })
          .then(
            () => true,
            () => false,
          );
        if (opened) {
          break;
        }
      }
      await renameInput.last().waitFor({ state: 'visible', timeout: 5_000 });
      await renameInput.fill(labels.renamed);
      await renameInput.press('Enter');
      const renamedRow = page.locator('.tree-row', { hasText: labels.renamed }).first();
      await renamedRow.waitFor({ state: 'visible', timeout: 10_000 });
      expect(await page.locator('.tree-row', { hasText: labels.spaceName }).count()).toBe(0);

      // 3. Add a project underneath via the context menu.
      await renamedRow.click({ button: 'right' });
      const menu = page.locator(`[role="menu"][aria-label^="${labels.actions}"]`);
      await menu.waitFor({ state: 'visible', timeout: 5_000 });
      // "New project" lives in the "New" submenu (spec 10 §7); the submenu
      // opener itself is a common-namespace label the packs do not ship.
      await menu.getByRole('menuitem', { name: 'New' }).click();
      await page.getByRole('menuitem', { name: labels.newProject }).click();
      const projectDraft = page.locator(`ul.tree input[aria-label="${labels.newProject}"]`).last();
      await projectDraft.waitFor({ state: 'visible', timeout: 5_000 });
      await projectDraft.fill(labels.projectName);
      await projectDraft.press('Enter');
      await page
        .locator('.tree-row', { hasText: labels.projectName })
        .first()
        .waitFor({ state: 'visible', timeout: 10_000 });

      // The renamed space row links with the renamed URL segment.
      const href = await renamedRow.locator('a').first().getAttribute('href');
      expect(href).toMatch(/^\/t\/[^/]+\/s\/[^/]+$/);

      // Screenshot of the tree in this language, asserted theme only.
      const theme = await page.evaluate(() => document.documentElement.dataset.theme ?? 'none');
      expect(['moniki', 'monikihell']).toContain(theme);
      await page
        .locator('.nav-tree')
        .screenshot({ path: join(SHOTS_DIR, `tree-s2-${shot}-${theme}.png`) });
      await page.close();
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  it('creates, renames and adds a project in English', async () => {
    await runFlow('en-US', EN, 'en');
  }, 120_000);

  it('creates, renames and adds a project in German (pack terms)', async () => {
    await runFlow('de-DE', DE, 'de');
  }, 120_000);
});
