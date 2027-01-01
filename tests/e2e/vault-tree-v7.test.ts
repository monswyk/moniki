import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  E2E_PASSWORD,
  buildWebBundle,
  dragRowOnto,
  login,
  openE2eEnvironment,
  toastText,
  type E2eEnvironment,
} from './harness.js';
import { hashPassword } from '../../src/server/auth/password.js';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../src/server/db/util.js';
import type { Browser, BrowserContext, Locator, Page } from 'playwright';

// See settings-e1.test.ts: browsers come from the profile cache.
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

/**
 * Card V7: the Vaults area of the left tree. A tenant admin turns vaults on,
 * creates a vault through the area's "+", creates folders and a file inline,
 * renames the file by double-click, drags it into a folder, survives a reload
 * with the branch still expanded, is refused a drop across the SPACES/VAULTS
 * divider; a reader sees the vault but gets no "+" anywhere; screenshots of
 * the populated tree (light/dark, 1440x1000 and 375x800) land in SHOTS.
 */

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/v7';
const VAULT_NAME = 'Knowledge';
const READER_EMAIL = 'v7-reader@example.com';
const READER_NAME = 'Quiet reader';

type LightOrDark = 'monikihell' | 'moniki';

interface ShotRecord {
  name: string;
  theme: string;
  width: number;
  height: number;
  background: string;
  sha256: string;
}

