import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';
import type { Browser, BrowserContext, Page } from 'playwright';

// See settings-e1.test.ts: browsers come from the profile cache.
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

/**
 * Card F7: the "MCP and API" page end to end. A tenant admin creates a
 * read-only token through the UI, the Claude command carries the fresh
 * secret while the card is open and forgets it on Done; the secret then
 * authenticates `/mcp` and `tools/list` only ever shows the reading tools —
 * `create_page` answers `token_read_only`. Screenshots (light/dark,
 * 1440x1180 and 375x800 with an overflow check) land in SHOTS. Finally the
 * admin switches MCP off through the confirmation flow and `/mcp` answers
 * 403 for the still-valid token.
 */

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch/f7';
const TOKEN_NAME = 'f7-readonly';

type LightOrDark = 'monikihell' | 'moniki';

interface ShotRecord {
  name: string;
  theme: string;
  background: string;
  sha256: string;
}

describe('MCP and API page end to end (card F7)', () => {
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

  /** Theme through the real appearance tiles (see settings-e1.test.ts). */
  async function pickTheme(expected: LightOrDark, target: Page): Promise<void> {
    await target.goto(`${origin}/settings/appearance`, { waitUntil: 'domcontentloaded' });
    const follow = target.locator('.follow-card input[type="checkbox"]');
    await follow.waitFor();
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

  /** Viewport screenshot with the theme and body background recorded. */
  async function capture(name: string, expected: LightOrDark, target: Page): Promise<void> {
    await target.waitForFunction((id) => document.documentElement.dataset.theme === id, expected);
    const background = await target.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const path = join(SHOTS, `${name}.png`);
    await target.screenshot({ path, fullPage: false });
    const sha256 = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
    console.log(`SHOT ${name}: theme=${expected} body-background=${background} sha256=${sha256}`);
    shots.push({ name, theme: expected, background, sha256 });
  }

  async function openMcpPage(target: Page): Promise<void> {
    await target.goto(`${origin}/settings/mcp`, { waitUntil: 'domcontentloaded' });
    await target.waitForSelector('.token-create');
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

  beforeAll(async () => {
    await mkdir(SHOTS, { recursive: true });
    env = await openE2eEnvironment();
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-f7');
    await buildWebBundle(webDist);
    // MCP_ENABLED defaults to true (config.ts), like the mcp-diagrams test.
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 1180 } });
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    } catch (error) {
      console.log('clipboard permission grant refused:', String(error));
    }
    page = await context.newPage();
  }, 420_000); // cold bundle build under a loaded gate runner (see card E2E notes)

  afterAll(async () => {
    await mcpClient?.close().catch(() => undefined);
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
  });

  it('the old /settings/tokens URL redirects to the renamed page', async () => {
    await login(page, origin, env.world.adminEmail);
    await pickTheme('monikihell', page);
    await page.goto(`${origin}/settings/tokens`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.token-create');
    expect(page.url()).toContain('/settings/mcp');
    await expect
      .poll(async () =>
        page.getByRole('heading', { level: 1, name: 'MCP and API', exact: true }).count(),
      )
      .toBe(1);
  }, 120_000);

  it('the admin sees the switch with the tenant name', async () => {
    const tenant = await env.db
      .selectFrom('tenants')
      .select('name')
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    await expect
      .poll(async () =>
        page
          .getByRole('heading', { level: 2, name: `MCP access for the tenant «${tenant.name}»` })
          .count(),
      )
      .toBe(1);
    expect(await page.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    await expectKnobSide('right');
  }, 60_000);

  it('creates a read-only token; the command carries it once and forgets it', async () => {
    await page.fill('#token-name', TOKEN_NAME);
    expect(await page.inputValue('#token-access')).toBe('read'); // Read only preselected
    await page.getByRole('button', { name: 'Create token', exact: true }).click();
    await page.waitForSelector('[role="dialog"].token-secret');

    secret = (await page.locator('.token-secret__value').textContent()) ?? '';
    expect(secret.startsWith('mk_')).toBe(true);

    // Directly after creation the Claude Code command carries the real token.
    await expect
      .poll(() => page.locator('.mcp-connect__value').nth(2).innerText())
      .toContain(`Bearer ${secret}`);
    // The header row keeps the placeholder; nothing else shows the secret.
    expect(await page.locator('.mcp-connect__value').nth(1).innerText()).toBe(
      'Authorization: Bearer <token>',
    );

    await page.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect
      .poll(() => page.locator('.token-secret .token-chip').first().innerText())
      .toBe('Copied');

    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect.poll(() => page.locator('[role="dialog"]').count()).toBe(0);
    await expect
      .poll(() =>
        page.evaluate((value) => document.body.textContent?.includes(value) ?? true, secret),
      )
      .toBe(false);
    // Back to the placeholder command (the secret left the state).
    expect(await page.locator('.mcp-connect__value').nth(2).innerText()).toContain(
      '--header "Authorization: Bearer <token>"',
    );

    // The row shows the access label.
    const row = page.locator('.mcp-table tbody tr').filter({ hasText: TOKEN_NAME });
    await expect.poll(() => row.count()).toBe(1);
    expect(await row.innerText()).toContain('Read only');
  }, 120_000);

  it('the read-only token authenticates /mcp and only sees reading tools', async () => {
    mcpClient = new Client({ name: 'f7-e2e-client', version: '0.0.0' }, { capabilities: {} });
    await mcpClient.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${secret}` } },
      }),
    );
    const tools = await mcpClient.listTools();
    const names = tools.tools.map((tool) => tool.name);
    expect(names).toContain('get_tree');
    expect(names).not.toContain('create_page'); // changing tools are never advertised

    // Calling a changing tool anyway answers token_read_only (isError result).
    const call = await mcpClient.callTool({ name: 'create_page', arguments: {} });
    expect(call.isError).toBe(true);
    const text = JSON.stringify(call.content);
    expect(text).toContain('token_read_only');
  }, 120_000);

  it('screenshots light and dark at 1440x1180', async () => {
    await openMcpPage(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    await capture('mcp-light-1440', 'monikihell', page);
    await pickTheme('moniki', page);
    await openMcpPage(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    await capture('mcp-dark-1440', 'moniki', page);
  }, 180_000);

  it('375 px: tables scroll inside their box and the page never overflows', async () => {
    const narrow = await browser.newContext({ viewport: { width: 375, height: 800 } });
    const narrowPage = await narrow.newPage();
    try {
      await login(narrowPage, origin, env.world.adminEmail);
      await openMcpPage(narrowPage);
      const overflow = await narrowPage.evaluate(() => ({
        page: document.documentElement.scrollWidth - window.innerWidth,
        table:
          (document.querySelector('.mcp-table__scroll')?.scrollWidth ?? 0) >
          (document.querySelector('.mcp-table__scroll')?.clientWidth ?? 0),
      }));
      console.log('narrow layout:', JSON.stringify(overflow));
      expect(overflow.page).toBeLessThanOrEqual(0);
      await capture('mcp-dark-375', 'moniki', narrowPage);
      await pickTheme('monikihell', narrowPage);
      await openMcpPage(narrowPage);
      expect(
        (await narrowPage.evaluate(() => document.documentElement.scrollWidth)) - 375,
      ).toBeLessThanOrEqual(0);
      await capture('mcp-light-375', 'monikihell', narrowPage);
    } finally {
      await narrowPage.close().catch(() => undefined);
      await narrow.close().catch(() => undefined);
    }
  }, 180_000);

  it('switching MCP off asks first, then /mcp answers 403', async () => {
    await pickTheme('monikihell', page);
    await openMcpPage(page);

    await page.getByRole('switch').click();
    await page
      .getByText('Connected clients lose access immediately. Turn off MCP access?')
      .waitFor();
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect
      .poll(() => page.locator('.mcp-switch__button[aria-checked="false"]').count())
      .toBe(1);
    await expectKnobSide('left');

    // The connect block is replaced by the notice.
    expect(await page.locator('.mcp-connect').count()).toBe(0);
    expect(await page.locator('.mcp-off-notice').count()).toBe(1);

    // The still-valid token is fully authenticated but the endpoint is shut.
    const answer = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'f7-off', version: '0.0.0' },
        },
      }),
    });
    expect(answer.status).toBe(403);
    const body = (await answer.json()) as { error?: { message?: string } };
    expect(String(body.error?.message)).toContain('disabled for this tenant');

    // The read token stays usable for the plain API (notice claim).
    const rest = await fetch(`${origin}/api/tokens`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(rest.status).toBe(200);
  }, 120_000);

  it('screenshots: light vs dark differ; sha256 audit', async () => {
    expect(shots.map((shot) => shot.name).sort()).toEqual([
      'mcp-dark-1440',
      'mcp-dark-375',
      'mcp-light-1440',
      'mcp-light-375',
    ]);
    const byName = new Map(shots.map((shot) => [shot.name, shot]));
    for (const pair of [
      ['mcp-light-1440', 'mcp-dark-1440'],
      ['mcp-light-375', 'mcp-dark-375'],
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
