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
import { hashPassword } from '../../src/server/auth/password.js';
import { packFolderZip } from '../../src/web/pages/vaultZip.js';
import { newId, nowMs } from '../../src/server/db/util.js';
import type { Browser, BrowserContext, Page } from 'playwright';

// See settings-e1.test.ts: browsers come from the profile cache.
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

/**
 * Card V6: the "Vaults" page in Settings end to end. A tenant admin turns vaults
 * on for the tenant, creates a vault, imports a small sample ZIP through the
 * check pass, grants a member the role editor and exports the vault as ZIP; the
 * member then signs in and finds neither the menu entry nor the page. Screenshots
 * (light/dark, 1440x900 and 375x800) land in SHOTS for the comparison with
 * docs/spec/design/screens/VaultSettings.dc.html.
 */

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/v6';
const VAULT_NAME = 'Engineering';
const MEMBER_EMAIL = 'v6-member@example.com';
const MEMBER_NAME = 'Research agent';

type LightOrDark = 'monikihell' | 'moniki';

interface ShotRecord {
  name: string;
  theme: string;
  width: number;
  height: number;
  background: string;
  sha256: string;
}

/** The sample archive: two files at the root and one in a subfolder. */
function sampleZip(): Buffer {
  const encode = (text: string): Uint8Array => new Uint8Array(new TextEncoder().encode(text));
  return Buffer.from(
    packFolderZip({
      'README.md': encode('# Sample\n\nFirst file.\n'),
      'notes/meeting.md': encode('# Meeting\n\nSecond file.\n'),
      'notes/ideas.md': encode('# Ideas\n\nThird file.\n'),
    }),
  );
}

