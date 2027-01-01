import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiToken } from '../../src/server/auth/tokens.js';
import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';
import type { Browser, BrowserContext, Page } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite installs and loads Playwright browsers from the profile cache.
// Set before playwright is imported (its registry reads the variable on
// import; a static value import would be hoisted past this line).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

/**
 * Card V12 end to end: the instance admin turns the folder copy on in
 * Settings > Vaults; the agent writes through MCP and the person edits in
 * the browser — both changes must land in the mirrored folder on disk within
 * five seconds. A rename in the database follows inside the folder. Screens
 * of the switched table and of the document are captured for the review.
 */

const SEED_MD = '# Mirror\n\nFirst paragraph about decks.\n\nSecond paragraph about tides.\n';

/** Calls one MCP tool and JSON-parses the text payload. */
async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = (result.content as { type: string; text?: string }[]).find(
    (part) => part.type === 'text',
  )?.text;
  return {
    result,
    payload: (text === undefined ? {} : JSON.parse(text)) as Record<string, unknown>,
  };
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** Waits until a condition over the mirrored folder holds (card: max 5 s). */
async function waitFor(
  probe: () => Promise<boolean>,
  onTimeout: () => Promise<string>,
  budgetMs = 4900,
): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await probe()) {
      return;
    }
    if (Date.now() - started > budgetMs) {
      throw new Error(await onTimeout());
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
}

