import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';
import { packFolderZip } from '../../src/web/pages/vaultZip.js';
import type { Browser, BrowserContext, Page } from 'playwright';

// See settings-vaults-v6.test.ts: browsers come from the profile cache.
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

/**
 * Card V7 performance: seed ~2000 small Markdown files through the V6 ZIP
 * import route (40 folders x 50 files), then open the vault in the left
 * tree. The vault root must render its 40 folder rows and one folder must
 * expand to its 50 file rows within a sane wall-clock budget (< 5 s for
 * both interactions together). The measured milliseconds are printed via
 * console.log so the number lands in the run log.
 */

const VAULT_NAME = 'Bulk notes';
const FOLDERS = 40;
const FILES_PER_FOLDER = 50;

/** 40 folders x 50 tiny .md files -> 2000 entries. */
function bulkZip(): Buffer {
  const encode = (text: string): Uint8Array => new Uint8Array(new TextEncoder().encode(text));
  const pad = (n: number): string => String(n).padStart(2, '0');
  const entries: Record<string, Uint8Array> = {};
  for (let folder = 1; folder <= FOLDERS; folder++) {
    for (let file = 1; file <= FILES_PER_FOLDER; file++) {
      entries[`folder-${pad(folder)}/note-${pad(file)}.md`] = encode(
        `# folder-${pad(folder)} note ${pad(file)}\n`,
      );
    }
  }
  return Buffer.from(packFolderZip(entries));
}

describe('Vaults tree performance (card V7)', () => {
  let env: E2eEnvironment;
  let origin = '';
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;

  async function waitJson(
    action: () => Promise<unknown>,
    path: string,
    method: string,
  ): Promise<{ status: number; body: unknown }> {
    const [response] = await Promise.all([
      page.waitForResponse(
        (candidate) => candidate.url().includes(path) && candidate.request().method() === method,
      ),
      action(),
    ]);
    const body = await response.json().catch(() => null);
    return { status: response.status(), body };
  }

  function vRow(type: string, name: string) {
    return page
      .locator(`.vault-tree .tree-row[data-vault-row="1"][data-type="${type}"]`)
      .filter({ hasText: name })
      .first();
  }

  function twirl(nodeId: string) {
    return page.locator(`.tree-row[data-node-id="${nodeId}"] button.tree-twirl`);
  }

  /**
   * The vault root is drag-disabled, and dnd-kit spreads aria-disabled onto
   * that row -> Playwright reads every control inside it as "not enabled"
   * (see vault-tree-v7.test.ts); force dispatches the real click anyway.
   */
  async function clickTwirl(nodeId: string): Promise<void> {
    await twirl(nodeId).click({ force: true });
  }

  beforeAll(async () => {
    env = await openE2eEnvironment();
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-v7perf');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    page = await context.newPage();
  }, 420_000); // cold bundle build under a loaded gate runner (see card E2E notes)

  afterAll(async () => {
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
  });

  it('imports 2000 files and renders root + one expanded folder within 5 s', async () => {
    await login(page, origin, env.world.adminEmail);

    // vaults on, vault created, ZIP imported (the V6 route: check -> start)
    await page.goto(`${origin}/settings/vaults`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.settings-page-title h1', { timeout: 15_000 });
    const switchButton = page.getByRole('switch', { name: 'Use vaults' });
    if ((await switchButton.getAttribute('aria-checked')) !== 'true') {
      await waitJson(async () => switchButton.click(), '/api/tenant/settings', 'PUT');
    }
    await page.waitForSelector('.vaults-toolbar');

    const created = await waitJson(
      async () => {
        await page.getByRole('button', { name: 'New vault' }).click();
        await page.getByLabel('Name').fill(VAULT_NAME);
        await page.getByRole('button', { name: 'Create' }).click();
      },
      '/api/vaults',
      'POST',
    );
    expect(created.status).toBeLessThan(400);

    await page.getByRole('button', { name: 'Import folder' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('select').first().selectOption({ label: VAULT_NAME });
    await dialog.locator('.vaults-import__input').first().setInputFiles({
      name: 'bulk.zip',
      mimeType: 'application/zip',
      buffer: bulkZip(),
    });
    const checked = await waitJson(
      async () => dialog.getByRole('button', { name: 'Run check' }).click(),
      '/api/vaults/import-check',
      'POST',
    );
    expect(checked.status).toBe(200);
    await dialog.locator('.vaults-import__check').waitFor({ timeout: 20_000 });
    expect(
      ((await dialog.locator('.vaults-import__check').textContent()) ?? '').includes(
        `${String(FOLDERS * FILES_PER_FOLDER)} files`,
      ),
    ).toBe(true);
    await dialog.locator('#import-conflict').selectOption('replace');
    const started = await waitJson(
      async () => dialog.getByRole('button', { name: 'Start import' }).click(),
      '/api/vaults/import?',
      'POST',
    );
    expect(started.status).toBe(200);
    // the report shows once the background job finished (2000 inserts)
    await dialog.getByRole('heading', { name: 'Report' }).waitFor({ timeout: 240_000 });
    const reportText = (await dialog.locator('.vaults-import__counts').last().textContent()) ?? '';
    expect(reportText).toContain(`Files: ${String(FOLDERS * FILES_PER_FOLDER)}`);
    await dialog.getByRole('button', { name: 'Done' }).click();

    const vaultRowDb = await env.db
      .selectFrom('vaults')
      .select('id')
      .where('name', '=', VAULT_NAME)
      .executeTakeFirstOrThrow();
    const counts = await env.db
      .selectFrom('vault_nodes')
      .select(['kind'])
      .where('vault_id', '=', vaultRowDb.id)
      .execute();
    expect(counts.length).toBe(FOLDERS * FILES_PER_FOLDER + FOLDERS);

    // ---- the measurement: open the vault in the left tree ----
    await page.goto(`${origin}/t/wiki/page/${env.world.p1}`, { waitUntil: 'domcontentloaded' });
    await expect
      .poll(async () => await vRow('vault', VAULT_NAME).count(), { timeout: 20_000 })
      .toBe(1);
    const vaultNodeId = (await vRow('vault', VAULT_NAME).getAttribute('data-node-id')) ?? '';
    expect(vaultNodeId).not.toBe('');

    const wallStart = Date.now();
    await clickTwirl(vaultNodeId);
    await expect
      .poll(async () => await page.locator('.vault-tree .tree-row[data-type="folder"]').count(), {
        timeout: 20_000,
        interval: 25,
      })
      .toBe(FOLDERS);
    const rootMs = Date.now() - wallStart;

    const folderNodeId = (await vRow('folder', 'folder-01').getAttribute('data-node-id')) ?? '';
    expect(folderNodeId).not.toBe('');
    await clickTwirl(folderNodeId);
    await expect
      .poll(async () => await page.locator('.vault-tree .tree-row[data-type="file"]').count(), {
        timeout: 20_000,
        interval: 25,
      })
      .toBe(FILES_PER_FOLDER);
    const wallMs = Date.now() - wallStart;

    console.log(
      `PERF vault-tree: ${String(FOLDERS * FILES_PER_FOLDER)} imported | ` +
        `root-render(${String(FOLDERS)} folders)=${String(rootMs)}ms | ` +
        `folder-expand(${String(FILES_PER_FOLDER)} files)=${String(wallMs - rootMs)}ms | ` +
        `wall=${String(wallMs)}ms`,
    );
    expect(rootMs).toBeLessThan(5_000);
    expect(wallMs).toBeLessThan(5_000);
  }, 300_000);
});
