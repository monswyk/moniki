import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiToken } from '../../src/server/auth/tokens.js';
import {
  buildWebBundle,
  expectRow,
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
 * Card V9 end to end: a person edits a vault file in Chromium while an agent
 * writes to the same file through MCP. A clean editor adopts the foreign text
 * live (changed blocks flash, the page bar names the author); a dirty editor
 * merges per block: different blocks merge silently, the same block keeps the
 * foreign text and offers the own text above it with "Use mine" / "Discard".
 * A file deleted underneath the open document offers Restore and Copy. Every
 * assertion of "without a reload" rides on a window flag set before the
 * foreign write.
 */

const SEED_MD =
  '# Live\n\nFirst paragraph about ships.\n\nSecond paragraph about stars.\n\nThird paragraph about ports.\n';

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

describe('vault live channel end to end (card V9)', () => {
  let env: E2eEnvironment;
  let origin: string;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let client: Client;
  let vaultId = '';
  let liveId = '';
  let doomedId = '';

  /** Autosave holds: while `holdNextSave` is armed, the first POST of the
   * document is parked inside the route handler so the MCP write provably
   * lands first; resolving `releaseHold` sends it (it then answers 409). */
  let holdNextSave = false;
  let holdTaken = false;
  let holdArrived: () => void = () => undefined;
  let releaseHold: () => void = () => undefined;

  const documentUrl = (nodeId: string): string =>
    `${origin}/t/${env.world.tenantKey}/v/${vaultId}/${nodeId}`;

  async function apiPost(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
    const response = await context.request.post(`${origin}${path}`, {
      data: body,
      headers: { 'content-type': 'application/json' },
    });
    return { status: response.status(), body: await response.json().catch(() => null) };
  }

  /** Agent view of the file: full text plus the hash the next write bases on. */
  async function agentRead(): Promise<{ content: string; contentHash: string }> {
    const { payload } = await call(client, 'vault_read', { vault: 'Live', path: 'live.md' });
    return {
      content: String(payload['content'] ?? ''),
      contentHash: String(payload['contentHash'] ?? ''),
    };
  }

  async function agentWrite(content: string, baseHash: string): Promise<void> {
    const { result, payload } = await call(client, 'vault_write', {
      vault: 'Live',
      path: 'live.md',
      content,
      base_hash: baseHash,
    });
    expect(result.isError, JSON.stringify(payload)).toBeFalsy();
  }

  /** Types at the end of the paragraph and parks its autosave POST. */
  async function typeHeld(paragraphText: string, typed: string): Promise<void> {
    holdNextSave = true;
    const holdPromise = new Promise<void>((resolve) => {
      holdArrived = resolve;
    });
    await page.locator('.ProseMirror p', { hasText: paragraphText }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(typed);
    await holdPromise; // the parked POST proves the draft is dirty
  }

  beforeAll(async () => {
    env = await openE2eEnvironment();
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-v9');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    page = await context.newPage();

    await page.route('**/api/vaults/*/files*', async (route) => {
      if (holdNextSave && !holdTaken && route.request().method() === 'POST') {
        holdTaken = true;
        holdArrived();
        await new Promise<void>((resolve) => {
          releaseHold = resolve;
        });
        await route.continue(); // released: the save now reaches the server
        return;
      }
      await route.continue();
    });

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

    const vault = await apiPost('/api/vaults', { name: 'Live' });
    expect(vault.status).toBeLessThan(400);
    vaultId = String((vault.body as { id?: string }).id ?? '');
    expect(vaultId).not.toBe('');

    const live = await apiPost(`/api/vaults/${vaultId}/files`, {
      parentId: null,
      name: 'live.md',
      content: SEED_MD,
    });
    expect(live.status).toBeLessThan(400);
    liveId = String((live.body as { id?: string }).id ?? '');
    expect(liveId).not.toBe('');

    const doomed = await apiPost(`/api/vaults/${vaultId}/files`, {
      parentId: null,
      name: 'doomed.md',
      content: '# Doomed\n\nOpened while an agent deletes it.\n',
    });
    expect(doomed.status).toBeLessThan(400);
    doomedId = String((doomed.body as { id?: string }).id ?? '');
    expect(doomedId).not.toBe('');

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
      name: 'v9-e2e',
      expiresAt: null,
    });
    client = new Client({ name: 'v9-e2e-client', version: '0.0.0' }, { capabilities: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
  }, 420_000); // cold bundle build under a loaded gate runner (see card E2E notes)

  afterAll(async () => {
    releaseHold();
    await client?.close().catch(() => undefined);
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await env?.shutdown();
  });

  function resumeHeld(): void {
    holdNextSave = false;
    holdTaken = false;
    releaseHold();
  }

  /** Polls until the rendered page text contains the needle. */
  async function expectText(scope: Page, needle: string): Promise<void> {
    await scope.waitForFunction(
      (text) => (document.body.textContent ?? '').includes(text as string),
      needle,
      { timeout: 15_000 },
    );
  }

  it('adopts a foreign write while open: text, flash, author — no reload', async () => {
    await page.goto(documentUrl(liveId), { waitUntil: 'domcontentloaded' });
    await page
      .locator('.ProseMirror p', { hasText: 'First paragraph' })
      .waitFor({ timeout: 20_000 });
    await page.evaluate(() => {
      (window as unknown as { __noReload: boolean }).__noReload = true;
    });

    const before = await agentRead();
    expect(before.content).toContain('Third paragraph about ports.');
    await agentWrite(
      before.content.replace(
        'Third paragraph about ports.',
        'Third paragraph about ports, rewritten by the agent.',
      ),
      before.contentHash,
    );

    // the page bar names the new author; the block flashed (class added by
    // flashDom for changed blocks only)
    const note = page.getByTestId('vault-doc-live');
    await note.waitFor({ timeout: 10_000 });
    expect(await note.textContent()).toContain('Edited by');
    await expectText(page, 'rewritten by the agent');
    const flashed = await page
      .locator('.ProseMirror .vault-block-flash')
      .count()
      .catch(() => 0);
    expect(flashed).toBeGreaterThanOrEqual(1);
    expect(
      await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload),
    ).toBe(true);
  }, 60_000);

  it('a structural agent event moves the tree without a reload', async () => {
    const { payload } = await call(client, 'vault_mkdir', { vault: 'Live', path: 'agent-folder' });
    expect(payload['created']).toBe(true); // the tool answers { path, created } — no id
    const folder = await env.db
      .selectFrom('vault_nodes')
      .select('id')
      .where('vault_id', '=', vaultId)
      .where('name', '=', 'agent-folder')
      .executeTakeFirstOrThrow();
    await expectRow(page, folder.id);
    expect(
      await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload),
    ).toBe(true);
  }, 60_000);

  it('browser + agent in different blocks: both texts survive, merge saves itself', async () => {
    await typeHeld('First paragraph about ships.', ' Browser note alpha.');
    const before = await agentRead();
    await agentWrite(
      before.content.replace(
        'Second paragraph about stars.',
        'Second paragraph about stars, extended by the agent.',
      ),
      before.contentHash,
    );
    resumeHeld();

    // the parked save hits 409, the page merges per block and saves on its own
    const finalText = await expectFileBoth('Browser note alpha.', 'extended by the agent');
    expect(finalText).toContain('Browser note alpha.');
    expect(finalText).toContain('extended by the agent');
    expect(finalText).not.toContain('moniki:conflict');
  }, 90_000);

  it('browser + agent in the same block: foreign wins, own waits above with Use mine', async () => {
    await typeHeld('Browser note alpha.', ' Browser note gamma.');
    const before = await agentRead();
    await agentWrite(
      before.content.replace(
        'First paragraph about ships. Browser note alpha.',
        'First paragraph about ships. Browser note alpha. Agent note delta.',
      ),
      before.contentHash,
    );
    resumeHeld();

    // the marked own block shows with its decision buttons
    const mine = page.getByTestId('vault-conflict-mine').first();
    await mine.waitFor({ timeout: 20_000 });
    await page.getByTestId('vault-conflict-discard').first().waitFor();

    // the rest was saved: the foreign text is in the file, markers included
    const merged = await agentRead();
    expect(merged.content).toContain('Agent note delta.');
    expect(merged.content).toContain('moniki:conflict');
    expect(merged.content).toContain('Browser note gamma.');

    // "Use mine": own text replaces the block, file ends clean with both texts
    await mine.click();
    const finalText = await expectFileBoth('Browser note gamma.', undefined, {
      absent: 'Agent note delta.',
    });
    expect(finalText).not.toContain('moniki:conflict');
  }, 90_000);

  it('file deleted while open: message with Restore and Copy my text', async () => {
    const other = await context.newPage();
    await other.goto(documentUrl(doomedId), { waitUntil: 'domcontentloaded' });
    await other
      .locator('.ProseMirror p', { hasText: 'Opened while an agent deletes it.' })
      .waitFor({ timeout: 20_000 });

    const gone = await context.request.delete(`${origin}/api/vaults/${vaultId}/nodes/${doomedId}`);
    expect(gone.status()).toBeLessThan(400);

    const banner = other.getByTestId('vault-doc-deleted');
    await banner.waitFor({ timeout: 10_000 });
    expect(await banner.textContent()).toContain('deleted by');
    await other.getByTestId('vault-doc-copy-deleted').waitFor();

    // Restore (admin may): the document is back and editable again
    await other.getByTestId('vault-doc-restore').click();
    await banner.waitFor({ state: 'hidden', timeout: 15_000 });
    await expectText(other, 'Opened while an agent deletes it.');
    await other.close();
  }, 90_000);

  /** Polls the agent view until both texts are stored (the silent merge save
   * rides on the client debounce, so poll instead of guessing one response). */
  async function expectFileBoth(
    first: string,
    second: string | undefined,
    extra?: { absent?: string },
  ): Promise<string> {
    const deadline = Date.now() + 30_000;
    let content = '';
    while (Date.now() < deadline) {
      content = (await agentRead()).content;
      const present = content.includes(first) && (second === undefined || content.includes(second));
      const absentOk = extra?.absent === undefined || !content.includes(extra.absent);
      if (present && absentOk) {
        return content;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    expect(content, `file should hold "${first}"${second ? ` and "${second}"` : ''}`).toContain(
      first,
    );
    if (second !== undefined) {
      expect(content).toContain(second);
    }
    if (extra?.absent !== undefined) {
      expect(content, `"${extra.absent}" should be gone`).not.toContain(extra.absent);
    }
    return content;
  }
});
