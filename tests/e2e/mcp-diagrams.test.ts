import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiToken } from '../../src/server/auth/tokens.js';
import { stopMermaidWorker } from '../../src/server/services/diagrams/mermaid.js';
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
 * Card D8 FINAL PROOF: an MCP client — not a human — creates a page with a
 * flowchart, a class diagram and a two-lane BPMN process, publishes it, and
 * Chromium shows all three rendered. The same browser tab then stays open
 * while a SECOND diagram is inserted over MCP: the connected live client
 * shows it without a reload. The published URL never needs Mermaid or
 * bpmn-js (cards D6/D7 doctrine), and every diagram arrived without a
 * single coordinate.
 */

const EDITOR = '.page-editor .tiptap';
const SHOTS = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-d8');

const FLOWCHART = 'flowchart TD\n  A[Plan] --> B[Ship]\n  B --> C{Happy?}\n  C -->|yes| D[Done]';
const CLASS_DIAGRAM =
  'classDiagram\n  Page <|-- Draft\n  Page : +String title\n  Draft : +commit()';
const TWO_LANE_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" id="D_1" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:collaboration id="Collab_1">
    <bpmn:participant id="Pool_1" name="Fulfillment" processRef="Process_1"/>
  </bpmn:collaboration>
  <bpmn:process id="Process_1" isExecutable="false">
    <bpmn:laneSet>
      <bpmn:lane id="Lane_1" name="Buyer"><bpmn:flowNodeRef>T1</bpmn:flowNodeRef></bpmn:lane>
      <bpmn:lane id="Lane_2" name="Seller"><bpmn:flowNodeRef>T2</bpmn:flowNodeRef><bpmn:flowNodeRef>E1</bpmn:flowNodeRef></bpmn:lane>
    </bpmn:laneSet>
    <bpmn:task id="T1" name="Place order"/>
    <bpmn:task id="T2" name="Ship goods"/>
    <bpmn:endEvent id="E1"/>
    <bpmn:sequenceFlow id="F1" sourceRef="T1" targetRef="T2"/>
    <bpmn:sequenceFlow id="F2" sourceRef="T2" targetRef="E1"/>
  </bpmn:process>