describe('Vaults area of the left tree (card V7)', () => {
  let env: E2eEnvironment;
  let origin = '';
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let readerContext: BrowserContext | null = null;
  let tenantId = '';
  let readerId = '';
  let vaultId = '';
  let folderId = '';
  let fileId = '';
  const shots: ShotRecord[] = [];

  /** One vault-tree row by kind and exact title. */
  function vRow(kind: 'vault' | 'folder' | 'file', title: string): Locator {
    return page
      .locator(`.vault-tree .tree-row[data-vault-row="1"][data-type="${kind}"]`)
      .filter({ has: page.locator('.tree-title', { hasText: new RegExp(`^${title}$`) }) })
      .first();
  }

  /** Runs an action and waits for the matching API answer to be accepted. */
  async function apiCall(action: () => Promise<unknown>, urlEnd: string, method: string) {
    const [response] = await Promise.all([
      page.waitForResponse(
        (candidate) => candidate.url().endsWith(urlEnd) && candidate.request().method() === method,
        { timeout: 30_000 },
      ),
      action(),
    ]);
    expect(response.status(), `${method} ${urlEnd} -> ${String(response.status())}`).toBeLessThan(
      400,
    );
  }

  /**
   * The row "+"/kebab are hidden until the row is hovered (nav.css). Rows
   * whose drag is disabled (the vault root) carry aria-disabled from dnd-kit,
   * which Playwright reads as "not enabled" -> force the button click.
   */
  async function clickInRow(row: Locator, button: 'tree-add' | 'tree-more'): Promise<void> {
    await row.hover();
    // Only the header "+" ever sits on a drag-disabled row (the vault root,
    // aria-disabled via dnd-kit); a folder kebab is a real, clickable button.
    await row
      .locator(`button.${button}`)
      .click(button === 'tree-add' ? { force: true } : undefined);
  }

  async function createInVault(
    menuName: 'New file' | 'New folder',
    name: string,
    on: 'root' | 'drafts' = 'root',
  ): Promise<void> {
    const row = on === 'root' ? vRow('vault', VAULT_NAME) : vRow('folder', 'drafts');
    await clickInRow(row, 'tree-add');
    await page.getByRole('menuitem', { name: menuName }).click();
    const input = page.locator('.vault-tree .tree-row--draft input.rename-input');
    await input.waitFor({ timeout: 10_000 });
    await input.fill(name);
    await apiCall(
      () => input.press('Enter'),
      menuName === 'New folder' ? '/folders' : '/files',
      'POST',
    );
    // The menu does not close on selection (spec 10 §2 parity with the
    // spaces tree), and it stays anchored right below the vault row where
    // it shadows the rows created next. Dismiss it with an outside click on
    // the inert area divider before the test interacts with those rows.
    await page.locator('.tree-divider').first().click();
  }

  async function pollCount(target: Locator, expected: number, timeout = 20_000): Promise<void> {
    await expect.poll(async () => await target.count(), { timeout }).toBe(expected);
  }

  /**
   * Drags a vault row into a folder and waits for the Moved toast, retrying
   * the gesture once: a mutation refetch can re-render the rows between the
   * harness' box measurement and mouse.down, and the gesture then starts on
   * empty space (no toast, no move). A retry measures fresh boxes.
   */
  async function dragIntoWithToast(srcId: string, dstId: string): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      await dragRowOnto(page, srcId, dstId, 'inside');
      try {
        await expect
          .poll(async () => await toastText(page), { timeout: 15_000, interval: 200 })
          .toContain('Moved.');
        return;
      } catch (error) {
        if (attempt === 2) {
          throw error;
        }
        await page.waitForTimeout(500);
      }
    }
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

  /** First opaque background among body/html/.app-shell. */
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

  /** Viewport screenshot; the asserted theme is the one captured. */
  async function capture(expected: LightOrDark, width: number, height: number): Promise<void> {
    await page.setViewportSize({ width, height });
    await ensureTheme(expected);
    // A picture of the tree must show the tree: no open menu may linger in
    // any capture (menu item clicks close it — spec 10 §2 parity).
    await pollCount(page.locator('[role="menu"]'), 0, 5_000);
    const background = await pageBackground();
    const name = `v7-${expected === 'moniki' ? 'dark' : 'light'}-${String(width)}`;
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

  /** Opens the drawer sidebar (narrow viewport) unless it is already open. */
  async function openDrawer(): Promise<void> {
    // setViewportSize returns before the matchMedia listener has re-rendered
    // React; without this wait the count below can read the pre-switch DOM
    // and click the hamburger while the drawer is already sliding open.
    await page.waitForFunction(
      () => document.querySelector('.app-sidebar')?.classList.contains('is-drawer') ?? false,
      undefined,
      { timeout: 10_000 },
    );
    const open = page.locator('.app-sidebar.is-drawer.is-open');
    if ((await open.count()) === 0) {
      // Card H1 (spec 10 §11): the left rail opens the drawer now.
      await page.getByRole('button', { name: 'Expand tree' }).click();
    }
    await open.waitFor({ timeout: 10_000 });
  }

  beforeAll(async () => {
    await mkdir(SHOTS, { recursive: true });
    env = await openE2eEnvironment();
    // a plain member of the seeded tenant: gets the reader grant later
    const tenant = await env.db
      .selectFrom('tenants')
      .select(['id'])
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    tenantId = tenant.id;
    readerId = newId();
    await env.db
      .insertInto('users')
      .values({
        id: readerId,
        email: READER_EMAIL,
        name: READER_NAME,
        password_hash: await hashPassword(E2E_PASSWORD),
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    await env.db
      .insertInto('tenant_members')
      .values({
        id: newId(),
        tenant_id: tenant.id,
        user_id: readerId,
        role: 'user',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();

    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-v7');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    page = await context.newPage();
  }, 420_000); // cold bundle build under a loaded gate runner (see card E2E notes)

  afterAll(async () => {
    await page?.close().catch(() => undefined);
    await readerContext?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
    console.log(`SHOTS total=${String(shots.length)}`, JSON.stringify(shots));
  });

  it('shows both tree areas, creates vault and folders and file via the plus buttons, renames inline, drags into a folder and keeps the expansion across a reload', async () => {
    await login(page, origin, env.world.adminEmail);

    // tenant switch on the Settings page (same route as card V6)
    await page.goto(`${origin}/settings/vaults`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.settings-page-title h1', { timeout: 15_000 });
    const switchButton = page.getByRole('switch', { name: 'Use vaults' });
    await expect.poll(async () => switchButton.getAttribute('aria-checked')).toBe('false');
    await apiCall(() => switchButton.click(), '/api/tenant/settings', 'PUT');
    await page.waitForSelector('.vaults-toolbar', { timeout: 15_000 });

    // the app page: SPACES header, then the divider, then the VAULTS header
    await page.goto(`${origin}/t/wiki/page/${env.world.p1}`, { waitUntil: 'domcontentloaded' });
    const spacesHeader = page.locator('.tree-header__title', { hasText: /^Spaces$/ });
    const vaultsHeader = page.locator('.tree-header__title', { hasText: /^Vaults$/ });
    const divider = page.locator('.tree-divider[role="separator"]');
    await spacesHeader.first().waitFor({ timeout: 15_000 });
    await vaultsHeader.first().waitFor({ timeout: 15_000 });
    expect(await divider.count()).toBe(1);
    const [boxes, dividerBox] = await Promise.all([
      Promise.all([spacesHeader.first().boundingBox(), vaultsHeader.first().boundingBox()]),
      divider.boundingBox(),
    ]);
    expect(dividerBox).not.toBeNull();
    expect(boxes[0]?.y ?? 0).toBeLessThan(dividerBox?.y ?? 0);
    expect(dividerBox?.y ?? 0).toBeLessThan(boxes[1]?.y ?? 0);

    // the vault itself through the area header's "+"
    await page.locator('.vault-tree .tree-header .tree-add').click();
    const vaultInput = page.locator('.vault-tree .tree-row--draft input.rename-input');
    await vaultInput.waitFor({ timeout: 10_000 });
    await vaultInput.fill(VAULT_NAME);
    await apiCall(() => vaultInput.press('Enter'), '/api/vaults', 'POST');
    await vRow('vault', VAULT_NAME).waitFor({ timeout: 15_000 });
    vaultId = (await vRow('vault', VAULT_NAME).getAttribute('data-node-id')) ?? '';
    expect(vaultId).not.toBe('');

    // open the branch, then folders and a file through the row's "+"
    await vRow('vault', VAULT_NAME).locator('button.tree-link').click({ force: true });
    await createInVault('New folder', 'specs');
    await pollCount(vRow('folder', 'specs'), 1);
    await createInVault('New folder', 'drafts');
    await pollCount(vRow('folder', 'drafts'), 1);
    await createInVault('New file', 'notes');
    await pollCount(vRow('file', 'notes'), 1);

    // inline rename by double-click (the ".md" stays out of the display)
    await vRow('file', 'notes').locator('.tree-link').dblclick();
    const renameInput = page.locator('.vault-tree .tree-row input.rename-input');
    await renameInput.waitFor({ timeout: 10_000 });
    await renameInput.fill('summary');
    await renameInput.press('Enter');
    await pollCount(vRow('file', 'summary'), 1);

    // back to a neutral page so the reload asserts the stored expansion only
    await page.goto(`${origin}/t/wiki/page/${env.world.p1}`, { waitUntil: 'domcontentloaded' });

    // drag the file into "specs": middle band = inside, then toast
    fileId = (await vRow('file', 'summary').getAttribute('data-node-id')) ?? '';
    folderId = (await vRow('folder', 'specs').getAttribute('data-node-id')) ?? '';
    expect(fileId).not.toBe('');
    expect(folderId).not.toBe('');
    await dragIntoWithToast(fileId, folderId);
    // the folder stays collapsed after the move -> the file leaves the view
    await pollCount(vRow('file', 'summary'), 0);
    // expand "specs" via its twirl: the file is now nested below it
    await page.locator(`.tree-row[data-node-id="${folderId}"] button.tree-twirl`).click();
    await pollCount(vRow('file', 'summary'), 1);
    expect(await vRow('file', 'summary').getAttribute('data-depth')).toBe('3');

    // reload: the stored expansion state brings the row back without clicks
    await page.reload({ waitUntil: 'domcontentloaded' });
    await pollCount(vRow('file', 'summary'), 1, 15_000);
    expect(
      await page
        .locator(`.tree-row[data-node-id="${folderId}"] button.tree-twirl`)
        .getAttribute('aria-expanded'),
    ).toBe('true');
  }, 300_000);

  it('refuses a drop across the SPACES/VAULTS divider', async () => {
    // fresh load: no leftover toasts, stored expansion brings the file back
    await page.reload({ waitUntil: 'domcontentloaded' });
    await pollCount(vRow('file', 'summary'), 1, 15_000);
    // the file (nested in "specs") dragged onto a spaces row: no target in
    // the vaults DndContext can see it -> silent no-op, nothing moves
    await dragRowOnto(page, fileId, env.world.org1, 'inside');
    await page.waitForTimeout(600); // a real move would have toasted by now
    expect(await toastText(page)).not.toContain('Moved.');
    expect(await vRow('file', 'summary').getAttribute('data-depth')).toBe('3');
    const rowInDb = await env.db
      .selectFrom('vault_nodes')
      .select(['parent_id', 'vault_id'])
      .where('id', '=', fileId)
      .executeTakeFirstOrThrow();
    expect(rowInDb).toEqual({ parent_id: folderId, vault_id: vaultId });
    // and the spaces row did not change either
    expect(await page.locator(`.tree-row[data-node-id="${env.world.p1}"]`).count()).toBe(1);
  }, 180_000);

  it('shows a reader the vault but no "+" write affordance anywhere in the area', async () => {
    // grant the member the reader role on the vault (DB seed, rule u schema)
    await scoped(env.db, tenantId)
      .insertInto('permissions', {
        id: newId(),
        object_type: 'vault',
        object_id: vaultId,
        principal_type: 'user',
        principal_id: readerId,
        role: 'reader',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    readerContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const readerPage = await readerContext.newPage();
    await login(readerPage, origin, READER_EMAIL);
    await readerPage.goto(`${origin}/t/wiki/page/${env.world.p1}`, {
      waitUntil: 'domcontentloaded',
    });
    await readerPage
      .locator('.vault-tree .tree-row[data-vault-row="1"][data-type="vault"]')
      .filter({ hasText: VAULT_NAME })
      .first()
      .waitFor({ timeout: 20_000 });
    // header "+" is admin-only, row "+" needs write: both stay away
    expect(await readerPage.locator('.vault-tree .tree-add').count()).toBe(0);
    expect(await readerPage.locator('.vault-tree [data-vault-row="1"] .tree-add').count()).toBe(0);
    await readerPage.close();
  }, 150_000);

  it('screenshots the populated tree in light and dark at both viewports (with a protected folder)', async () => {
    await page.goto(`${origin}/t/wiki/page/${env.world.p1}`, { waitUntil: 'domcontentloaded' });
    await pollCount(vRow('vault', VAULT_NAME), 1);

    // a protected folder via "+" and the row menu (admin-only entry)
    await createInVault('New folder', 'sealed');
    await pollCount(vRow('folder', 'sealed'), 1);
    await clickInRow(vRow('folder', 'sealed'), 'tree-more');
    const protectItem = page.getByRole('menuitem', { name: 'Protect folder' });
    await protectItem.waitFor({ state: 'visible', timeout: 10_000 });
    await apiCall(
      async () => {
        await protectItem.click();
      },
      '/protect',
      'POST',
    );
    await pollCount(vRow('folder', 'sealed').locator('[aria-label="Protected"]'), 1);
    // The selection closed the menu (parity with the spaces menu); wait for
    // it so the first capture can never catch it open.
    await page.waitForSelector('[role="menu"]', { state: 'detached', timeout: 5_000 });
    // keep the branch showing folders and the moved file for the pictures
    await pollCount(vRow('file', 'summary'), 1);

    // The header's rightmost control hugs the panel edge like the pre-V7
    // NAVIGATION header's (VaultDoc.dc.html): the toggle button fills the
    // header line. Card H1 (spec 10 §11): on the SPACES header that control
    // is now the collapse icon; the VAULTS header still ends with its "+".
    for (const header of await page.locator('.tree-area-header').all()) {
      const hb = await header.boundingBox();
      const pb = await header.locator('.tree-add, .tree-collapse').last().boundingBox();
      expect(hb).not.toBeNull();
      expect(pb).not.toBeNull();
      if (hb !== null && pb !== null) {
        expect(pb.x + pb.width).toBeGreaterThanOrEqual(hb.x + hb.width - 8);
      }
    }

    await capture('monikihell', 1440, 1000);
    await page.setViewportSize({ width: 375, height: 800 });
    await openDrawer();
    await capture('monikihell', 375, 800);

    // theme through the header's moon button (never by writing storage)
    await page.setViewportSize({ width: 1440, height: 1000 });
    await capture('moniki', 1440, 1000);
    expect(shots.at(-1)?.background).toBe('rgb(11, 21, 38)'); // #0b1526
    await page.setViewportSize({ width: 375, height: 800 });
    await openDrawer();
    await capture('moniki', 375, 800);
    expect(shots.at(-1)?.background).toBe('rgb(11, 21, 38)');
  }, 300_000);
});
