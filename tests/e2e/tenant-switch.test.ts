/**
 * Real-browser checks for card F2 (tenant selector dropdown). Same stack as
 * the tree e2e suite (isolated dev schema per rule u, real app, built SPA
 * bundle). The seeded admin starts in the single world tenant; a second
 * tenant plus membership is inserted after login so the header selector
 * gains rows. Asserts: the dropdown replaces the /select-tenant trip — the
 * switch calls auth.selectTenant, the tree shows the other tenant's
 * content, the URL is /t/<key> and no request after the menu is open ever
 * hits /select-tenant — plus the page-screen header measures (search
 * 320 px, menu 248 px, right-aligned, top bar 56 px) and a
 * horizontal-overflow-free top bar at 375 px. Screenshots with the open
 * menu (dark/light, 1440x900 and 375x800) land under
 * node_modules/.cache/moniki-f2-screens for the card attachment.
 */
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Browser, Locator, Page } from 'playwright';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../src/server/db/util.js';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite loads Playwright browsers from the profile cache. Set before
// playwright is imported (its registry reads the variable on import).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

import {
  buildWebBundle,
  E2E_PASSWORD,
  openE2eEnvironment,
  type E2eEnvironment,
} from './harness.js';

const SCREENSHOT_DIR = join(process.cwd(), 'node_modules', '.cache', 'moniki-f2-screens');

/** The second membership, inserted after login so the session keeps alpha. */
const SECOND_TENANT = { key: 'omega', name: 'Omega Works', org: 'Omega Org' };

let webDist = '';
let browser: Browser;
let env: E2eEnvironment;
let origin = '';
const visits: string[] = [];

