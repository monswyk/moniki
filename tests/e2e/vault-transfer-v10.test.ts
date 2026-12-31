/**
 * Card V10 e2e: REAL Chromium drag & drop across the SPACES/VAULTS divider
 * in both directions, the transfer dialog (Copy preselected -> Enter, Move
 * -> click) and the 10 s Undo toast. Screenshots (1440x1000, dark theme) of
 * the mid-drag state and of the open dialog land in the profile scratch dir
 * for comparison against VaultDrag.dc.html / VaultDrop.dc.html; measured
 * getComputedStyle values are logged as V10-MEASURE lines (rule s witness).
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Browser, Locator, Page } from 'playwright';

process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

import {
  buildWebBundle,
  clickToastAction,
  login,
  openE2eEnvironment,
  toastText,
  type E2eEnvironment,
} from './harness.js';
import { scoped } from '../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../src/server/db/util.js';

const SHOTS = '/opt/data/profiles/project-moniki/cache/scratch';
const VAULT_NAME = 'Knowledge';
const FOLDER_NAME = 'specs';
const FILE_NAME = 'roadmap';

interface Fixture {
  origin: string;
  env: E2eEnvironment;
  page: Page;
  consoleErrors: string[];
  vaultId: string;
  folderId: string;
  fileId: string;
}

let webDist = '';
let browser: Browser;
let fixture: Fixture | null = null;

/** Row of the wiki (spaces) tree by node id. */
function wikiRow(page: Page, id: string): Locator {
  return page.locator(`.tree .tree-row[data-node-id="${id}"]`).first();
}

/** Row of the vault tree by node id. */
function vaultRow(page: Page, id: string): Locator {
  return page.locator(`.vault-tree .tree-row[data-node-id="${id}"]`).first();
}