describe('Settings > Vaults end to end (card V6)', () => {
  let env: E2eEnvironment;
  let origin = '';
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let memberContext: BrowserContext | null = null;
  let memberRows = 0;
  const shots: ShotRecord[] = [];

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

  /** Theme through the real appearance tiles (see settings-mcp-f7.test.ts). */
  async function pickTheme(expected: LightOrDark, target: Page): Promise<void> {
    await target.goto(`${origin}/settings/appearance`, { waitUntil: 'domcontentloaded' });
    const follow = target.locator('.follow-card input[type="checkbox"]');
    await follow.waitFor();
    const isPrefPut = (candidate: { url(): string; request(): { method(): string } }): boolean =>
      candidate.request().method() === 'PUT' && candidate.url().endsWith('/api/me/preferences');
    if (await follow.isChecked()) {
      await Promise.all([target.waitForResponse(isPrefPut), follow.click()]);
    }
    const tile = target
      .locator('.theme-group')
      .filter({
        has: target.getByRole('heading', {
          level: 2,
          name: expected === 'moniki' ? 'Dark' : 'Light',
          exact: true,
        }),
      })
      .locator('.theme-tile')
      .first();
    await Promise.all([target.waitForResponse(isPrefPut), tile.click()]);
    await target.waitForFunction((id) => document.documentElement.dataset.theme === id, expected, {
      timeout: 10_000,
    });
  }

  async function openVaults(target: Page): Promise<void> {
    await target.goto(`${origin}/settings/vaults`, { waitUntil: 'domcontentloaded' });
    await target.waitForSelector('.settings-page-title h1', { timeout: 15_000 });
  }

  /** Viewport screenshot with theme, size and body background recorded. */
  async function capture(
    name: string,
    theme: LightOrDark,
    width: number,
    height: number,
    target: Page,
  ): Promise<void> {
    await target.setViewportSize({ width, height });
    await target.waitForFunction((id) => document.documentElement.dataset.theme === id, theme);
    const background = await target.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const path = join(SHOTS, `${name}.png`);
    await target.screenshot({ path, fullPage: false });
    const sha256 = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
    console.log(
      `SHOT ${name}: theme=${theme} ${width}x${height} body-background=${background} sha256=${sha256}`,
    );
    shots.push({ name, theme, width, height, background, sha256 });
  }

  function row(name: string) {
    return page.getByRole('row').filter({ hasText: name }).first();
  }

  /** The knob sits on the side the state points to (V6 review finding: the
   * mock moves it right when on via justify-content; the rect comparison is
   * red the moment that CSS rule disappears). */
  async function expectKnobSide(expected: 'left' | 'right'): Promise<void> {
    const geometry = await page.evaluate(() => {
      const track = document.querySelector('.mcp-switch__track');
      const knob = track === null ? null : track.querySelector('.mcp-switch__knob');
      if (track === null || knob === null) {
        throw new Error('switch track or knob missing');
      }
      const t = track.getBoundingClientRect();
      const k = knob.getBoundingClientRect();
      return {
        on: track.classList.contains('mcp-switch__track--on'),
        knobCenter: k.left + k.width / 2,
        trackCenter: t.left + t.width / 2,
      };
    });
    expect(geometry.on).toBe(expected === 'right');
    expect(geometry.knobCenter > geometry.trackCenter).toBe(expected === 'right');
  }

  async function openRowMenu(name: string): Promise<void> {
    await row(name).getByRole('button', { name: 'Actions' }).click();
  }

  beforeAll(async () => {
    await mkdir(SHOTS, { recursive: true });
    env = await openE2eEnvironment();
    // a plain member of the seeded tenant: the page must stay closed for them
    const tenant = await env.db
      .selectFrom('tenants')
      .select(['id'])
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    const memberId = newId();
    await env.db
      .insertInto('users')
      .values({
        id: memberId,
        email: MEMBER_EMAIL,
        name: MEMBER_NAME,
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
        user_id: memberId,
        role: 'user',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();

    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-v6');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    page = await context.newPage();
  }, 420_000); // cold bundle build under a loaded gate runner (see card E2E notes)

  afterAll(async () => {
    await page?.close().catch(() => undefined);
    await memberContext?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
    console.log(`SHOTS total=${shots.length}`, JSON.stringify(shots));
  });

  it('turns vaults on, creates a vault, imports a ZIP, grants editor and exports', async () => {
    await login(page, origin, env.world.adminEmail);
    await pickTheme('monikihell', page);
    await openVaults(page);

    // the switch is off by default: only the switch and its explanation are there
    const switchButton = page.getByRole('switch', { name: 'Use vaults' });
    await expect.poll(async () => switchButton.getAttribute('aria-checked')).toBe('false');
    await expectKnobSide('left');
    expect(await page.getByRole('button', { name: 'New vault' }).count()).toBe(0);

    await waitJson(async () => switchButton.click(), '/api/tenant/settings', 'PUT');
    await page.waitForSelector('.vaults-toolbar');
    await expectKnobSide('right');
    expect(await page.getByRole('button', { name: 'Import folder' }).count()).toBe(1);

    // menu entry sits after Backup in the tenant group
    const menuLabels = await page
      .getByRole('navigation', { name: 'Settings' })
      .locator('a')
      .allTextContents();
    expect(menuLabels.indexOf('Vaults')).toBe(menuLabels.indexOf('Backup') + 1);

    // new vault through the dialog (name only)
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
    await row(VAULT_NAME).waitFor({ timeout: 10_000 });
    expect(await row(VAULT_NAME).locator('td').first().textContent()).toBe('0');

    // import the sample ZIP into that vault: check first, then the write run
    await page.getByRole('button', { name: 'Import folder' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('select').first().selectOption({ label: VAULT_NAME });
    await dialog.locator('.vaults-import__input').first().setInputFiles({
      name: 'sample.zip',
      mimeType: 'application/zip',
      buffer: sampleZip(),
    });
    // the check pass answers with its summary line (files, folders, attachments)
    const checked = await waitJson(
      async () => dialog.getByRole('button', { name: 'Run check' }).click(),
      '/api/vaults/import-check',
      'POST',
    );
    console.log(`CHECK ${checked.status} ${JSON.stringify(checked.body)}`);
    expect(checked.status).toBe(200);
    const checkPanel = dialog.locator('.vaults-import__check');
    await checkPanel.waitFor({ timeout: 20_000 });
    const checkText = (await checkPanel.textContent()) ?? '';
    expect(checkText).toContain('3 files');
    expect(await dialog.locator('.dialog__error').count()).toBe(0);
    await dialog.locator('#import-conflict').selectOption('replace');

    const started = await waitJson(
      async () => dialog.getByRole('button', { name: 'Start import' }).click(),
      '/api/vaults/import?',
      'POST',
    );
    console.log(`IMPORT ${started.status} ${JSON.stringify(started.body)}`);
    expect(started.status).toBe(200);
    await dialog.getByRole('heading', { name: 'Report' }).waitFor({ timeout: 30_000 });
    const reportText = (await dialog.locator('.vaults-import__counts').last().textContent()) ?? '';
    console.log(`REPORT ${JSON.stringify(reportText)}`);
    expect(reportText).toContain('Files: 3');
    await dialog.getByRole('button', { name: 'Done' }).click();

    // the table now counts the imported files (2 files + 1 in a subfolder)
    await expect
      .poll(async () => row(VAULT_NAME).locator('td').first().textContent(), { timeout: 15_000 })
      .toBe('3');

    // grant the member the role editor
    await openRowMenu(VAULT_NAME);
    await page.getByRole('menuitem', { name: 'Manage access' }).click();
    await dialog.waitFor();
    await dialog.getByLabel('User or group').selectOption({ label: MEMBER_NAME });
    await dialog.getByLabel('Role').selectOption('editor');
    const granted = await waitJson(
      async () => dialog.getByRole('button', { name: 'Add' }).click(),
      '/api/permissions/vault/',
      'PUT',
    );
    expect(granted.status).toBe(200);
    // the list refetches asynchronously after the PUT — poll, do not count blind
    await expect
      .poll(
        async () => dialog.locator('.vaults-grants__row').filter({ hasText: MEMBER_NAME }).count(),
        { timeout: 10_000 },
      )
      .toBe(1);
    memberRows = 1;
    // the dialog itself never submits; it closes on Escape
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });

    // the agents column shows the granted user
    await expect
      .poll(async () => row(VAULT_NAME).locator('td').nth(1).textContent(), { timeout: 15_000 })
      .toContain(MEMBER_NAME);

    // screenshots of the filled page (light, both viewports)
    await capture('vaults-light-1440', 'monikihell', 1440, 900, page);
    await capture('vaults-light-375', 'monikihell', 375, 800, page);

    // export answers with a real archive
    await page.setViewportSize({ width: 1440, height: 900 });
    await openRowMenu(VAULT_NAME);
    const exported = await waitJson(
      async () => page.getByRole('menuitem', { name: 'Export' }).click(),
      '/api/vaults/export',
      'POST',
    );
    expect(exported.status).toBe(200);
    const archive = exported.body as { files: number; bytes: number; downloadUrl: string };
    expect(archive.files).toBe(3);
    expect(archive.bytes).toBeGreaterThan(0);
    expect(archive.downloadUrl).toContain('/api/backup/download/');

    // dark theme, both viewports
    await pickTheme('moniki', page);
    await openVaults(page);
    await capture('vaults-dark-1440', 'moniki', 1440, 900, page);
    await capture('vaults-dark-375', 'moniki', 375, 800, page);
  }, 240_000);

  it('deleting asks and moves the vault to the trash, where restore brings it back', async () => {
    await openVaults(page);
    await row(VAULT_NAME).waitFor({ timeout: 10_000 });
    await openRowMenu(VAULT_NAME);
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const confirmed = page.getByText(`“${VAULT_NAME}” moves to the vault trash.`);
    await confirmed.waitFor();
    const trashed = await waitJson(
      async () => page.getByRole('button', { name: 'Delete' }).click(),
      `/api/vaults/`,
      'DELETE',
    );
    expect(trashed.status).toBe(200);
    await page.getByRole('heading', { level: 2, name: 'Trash' }).waitFor({ timeout: 10_000 });
    await row(VAULT_NAME).waitFor({ timeout: 10_000 });

    await openRowMenu(VAULT_NAME);
    await waitJson(
      async () => page.getByRole('menuitem', { name: 'Restore' }).click(),
      '/restore',
      'POST',
    );
    await page.getByRole('heading', { level: 2, name: 'Trash' }).waitFor({ state: 'detached' });
  }, 120_000);

  it('hides the entry and the page from a plain member', async () => {
    // own context: a second page in `context` would still carry the admin session
    memberContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const memberPage = await memberContext.newPage();
    await memberPage.goto(`${origin}/login`, { waitUntil: 'domcontentloaded' });
    await memberPage.fill('#login-email', MEMBER_EMAIL);
    await memberPage.fill('#login-password', E2E_PASSWORD);
    await memberPage.click('button[type="submit"]');
    await memberPage.waitForURL(/\/t\//, { timeout: 15_000 });

    await memberPage.goto(`${origin}/settings`, { waitUntil: 'domcontentloaded' });
    const labels = await memberPage
      .getByRole('navigation', { name: 'Settings' })
      .locator('a')
      .allTextContents();
    expect(labels).not.toContain('Vaults');

    await memberPage.goto(`${origin}/settings/vaults`, { waitUntil: 'domcontentloaded' });
    await memberPage.waitForURL(/\/settings\/appearance/, { timeout: 15_000 });
    expect(await memberPage.locator('.vaults-toolbar').count()).toBe(0);
    await memberPage.close();
  }, 120_000);
});
