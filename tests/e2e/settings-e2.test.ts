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

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite installs and loads Playwright browsers from the profile cache.
// Set before playwright is imported (its registry reads the variable on
// import; a static value import would be hoisted past this line).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

/**
 * Card E2 FINAL PROOF: «My account» end to end in Chromium against the
 * shipped bundle. A human flow (login → rename on the fly → personal
 * language → theme tile → sign out the second browser context → password
 * rotation with re-login) runs against a real second session so the
 * sign-out and the password invalidation are observable, not asserted.
 * Four 1280x720 screenshots (light/dark page + dialog + dark page) land in
 * SHOTS with their sha256 printed for the audit. Theme switches go through
 * the account page's own tiles only — never through storage.
 */

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/e2';
const NEW_PASSWORD = 'rotated-' + 'e2e-panther-77';

type LightOrDark = 'monikihell' | 'moniki';

interface ShotRecord {
  name: string;
  theme: string;
  background: string;
  sha256: string;
}

describe('my account end to end (card E2)', () => {
  let env: E2eEnvironment;
  let origin = '';
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let otherContext: BrowserContext | null = null;
  let otherPage: Page | null = null;
  const shots: ShotRecord[] = [];

  const isAccountPut = (response: { url(): string; request(): { method(): string } }): boolean =>
    response.request().method() === 'PUT' && response.url().endsWith('/api/account');
  const isPrefPut = (response: { url(): string; request(): { method(): string } }): boolean =>
    response.request().method() === 'PUT' && response.url().endsWith('/api/me/preferences');
  const isPasswordPost = (r: { url(): string; request(): { method(): string } }): boolean =>
    r.request().method() === 'POST' && r.url().endsWith('/api/account/password');

  /** Opens /settings/account and waits for the filled page. */
  async function openAccount(target: Page): Promise<void> {
    await target.goto(`${origin}/settings/account`, { waitUntil: 'domcontentloaded' });
    await target.waitForSelector('#account-name');
  }

  /** Picks the first tile of the dark/light group on the account page and
   * waits for the provider's persisted PUT (like card E1's pickTheme). */
  async function pickThemeOnAccount(expected: LightOrDark): Promise<void> {
    const group = page.locator('.theme-group').filter({
      has: page.getByRole('heading', {
        level: 2,
        name: expected === 'moniki' ? 'Dark' : 'Light',
        exact: true,
      }),
    });
    await Promise.all([
      page.waitForResponse(isPrefPut),
      group.locator('.theme-tile').first().click(),
    ]);
    await page.waitForFunction((id) => document.documentElement.dataset.theme === id, expected, {
      timeout: 10_000,
    });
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

  beforeAll(async () => {
    await mkdir(SHOTS, { recursive: true });
    env = await openE2eEnvironment();
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-e2');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    page = await context.newPage();
    await login(page, origin, env.world.adminEmail);
  }, 300_000); // cold start (bundle build + chromium) must survive a loaded gate runner

  afterAll(async () => {
    await otherPage?.close().catch(() => undefined);
    await otherContext?.close().catch(() => undefined);
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
    console.log('Screenshots (sha256  path):');
    for (const shot of shots) {
      console.log(`${shot.sha256}  ${join(SHOTS, `${shot.name}.png`)}`);
    }
  });

  it('the account page is filled: avatar, values, sessions, token link', async () => {
    await openAccount(page);
    expect(await page.locator('.account-avatar').innerText()).toBe('EA');
    expect(await page.inputValue('#account-name')).toBe('E2e Admin');
    expect(await page.inputValue('#account-email')).toBe(env.world.adminEmail);
    await page.waitForSelector('.account-sessions__table');
    expect(await page.getByText('This device').count()).toBe(1);
    // The sidebar also links there — count only the page's own link.
    // Card F7 renamed the page to /settings/mcp.
    expect(await page.locator('.account-section a[href="/settings/mcp"]').count()).toBe(1);
    // Light screenshot of the filled page (instance default theme).
    await capture('account-light', 'monikihell');
  }, 120_000);

  it('renaming saves on the fly and survives a reload', async () => {
    await page.fill('#account-name', 'Grace Hopper');
    await Promise.all([page.waitForResponse(isAccountPut), page.locator('#account-name').blur()]);
    await page.getByText('Name saved').waitFor();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#account-name');
    expect(await page.inputValue('#account-name')).toBe('Grace Hopper');
    const row = await env.db
      .selectFrom('users')
      .select('name')
      .where('email', '=', env.world.adminEmail)
      .executeTakeFirstOrThrow();
    expect(row.name).toBe('Grace Hopper');
  }, 120_000);

  it('a personal language is stored and applied on every load', async () => {
    await Promise.all([
      page.waitForResponse(isAccountPut),
      page.selectOption('select[aria-label]', 'en'),
    ]);
    await page.getByText('Language saved').waitFor();
    const row = await env.db
      .selectFrom('users')
      .select('locale')
      .where('email', '=', env.world.adminEmail)
      .executeTakeFirstOrThrow();
    expect(row.locale).toBe('en');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#account-name');
    expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');
    // The select still shows the personal choice after the reload.
    expect(await page.inputValue('select[aria-label]')).toBe('en');
  }, 120_000);

  it('a theme tile paints immediately, survives reload, dark screenshot', async () => {
    await pickThemeOnAccount('moniki');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#account-name');
    await page.waitForFunction(
      () => document.documentElement.dataset.theme === 'moniki',
      undefined,
      { timeout: 10_000 },
    );
    await capture('account-dark', 'moniki');
  }, 120_000);

  it('a second session appears and is signed out from this page', async () => {
    otherContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    otherPage = await otherContext.newPage();
    await login(otherPage, origin, env.world.adminEmail);
    await openAccount(page);
    await page.waitForFunction(
      () => document.querySelectorAll('.account-sessions__table tbody tr').length === 2,
      undefined,
      { timeout: 10_000 },
    );
    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/account/sessions/sign-out-others')),
      page.getByRole('button', { name: 'Sign out other sessions' }).click(),
    ]);
    await page.getByText('One other session signed out').waitFor();
    // The other browser is thrown to the login page on its next request.
    await otherPage.goto(`${origin}/settings/account`, { waitUntil: 'domcontentloaded' });
    await otherPage.waitForURL(/\/login/, { timeout: 10_000 });
    // One row remains: this device.
    await openAccount(page);
    await page.waitForSelector('.account-sessions__table');
    expect(await page.locator('.account-sessions__table tbody tr').count()).toBe(1);
  }, 120_000);

  it('the password dialog rotates the password; the old one no longer works', async () => {
    // A fresh second session (old password) that the rotation must kill.
    await login(otherPage!, origin, env.world.adminEmail);
    await page.getByRole('button', { name: 'Change password', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    await dialog.getByLabel('Current password', { exact: true }).fill(E2E_PASSWORD);
    await dialog.getByLabel('New password', { exact: true }).fill(NEW_PASSWORD);
    await dialog.getByLabel('Repeat new password', { exact: true }).fill('different-pass-1');
    await dialog.getByText('The passwords are not identical').waitFor();
    expect(await dialog.getByRole('button', { name: 'Change password' }).isDisabled()).toBe(true);
    await capture('password-dialog-dark', 'moniki');
    await dialog.getByLabel('Repeat new password', { exact: true }).fill(NEW_PASSWORD);
    await Promise.all([
      page.waitForResponse(isPasswordPost),
      dialog.getByRole('button', { name: 'Change password' }).click(),
    ]);
    await page.getByText('Password changed').waitFor();

    // The acting session stays signed in (the password change only signs out
    // OTHER sessions — like the hint on the page promises).
    await openAccount(page);
    expect(await page.inputValue('#account-name')).toBe('Grace Hopper');
    // …and the session that signed in before the rotation is gone.
    await otherPage!.goto(`${origin}/settings/account`, { waitUntil: 'domcontentloaded' });
    await otherPage!.waitForURL(/\/login/, { timeout: 10_000 });

    // Clearing this browser's cookie proves the rotation itself: the OLD
    // password is rejected while the new one signs in.
    await context.clearCookies();
    await page.goto(`${origin}/settings/account`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(/\/login/, { timeout: 15_000 });
    await page.fill('#login-email', env.world.adminEmail);
    await page.fill('#login-password', E2E_PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForTimeout(600);
    expect(page.url()).toMatch(/\/login/);
    await page.fill('#login-password', NEW_PASSWORD);
    await page.click('button[type="submit"]');
    // The login page honours the saved target: back to the account page.
    await page.waitForURL(/\/settings\/account/, { timeout: 15_000 });
    await openAccount(page);
    expect(await page.inputValue('#account-name')).toBe('Grace Hopper');
    // Personal theme choice survived: pick the light tile again for the
    // final light screenshot through the real picker.
    await pickThemeOnAccount('monikihell');
    await capture('account-relogin-light', 'monikihell');
  }, 120_000);
});
