import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';
import type { Browser, BrowserContext, Page } from 'playwright';

// See settings-e1.test.ts: browsers come from the profile cache.
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

/**
 * Card V8b: the vault document end to end. A seeded Markdown file with
 * frontmatter, a wiki link, an embedded image and a raw block is opened in
 * the editor; the spec then edits one property (all other bytes must stay
 * identical), inserts a `[[…]]` link through the suggestion, pastes an image
 * (the folder already owns `pic.png`, so the upload must land under a free
 * name) and restores an earlier version. Screenshots (light/dark, 1440x1000
 * and 375x800) land in SHOTS for the comparison with VaultDoc.dc.html.
 */

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/v8b';

const SEED_MD = [
  '---',
  'title: Concept',
  'rank: 7',
  '---',
  '',
  '# Vault concept',
  '',
  'Some text about [[topic|Some concept]] here.',
  '',
  '![[pic.png]]',
  '',
  '<div class="grid">',
  '  custom',
  '</div>',
  '',
  'After the raw block.',
  '',
].join('\n');

/** The 1x1 transparent PNG the spec pastes around. */
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

type LightOrDark = 'monikihell' | 'moniki';

interface ShotRecord {
  name: string;
  theme: string;
  width: number;
  height: number;
  background: string;
  sha256: string;
}

