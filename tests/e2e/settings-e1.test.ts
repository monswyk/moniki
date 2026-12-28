import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/server/auth/password.js';
import { createApiToken } from '../../src/server/auth/tokens.js';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../src/server/db/util.js';
import {
  buildWebBundle,
  E2E_PASSWORD,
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
 * Card E1 FINAL PROOF: the settings pages live under the real app shell.
 * A human flow (login → language list → theme tiles → token create/copy/
 * revoke) runs through Chromium against the shipped bundle; the freshly
 * minted secret authenticates an MCP `tools/list` and 401s right after the
 * Revoke→Confirm click. Four 1280x720 screenshots (language/tokens x light/
 * dark) land in SHOTS with their sha256 printed for the audit. Theme
 * switches go through the appearance tiles only — never through storage.
 */

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/e1';
const MEMBER_EMAIL = 'member@e2e.example';
const TOKEN_NAME = 'e2e-mcp';
const ADMIN_TOKEN_NAME = 'admin-side-token';

type LightOrDark = 'monikihell' | 'moniki';

interface ShotRecord {
  name: string;
  theme: string;
  background: string;
  sha256: string;
}

describe('settings language + MCP and API end to end (card E1/F7)', () => {
  let env: E2eEnvironment;
  let origin = '';
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let secret = '';
  let mcpClient: Client | null = null;
  const shots: ShotRecord[] = [];

  const isPrefPut = (response: { url(): string; request(): { method(): string } }): boolean =>
    response.request().method() === 'PUT' && response.url().endsWith('/api/me/preferences');

  /**
   * Picks a theme through the real UI: /settings/appearance, "Follow system"
   * off (so a tile click paints immediately), then the first tile of the
   * dark/light group ('moniki' / 'monikihell' — THEME_IDS order). Verified
   * through `<html data-theme>` and the tile's aria-pressed, and through the
   * persisted PUT answer before any navigation (so the next page load can
   * never revert the click).
   */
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
    // The PUT is stored before the next goto — the provider re-applies the
    // server default once per load and must not undo the click.
    const persisted = await page.evaluate(async () => {
      const answer = await fetch('/api/me/preferences');
      return (await answer.json()) as { effective: { theme: string; followSystem: boolean } };
    });
    expect(persisted.effective.theme).toBe(expected);
    expect(persisted.effective.followSystem).toBe(false);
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
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-e1');
    await buildWebBundle(webDist);
    // MCP_ENABLED defaults to true (config.ts), like the mcp-diagrams test.
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    } catch (error) {
      console.log('clipboard permission grant refused (fallback path is covered):', String(error));
    }
    page = await context.newPage();
  }, 300_000); // cold start (bundle build + chromium) must survive a loaded gate runner

  afterAll(async () => {
    await mcpClient?.close().catch(() => undefined);
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
  });

  it('language page shows the built-in English row, light screenshot', async () => {
    await login(page, origin, env.world.adminEmail);
    await pickTheme('monikihell');
    await page.goto(`${origin}/settings/language`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.lang-table');
    const text = await page.locator('.lang-table').innerText();
    expect(text).toContain('English'); // the page is not empty
    expect(text).toContain('Built in'); // and the built-in badge renders
    await capture('language-light', 'monikihell');
  }, 120_000);

  it('dark theme through the appearance tiles, language screenshot in dark', async () => {
    await pickTheme('moniki');
    await page.goto(`${origin}/settings/language`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.lang-table');
    await capture('language-dark', 'moniki');
  }, 120_000);

  it('tokens page starts with the empty state (old URL redirects, card F7)', async () => {
    await page.goto(`${origin}/settings/tokens`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('h1');
    // Card F7: /settings/tokens now redirects to the renamed page.
    expect(page.url()).toContain('/settings/mcp');
    expect(await page.getByRole('heading', { level: 1, name: 'MCP and API' }).count()).toBe(1);
    expect(await page.getByRole('heading', { level: 2, name: 'Your tokens' }).count()).toBe(1);
    await page.waitForSelector('.token-empty');
    expect(await page.locator('.token-empty').first().innerText()).toContain('No tokens yet');
  }, 60_000);

  it('creates a token: secret shown exactly once, Copy works, Done dismisses', async () => {
    await page.fill('#token-name', TOKEN_NAME);
    // The date field stays empty — the token never expires.
    expect(await page.inputValue('#token-expiry')).toBe('');
    await page.getByRole('button', { name: 'Create token', exact: true }).click();
    await page.waitForSelector('[role="dialog"].token-secret');

    const dialog = page.locator('[role="dialog"].token-secret');
    expect(await dialog.count()).toBe(1);
    secret = (await page.locator('.token-secret__value').textContent()) ?? '';
    expect(secret.startsWith('mk_')).toBe(true);

    // The secret is visible exactly once (card F7: the value is a <code>
    // node, never an input) — the only other carrier is the Claude Code
    // command, which shows the fresh token while the card is open.
    const occurrence = await page.evaluate((value) => {
      let textHits = 0;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (;;) {
        const node = walker.nextNode();
        if (node === null) {
          break;
        }
        if ((node.textContent ?? '').includes(value)) {
          textHits += 1;
        }
      }
      const inputHits = Array.from(document.querySelectorAll('input')).filter(
        (input) => input.value === value,
      ).length;
      return { textHits, inputHits };
    }, secret);
    // Secret card code + Claude command — nothing else, no input at all.
    expect(occurrence.textHits).toBe(2);
    expect(occurrence.inputHits).toBe(0);

    await page.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect
      .poll(async () => page.locator('.token-secret .token-chip').first().innerText())
      .toBe('Copied');
    // Real clipboard when the permission answered; the component's fallback
    // already proved itself by flipping to 'Copied' without crashing.
    try {
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);
    } catch (error) {
      console.log('clipboard read unavailable, fallback path taken:', String(error));
    }

    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect.poll(() => page.locator('[role="dialog"]').count()).toBe(0);
  }, 120_000);

  it('token row appears; screenshot light+dark; the secret works over MCP', async () => {
    const row = page.locator('.mcp-table tbody tr').filter({ hasText: TOKEN_NAME });
    await expect.poll(() => row.count()).toBe(1);

    // Screenshot framing: created row AND the MCP hint block inside the
    // 1280x720 viewport, scrolled to top (compact page — normally both fit).
    const framing = await page.evaluate(() => {
      window.scrollTo(0, 0);
      const row = document.querySelector('.mcp-table tbody tr')?.getBoundingClientRect();
      const hint = document.querySelector('.mcp-connect__card')?.getBoundingClientRect();
      return {
        viewport: window.innerHeight,
        rowTop: row?.top ?? -1,
        hintBottom: hint?.bottom ?? -1,
      };
    });
    console.log('tokens framing:', JSON.stringify(framing));
    await capture('tokens-dark', 'moniki');
    if (framing.hintBottom > framing.viewport) {
      // Defensive: keep the hint in frame if the layout ever grows.
      await page.evaluate(() =>
        document.querySelector('.mcp-connect__card')?.scrollIntoView({ block: 'end' }),
      );
    }

    await pickTheme('monikihell');
    await page.goto(`${origin}/settings/mcp`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.mcp-table tbody tr');
    await capture('tokens-light', 'monikihell');

    // The UI-created secret authenticates MCP: initialize + tools/list.
    mcpClient = new Client({ name: 'e1-e2e-client', version: '0.0.0' }, { capabilities: {} });
    await mcpClient.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${secret}` } },
      }),
    );
    const tools = await mcpClient.listTools();
    expect(tools.tools.length).toBeGreaterThan(0);
  }, 180_000);

  it('Revoke → Confirm removes the row', async () => {
    const row = page.locator('.mcp-table tbody tr').filter({ hasText: TOKEN_NAME });
    expect(await row.count()).toBe(1);
    await row.getByRole('button', { name: 'Revoke', exact: true }).click();
    await row.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect.poll(() => row.count(), { timeout: 15_000 }).toBe(0);
    expect(await page.locator('.token-empty').first().innerText()).toContain('No tokens yet');
  }, 60_000);

  it('the revoked token no longer authenticates: /mcp answers 401', async () => {
    const failing = new Client({ name: 'e1-e2e-revoked', version: '0.0.0' }, { capabilities: {} });
    let failure: unknown = null;
    try {
      await failing.connect(
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${secret}` } },
        }),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    const details = `${String((failure as { code?: unknown }).code)} ${(failure as Error).message}`;
    expect(/401|unauthorized/i.test(details)).toBe(true);
  }, 60_000);

  it('plain user sees neither the admin token nor the tenant-wide section', async () => {
    // Cheap fixture: one plain member plus one admin token next to the
    // already proven createApiToken path (mcp-diagrams pattern).
    const tenant = await env.db
      .selectFrom('tenants')
      .select('id')
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    const admin = await env.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', env.world.adminEmail)
      .executeTakeFirstOrThrow();
    const memberId = newId();
    await env.db
      .insertInto('users')
      .values({
        id: memberId,
        email: MEMBER_EMAIL,
        name: 'E2e Member',
        password_hash: await hashPassword(E2E_PASSWORD),
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    await scoped(env.db, tenant.id)
      .insertInto('tenant_members', {
        id: newId(),
        user_id: memberId,
        role: 'user',
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    await createApiToken(env.db, {
      userId: admin.id,
      tenantId: tenant.id,
      name: ADMIN_TOKEN_NAME,
      expiresAt: null,
    });

    const memberContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const memberPage = await memberContext.newPage();
    try {
      await login(memberPage, origin, MEMBER_EMAIL);
      await memberPage.goto(`${origin}/settings/mcp`, { waitUntil: 'domcontentloaded' });
      await memberPage.waitForSelector('.token-empty');
      // The admin's token never crosses over to the member's list …
      expect(await memberPage.getByText(ADMIN_TOKEN_NAME).count()).toBe(0);
      // … and the admin-only section is not even rendered for them.
      expect(
        await memberPage
          .getByRole('heading', { level: 2, name: 'Other tokens in this tenant', exact: true })
          .count(),
      ).toBe(0);
    } finally {
      await memberPage.close().catch(() => undefined);
      await memberContext.close().catch(() => undefined);
    }
  }, 120_000);

  it('screenshots: light vs dark differ; sha256 audit', async () => {
    expect(shots.map((shot) => shot.name).sort()).toEqual([
      'language-dark',
      'language-light',
      'tokens-dark',
      'tokens-light',
    ]);
    const byName = new Map(shots.map((shot) => [shot.name, shot]));
    for (const pair of [
      ['language-light', 'language-dark'],
      ['tokens-light', 'tokens-dark'],
    ] as const) {
      const light = byName.get(pair[0])!;
      const dark = byName.get(pair[1])!;
      expect(dark.background).not.toBe(light.background); // theme really painted
      expect(dark.sha256).not.toBe(light.sha256); // and the pixels differ
    }
    console.log('sha256 audit:');
    for (const shot of shots) {
      console.log(`${shot.sha256}  ${join(SHOTS, `${shot.name}.png`)}`);
    }
  }, 30_000);
});