describe('vault folder mirror end to end (card V12)', { timeout: 60_000 }, () => {
  let env: E2eEnvironment;
  let origin: string;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let client: Client;
  let mirrorDir = '';
  let vaultId = '';
  let rootId = '';
  const shots: string[] = [];
  const shotDir = join(process.cwd(), 'node_modules', '.cache', 'moniki-v12-shots');

  const vaultFolder = (...segments: string[]): string =>
    join(mirrorDir, env.world.tenantKey, 'Mirror', ...segments);

  /** Names every file below the mirror root plus the state rows. */
  async function describeMirror(): Promise<string> {
    const walk: string[] = [];
    const stack = [mirrorDir];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      for (const item of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = join(dir, item.name);
        walk.push(path.replace(mirrorDir, ''));
        if (item.isDirectory()) {
          stack.push(path);
        }
      }
    }
    const rows = await env.db
      .selectFrom('vault_mirror_state')
      .select(['vault_id', 'enabled', 'status', 'last_error', 'folder_rel'])
      .execute();
    return `mirror did not catch up; tree=${JSON.stringify(walk)} state=${JSON.stringify(rows)}`;
  }

  async function apiPost(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
    const response = await context.request.post(`${origin}${path}`, {
      data: body,
      headers: { 'content-type': 'application/json' },
    });
    return { status: response.status(), body: await response.json().catch(() => null) };
  }

  beforeAll(async () => {
    env = await openE2eEnvironment();
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-v12');
    await buildWebBundle(webDist);
    mirrorDir = await mkdtemp(join(tmpdir(), 'moniki-e2e-mirror-'));
    origin = await env.serve(webDist, { VAULT_MIRROR_DIR: mirrorDir });
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    page = await context.newPage();

    // the e2e admin becomes an instance admin: the switch is instance work
    await env.db
      .updateTable('users')
      .set({ is_instance_admin: true })
      .where('email', '=', env.world.adminEmail)
      .execute();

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

    const vault = await apiPost('/api/vaults', { name: 'Mirror' });
    expect(vault.status).toBeLessThan(400);
    vaultId = String((vault.body as { id?: string }).id ?? '');
    const root = await apiPost(`/api/vaults/${vaultId}/files`, {
      parentId: null,
      name: 'root.md',
      content: SEED_MD,
    });
    expect(root.status).toBeLessThan(400);
    rootId = String((root.body as { id?: string }).id ?? '');

    // an agent token for the MCP leg, same pattern as card V9
    const tenant = await env.db
      .selectFrom('tenants')
      .select(['id'])
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    const admin = await env.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', env.world.adminEmail)
      .executeTakeFirstOrThrow();
    const { token } = await createApiToken(env.db, {
      userId: admin.id,
      tenantId: tenant.id,
      name: 'v12-e2e',
      expiresAt: null,
    });
    client = new Client({ name: 'v12-e2e-client', version: '0.0.0' }, { capabilities: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    mkdirSync(shotDir, { recursive: true });
  }, 420_000);

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown().catch(() => undefined);
    await rm(mirrorDir, { recursive: true, force: true }).catch(() => undefined);
    // V12_SHOTS keeps the screens for the review handoff
    if (process.env.V12_SHOTS === undefined) {
      await rm(shotDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('switches the folder copy on in the table and mirrors the vault', async () => {
    await page.goto(`${origin}/settings/vaults`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.settings-page-title h1', { timeout: 15_000 });
    const box = page.getByRole('checkbox', { name: 'Folder copy' });
    await box.waitFor();
    const toggle = await Promise.all([
      page.waitForResponse(
        (candidate) =>
          candidate.url().endsWith('/api/vaults/mirror') && candidate.request().method() === 'POST',
      ),
      box.click(),
    ]);
    expect(toggle[0].status()).toBe(200);
    // the first pass lands immediately: marker and seeded file on disk
    await waitFor(
      async () => (await readIfExists(vaultFolder('root.md'))) === SEED_MD,
      describeMirror,
    );
    const marker = await readIfExists(vaultFolder('.moniki-mirror.json'));
    expect(marker).toContain(vaultId);
    // the table now renders the state line for the row
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page
      .getByText(/Last copy/)
      .first()
      .waitFor();
    const shot = join(shotDir, 'v12-settings-vaults.png');
    await page.screenshot({ path: shot, fullPage: true });
    shots.push(shot);
  });

  it('mirrors the agent write over MCP within five seconds', async () => {
    const write = await call(client, 'vault_write', {
      vault: 'Mirror',
      path: 'agent.md',
      content: 'written by the agent\n',
    });
    expect(write.result.isError, JSON.stringify(write.payload)).toBeFalsy();
    await waitFor(
      async () => (await readIfExists(vaultFolder('agent.md'))) === 'written by the agent\n',
      describeMirror,
    );
  });

  it('mirrors the human edit in the browser within five seconds', async () => {
    await page.goto(`${origin}/t/${env.world.tenantKey}/v/${vaultId}/${rootId}`, {
      waitUntil: 'domcontentloaded',
    });
    const paragraph = page.locator('.ProseMirror p', { hasText: 'First paragraph about decks.' });
    await paragraph.waitFor();
    await paragraph.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Edited by a person.');
    const saved = page.waitForResponse(
      (candidate) =>
        candidate.url().includes(`/api/vaults/${vaultId}/files`) &&
        candidate.request().method() === 'POST',
    );
    await page.keyboard.press('Control+s');
    await saved;
    await waitFor(
      async () =>
        (await readIfExists(vaultFolder('root.md')))?.includes('Edited by a person.') === true,
      describeMirror,
    );
    const shot = join(shotDir, 'v12-vault-doc.png');
    await page.screenshot({ path: shot, fullPage: true });
    shots.push(shot);
  });

  it('follows a rename inside the mirrored folder', async () => {
    const renamed = await apiPost(`/api/vaults/${vaultId}/nodes/${rootId}/rename`, {
      name: 'renamed.md',
    });
    expect(renamed.status).toBeLessThan(400);
    await waitFor(async () => {
      const gone = (await readIfExists(vaultFolder('root.md'))) === null;
      const here = (await readIfExists(vaultFolder('renamed.md')))?.includes('Edited by a person.');
      return gone && here === true;
    }, describeMirror);
  });

  it('keeps every mirrored file when the switch goes off', async () => {
    await page.goto(`${origin}/settings/vaults`, { waitUntil: 'domcontentloaded' });
    const box = page.getByRole('checkbox', { name: 'Folder copy' });
    await box.waitFor();
    expect(await box.isChecked()).toBe(true);
    await Promise.all([
      page.waitForResponse((candidate) => candidate.url().endsWith('/api/vaults/mirror')),
      box.click(),
    ]);
    const beforeOff = await readIfExists(vaultFolder('renamed.md'));
    // turning off keeps every file that was written before (task 7)
    expect(beforeOff).toContain('Edited by a person.');
    // and a later database change does not reach the folder any more
    const later = await apiPost(`/api/vaults/${vaultId}/files`, {
      parentId: null,
      name: 'after-off.md',
      content: 'not for the folder\n',
    });
    expect(later.status).toBeLessThan(400);
    await new Promise((resolve) => setTimeout(resolve, 2600));
    expect(await readIfExists(vaultFolder('after-off.md'))).toBeNull();
  });
});
