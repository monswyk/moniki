/**
 * Voice-to-text in the browser (card D10, docs/spec/12 "Voice-to-text").
 * Real Chromium with the FAKE microphone device (`--use-fake-device-for-
 * media-stream --use-fake-ui-for-media-stream`): the microphone button in
 * the toolbar records, stops on the second click, POSTs the take to the
 * D9 endpoint against a mock OpenAI-compatible speech server, and the
 * transcript stands at the cursor and survives a reload. Esc discards.
 * Without STT_URL the button does not exist. Screenshots idle/recording
 * in light and dark at 1280x720 land in node_modules/.cache for the card.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright';

// The host default browser store (/opt/hermes/tools) is read-only, so the
// e2e suite installs and loads Playwright browsers from `homedir()/.cache`.
// Set before playwright is imported (its registry reads the variable on
// import; a static value import would be hoisted past this line).
process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), '.cache', 'ms-playwright');
const playwright = await import('playwright');
const chromium = playwright.chromium;
import { buildWebBundle, login, openE2eEnvironment, type E2eEnvironment } from './harness.js';

const EDITOR = '.page-editor .tiptap';
const VOICE = '[data-testid="voice-button"]';
const TRANSCRIPT = 'transcribed voice text';
const SHOTS = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-d10');

/** Mock OpenAI-compatible speech endpoint: answers every
 * `/v1/audio/transcriptions` POST with the fixed transcript and records
 * each raw multipart body for field assertions. */
interface SttMock {
  url: string;
  bodies: string[];
  close(): Promise<void>;
}

