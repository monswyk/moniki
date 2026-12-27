/**
 * Real-browser round trip for card BR3 (docs/spec/11 §11, spec 10): create
 * content including a real attachment upload, download the book backup from
 * the Settings→Backup page, change and delete content, restore the archive
 * through the same page — and demand that the tree, texts, versions and
 * attachment bytes come back identical. A corrupt upload must be refused in
 * plain words before anything is confirmed. Same stack as the other e2e
 * suites (isolated schema per rule u, real app, built SPA bundle).
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Browser } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite loads Playwright browsers from the profile cache. Set before
// playwright is imported (its registry reads the variable on import).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;

import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';

const PAGE_NOTE = 'Created before the backup';
const ATTACHMENT_TEXT = 'Moniki attachment bytes 42\n';

let browser: Browser;
let env: E2eEnvironment;
let origin: string;

/** A minimal schema-valid document carrying one text paragraph. */
function textDoc(text: string): unknown {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

/** The content fingerprint of the whole tenant — everything BR3's restore
 * must put back exactly (spec 11: REPLACE mode restores these tables). */
async function fingerprint(): Promise<string> {
  const db = env.db;
  const [books, chapters, pages, versions, attachments] = await Promise.all([
    db.selectFrom('books').select(['id', 'name', 'position', 'deleted_at']).orderBy('id').execute(),
    db
      .selectFrom('chapters')
      .select(['id', 'title', 'book_id', 'position', 'deleted_at'])
      .orderBy('id')
      .execute(),
    db
      .selectFrom('pages')
      .select([
        'id',
        'title',
        'book_id',
        'chapter_id',
        'parent_page_id',
        'position',
        'slug',
        'status',
        'version',
        'content_json',
        'deleted_at',
      ])
      .orderBy('id')
      .execute(),
    db
      .selectFrom('page_versions')
      .select(['id', 'page_id', 'content_json'])
      .orderBy('id')
      .execute(),
    db
      .selectFrom('attachments')
      .select(['id', 'sha256', 'filename', 'mime', 'size'])
      .orderBy('id')
      .execute(),
  ]);
  return JSON.stringify({ books, chapters, pages, versions, attachments });
}

/** One logged-in browser session; fetches inside it carry the session cookie. */
async function openSession(): Promise<{
  call: (
    path: string,
    init?: { method?: string; body?: string; file?: boolean; filename?: string },
  ) => Promise<{ status: number; body: string }>;
  close: () => Promise<void>;
}> {
  const page = await browser.newPage();
  await login(page, origin, env.world.adminEmail);
  return {
    async call(path, init) {
      return page.evaluate(
        async ({ path, method, body }) => {
          let init: RequestInit = { method };
          if (body.kind === 'json') {
            init = {
              method,
              headers: { 'content-type': 'application/json' },
              body: body.value,
            };
          } else if (body.kind === 'file') {
            const form = new FormData();
            form.append(
              'file',
              new Blob([Uint8Array.from(atob(body.value), (c) => c.charCodeAt(0))], {
                type: 'text/plain',
              }),
              body.filename!,
            );
            init = { method, body: form };
          }
          const response = await fetch(path, init);
          return { status: response.status, body: await response.text() };
        },
        {
          path,
          method: init?.method ?? 'GET',
          body:
            init?.body === undefined
              ? ({ kind: 'none' } as const)
              : init.file === true
                ? ({
                    kind: 'file',
                    value: init.body,
                    filename: init.filename ?? 'file.bin',
                  } as const)
                : ({ kind: 'json', value: init.body } as const),
        },
      );
    },
    close: () => page.close(),
  };
}

async function openBackupPage(): Promise<import('playwright').Page> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await context.newPage();
  await login(page, origin, env.world.adminEmail);
  await page.goto(`${origin}/settings/backup`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Backup', exact: true }).waitFor();
  return page;
}

/** Drills Tenant wiki → Org One → Project One → Book One in the picker. The
 * tenant root starts expanded for tenant admins, so its toggle is optional. */
async function selectBookScope(page: import('playwright').Page): Promise<void> {
  const tenantToggle = page.getByRole('button', { name: 'Tenant wiki — expand' });
  if ((await tenantToggle.count()) > 0) {
    await tenantToggle.click();
  }
  await page.getByRole('button', { name: 'Org One — expand' }).click();
  await page.getByRole('button', { name: 'Project One — expand' }).click();
  await page.getByRole('button', { name: 'Book One', exact: true }).click();
  await page.getByRole('button', { name: 'Download backup' }).waitFor();
}

beforeAll(async () => {
  const webDist = await mkdtemp(join(tmpdir(), 'moniki-e2e-backup-dist-'));
  await buildWebBundle(webDist);
  browser = await chromium.launch();
  env = await openE2eEnvironment();
  origin = await env.serve(webDist);
}, 300_000); // cold start (bundle build + chromium) must survive a loaded gate runner

afterAll(async () => {
  await browser?.close();
  await env?.shutdown();
});

describe('backup and restore round trip (real browser)', () => {
  test('create → download → change → restore → identical, plus a rejected corrupt file', async () => {
    const { p1, p2, pTop } = env.world;

    // --- create content (real HTTP through the app, with the session) ---
    const scratch = await mkdtemp(join(tmpdir(), 'moniki-e2e-backup-'));
    const session = await openSession();
    const created = await session.call('/api/pages/' + p1 + '/publish', {
      method: 'POST',
      body: JSON.stringify({ contentJson: textDoc(PAGE_NOTE) }),
    });
    expect(created.status).toBe(200);

    const upload = await session.call(`/api/pages/${p2}/attachments`, {
      method: 'POST',
      file: true,
      filename: 'note.txt',
      body: Buffer.from(ATTACHMENT_TEXT, 'utf8').toString('base64'),
    });
    expect(upload.status).toBe(200);
    const attachmentId = (JSON.parse(upload.body) as { id: string }).id;

    // The uploaded bytes must match what the browser sent.
    const fetched = await session.call(`/api/attachments/${attachmentId}/note.txt`);
    expect(fetched.status).toBe(200);
    expect(fetched.body).toBe(ATTACHMENT_TEXT);
    const shaBefore = createHash('sha256').update(ATTACHMENT_TEXT, 'utf8').digest('hex');

    // --- download the book backup through the UI -------------------------
    const page = await openBackupPage();
    await selectBookScope(page);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Download backup' }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^moniki-backup-book-book-one-.*\.zip$/);
    const zipPath = join(scratch, 'book-backup.zip');
    await download.saveAs(zipPath);
    const zipBytes = await readFile(zipPath);
    expect(zipBytes.subarray(0, 2).toString('latin1')).toBe('PK');
    await page.close();

    const baseline = await fingerprint();
    expect(baseline).toContain(shaBefore);

    // --- change and delete content ---------------------------------------
    const rename = await session.call(`/api/nodes/page/${p1}/title`, {
      method: 'PATCH',
      body: JSON.stringify({ title: 'Alpha Renamed' }),
    });
    expect(rename.status).toBe(200);
    const removal = await session.call(`/api/nodes/page/${p2}`, { method: 'DELETE' });
    expect(removal.status).toBeLessThan(300);
    const extraPublish = await session.call(`/api/pages/${pTop}/publish`, {
      method: 'POST',
      body: JSON.stringify({ contentJson: textDoc('Published after the backup') }),
    });
    expect(extraPublish.status).toBe(200);
    expect(await fingerprint()).not.toBe(baseline);

    // --- a corrupt archive is refused in plain words ----------------------
    const corruptPage = await openBackupPage();
    await selectBookScope(corruptPage);
    const corruptPath = join(scratch, 'corrupt.zip');
    await writeFile(corruptPath, 'this is not a zip archive at all');
    await corruptPage.locator('input[type="file"]').setInputFiles(corruptPath);
    // The refusal is a plain-word alert (the validation message, whatever
    // its exact wording) — never a silent failure.
    const alert = corruptPage.locator('[role="alert"]').first();
    await alert.waitFor({ timeout: 15_000 });
    expect((await alert.innerText()).trim().length).toBeGreaterThan(0);
    // The refused upload never reaches the confirmation step.
    expect(await corruptPage.getByPlaceholder('Book One').count()).toBe(0);
    await corruptPage.close();

    // The mutations are still there — the refusal changed nothing.
    expect(await fingerprint()).not.toBe(baseline);

    // --- restore through the UI -------------------------------------------
    const restorePage = await openBackupPage();
    await selectBookScope(restorePage);
    await restorePage.locator('input[type="file"]').setInputFiles(zipPath);
    await restorePage.getByText('Everything under').first().waitFor();
    // The summary names the archive (canonical export name) and its date.
    expect(
      await restorePage.getByText(/moniki-backup-book-book-one-.*\.zip/).count(),
    ).toBeGreaterThan(0);

    // The typed confirmation gates the destructive button.
    const restoreButton = restorePage.getByRole('button', { name: 'Restore', exact: true });
    await restorePage.getByPlaceholder('Book One').fill('Book Two');
    expect(await restoreButton.isDisabled()).toBe(true);
    await restorePage.getByPlaceholder('Book One').fill('Book One');
    expect(await restoreButton.isDisabled()).toBe(false);
    await restoreButton.click();

    await restorePage
      .getByText('Restore finished — the content was replaced.')
      .waitFor({ timeout: 30_000 });
    // The result names where the previous state went: the real pre-restore
    // directory of THIS run's data dir (never a hardcoded container path)
    // plus the regular export-named file inside it.
    const preRestoreLine = restorePage.getByText(join(env.dataDir, 'backups', 'pre-restore'), {
      exact: false,
    });
    await preRestoreLine.waitFor();
    expect(await preRestoreLine.textContent()).toMatch(/moniki-backup-book-book-one-.*\.zip/);

    // --- the content is identical to the pre-backup state -----------------
    await expect.poll(() => fingerprint(), { timeout: 10_000 }).toBe(baseline);

    // Attachment bytes are still served byte-identically (spec 11: files
    // are part of the archive and land back in storage).
    const afterRestore = await session.call(`/api/attachments/${attachmentId}/note.txt`);
    expect(afterRestore.status).toBe(200);
    expect(afterRestore.body).toBe(ATTACHMENT_TEXT);

    await session.close();
    await restorePage.close();
  }, 240_000);
});
