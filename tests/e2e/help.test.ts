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

/**
 * Card E4 FINAL PROOF: the help page end to end in Chromium against the
 * shipped bundle. Opened through the avatar menu and through the `?`
 * shortcut, searched, switched to an add-on language, and a deep link to a
 * section survives a reload. The vitest `expect` has no locator matchers
 * (same convention as voice.test.ts), so locators are awaited explicitly.
 * Two 1280x720 screenshots (light + dark) land in SHOTS with their sha256
 * printed for the audit.
 */

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/e4';

type LightOrDark = 'monikihell' | 'moniki';

const shots: { name: string; theme: string; background: string; sha256: string }[] = [];

async function headingTexts(page: Page, level: 1 | 2): Promise<string[]> {
  return page.locator(`main h${String(level)}`).allInnerTexts();
}

/** `waitForURL` fires before React re-renders; wait for the real content. */
async function waitForHelpContent(page: Page): Promise<void> {
  await page.waitForSelector('main .help-doc h1');
}

describe('help page (e2e, card E4)', () => {
  let env: E2eEnvironment;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let origin: string;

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

  beforeAll(async () => {
    await mkdir(SHOTS, { recursive: true });
    env = await openE2eEnvironment();
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-e4');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    page = await context.newPage();
    await login(page, origin, env.world.adminEmail);
    // Under the full gate the vite build and the browser start share the
    // machine with every other suite, so this hook needs a generous budget.
  }, 420_000);

  afterAll(async () => {
    await context?.close();
    await browser?.close();
    await env?.shutdown();
  });

  it('opens through the avatar menu and shows the table of contents', async () => {
    await page.click('.app-topbar__avatar');
    // The help entry carries its own stroke icon (card requirement 1).
    const helpEntry = page.locator('[role="menuitem"]', { hasText: 'Help' });
    expect(await helpEntry.locator('svg').count()).toBe(1);
    await helpEntry.click();
    await page.waitForURL('**/help');
    await waitForHelpContent(page);
    expect(await headingTexts(page, 1)).toContain('Getting started');
    expect(await page.locator('.help-toc__item--doc').count()).toBe(11);
    expect(await page.locator('.help-doc').count()).toBe(11);
  });

  it('searches within the help', async () => {
    const box = page.locator('.help-search input');
    await box.fill('BPMN');
    expect(
      await page.locator('.help-toc__item', { hasText: 'Process diagrams with BPMN' }).count(),
    ).toBeGreaterThanOrEqual(1);
    await box.fill('zzzqqq');
    expect(await page.getByText('Nothing found in the help.').count()).toBe(1);
    await box.fill('');
  });

  it('a deep link to a section survives a reload', async () => {
    await page.click('a[href="#block-types"]');
    expect(page.url()).toMatch(/#block-types$/u);
    await page.reload();
    expect(page.url()).toMatch(/#block-types$/u);
    await page.waitForSelector('h2#block-types');
    expect(await page.locator('h2#block-types').isVisible()).toBe(true);
    expect(await page.locator('.help-toc__item.is-active').innerText()).toBe('Block types');
    // The reload actually scrolled to the section, not to the page top.
    const headingTop = await page.evaluate(() => {
      const el = document.getElementById('block-types');
      return el === null ? Number.NaN : el.getBoundingClientRect().top;
    });
    expect(Number.isFinite(headingTop)).toBe(true);
    expect(headingTop).toBeLessThan(400);
  });

  it('the language switch renders the add-on texts', async () => {
    await page.selectOption('.help-lang__select', 'de');
    expect(page.url()).toMatch(/[?&]lang=de/u);
    await page.waitForFunction(
      () => document.querySelector('main h1')?.textContent === 'Erste Schritte',
    );
    expect(await headingTexts(page, 1)).toContain('Erste Schritte');
    await page.selectOption('.help-lang__select', 'en');
    await page.waitForFunction(
      () => document.querySelector('main h1')?.textContent === 'Getting started',
    );
  });

  it('opens via the ? shortcut from anywhere outside a text field', async () => {
    await page.goto(`${origin}/`);
    await page.waitForURL(/\/t\//u);
    await page.locator('.app-main').click({ position: { x: 400, y: 600 } });
    await page.keyboard.press('?');
    await page.waitForURL('**/help');
    await waitForHelpContent(page);
    expect(await headingTexts(page, 1)).toContain('Getting started');
  });

  it('light and dark screenshots at 1280x720', async () => {
    await page.evaluate(() => window.scrollTo(0, 0));
    // The seeded admin has no stored preference: the instance default (a
    // light theme) renders; the header button toggles into a dark theme.
    const theme = (await page.evaluate(
      () => document.documentElement.dataset.theme ?? '',
    )) as LightOrDark;
    const other: LightOrDark = theme === 'moniki' ? 'monikihell' : 'moniki';
    await capture('help-light', theme === 'moniki' ? 'moniki' : 'monikihell');
    await page.click('.help-header__icon');
    await capture('help-dark', other);
    expect(shots.map((shot) => shot.name)).toEqual(['help-light', 'help-dark']);
  }, 60_000);
});