/** Grants the seeded admin a second tenant holding one recognizable org. */
async function seedSecondTenant(): Promise<void> {
  const admin = await env.db
    .selectFrom('users')
    .select(['id'])
    .where('email', '=', env.world.adminEmail.toLowerCase())
    .executeTakeFirstOrThrow();
  const tenantId = newId();
  await env.db
    .insertInto('tenants')
    .values({
      id: tenantId,
      key: SECOND_TENANT.key,
      name: SECOND_TENANT.name,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(env.db, tenantId)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: admin.id,
      role: 'admin',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(env.db, tenantId)
    .insertInto('organizations', {
      id: newId(),
      key: 'omega-org',
      name: SECOND_TENANT.org,
      position: 0,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

/**
 * Submits the login form without assuming a landing route: once the account
 * holds two memberships the guard may legitimately land on the tenant
 * picker (spec 10 §8), so ensureInWorld decides where to go from there.
 */
async function signIn(page: Page): Promise<void> {
  await page.goto(`${origin}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('#login-email', env.world.adminEmail);
  await page.fill('#login-password', E2E_PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL(/\/(t\/|select-tenant)/, { timeout: 15_000 });
}

async function openPage(
  width = 1440,
  height = 900,
): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  page.on('request', (request) => visits.push(request.url()));
  return { page, close: () => context.close() };
}

const tenantTrigger = (page: Page) =>
  page.getByRole('button', { name: `Tenant ${env.world.tenantKey}` });

/**
 * After a login whose session has no selected tenant the guard shows the
 * picker (spec 10 §8 — the one case /select-tenant remains for). Enter the
 * world tenant through it when that happens.
 */
async function ensureInWorld(page: Page): Promise<void> {
  if (page.url().includes('/select-tenant')) {
    await page.getByRole('button', { name: `Tenant ${env.world.tenantKey}` }).click();
    await page.waitForURL(/\/t\//);
  }
  // SPA navigation resolves on pushState, before React has committed the
  // new route — wait for the shell itself, not just the URL.
  await page.waitForSelector('.tenant-select__trigger', { timeout: 15_000 });
}

async function openTenantMenu(page: Page): Promise<Locator> {
  await tenantTrigger(page).click();
  const menu = page.getByRole('menu', { name: 'Tenant' });
  await menu.waitFor();
  return menu;
}

/** Poll a locator attribute with plain vitest (no playwright matchers here). */
async function attrIs(locator: Locator, attribute: string, value: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    if ((await locator.getAttribute(attribute)) === value) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`expected ${attribute}="${value}" but found a different value`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function screenshot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(SCREENSHOT_DIR, `${name}.png`) });
}

/** Put the page into a known theme through the header toggle (screenshots
 * must not depend on which theme the browser profile prefers). */
async function ensureTheme(page: Page, theme: 'moniki' | 'monikihell'): Promise<void> {
  const current = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
  if (current !== theme) {
    await toggleTheme(page);
  }
}

/** Click the header theme toggle and wait until the theme actually flips. */
async function toggleTheme(page: Page): Promise<void> {
  const before = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
  await page.getByRole('button', { name: 'Switch between light and dark theme' }).click();
  await page.waitForFunction(
    (previous) => document.documentElement.dataset.theme !== previous,
    before,
  );
}

beforeAll(async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  // Own output directory: parallel e2e files must not rebuild over each other.
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-f2');
  await buildWebBundle(webDist);
  browser = await chromium.launch();
  env = await openE2eEnvironment();
  origin = await env.serve(webDist);
}, 420_000);

afterAll(async () => {
  await browser?.close();
  await env?.shutdown();
});

describe('tenant selector dropdown (card F2)', () => {
  test('opens the menu, switches tenants without visiting /select-tenant', async () => {
    const { page, close } = await openPage();
    await signIn(page);
    await seedSecondTenant();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await ensureInWorld(page);
    // Deterministic theme for the dark screenshot.
    await ensureTheme(page, 'moniki');

    // Header order per the page screen: search, selector, theme, avatar.
    const header = page.locator('.app-topbar');
    const measures = await header.evaluate((bar) => {
      const box = (selector: string) => {
        const element = bar.querySelector<HTMLElement>(selector);
        if (element === null) {
          throw new Error(`missing ${selector}`);
        }
        return element.getBoundingClientRect();
      };
      const topbar = bar.getBoundingClientRect();
      return {
        topbarHeight: topbar.height,
        search: box('.topbar-search'),
        trigger: box('.tenant-select__trigger'),
        theme: box('.app-topbar__icon[aria-label*="theme" i]'),
        avatar: box('.app-topbar__avatar'),
      };
    });
    expect(Math.round(measures.search.width)).toBe(320);
    expect(measures.trigger.left).toBeGreaterThanOrEqual(measures.search.right);
    expect(measures.theme.left).toBeGreaterThanOrEqual(measures.trigger.right);
    expect(measures.avatar.left).toBeGreaterThanOrEqual(measures.theme.right);
    expect(measures.topbarHeight).toBe(56);

    await openTenantMenu(page);
    const menuBox = await page.getByRole('menu', { name: 'Tenant' }).evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const trigger = document.querySelector('.tenant-select')!.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        width: rect.width,
        right: rect.right,
        triggerRight: trigger.right,
        top: rect.top,
        triggerBottom: trigger.bottom,
        overflowY: style.overflowY,
      };
    });
    expect(Math.round(menuBox.width)).toBe(248);
    expect(Math.abs(menuBox.right - menuBox.triggerRight)).toBeLessThan(2);
    expect(menuBox.top).toBeGreaterThanOrEqual(menuBox.triggerBottom);
    expect(menuBox.overflowY).toBe('auto');
    // Current row is the checked radio, the other tenant is offered.
    await attrIs(
      page.getByRole('menuitemradio', { name: `Tenant ${env.world.tenantKey}` }),
      'aria-checked',
      'true',
    );
    await attrIs(
      page.getByRole('menuitemradio', { name: SECOND_TENANT.name }),
      'aria-checked',
      'false',
    );
    await screenshot(page, 'open-dark-1440');

    // Theme toggle keeps its place and behaviour (task 7): it still flips.
    await page.keyboard.press('Escape');
    await toggleTheme(page);
    await openTenantMenu(page);
    await screenshot(page, 'open-light-1440');

    // Switch: from here no request may hit /select-tenant (task 3/6).
    const marker = visits.length;
    await page.getByRole('menuitemradio', { name: SECOND_TENANT.name }).click();
    await page.waitForURL(/\/t\/omega$/);
    // The tree reloads against the new tenant (caches were cleared).
    await page.getByRole('treeitem', { name: SECOND_TENANT.org }).waitFor({ timeout: 15_000 });
    expect(page.url()).toContain('/t/omega');
    expect(visits.slice(marker).some((url) => url.includes('/select-tenant'))).toBe(false);

    // The header selector now shows the new tenant.
    await page.getByRole('button', { name: SECOND_TENANT.name }).waitFor();
    await close();
  }, 180_000);

  test('stays overflow-free at 375 px and keeps the menu inside the viewport', async () => {
    const { page, close } = await openPage(375, 800);
    await signIn(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await ensureInWorld(page);

    const state = await page.evaluate(() => {
      const trigger = document.querySelector<HTMLElement>('.tenant-select__trigger');
      const name = document.querySelector<HTMLElement>('.app-topbar .app-topbar__brand');
      const chevron = trigger?.querySelector('svg') ?? null;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        triggerLabel: trigger?.getAttribute('aria-label') ?? '',
        nameVisible: name !== null && getComputedStyle(name).display !== 'none',
        chevronHidden: chevron === null || getComputedStyle(chevron).display === 'none',
      };
    });
    expect(state.scrollWidth).toBe(state.clientWidth); // no horizontal overflow
    expect(state.triggerLabel).toBe(`Tenant ${env.world.tenantKey}`);
    expect(state.nameVisible).toBe(false);
    expect(state.chevronHidden).toBe(true);

    await ensureTheme(page, 'moniki');
    await openTenantMenu(page);
    const box = await page.getByRole('menu', { name: 'Tenant' }).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(375);
    await screenshot(page, 'open-dark-375');
    await page.keyboard.press('Escape');
    await toggleTheme(page);
    await openTenantMenu(page);
    await screenshot(page, 'open-light-375');
    await close();
  }, 180_000);
});