describe('Vault document end to end (card V8b)', () => {
  let env: E2eEnvironment;
  let origin = '';
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let vaultId = '';
  let folderId = '';
  let conceptId = '';
  const shots: ShotRecord[] = [];

  const documentUrl = (): string => `${origin}/t/${env.world.tenantKey}/v/${vaultId}/${conceptId}`;

  /** POST/PUT through the browser session so the cookie jar is shared. */
  async function apiPost(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
    const response = await context.request.post(`${origin}${path}`, {
      data: body,
      headers: { 'content-type': 'application/json' },
    });
    return { status: response.status(), body: await response.json().catch(() => null) };
  }

  async function apiGet(path: string): Promise<{ status: number; body: unknown }> {
    const response = await context.request.get(`${origin}${path}`);
    return { status: response.status(), body: await response.json().catch(() => null) };
  }

  /** Theme through the real appearance tiles (see settings-vaults-v6). */
  async function pickTheme(expected: LightOrDark): Promise<void> {
    await page.goto(`${origin}/settings/appearance`, { waitUntil: 'domcontentloaded' });
    const follow = page.locator('.follow-card input[type="checkbox"]');
    await follow.waitFor();
    const isPrefPut = (candidate: { url(): string; request(): { method(): string } }): boolean =>
      candidate.request().method() === 'PUT' && candidate.url().endsWith('/api/me/preferences');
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

  /** Viewport screenshot with theme, size and body background recorded. */
  async function capture(
    name: string,
    theme: LightOrDark,
    width: number,
    height: number,
  ): Promise<void> {
    await page.setViewportSize({ width, height });
    await page.waitForFunction((id) => document.documentElement.dataset.theme === id, theme);
    const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const path = join(SHOTS, `${name}.png`);
    await page.screenshot({ path, fullPage: false });
    const sha256 = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
    console.log(
      `SHOT ${name}: theme=${theme} ${width}x${height} body-background=${background} sha256=${sha256}`,
    );
    shots.push({ name, theme, width, height, background, sha256 });
  }

  /** Waits for the autosave POST of the file and answers its content. */
  async function waitForSave(): Promise<string> {
    const response = await page.waitForResponse(
      (candidate) =>
        candidate.url().includes(`/api/vaults/${vaultId}/files`) &&
        candidate.request().method() === 'POST',
      { timeout: 20_000 },
    );
    expect(response.status()).toBeLessThan(400);
    const payload = JSON.parse(String(response.request().postData())) as { content: string };
    return payload.content;
  }

  beforeAll(async () => {
    await mkdir(SHOTS, { recursive: true });
    env = await openE2eEnvironment();
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-v8b');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    page = await context.newPage();

    await login(page, origin, env.world.adminEmail);

    // vaults on for the tenant through the settings switch (same route as V6)
    await page.goto(`${origin}/settings/vaults`, { waitUntil: 'domcontentloaded' });
    const switchButton = page.getByRole('switch', { name: 'Use vaults' });
    await switchButton.waitFor();
    if ((await switchButton.getAttribute('aria-checked')) !== 'true') {
      await Promise.all([
        page.waitForResponse(
          (candidate) =>
            candidate.url().includes('/api/tenant/settings') &&
            candidate.request().method() === 'PUT',
        ),
        switchButton.click(),
      ]);
    }

    // seed through the HTTP API: vault, folder, topic, attachment, concept
    const vault = await apiPost('/api/vaults', { name: 'Library' });
    expect(vault.status).toBeLessThan(400);
    vaultId = String((vault.body as { id?: string }).id ?? '');
    expect(vaultId).not.toBe('');

    const folder = await apiPost(`/api/vaults/${vaultId}/folders`, {
      parentId: null,
      name: 'notes',
    });
    expect(folder.status).toBeLessThan(400);
    folderId = String((folder.body as { id?: string }).id ?? '');
    expect(folderId).not.toBe('');

    const topic = await apiPost(`/api/vaults/${vaultId}/files`, {
      parentId: folderId,
      name: 'topic.md',
      content: '# Topic\n\nTarget of the link.\n',
    });
    expect(topic.status).toBeLessThan(400);

    // multipart upload through the page so the File keeps its real filename
    const png = await page.evaluate(
      async ({ vault: vid, folder: fid, b64 }) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const form = new FormData();
        form.append('file', new File([bytes], 'pic.png', { type: 'image/png' }));
        const response = await fetch(`/api/vaults/${vid}/attachments?parentId=${fid}`, {
          method: 'POST',
          body: form,
        });
        return {
          status: response.status,
          body: (await response.json().catch(() => null)) as { name?: string } | null,
        };
      },
      { vault: vaultId, folder: folderId, b64: PNG_1PX.toString('base64') },
    );
    expect(png.status).toBeLessThan(400);
    expect(png.body?.name).toBe('pic.png');

    const concept = await apiPost(`/api/vaults/${vaultId}/files`, {
      parentId: folderId,
      name: 'concept.md',
      content: SEED_MD,
    });
    expect(concept.status).toBeLessThan(400);
    conceptId = String((concept.body as { id?: string }).id ?? '');
    expect(conceptId).not.toBe('');

    // The restore scenario needs two stored versions. Coalescing (spec 13 §4)
    // folds every same-author same-source write of the next 5 minutes back
    // into the seeded version, so the seed row is reclassified to the
    // realistic origin of a pre-existing vault file: an import. The DB handle
    // is the established fixture lever of the e2e harness (see tile-drag).
    await env.db
      .updateTable('vault_file_versions')
      .set({ source: 'import' })
      .where('node_id', '=', conceptId)
      .execute();
  }, 420_000); // cold bundle build under a loaded gate runner (see card E2E notes)

  afterAll(async () => {
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
    console.log(`SHOTS total=${shots.length}`, JSON.stringify(shots));
  });

  it('edits one property byte-exactly, links via [[, pastes an image, restores', async () => {
    await page.goto(documentUrl(), { waitUntil: 'domcontentloaded' });
    await page.getByTestId('vault-prop-rank').waitFor({ timeout: 20_000 });

    // 1. change the `rank` property: every other byte must stay identical
    await page.getByTestId('vault-prop-rank').click();
    const propInput = page.getByTestId('vault-prop-input');
    await propInput.fill('8');
    const savedProperty = await Promise.all([
      page.waitForResponse(
        (candidate) =>
          candidate.url().includes(`/api/vaults/${vaultId}/files`) &&
          candidate.request().method() === 'POST',
        { timeout: 20_000 },
      ),
      propInput.press('Enter'),
    ]).then(async ([response]) => {
      expect(response.status()).toBeLessThan(400);
      return (JSON.parse(String(response.request().postData())) as { content: string }).content;
    });
    // the only byte change in the whole document is the one property line
    expect(savedProperty).toBe(SEED_MD.replace('rank: 7', 'rank: 8'));

    // 2. insert a link by typing [[ at the end of the first paragraph
    await page.locator('.ProseMirror p', { hasText: 'After the raw block.' }).click();
    await page.keyboard.press('End');
    await page.keyboard.type('Q');
    console.log(
      'AFTERADOPT',
      await page.evaluate(() =>
        JSON.stringify({
          typed: document.querySelector('.ProseMirror')?.textContent?.includes('block.Q') ?? false,
        }),
      ),
    );
    await page.keyboard.press('Backspace');
    await page.waitForTimeout(1_500); // let the probe's autosave settle
    await page.locator('.ProseMirror p', { hasText: 'Some text about' }).getByText('here.').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' See [[top');
    try {
      await page.waitForSelector('.vault-suggest__row', { timeout: 10_000 });
    } catch (error) {
      console.log(
        'SUGDBG',
        await page.evaluate(() =>
          JSON.stringify({
            tail: document.querySelector('.ProseMirror')?.textContent?.slice(-40),
            hasSee: document.querySelector('.ProseMirror')?.textContent?.includes('See') ?? null,
            pText: document.querySelector('.ProseMirror p')?.textContent ?? null,
            popups: document.querySelectorAll('.vault-suggest').length,
            hidden: document.querySelector('.vault-suggest')?.hasAttribute('hidden') ?? null,
            rows: document.querySelectorAll('.vault-suggest__row').length,
            empty: document.querySelectorAll('.vault-suggest__empty').length,
          }),
        ),
      );
      throw error;
    }
    await page.keyboard.press('Enter');
    const savedLink = await waitForSave();
    expect(savedLink).toBe(savedProperty.replace('here.', 'here. See [[topic]]'));

    // 3. paste an image: the folder owns pic.png, so a free name must be used
    const attachment = page.waitForResponse(
      (candidate) =>
        candidate.url().includes(`/api/vaults/${vaultId}/attachments`) &&
        candidate.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await page.locator('.ProseMirror p', { hasText: 'After the raw block.' }).click();
    await page.keyboard.press('End');
    await page.evaluate(async (b64: string) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const file = new File([bytes], 'pic.png', { type: 'image/png' });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const target = document.querySelector<HTMLElement>('.ProseMirror');
      if (target === null) {
        throw new Error('editor missing');
      }
      target.dispatchEvent(
        new ClipboardEvent('paste', {
          clipboardData: transfer,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, PNG_1PX.toString('base64'));
    const attachmentResponse = await attachment;
    expect(attachmentResponse.status()).toBeLessThan(400);
    const uploaded = (await attachmentResponse.json()) as { name?: string };
    expect(uploaded.name).toBe('pic (1).png');
    const savedImage = await waitForSave();
    expect(savedImage).toContain('![[pic (1).png]]');
    const storedName = await context.request
      .get(`${origin}/api/vaults/${vaultId}/tree`)
      .then(async (r) => JSON.stringify(await r.json()));
    expect(storedName).toContain('pic (1).png');

    // 4. restore the first stored version (the seed text)
    const versionsButton = page.getByRole('button', { name: /^Versions \(\d+\)$/ });
    await versionsButton.waitFor({ timeout: 10_000 });
    await versionsButton.click();
    await page.getByTestId('vault-version-1').waitFor({ timeout: 10_000 });
    console.log(
      'VERDBG',
      await page.evaluate(() =>
        JSON.stringify({
          rows: Array.from(document.querySelectorAll('[data-testid^="vault-version-"]')).map((n) =>
            n.getAttribute('data-testid'),
          ),
        }),
      ),
    );
    await page.getByTestId('vault-version-2').locator('.vault-versions__pick').click();
    await page.getByTestId('vault-version-1').locator('.vault-versions__pick').click();
    await page.getByTestId('vault-versions-diff').waitFor({ timeout: 10_000 });
    const diffText = await page.getByTestId('vault-versions-diff').textContent();
    expect(diffText).toContain('rank: 7');
    await page.getByTestId('vault-version-restore-1').click();
    const restored = page.waitForResponse(
      (candidate) =>
        candidate.url().includes('/restore') && candidate.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    const restoreResponse = await restored;
    expect(restoreResponse.status()).toBeLessThan(400);
    // the chip renders key and value as two spans (the visual "key: value"
    // colon comes from CSS gap only), so adopt must put the value back to 7
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="vault-prop-rank"] .vault-prop-chip__value')
          ?.textContent === '7',
      undefined,
      { timeout: 20_000 },
    );

    // the stored file really is the seed text again
    const file = await apiGet(`/api/vaults/${vaultId}/files/${conceptId}`);
    expect((file.body as { content: string }).content).toBe(SEED_MD);

    // 5. screenshots light/dark at both viewports
    await page.goto(documentUrl(), { waitUntil: 'domcontentloaded' });
    await page.getByTestId('vault-prop-rank').waitFor();
    await pickTheme('monikihell');
    await page.goto(documentUrl(), { waitUntil: 'domcontentloaded' });
    await page.getByTestId('vault-prop-rank').waitFor();
    await capture('v8b-light-1440', 'monikihell', 1440, 1000);
    await capture('v8b-light-375', 'monikihell', 375, 800);
    await pickTheme('moniki');
    await page.goto(documentUrl(), { waitUntil: 'domcontentloaded' });
    await page.getByTestId('vault-prop-rank').waitFor();
    await capture('v8b-dark-1440', 'moniki', 1440, 1000);
    await capture('v8b-dark-375', 'moniki', 375, 800);
  }, 300_000);
});
