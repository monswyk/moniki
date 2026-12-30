import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  E2E_PASSWORD,
  buildWebBundle,
  login,
  openE2eEnvironment,
  type E2eEnvironment,
} from './harness.js';
import type { Browser, BrowserContext, Page } from 'playwright';

// See settings-e1.test.ts: browsers come from the profile cache.
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

/**
 * Card V8: a vault .md file opens as an editable wiki page. This run seeds a
 * file holding frontmatter, a list, a table and a code block through the
 * real API, changes exactly one word in the WYSIWYG editor and compares the
 * stored bytes: everything except that word must be identical. Screenshots
 * of the document (light/dark, 1440x1000 and 375x800) land in SHOTS.
 */

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/v8';
const VAULT_NAME = 'Notes';

const CONTENT = [
  '---',
  'status: draft',
  'tags: [e2e]',
  '---',
  '',
  '# Concept page',
  '',
  'An intro sentence stays untouched.',
  '',
  '- one item',
  '- two item',
  '',
  '| Left | Right |',
  '| --- | --- |',
  '| a | b |',
  '',
  '```ts',
  'const answer = 42;',
  '```',
  '',
  'Final alpha word.',
  '',
].join('\n');

const EDITED = CONTENT.replace('Final alpha word.', 'Final omega word.');

type LightOrDark = 'monikihell' | 'moniki';

interface ShotRecord {
  name: string;
  theme: string;
  width: number;
  height: number;
  background: string;
  sha256: string;
}