async function startSttMock(): Promise<SttMock> {
  const bodies: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'POST' && (req.url ?? '').endsWith('/audio/transcriptions')) {
        bodies.push(Buffer.concat(chunks).toString('latin1'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: TRANSCRIPT }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}/v1`,
    bodies,
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err === undefined || err === null ? resolve() : reject(err)));
      });
    },
  };
}

interface Fixture {
  origin: string;
  originWithoutStt: string;
  env: E2eEnvironment;
  context: BrowserContext;
  page: Page;
  stt: SttMock;
  consoleErrors: string[];
}

let webDist = '';
let browser: Browser;
let fixture: Fixture | null = null;

/** The vitest expect in this suite has no locator matchers (no
 * @playwright/test); poll the DOM value instead. */
function expectPressed(page: Page, value: string): Promise<void> {
  return expect
    .poll(() => page.locator(VOICE).getAttribute('aria-pressed'), { timeout: 15_000 })
    .toBe(value);
}

describe('voice-to-text in the browser (card D10)', () => {
  beforeAll(async () => {
    // Dedicated dist dir (B3 convention): concurrent suites never wipe it.
    webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-d10');
    await buildWebBundle(webDist);
    mkdirSync(SHOTS, { recursive: true });
    browser = await chromium.launch({
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    });
    const stt = await startSttMock();
    const env = await openE2eEnvironment();
    let context: BrowserContext | null = null;
    try {
      const origin = await env.serve(webDist, { STT_URL: stt.url, STT_MODEL: 'whisper-e2e' });
      const originWithoutStt = await env.serve(webDist);
      context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      const page = await context.newPage();
      const consoleErrors: string[] = [];
      page.on('console', (message) => {
        if (message.type() === 'error') {
          // Login-phase noise: the SPA probes `/api/auth/me` anonymously
          // before the session exists (same allowlist as the D7/D8 e2es).
          if (message.text().includes('401 (Unauthorized)')) {
            return;
          }
          consoleErrors.push(message.text());
        }
      });
      page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${String(error)}`));
      await login(page, origin, env.world.adminEmail);
      fixture = { origin, originWithoutStt, env, context, page, stt, consoleErrors };
    } catch (error) {
      await context?.close();
      await stt.close();
      await env.shutdown();
      throw error;
    }
  }, 420_000);

  afterAll(async () => {
    await fixture?.context.close();
    await fixture?.stt.close();
    await fixture?.env.shutdown();
    await browser?.close();
  });

  /** Toolbar row geometry: single row, no horizontal overflow. */
  async function toolbarMetrics(page: Page): Promise<{
    overflow: number;
    micY: number;
    boldY: number;
  }> {
    const topbar = page.locator('.editor-topbar');
    const overflow = await topbar.evaluate(
      (el) => (el as HTMLElement).scrollWidth - (el as HTMLElement).clientWidth,
    );
    const mic = await page.locator(VOICE).boundingBox();
    const bold = await page.getByRole('button', { name: 'Bold', exact: true }).boundingBox();
    expect(mic).not.toBeNull();
    expect(bold).not.toBeNull();
    return { overflow, micY: mic?.y ?? -1, boldY: bold?.y ?? -2 };
  }

  async function editorText(page: Page): Promise<string> {
    return await page.locator(EDITOR).innerText();
  }

  test('record -> stop -> transcript at the cursor, surviving reload (light + dark)', async () => {
    const fx = fixture as Fixture | null;
    expect(fx).not.toBeNull();
    if (fx === null) {
      return;
    }
    await fx.page.goto(`${fx.origin}/t/${fx.env.world.tenantKey}/page/${fx.env.world.p1}`, {
      waitUntil: 'domcontentloaded',
    });
    await fx.page.locator(EDITOR).waitFor({ timeout: 15_000 });

    // Type text first so the insertion point sits behind real content.
    await fx.page.locator(EDITOR).click();
    await fx.page.keyboard.type('Start ');
    await expect.poll(() => editorText(fx.page)).toContain('Start');

    // The button exists with STT configured and sits in the single toolbar
    // row without making it overflow.
    const idle = await toolbarMetrics(fx.page);
    expect(idle.micY).toBe(idle.boldY);
    expect(idle.overflow).toBeLessThanOrEqual(1);
    await expectPressed(fx.page, 'false');
    await fx.page.screenshot({ path: `${SHOTS}/idle-light.png` });

    // --- record, screenshot, stop -> transcript lands after "Start " ---
    await fx.page.locator(VOICE).click();
    await expectPressed(fx.page, 'true');
    await expect.poll(() => fx.page.getByTestId('voice-counter').isVisible()).toBe(true);
    const recording = await toolbarMetrics(fx.page);
    expect(recording.overflow).toBeLessThanOrEqual(1); // counter fits the row
    await fx.page.screenshot({ path: `${SHOTS}/recording-light.png` });
    await fx.page.waitForTimeout(1500);

    await fx.page.locator(VOICE).click();
    await fx.page.waitForFunction(
      (needle: string) =>
        (document.querySelector('.page-editor .tiptap')?.textContent ?? '').includes(needle),
      TRANSCRIPT,
      { timeout: 20_000 },
    );
    await expectPressed(fx.page, 'false');
    expect(fx.page.url()).toContain(`/page/${fx.env.world.p1}`); // recording did not navigate

    // The upload reached the mock exactly once. The browser request itself
    // (pageId + two-letter language + audio, guarded by the D9 route's
    // `edit` permission check) is proven by the server accepting it —
    // without a valid pageId the route rejects and nothing inserts. The
    // captured call shows the forwarded OpenAI form with the real audio.
    expect(fx.stt.bodies.length).toBe(1);
    const form = fx.stt.bodies[0] ?? '';
    expect(form).toContain('name="file"');
    expect(form).toContain('name="model"');
    expect(new RegExp('name="language"\\r\\n\\r\\nen').test(form)).toBe(true);
    expect(form.length).toBeGreaterThan(600); // more than headers: a webm take

    // --- Esc discards: second take never reaches the endpoint ---
    await fx.page.locator(EDITOR).click();
    await fx.page.keyboard.press('End');
    await fx.page.locator(VOICE).click();
    await expectPressed(fx.page, 'true');
    await fx.page.waitForTimeout(300);
    await fx.page.keyboard.press('Escape');
    await expectPressed(fx.page, 'false');
    await fx.page.waitForTimeout(500);
    expect(fx.stt.bodies.length).toBe(1);
    const textAfterEsc = await editorText(fx.page);
    expect(textAfterEsc.match(new RegExp(TRANSCRIPT, 'g'))).toHaveLength(1);

    // --- survives reload ---
    await fx.page.reload({ waitUntil: 'domcontentloaded' });
    await fx.page.locator(EDITOR).waitFor({ timeout: 15_000 });
    await expect.poll(() => editorText(fx.page)).toContain(TRANSCRIPT);

    // --- dark theme screenshots (real toggle; theme ids: light
    // `monikihell`, dark `moniki` - the provider repaints live) ---
    await fx.page.getByRole('button', { name: /theme/i }).click();
    await expect
      .poll(() => fx.page.evaluate(() => document.documentElement.dataset.theme ?? ''))
      .toBe('moniki');
    await fx.page.screenshot({ path: `${SHOTS}/idle-dark.png` });
    await fx.page.locator(VOICE).click();
    await expectPressed(fx.page, 'true');
    await fx.page.screenshot({ path: `${SHOTS}/recording-dark.png` });
    await fx.page.keyboard.press('Escape');
    await expectPressed(fx.page, 'false');

    expect(fx.consoleErrors).toEqual([]);
  }, 240_000);

  test('no microphone button when STT_URL is unset', async () => {
    const fx = fixture as Fixture | null;
    expect(fx).not.toBeNull();
    if (fx === null) {
      return;
    }
    // Fresh context: session cookies are per host and would otherwise
    // carry the first instance's login over to this one.
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    try {
      await login(page, fx.originWithoutStt, fx.env.world.adminEmail);
      await page.goto(
        `${fx.originWithoutStt}/t/${fx.env.world.tenantKey}/page/${fx.env.world.p2}`,
        { waitUntil: 'domcontentloaded' },
      );
      await page.locator(EDITOR).waitFor({ timeout: 15_000 });
      // Status resolves (feature off) -> the button is never rendered.
      await expect.poll(() => page.locator(VOICE).count(), { timeout: 5000 }).toBe(0);
      // The toolbar does not reserve a gap for a hidden button.
      const topbar = page.locator('.editor-topbar');
      const overflow = await topbar.evaluate(
        (el) => (el as HTMLElement).scrollWidth - (el as HTMLElement).clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  }, 120_000);
});
