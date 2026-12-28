import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';
import type { Browser, BrowserContext, Page } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite installs and loads Playwright browsers from the profile cache.
// Set before playwright is imported (its registry reads the variable on
// import; a static value import would be hoisted past this line).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

declare global {
  interface Window {
    /** Filled by the init script below: every clipboard.writeText call. */
    __copiedTexts?: string[];
  }
}

/**
 * Card F6 FINAL PROOF: Settings > About runs in Chromium as an instance
 * admin against the built bundle. The page shows the real version and the
 * real stack manifest (the numbers in the design screens are examples), the
 * admin tiles carry real instance facts, "Manage access" points at
 * /settings/mcp (the page card F7 renamed), and "Copy details" puts identity, stack
 * and instance values on the clipboard. Four screenshots (1440x1080 and
 * 375x800, each dark and light) land in SHOTS with their sha256 printed for
 * the audit; the narrow runs additionally assert the page never overflows
 * horizontally. Theme switches go through the appearance tiles only — never
 * through storage.
 */

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/f6';

type LightOrDark = 'moniki' | 'monikihell';

interface Capture {
  name: string;
  theme: string;
  background: string;
  sha256: string;
}

describe('About page in Chromium (card F6)', () => {
  let env: E2eEnvironment;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let origin: string;
  const shots: Capture[] = [];

  const isPrefPut = (response: { url(): string; request(): { method(): string } }): boolean =>
    response.request().method() === 'PUT' && response.url().endsWith('/api/me/preferences');

  /** Picks a theme through the real UI exactly like settings-e1 (card BR2
   * rule): the follow-system checkbox off, then the first tile of the
   * dark/light group, verified through `<html data-theme>`, the tile's
   * aria-pressed and the persisted PUT answer before any navigation. */
  async function pickTheme(expected: LightOrDark): Promise<void> {
    await page.goto(`${origin}/settings/appearance`, { waitUntil: 'domcontentloaded' });
    const follow = page.locator('.follow-card input[type="checkbox"]');
    await follow.waitFor();
    if (await follow.isChecked()) {
      await Promise.all([page.waitForResponse(isPrefPut), follow.click()]);
    }
    const tile = page
      .locator('.theme-group')
      .filter({
        has: page.getByRole('heading', {
          level: 2,
          name: expected === 'moniki' ? 'Dark' : 'Light',
          exact: true,
        }),
      })
      .locator('.theme-tile')
      .first();
    await Promise.all([page.waitForResponse(isPrefPut), tile.click()]);
    await page.waitForFunction((id) => document.documentElement.dataset.theme === id, expected, {
      timeout: 10_000,
    });
    expect(await tile.getAttribute('aria-pressed')).toBe('true');
  }

  /** Viewport screenshot with the theme and body background recorded. */
  async function capture(name: string, expected: LightOrDark): Promise<void> {
    await page.waitForFunction((id) => document.documentElement.dataset.theme === id, expected);
    const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const path = join(SHOTS, `${name}.png`);
    await page.screenshot({ path, fullPage: false });
    const sha256 = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
    console.log(`SHOT ${name}: theme=${expected} body-background=${background} sha256=${sha256}`);
    shots.push({ name, theme: expected, background, sha256 });
  }

  async function gotoAbout(): Promise<void> {
    await page.goto(`${origin}/settings/about`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.about-hero__text h1');
    // The admin tiles prove the instance request answered.
    await page.waitForSelector('.about-tile');
  }

  beforeAll(async () => {
    await mkdir(SHOTS, { recursive: true });
    env = await openE2eEnvironment();
    // This proof runs as an instance admin: promote the seeded tenant admin
    // (the settings-e1 precedent mutates env.db directly for role fixtures).
    await env.db
      .updateTable('users')
      .set({ is_instance_admin: true })
      .where('email', '=', env.world.adminEmail)
      .execute();
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-f6');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 1080 } });
    // Deterministic clipboard capture: record writeText calls instead of
    // depending on the OS clipboard in headless mode.
    await context.addInitScript(() => {
      const original = navigator.clipboard?.writeText?.bind(navigator.clipboard);
      Object.defineProperty(window, '__copiedTexts', { value: [], configurable: true });
      if (navigator.clipboard !== undefined) {
        navigator.clipboard.writeText = async (text: string) => {
          (window.__copiedTexts as string[]).push(text);
          await original?.(text);
        };
      }
    });
    page = await context.newPage();
  }, 420_000); // cold start (bundle build + chromium) must survive a loaded gate runner

  afterAll(async () => {
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
  });

  it('instance admin sees real version, stack and tiles in the dark theme', async () => {
    await login(page, origin, env.world.adminEmail);
    await pickTheme('moniki');
    await gotoAbout();

    // Real values, not the screens' examples (card: numbers are examples).
    const title = await page.locator('.about-hero__text h1').innerText();
    expect(/^Moniki \d+\.\d+\.\d+$/.test(title)).toBe(true);
    expect(await page.locator('.about-hero__meta').innerText()).toContain('AGPL-3.0-only');
    const source = page.getByRole('link', { name: 'Source on GitHub' });
    expect(await source.getAttribute('href')).toContain('github.com');
    expect(await source.getAttribute('target')).toBe('_blank');
    expect(await source.getAttribute('rel')).toBe('noopener');

    // The four screen sections are semantic tables with real rows.
    for (const name of ['Server', 'Web interface', 'Editor and diagrams', 'Build']) {
      expect(await page.getByRole('heading', { level: 2, name }).count()).toBe(1);
    }
    expect(await page.locator('.about-table').count()).toBe(4);
    const serverTable = page.locator('.about-section').filter({ hasText: 'Server' }).first();
    expect(await serverTable.innerText()).toContain('Fastify');
    // The monospace version cell carries a real version string.
    const firstVersion = await page.locator('.about-table__version').first().innerText();
    expect(/^\d+\.\d+/.test(firstVersion)).toBe(true);

    // Admin tiles with live instance facts.
    const tiles = page.locator('.about-tile');
    expect(await tiles.count()).toBe(5);
    const tileText = await tiles.allInnerTexts();
    expect(tileText[0]).toMatch(/Node\.js\nv\d+/); // real Node version
    expect(tileText[1]).toMatch(/PostgreSQL/); // the harness runs on postgres
    expect(tileText[2]).toMatch(/\d+ MB/);
    expect(tileText[3]).toMatch(/\d+ (d|h|min|s)/);
    expect(tileText[4]).toMatch(/Enabled|Disabled/);
    expect(await page.getByRole('link', { name: 'Manage access' }).getAttribute('href')).toBe(
      '/settings/mcp',
    );

    // "Copy details" writes the whole block and confirms with "Copied".
    await page.getByRole('button', { name: 'Copy details' }).click();
    await page.getByRole('button', { name: 'Copied' }).waitFor();
    const copied = await page.evaluate(() => (window.__copiedTexts ?? []).join('\n'));
    expect(copied).toContain(title);
    expect(copied).toContain('Fastify');
    expect(copied).toContain('This instance');
    expect(copied).toMatch(/Node\.js: v\d+/);

    await capture('about-dark', 'moniki');
  }, 180_000);

  it('same page in the light theme', async () => {
    await pickTheme('monikihell');
    await gotoAbout();
    expect(await page.locator('.about-tile').count()).toBe(5);
    await capture('about-light', 'monikihell');
  }, 180_000);

  it('375x800 stays free of horizontal overflow in both themes', async () => {
    await page.setViewportSize({ width: 375, height: 800 });
    // The theme is still light from the previous proof — capture it narrow
    // first, then switch to dark through the tiles.
    await gotoAbout();
    const overflow = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
      inner: window.innerWidth,
    }));
    expect(overflow.document).toBeLessThanOrEqual(overflow.inner);
    expect(overflow.body).toBeLessThanOrEqual(overflow.inner);
    await capture('about-narrow-light', 'monikihell');
    await pickTheme('moniki');
    await gotoAbout();
    await capture('about-narrow-dark', 'moniki');
  }, 180_000);

  it('prints the screenshot audit summary', () => {
    console.log(JSON.stringify({ shots }, undefined, 2));
    expect(shots.map((shot) => shot.name).sort()).toStrictEqual([
      'about-dark',
      'about-light',
      'about-narrow-dark',
      'about-narrow-light',
    ]);
  });
});