describe('vault document editing (card V8)', () => {
  let env: E2eEnvironment;
  let origin = '';
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let vaultId = '';
  let fileId = '';
  const shots: ShotRecord[] = [];

  /** A same-origin API call from inside the logged-in page. */
  async function apiCall<T>(method: string, path: string, body?: unknown): Promise<T> {
    const result = await page.evaluate(
      async (args) => {
        const response = await fetch(args.path, {
          method: args.method,
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: args.body === undefined ? undefined : JSON.stringify(args.body),
        });
        const text = await response.text();
        return { status: response.status, text };
      },
      { method, path, body },
    );
    expect(
      result.status,
      `${method} ${path} -> ${String(result.status)} ${result.text}`,
    ).toBeLessThan(400);
    return JSON.parse(result.text) as T;
  }

  /** Theme only through the header moon button (the Provider owns storage). */
  async function ensureTheme(expected: LightOrDark): Promise<void> {
    const current = () => page.evaluate(() => document.documentElement.dataset.theme ?? '');
    for (let attempt = 0; attempt < 3; attempt++) {
      if ((await current()) === expected) return;
      await page.getByRole('button', { name: 'Switch between light and dark theme' }).click();
      await page.waitForFunction((id) => document.documentElement.dataset.theme === id, expected, {
        timeout: 10_000,
      });
    }
    throw new Error(`theme never became ${expected}`);
  }

  async function pageBackground(): Promise<string> {
    return page.evaluate(() => {
      const nodes = [
        document.body,
        document.documentElement,
        document.querySelector('.app-shell'),
      ] as (Element | null)[];
      for (const node of nodes) {
        if (!node) continue;
        const color = getComputedStyle(node).backgroundColor;
        if (color && color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') return color;
      }
      return 'none';
    });
  }

  async function capture(expected: LightOrDark, width: number, height: number): Promise<void> {
    await page.setViewportSize({ width, height });
    await ensureTheme(expected);
    await expect.poll(() => page.locator('[role="menu"]').count(), { timeout: 5_000 }).toBe(0);
    const background = await pageBackground();
    const name = `v8-${expected === 'moniki' ? 'dark' : 'light'}-${String(width)}`;
    const path = join(SHOTS, `${name}.png`);
    await page.screenshot({ path, fullPage: false });
    const sha256 = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
    console.log(
      `SHOT ${name}: theme=${expected} ${String(width)}x${String(height)} background=${background} sha256=${sha256}`,
    );
    shots.push({ name, theme: expected, width, height, background, sha256 });
  }

  async function storedContent(): Promise<string> {
    const rows = await env.db
      .selectFrom('vault_nodes')
      .select(['content', 'version'])
      .where('id', '=', fileId)
      .execute();
    expect(rows).toHaveLength(1);
    return String(rows[0]?.content);
  }

  async function storedVersion(): Promise<number> {
    const rows = await env.db
      .selectFrom('vault_nodes')
      .select(['version'])
      .where('id', '=', fileId)
      .execute();
    return Number(rows[0]?.version);
  }

  beforeAll(async () => {
    await mkdir(SHOTS, { recursive: true });
    env = await openE2eEnvironment();
    // vaults are off by default: turn them on as the tenant admin over the API
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-v8');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    page = await context.newPage();
    await login(page, origin, env.world.adminEmail);
    await apiCall('PUT', '/api/tenant/settings', { vaultsEnabled: true });
    const vault = await apiCall<{ id: string }>('POST', '/api/vaults', { name: VAULT_NAME });
    vaultId = vault.id;
    const folder = await apiCall<{ id: string }>('POST', `/api/vaults/${vaultId}/folders`, {
      parentId: null,
      name: 'notes',
    });
    const file = await apiCall<{ id: string }>('POST', `/api/vaults/${vaultId}/files`, {
      parentId: folder.id,
      name: 'concept.md',
      content: CONTENT,
    });
    fileId = file.id;
  }, 420_000);

  afterAll(async () => {
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
    console.log(`SHOTS total=${String(shots.length)}`, JSON.stringify(shots));
  });

  it('opens the file, saves one word for word and keeps every other byte', async () => {
    await page.goto(`${origin}/t/${env.world.tenantKey}/v/${vaultId}/${fileId}`, {
      waitUntil: 'domcontentloaded',
    });
    const editor = page.locator('.ProseMirror');
    await editor.waitFor({ timeout: 20_000 });
    await expect
      .poll(async () => await editor.getByText('Final alpha word.').first().isVisible(), {
        timeout: 20_000,
      })
      .toBe(true);
    // frontmatter stays in the file and out of the editor
    const editorText = await editor.textContent();
    expect(editorText).not.toContain('status: draft');
    // the heading carries the page title
    expect(await editor.locator('h1').first().textContent()).toBe('Concept page');
    // opening alone never saves
    await page.waitForTimeout(2_500);
    expect(await storedVersion()).toBe(1);
    expect(await storedContent()).toBe(CONTENT);

    // change exactly one word: select the whole line and retype it with
    // the word replaced — byte-exact apart from that word
    await editor.getByText('Final alpha word.').first().click();
    await page.keyboard.press('End');
    await page.keyboard.press('Shift+Home');
    await page.keyboard.type('Final omega word.');
    const status = page.getByTestId('vault-doc-status');
    await expect
      .poll(async () => await status.textContent(), { timeout: 10_000 })
      .toContain('Not saved');
    await expect.poll(async () => await status.textContent(), { timeout: 15_000 }).toBe('Saved');
    expect(await storedContent()).toBe(EDITED);
    // the save coalesces into the version this same author created seconds
    // ago (spec 13 §4) and is not counted as a new version; the card's
    // promise holds: only the edited bytes changed, nothing else
    expect(await storedVersion()).toBe(1);
  }, 240_000);

  it('shows the stored source with View Markdown and returns to the editor', async () => {
    await page.getByTestId('vault-doc-view-markdown').click();
    const pre = page.getByTestId('vault-doc-source-pre');
    await pre.waitFor({ timeout: 10_000 });
    const source = await pre.textContent();
    expect(source).toContain('Final omega word.');
    expect(source).toContain('status: draft');
    expect(source).toContain('const answer = 42;');
    await page.getByTestId('vault-doc-view-markdown').click();
    await expect
      .poll(async () => await page.locator('.ProseMirror').first().isVisible(), { timeout: 10_000 })
      .toBe(true);
  }, 180_000);

  it('captures the document light and dark on desktop and phone width', async () => {
    await page.goto(`${origin}/t/${env.world.tenantKey}/v/${vaultId}/${fileId}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.locator('.ProseMirror').first().waitFor({ timeout: 20_000 });
    await capture('monikihell', 1440, 1000);
    await capture('moniki', 1440, 1000);
    await capture('monikihell', 375, 800);
    await capture('moniki', 375, 800);
    expect(shots).toHaveLength(4);
    for (const shot of shots) {
      expect(shot.background).not.toBe('none');
    }
    // the dark shots really are dark
    for (const shot of shots.filter((s) => s.theme === 'moniki')) {
      expect(shot.background).toBe('rgb(11, 21, 38)');
    }
  }, 240_000);
});