</bpmn:definitions>`;

const LATE_DIAGRAM = 'flowchart LR\n  Pre[Release built] --> Post[Published]';

/** Calls one MCP tool and JSON-parses the text payload (fixtures.ts shape,
 * reachable over an absolute origin here). */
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

describe('MCP diagram tools end to end (card D8 final proof)', () => {
  let env: E2eEnvironment;
  let origin: string;
  let pageUrl = '';
  let client: Client;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;

  beforeAll(async () => {
    await mkdir(SHOTS, { recursive: true });
    env = await openE2eEnvironment();
    const webDist = join(process.cwd(), 'node_modules', '.cache', 'moniki-e2e-web-d8');
    await buildWebBundle(webDist);
    origin = await env.serve(webDist);

    const tenant = await env.db
      .selectFrom('tenants')
      .select(['id', 'key'])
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
      name: 'd8-e2e',
      expiresAt: null,
    });
    client = new Client({ name: 'd8-e2e-client', version: '0.0.0' }, { capabilities: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
  }, 300_000); // cold start (bundle build + chromium) must survive a loaded gate runner

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await stopMermaidWorker();
    await env?.shutdown();
  });

  it('an agent creates, publishes and a browser renders flowchart, class and two-lane BPMN', async () => {
    // --- the agent works entirely through MCP tools ---
    const created = await call(client, 'create_page', {
      bookId: env.world.bk1,
      title: 'Agent diagram page',
      markdown: '# Agent diagram page\n\nAssembled by an MCP client, rendered by Chromium.\n',
    });
    expect(created.result.isError).toBeFalsy();
    const pageId = String(created.payload.id);

    const flow = await call(client, 'create_diagram', {
      page_id: pageId,
      type: 'mermaid',
      source: FLOWCHART,
      position: 'start',
    });
    expect(flow.result.isError).toBeFalsy();
    const klass = await call(client, 'create_diagram', {
      page_id: pageId,
      type: 'mermaid',
      source: CLASS_DIAGRAM,
    });
    expect(klass.result.isError).toBeFalsy();
    const bpmn = await call(client, 'create_diagram', {
      page_id: pageId,
      type: 'bpmn',
      source: TWO_LANE_BPMN, // not one coordinate sent
    });
    expect(bpmn.result.isError).toBeFalsy();
    // The page is still a draft — the publish rule answers honestly.
    expect(bpmn.payload.published).toBe(false);

    const listed = await call(client, 'list_diagrams', { page_id: pageId });
    expect(listed.payload.diagrams).toMatchObject([
      { block_id: flow.payload.block_id, type: 'mermaid' },
      { block_id: klass.payload.block_id, type: 'mermaid' },
      { block_id: bpmn.payload.block_id, type: 'bpmn' },
    ]);

    const published = await call(client, 'publish_page', { id: pageId });
    expect(published.result.isError).toBeFalsy();

    // --- the proof of the coordinates-free promise ---
    const stored = await call(client, 'get_diagram', {
      page_id: pageId,
      block_id: bpmn.payload.block_id,
    });
    expect(String(stored.payload.source)).toContain('BPMNShape');

    // --- Chromium shows all three rendered ---
    pageUrl = `${origin}/t/${env.world.tenantKey}/page/${pageId}`;
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    page = await context.newPage();
    await login(page, origin, env.world.adminEmail);
    await page.goto(pageUrl);
    await page.waitForSelector(EDITOR);

    try {
      await page.waitForFunction(
        () =>
          document.querySelectorAll('.editor-mermaid').length === 2 &&
          document.querySelectorAll('.editor-mermaid svg').length === 2 &&
          // bpmn-js adds a second defs svg inside the container — the canvas
          // svg with diagram elements is what proves the render.
          document.querySelectorAll('.editor-bpmn svg .djs-element').length > 0,
      );
    } catch (error) {
      await page.screenshot({ path: join(SHOTS, 'd8-debug.png'), fullPage: true });
      const diag = await page.evaluate(() => ({
        url: location.pathname,
        mermaid: document.querySelectorAll('.editor-mermaid').length,
        mermaidSvg: document.querySelectorAll('.editor-mermaid svg').length,
        bpmn: document.querySelectorAll('.editor-bpmn').length,
        bpmnSvg: document.querySelectorAll('.editor-bpmn svg').length,
        text: (document.querySelector('.page-editor')?.textContent ?? '').slice(0, 300),
      }));
      console.log('D8 DEBUG', JSON.stringify(diag));
      throw error;
    }
    const flowText = await page.locator('.editor-mermaid').nth(0).innerText();
    expect(flowText).toContain('Plan');
    expect(flowText).toContain('Done');
    const classText = await page.locator('.editor-mermaid').nth(1).innerText();
    expect(classText).toContain('Draft');
    const bpmnNodes = await page.locator('.editor-bpmn svg .djs-element').count();
    expect(bpmnNodes).toBeGreaterThanOrEqual(5); // pool, two lanes, nodes
    const bpmnText = await page.locator('.editor-bpmn').innerText();
    expect(bpmnText).toContain('Place order');
    expect(bpmnText).toContain('Seller');

    const shotPath = join(SHOTS, 'd8-agent-diagram-page.png');
    await page.screenshot({ path: shotPath, fullPage: true });
    expect(shotPath).toBeTruthy();

    // --- the connected client sees a NEW diagram without a reload ---
    const late = await call(client, 'create_diagram', {
      page_id: pageId,
      type: 'mermaid',
      source: LATE_DIAGRAM,
    });
    expect(late.result.isError).toBeFalsy();
    await page.waitForFunction(
      () => document.querySelectorAll('.editor-mermaid svg').length === 3,
      undefined,
      { timeout: 15_000 },
    );
    const lateText = await page.locator('.editor-mermaid').nth(2).innerText();
    expect(lateText).toContain('Published');
    // Still no reload happened: the BPMN view survived the live insert.
    expect(await page.locator('.editor-bpmn svg .djs-element').count()).toBeGreaterThan(0);
  }, 90_000);
});
