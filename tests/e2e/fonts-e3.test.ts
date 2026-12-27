import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import type { Browser, BrowserContext, Page } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite installs and loads Playwright browsers from the profile cache.
// Set before playwright is imported (its registry reads the variable on
// import; a static value import would be hoisted past this line).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

/**
 * Card E3 FINAL PROOF in Chromium: selecting a serif combination (Buch →
 * Lora/Lora) must repaint the page content only — the computed font-family
 * of the page title, the page body text and the editor content becomes
 * Lora, while the top bar, the tree and the editor toolbar keep Inter.
 * The font settings preview shows the neutral specimen and contains none
 * of the words Moniki, Unraid or PostgreSQL. Four 1280x720 screenshots
 * (page + settings, light + dark) land in SHOTS with their sha256 printed
 * for the audit. Theme switches go through /settings/appearance only.
 */

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/e3';

type LightOrDark = 'monikihell' | 'moniki';

/** Neutral page fixture (heading, body, list, code, quote). */
const CONTENT = {
  type: 'doc',
  content: [
    {
      type: 'heading',
      attrs: { level: 1 },
      content: [{ type: 'text', text: 'Content heading' }],
    },
    {
      type: 'paragraph',
      content: [{ type: 'text', text: 'Body text of the page.' }],
    },
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'A list item.' }],
            },
          ],
        },
      ],
    },
    {
      type: 'blockquote',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'A quote in the page.' }],
        },
      ],
    },
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Inline ' },
        { type: 'text', text: 'git status', marks: [{ type: 'code' }] },
        { type: 'text', text: ' stays mono.' },
      ],
    },
  ],
};

interface ShotRecord {
  name: string;
  theme: string;
  background: string;
  sha256: string;
}

describe('typography content scope end to end (card E3)', () => {
  let env: E2eEnvironment;
  let origin = '';
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  const shots: ShotRecord[] = [];

  const isPrefPut = (response: { url(): string; request(): { method(): string } }): boolean =>
    response.request().method() === 'PUT' && response.url().endsWith('/api/me/preferences');

  const fontFamily = (selector: string): Promise<string> =>
    page.evaluate((cssSelector) => {
      const element = document.querySelector(cssSelector);
      if (element === null) {
        throw new Error(`no element for ${cssSelector}`);
      }
      return getComputedStyle(element).fontFamily;
    }, selector);

  /** Opens /settings/appearance and picks the fixed theme like card E1. */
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
  }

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
    // The page under test gets a neutral document (heading, body, list,
    // quote, inline code) directly in the seeded schema.
    const tenant = await env.db
      .selectFrom('tenants')
      .select('id')
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    await scoped(env.db, tenant.id)
      .updateTable('pages')
      .set({ content_json: JSON.stringify(CONTENT) })
      .where('id', '=', env.world.p1)
      .execute();
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-e3');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    page = await context.newPage();
    await login(page, origin, env.world.adminEmail);
  }, 300_000); // cold start (bundle build + chromium) must survive a loaded gate runner

  afterAll(async () => {
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
    console.log('Screenshots (sha256  path):');
    for (const shot of shots) {
      console.log(`${shot.sha256}  ${join(SHOTS, `${shot.name}.png`)}`);
    }
  });

  it('serif pair repaints the page only; UI stays Inter; specimen is neutral', async () => {
    // 1) Choose the serif combination Buch (Lora / Lora) on the fonts page.
    await page.goto(`${origin}/settings/fonts`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.font-preview');
    await Promise.all([
      page.waitForResponse(isPrefPut),
      page.getByRole('button', { name: /Buch/ }).click(),
    ]);
    await page.waitForFunction(() =>
      getComputedStyle(document.documentElement)
        .getPropertyValue('--content-font-heading')
        .includes('Lora'),
    );

    // 2) The preview itself already shows the pair — heading in Lora,
    //    specimen text in Lora, inline code on the mono face.
    expect(await fontFamily('.font-preview h2')).toContain('Lora');
    expect(await fontFamily('.font-preview__text')).toContain('Lora');
    expect(await fontFamily('.font-preview__code')).toContain('JetBrains Mono');
    expect(await page.locator('.font-preview__list').innerText()).toContain('Write the first page');
    expect(await page.locator('.font-preview__table').innerText()).toContain('Item');
    const previewText = await page.locator('.font-preview').innerText();
    for (const banned of ['Moniki', 'Unraid', 'PostgreSQL']) {
      expect(previewText.includes(banned), `preview contains ${banned}`).toBe(false);
    }

    // 3) The settings UI itself stays Inter (menu, body, page title).
    expect(await fontFamily('body')).toContain('Inter');
    expect(await fontFamily('.settings-nav__item')).toContain('Inter');
    expect(await fontFamily('.settings-page-title h1')).toContain('Inter');

    // 4) The page: content (title, body, list, quote) follows Lora; the
    //    inline code keeps the mono face; the UI around it keeps Inter.
    await page.goto(`${origin}/t/${env.world.tenantKey}/page/${env.world.p1}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForSelector('.page-editor .ProseMirror');
    await page.waitForFunction(() =>
      getComputedStyle(document.querySelector('.page-content')!).fontFamily.includes('Lora'),
    );
    expect(await fontFamily('.page-title-input')).toContain('Lora');
    expect(await fontFamily('.page-content .ProseMirror p')).toContain('Lora');
    expect(await fontFamily('.page-content li')).toContain('Lora');
    expect(await fontFamily('.page-content blockquote')).toContain('Lora');
    expect(await fontFamily('.page-content code')).toContain('JetBrains Mono');
    expect(await fontFamily('.editor-topbar')).toContain('Inter');
    expect(await fontFamily('.nav-tree')).toContain('Inter');
    expect(await fontFamily('.tree-row')).toContain('Inter');
    expect(await fontFamily('header')).toContain('Inter');
    expect(await fontFamily('body')).toContain('Inter');

    // 5) Screenshots: page and settings, each light and dark (1280x720).
    await pickTheme('monikihell');
    await page.goto(`${origin}/t/${env.world.tenantKey}/page/${env.world.p1}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForSelector('.page-editor .ProseMirror');
    await capture('page-light', 'monikihell');
    await pickTheme('moniki');
    await page.goto(`${origin}/t/${env.world.tenantKey}/page/${env.world.p1}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForSelector('.page-editor .ProseMirror');
    await capture('page-dark', 'moniki');
    await page.goto(`${origin}/settings/fonts`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.font-preview');
    await capture('settings-dark', 'moniki');
    await pickTheme('monikihell');
    await page.goto(`${origin}/settings/fonts`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.font-preview');
    await capture('settings-light', 'monikihell');
    expect(shots.map((shot) => shot.name).sort()).toEqual([
      'page-dark',
      'page-light',
      'settings-dark',
      'settings-light',
    ]);
  }, 240_000);
});