/** Seeds one fixture tenant: wiki world + vaults on + one vault tree. */
async function freshFixture(): Promise<Fixture> {
  if (fixture !== null) {
    await fixture.page.context().close();
    await fixture.env.shutdown();
  }
  const env = await openE2eEnvironment();
  try {
    const tenant = await env.db
      .selectFrom('tenants')
      .select(['id'])
      .where('key', '=', env.world.tenantKey)
      .executeTakeFirstOrThrow();
    await env.db
      .insertInto('tenant_settings')
      .values({
        tenant_id: tenant.id,
        settings: JSON.stringify({ vaultsEnabled: true }),
        updated_at: nowMs(),
      })
      .execute();
    const vaultId = newId();
    await scoped(env.db, tenant.id)
      .insertInto('vaults', {
        id: vaultId,
        key: 'knowledge',
        name: VAULT_NAME,
        position: 1024,
        created_at: nowMs(),
        updated_at: nowMs(),
      })
      .execute();
    const seedNode = async (input: {
      parentId: string | null;
      kind: 'folder' | 'file';
      name: string;
      content?: string;
    }): Promise<string> => {
      const id = newId();
      const content = input.content ?? null;
      await scoped(env.db, tenant.id)
        .insertInto('vault_nodes', {
          id,
          vault_id: vaultId,
          parent_id: input.parentId,
          kind: input.kind,
          name: input.name,
          name_key: input.name.toLowerCase(),
          protected: false,
          content,
          content_hash:
            content === null ? null : createHash('sha256').update(content).digest('hex'),
          version: 1,
          mime: input.kind === 'file' ? 'text/markdown' : null,
          size: content === null ? null : Buffer.byteLength(content, 'utf8'),
          storage_key: null,
          sha256: null,
          position: 1024,
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
      return id;
    };
    const folderId = await seedNode({ parentId: null, kind: 'folder', name: FOLDER_NAME });
    const fileId = await seedNode({
      parentId: null,
      kind: 'file',
      name: FILE_NAME,
      content: '# Roadmap\n\nfirst step\n',
    });

    const origin = await env.serve(webDist);
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(`console: ${message.text()}`);
    });
    page.on('response', (response) => {
      if (response.url().includes('/api/') && response.status() >= 400) {
        consoleErrors.push(`http ${String(response.status())}: ${response.url()}`);
      }
    });
    await login(page, origin, env.world.adminEmail);
    await page.goto(`${origin}/t/wiki/page/${env.world.p1}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.tree .tree-row[data-node-id]', { timeout: 45_000 });
    // The vault branch: expand the seeded vault so file/folder rows render.
    const rootRow = vaultRow(page, vaultId);
    await rootRow.waitFor({ timeout: 60_000 });
    // The vault root row carries aria-disabled from dnd-kit (drag off),
    // which Playwright reads onto its buttons (card V7 lesson) -> force.
    // Review round 2: the vault root renders before its children are known
    // and the tree refetches shortly after login, so a one-shot expand click
    // flaked; and the full gate runs this suite while the box saturates, so
    // the reveal budget must absorb multi-second query stalls (30 s was still
    // too tight under 8-load co-runs) — nudge until the file row shows.
    let nudgedRoot = false;
    await expect
      .poll(
        async () => {
          const shown = await vaultRow(page, fileId).count();
          if (shown === 1) {
            return 1;
          }
          const twirl = rootRow.locator('button.tree-twirl');
          if ((await twirl.count()) === 1) {
            if ((await twirl.getAttribute('aria-expanded')) === 'false') {
              await twirl.click({ force: true });
            }
          } else if (!nudgedRoot) {
            nudgedRoot = true;
            await rootRow.locator('button.tree-link').click({ force: true });
          }
          return 0;
        },
        { timeout: 120_000, interval: 500 },
      )
      .toBe(1);
    // Screenshots compare against the dark screens of docs/spec/design/png.
    await ensureTheme(page, 'moniki');
    consoleErrors.length = 0; // login-phase noise is not app state
    return { origin, env, page, consoleErrors, vaultId, folderId, fileId };
  } catch (error) {
    await env.shutdown().catch(() => undefined);
    throw error;
  }
}

/** Polls `fn` until the predicate holds and returns the value. */
async function pollUntil<T>(
  fn: () => Promise<T>,
  pred: (value: T) => boolean,
  timeout = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (pred(value)) return value;
    if (Date.now() > deadline) throw new Error('poll timed out');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Theme only through the header moon button (the Provider owns storage). */
async function ensureTheme(page: Page, expected: 'monikihell' | 'moniki'): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
    if (current === expected) return;
    await page.getByRole('button', { name: 'Switch between light and dark theme' }).click();
    await page.waitForFunction((id) => document.documentElement.dataset.theme === id, expected, {
      timeout: 10_000,
    });
  }
  throw new Error(`theme never became ${expected}`);
}

/** Mouse down on a row and past the 6 px dnd-kit activation distance. */
async function startDrag(page: Page, row: Locator): Promise<void> {
  const box = await row.boundingBox();
  if (box === null) throw new Error('drag source is not visible');
  const startX = box.x + box.width * 0.4;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX, startY - 12, { steps: 4 });
}

/** Travel to the middle band of the target row and hover it. The final
 * micro-moves re-fire dnd-kit dragover events so the handlers run with the
 * latest state closure (a motionless pointer fires no further events). */
async function travelOnto(page: Page, row: Locator): Promise<void> {
  const box = await row.boundingBox();
  if (box === null) throw new Error('drop target is not visible');
  const x = box.x + box.width * 0.5;
  const y = box.y + box.height * 0.5;
  await page.mouse.move(x, y, { steps: 14 });
  await page.waitForTimeout(150);
  await page.mouse.move(x + 3, y + 1, { steps: 3 });
  await page.waitForTimeout(120);
  await page.mouse.move(x, y, { steps: 3 });
  await page.waitForTimeout(150); // let the dragover state settle
}

/** Measured evidence for the rule-s comparison against the .dc.html screens. */
async function measureDrag(page: Page, tag: string): Promise<Record<string, unknown>> {
  const data = await page.evaluate(() => {
    const pick = (sel: string, props: string[]): Record<string, string> | null => {
      const el = document.querySelector(sel);
      if (el === null) return null;
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const out: Record<string, string> = {
        width: `${String(rect.width)}x${String(rect.height)}`,
      };
      for (const p of props) out[p] = cs.getPropertyValue(p);
      return out;
    };
    return {
      ghost: pick('.drag-overlay', [
        'background-color',
        'border-top-color',
        'border-top-width',
        'border-top-style',
        'border-radius',
        'gap',
        'padding',
        'box-shadow',
        'color',
        'font-weight',
      ]),
      valid: pick('.tree-row.drop-valid', [
        'outline-color',
        'outline-width',
        'outline-style',
        'outline-offset',
        'border-radius',
      ]),
      inside: pick('.tree-row.drop-inside', [
        'outline-color',
        'outline-width',
        'outline-style',
        'outline-offset',
        'background-color',
      ]),
    };
  });
  console.log(`V10-MEASURE ${tag} ${JSON.stringify(data)}`);
  return data;
}

async function measureDialog(page: Page, tag: string): Promise<Record<string, string> | null> {
  const data = await page.evaluate(() => {
    const pick = (sel: string, props: string[]): Record<string, string> | null => {
      const el = document.querySelector(sel);
      if (el === null) return null;
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const out: Record<string, string> = {
        width: `${String(rect.width)}x${String(rect.height)}`,
      };
      for (const p of props) out[p] = cs.getPropertyValue(p);
      return out;
    };
    return {
      dialog: pick('.transfer-dialog', [
        'background-color',
        'border-top-color',
        'border-top-width',
        'border-radius',
        'padding',
        'gap',
        'box-shadow',
        'color',
      ]),
      title: pick('.transfer-dialog__title', ['font-size', 'font-weight']),
      hint: pick('.transfer-dialog__hint', ['font-size', 'line-height', 'color']),
      primary: pick('.transfer-dialog__option--primary', [
        'background-color',
        'border-top-color',
        'border-radius',
        'padding',
        'color',
      ]),
      cancel: pick('.transfer-dialog__cancel', ['height', 'font-size', 'color']),
    } as Record<string, string | null> as Record<string, string>;
  });
  console.log(`V10-MEASURE ${tag} ${JSON.stringify(data)}`);
  return data;
}

/** Waits for the dialog and returns its text. */
async function openDialog(page: Page): Promise<Locator> {
  const dialog = page.locator('[data-testid="transfer-dialog"]');
  await dialog.waitFor({ timeout: 15_000 });
  return dialog;
}

beforeAll(async () => {
  webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-v10');
  await buildWebBundle(webDist);
  browser = await chromium.launch();
}, 420_000);

afterAll(async () => {
  if (fixture !== null) {
    await fixture.page
      .context()
      .close()
      .catch(() => undefined);
    await fixture.env.shutdown().catch(() => undefined);
    fixture = null;
  }
  await browser?.close().catch(() => undefined);
}, 120_000);

beforeEach(async () => {
  fixture = await freshFixture();
}, 300_000);

describe('cross-divider transfer drags in a real browser', () => {
  test('wiki page -> vault root: dashed targets + ghost, Copy via Enter, Undo removes the file', async () => {
    const f = fixture!;
    const { page, env } = f;
    const w = env.world;

    await startDrag(page, wikiRow(page, w.p1));
    await travelOnto(page, vaultRow(page, f.vaultId));

    // Mid-drag state per VaultDrag.dc.html: dashed valid vault rows, the
    // hovered root highlighted, the DragOverlay ghost showing icon + name.
    await expect
      .poll(async () => await page.locator('.vault-tree .tree-row.drop-valid').count(), {
        timeout: 5_000,
      })
      .toBeGreaterThan(0);
    await expect
      .poll(
        async () =>
          await vaultRow(page, f.vaultId).evaluate((el) => el.classList.contains('drop-inside')),
      )
      .toBe(true);
    const ghost = page.locator('.drag-overlay');
    await ghost.waitFor({ timeout: 5_000 });
    expect((await ghost.innerText()).trim()).toBe('Alpha');
    await measureDrag(page, 'wiki-to-vault');
    await page.screenshot({ path: join(SHOTS, 'v10-drag.png'), fullPage: false });

    await page.mouse.up();
    const dialog = await openDialog(page);
    const dialogText = (await dialog.innerText()).replace(/\s+/g, ' ');
    expect(dialogText).toContain(`Add «Alpha» to «${VAULT_NAME}»`);
    expect(dialogText).toContain('The page becomes a markdown file in the vault.');
    // Copy is preselected: the primary button holds focus, Enter accepts it.
    const focused = await page.evaluate(() => (document.activeElement?.textContent ?? '').trim());
    expect(focused).toContain('Copy');
    await measureDialog(page, 'dialog-wiki-to-vault');
    await page.screenshot({
      path: join(SHOTS, 'v10-dialog-wiki-to-vault.png'),
      fullPage: false,
    });

    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().endsWith('/api/transfers') && r.request().method() === 'POST',
        { timeout: 30_000 },
      ),
      page.keyboard.press('Enter'),
    ]);
    expect(response.status(), await response.text()).toBeLessThan(400);

    // The copy exists on the server, opened + selected in the UI.
    const copyRow = await pollUntil(
      () =>
        env.db
          .selectFrom('vault_nodes')
          .select(['id'])
          .where('name_key', 'like', 'alpha%') // server names it «Alpha.md»
          .executeTakeFirst(),
      (row) => row !== undefined,
    );
    const copyId = copyRow!.id;
    await expect.poll(async () => page.url()).toContain(copyId);
    await expect
      .poll(async () => await vaultRow(page, copyId).count(), { timeout: 10_000 })
      .toBe(1);

    // Toast with 10 s Undo; clicking it removes the copied file again.
    await expect.poll(() => toastText(page), { timeout: 10_000 }).toContain('Copied.');
    expect(await toastText(page)).toContain('Undo');
    await clickToastAction(page);
    await expect
      .poll(
        async () => {
          const row = await env.db
            .selectFrom('vault_nodes')
            .select(['id', 'deleted_at'])
            .where('id', '=', copyId)
            .executeTakeFirst();
          return row === undefined || row.deleted_at !== null;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    // Task 7 regression (review round 2): the Undo returns the app to the
    // source — no route, view or query stays on the deleted object.
    await expect.poll(async () => page.url(), { timeout: 10_000 }).toContain(w.p1);
    const surprises = f.consoleErrors;
    expect(surprises, surprises.join('\n')).toEqual([]);
  }, 180_000);

  test('vault file -> wiki page: dialog Move creates a draft page, trashes the file, Undo restores it', async () => {
    const f = fixture!;
    const { page, env } = f;
    const w = env.world;

    // The wiki-side write role framing reads the ['book', id] cache that
    // only the book route fills (useBook is used by pages/book.tsx), so a
    // session that never visited a book correctly shows no writable wiki
    // target. Replay that user history through the SPA — no reload, the
    // query cache survives the client-side route change.
    // Wiki rows route through their anchor (vault rows use buttons).
    await wikiRow(page, w.bk1).locator('a.tree-link').click();
    await page.waitForURL(/\/b\//, { timeout: 15_000 });
    await wikiRow(page, w.p2).locator('a.tree-link').click();
    await page.waitForURL(new RegExp(`/page/${w.p2}`), { timeout: 15_000 });

    await startDrag(page, vaultRow(page, f.fileId));
    await travelOnto(page, wikiRow(page, w.p2));

    // The vault tree renders its own `ul.tree` too — wiki assertions must
    // exclude vault rows (`data-vault-row`).
    await expect
      .poll(
        async () => await page.locator('.tree .tree-row.drop-valid:not([data-vault-row])').count(),
        { timeout: 5_000 },
      )
      .toBeGreaterThan(0);
    await expect
      .poll(
        async () => await wikiRow(page, w.p2).evaluate((el) => el.classList.contains('drop-valid')),
      )
      .toBe(true);
    await expect
      .poll(
        async () =>
          await wikiRow(page, w.p2).evaluate((el) => el.classList.contains('drop-inside')),
      )
      .toBe(true);
    const ghost = page.locator('.drag-overlay');
    await ghost.waitFor({ timeout: 5_000 });
    expect((await ghost.innerText()).trim()).toBe(FILE_NAME);
    await measureDrag(page, 'vault-to-wiki');
    await page.screenshot({ path: join(SHOTS, 'v10-drag-vault.png'), fullPage: false });

    await page.mouse.up();
    const dialog = await openDialog(page);
    const dialogText = (await dialog.innerText()).replace(/\s+/g, ' ');
    expect(dialogText).toContain('The file becomes a normal wiki page.');
    await measureDialog(page, 'dialog-vault-to-wiki');
    await page.screenshot({
      path: join(SHOTS, 'v10-dialog-vault-to-wiki.png'),
      fullPage: false,
    });

    // Move is offered (server canMove) and creates a draft page.
    const move = dialog.getByRole('button', { name: /^Move\b/ });
    expect(await move.count()).toBe(1);
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().endsWith('/api/transfers') && r.request().method() === 'POST',
        { timeout: 30_000 },
      ),
      move.click(),
    ]);
    expect(response.status(), await response.text()).toBeLessThan(400);

    const createdRow = await pollUntil(
      () =>
        env.db
          .selectFrom('pages')
          .select(['id', 'status', 'deleted_at'])
          .where('title', 'in', ['Roadmap', 'roadmap', 'Roadmap.md', 'roadmap.md'])
          .executeTakeFirst(),
      (row) => row !== undefined,
    );
    const created = createdRow!;
    expect(created.status).toBe('draft');
    expect(created.deleted_at).toBeNull();
    // The new page is opened and selected (the route carries its id).
    await expect.poll(async () => page.url()).toContain(created.id);

    // The source file is trashed (server state; UI row gone after refresh).
    await expect
      .poll(
        async () => {
          const row = await env.db
            .selectFrom('vault_nodes')
            .select(['deleted_at'])
            .where('id', '=', f.fileId)
            .executeTakeFirst();
          return row !== undefined && row.deleted_at !== null;
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    await expect.poll(() => toastText(page), { timeout: 10_000 }).toContain('Moved.');
    expect(await toastText(page)).toContain('Undo');
    await clickToastAction(page);

    // Undo: the page is gone and the vault file is restored.
    await expect
      .poll(
        async () => {
          const row = await env.db
            .selectFrom('pages')
            .select(['deleted_at'])
            .where('id', '=', created.id)
            .executeTakeFirst();
          return row === undefined || row.deleted_at !== null;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    await expect
      .poll(
        async () => {
          const row = await env.db
            .selectFrom('vault_nodes')
            .select(['deleted_at'])
            .where('id', '=', f.fileId)
            .executeTakeFirst();
          return row !== undefined && row.deleted_at === null;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    // Task 7 regression (review round 2): the restored source file is where
    // the app continues — the dead page route is left behind.
    await expect.poll(async () => page.url(), { timeout: 10_000 }).toContain(f.fileId);
    const surprises = f.consoleErrors;
    expect(surprises, surprises.join('\n')).toEqual([]);
  }, 180_000);

  test('vault folder -> wiki stays invalid: no dashed wiki rows, dropping opens nothing', async () => {
    const f = fixture!;
    const { page, env } = f;
    const w = env.world;
    const pagesBefore = await env.db
      .selectFrom('pages')
      .select('id')
      .where('deleted_at', 'is', null)
      .execute();
    const nodesBefore = await env.db
      .selectFrom('vault_nodes')
      .select('id')
      .where('deleted_at', 'is', null)
      .execute();

    await startDrag(page, vaultRow(page, f.folderId));
    await travelOnto(page, wikiRow(page, w.p2));

    // A FOLDER never crosses the divider: the ghost rides along, but no wiki
    // row is framed dashed and the hovered row is not highlighted inside.
    const ghost = page.locator('.drag-overlay');
    await ghost.waitFor({ timeout: 5_000 });
    expect((await ghost.innerText()).trim()).toBe(FOLDER_NAME);
    await expect
      .poll(
        async () => await page.locator('.tree .tree-row.drop-valid:not([data-vault-row])').count(),
      )
      .toBe(0);
    expect(await wikiRow(page, w.p2).evaluate((el) => el.classList.contains('drop-valid'))).toBe(
      false,
    );
    expect(await wikiRow(page, w.p2).evaluate((el) => el.classList.contains('drop-inside'))).toBe(
      false,
    );
    await page.screenshot({ path: join(SHOTS, 'v10-folder-invalid.png'), fullPage: false });

    await page.mouse.up();
    await page.waitForTimeout(800); // would-be dialog/toast window
    expect(await page.locator('[data-testid="transfer-dialog"]').count()).toBe(0);
    const pagesAfter = await env.db
      .selectFrom('pages')
      .select('id')
      .where('deleted_at', 'is', null)
      .execute();
    const nodesAfter = await env.db
      .selectFrom('vault_nodes')
      .select('id')
      .where('deleted_at', 'is', null)
      .execute();
    expect(pagesAfter.length).toBe(pagesBefore.length);
    expect(nodesAfter.length).toBe(nodesBefore.length);
    // The folder is still where it was.
    await expect
      .poll(async () => await vaultRow(page, f.folderId).count(), { timeout: 5_000 })
      .toBe(1);
    const surprises = f.consoleErrors;
    expect(surprises, surprises.join('\n')).toEqual([]);
  }, 180_000);
});
