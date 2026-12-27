import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import { isBlockId } from '../../../src/shared/editor/blockId.js';
import { scoped } from '../../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../../src/server/db/util.js';
import { stopMermaidWorker } from '../../../src/server/services/diagrams/mermaid.js';
import {
  callTool,
  connectClient,
  mintToken,
  openAdminTest,
  seedMembership,
  seedUser,
} from './fixtures.js';

/**
 * Card D8 point 3: the diagram tools over real HTTP with the official SDK
 * client — create, list, get and update for both types, the six mermaid
 * families, invalid sources that change nothing, version conflicts, inserts
 * inside a column, and the reader boundaries. The live browser view of an
 * agent-inserted diagram is the e2e proof in tests/e2e/mcp-diagrams.test.ts.
 */

const FLOWCHART = 'flowchart TD\n  A[Start] --> B[Done]';
const CLASS_DIAGRAM = 'classDiagram\n  Animal <|-- Duck';

const VALID_MERMAID: Record<string, string> = {
  flowchart: FLOWCHART,
  sequence: 'sequenceDiagram\n  Alice->>Bob: Hello',
  class: CLASS_DIAGRAM,
  state: 'stateDiagram-v2\n  [*] --> Still',
  er: 'erDiagram\n  CUSTOMER ||--o{ ORDER : places',
  gantt: 'gantt\n  title T\n  dateFormat YYYY-MM-DD\n  section S\n  Task : t1, 2024-01-01, 3d',
};

const BROKEN_MERMAID: Record<string, string> = {
  flowchart: 'flowchart TD\n  A[Start] -->',
  sequence: 'sequenceDiagram\n  Alice->> : ',
  class: 'classDiagram\n  A <--|',
  state: 'stateDiagram-v2\n  [*] -',
  er: 'erDiagram\n  A |',
  gantt: 'gantt\n  section',
};

/** Two pools with lanes and a message flow — no BPMNDI anywhere. */
const TWO_POOL_BPMN = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" id="D_1" targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:message id="Msg_1" name="order"/>
  <bpmn:collaboration id="Collab_1">
    <bpmn:participant id="Pool_A" name="Company A" processRef="Process_A"/>
    <bpmn:participant id="Pool_B" name="Company B" processRef="Process_B"/>
    <bpmn:messageFlow id="Flow_1" sourceRef="A3" targetRef="B1" messageRef="Msg_1"/>
  </bpmn:collaboration>
  <bpmn:process id="Process_A" isExecutable="false">
    <bpmn:laneSet>
      <bpmn:lane id="Lane_A1" name="Ordering"><bpmn:flowNodeRef>A1</bpmn:flowNodeRef><bpmn:flowNodeRef>A2</bpmn:flowNodeRef></bpmn:lane>
      <bpmn:lane id="Lane_A2" name="Delivery"><bpmn:flowNodeRef>A3</bpmn:flowNodeRef></bpmn:lane>
    </bpmn:laneSet>
    <bpmn:startEvent id="A1"/>
    <bpmn:task id="A2" name="Order"/>
    <bpmn:task id="A3" name="Send"/>
    <bpmn:sequenceFlow id="S1" sourceRef="A1" targetRef="A2"/>
    <bpmn:sequenceFlow id="S2" sourceRef="A2" targetRef="A3"/>
  </bpmn:process>
  <bpmn:process id="Process_B" isExecutable="false">
    <bpmn:laneSet>
      <bpmn:lane id="Lane_B1" name="Receiving"><bpmn:flowNodeRef>B1</bpmn:flowNodeRef><bpmn:flowNodeRef>B2</bpmn:flowNodeRef></bpmn:lane>
    </bpmn:laneSet>
    <bpmn:task id="B1" name="Receive"/>
    <bpmn:endEvent id="B2"/>
    <bpmn:sequenceFlow id="S3" sourceRef="B1" targetRef="B2"/>
  </bpmn:process>
</bpmn:definitions>`;

afterAll(async () => {
  await stopMermaidWorker();
});

/** Opens the seeded book so plain tenant users may read its published pages
 * (the same pattern as the card D7 e2e). */
async function openBook(db: Parameters<typeof scoped>[0], tenantId: string): Promise<void> {
  await scoped(db, tenantId)
    .updateTable('books')
    .set({ is_public: true, updated_at: nowMs() })
    .execute();
}

describe('MCP diagram tools (card D8)', () => {
  // The first test pays the cold-start cost (schema plus app boot); under a
  // busy gate runner that exceeds the 5 s default, so it gets an explicit cap.
  it('creates, lists, reads and updates diagrams of both types', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d8-mcp-'));
    const { app, port, token, bookId } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      for (const tool of [
        'list_diagrams',
        'get_diagram',
        'create_diagram',
        'update_diagram',
        'validate_diagram',
      ]) {
        expect(names, tool).toContain(tool);
      }
      const listTool = (await client.listTools()).tools.find((t) => t.name === 'list_diagrams');
      expect(listTool?.annotations?.readOnlyHint).toBe(true);
      const createTool = (await client.listTools()).tools.find((t) => t.name === 'create_diagram');
      expect(createTool?.annotations?.readOnlyHint).toBe(false);
      expect(createTool?.annotations?.destructiveHint).toBe(false);
      // Agent-facing descriptions (card point 3): the BPMN promise and the
      // conflict recipe must be readable from the tool list itself.
      expect(String(createTool?.description)).toMatch(/WITHOUT coordinates/i);
      expect(String(createTool?.description)).toContain('flowchart TD');
      const updateTool = (await client.listTools()).tools.find((t) => t.name === 'update_diagram');
      expect(String(updateTool?.description)).toContain('version_conflict');

      const created = await callTool(client, 'create_page', {
        bookId,
        title: 'D8 diagrams',
        markdown: '# Diagram page\n\nIntro paragraph.\n',
      });
      const pageId = created.payload.id as string;
      expect((await callTool(client, 'publish_page', { id: pageId })).payload.version).toBe(1);

      const mermaid = await callTool(client, 'create_diagram', {
        page_id: pageId,
        type: 'mermaid',
        source: FLOWCHART,
      });
      expect(mermaid.result.isError).toBeFalsy();
      expect(isBlockId(mermaid.payload.block_id)).toBe(true);
      expect(mermaid.payload.version).toBe(2);
      expect(mermaid.payload.published).toBe(true);

      const bpmn = await callTool(client, 'create_diagram', {
        page_id: pageId,
        type: 'bpmn',
        source: TWO_POOL_BPMN,
      });
      expect(bpmn.result.isError).toBeFalsy();
      expect(bpmn.payload.version).toBe(3);
      expect(bpmn.payload.published).toBe(true);

      const list = await callTool(client, 'list_diagrams', { page_id: pageId });
      expect(list.result.isError).toBeFalsy();
      const diagrams = list.payload.diagrams as {
        block_id: string;
        type: string;
        heading: string | null;
        preview: string;
      }[];
      expect(diagrams.map((d) => d.type)).toEqual(['mermaid', 'bpmn']);
      expect(diagrams[0]?.block_id).toBe(mermaid.payload.block_id);
      expect(diagrams[0]?.heading).toBe('Diagram page');
      expect(diagrams[0]?.preview).toBe(FLOWCHART.slice(0, 80));
      expect(diagrams[1]?.preview).toContain('<?xml');

      const read = await callTool(client, 'get_diagram', {
        page_id: pageId,
        block_id: bpmn.payload.block_id,
      });
      expect(read.result.isError).toBeFalsy();
      expect(read.payload.type).toBe('bpmn');
      expect(read.payload.version).toBe(3);
      expect(String(read.payload.content_hash)).toMatch(/^[0-9a-f]{64}$/);
      // The stored source is normalised: layout computed over both pools.
      const stored = String(read.payload.source);
      expect(stored).toContain('<bpmndi:BPMNDiagram');
      expect(stored).toContain('bpmnElement="Lane_A1"');
      expect(stored).toContain('BPMNShape');

      const update = await callTool(client, 'update_diagram', {
        page_id: pageId,
        block_id: mermaid.payload.block_id,
        source: CLASS_DIAGRAM,
        base_version: 3,
      });
      expect(update.result.isError).toBeFalsy();
      expect(update.payload.version).toBe(4);
      expect(update.payload.published).toBe(true);

      const reread = await callTool(client, 'get_diagram', {
        page_id: pageId,
        block_id: mermaid.payload.block_id,
      });
      expect(reread.payload.source).toBe(CLASS_DIAGRAM);
      const page = await callTool(client, 'get_page', { id: pageId });
      expect(String(page.payload.markdown)).toContain('```mermaid\nclassDiagram');
      expect(String(page.payload.markdown)).toContain('```bpmn');
      expect(String(page.payload.markdown)).toContain('Intro paragraph.');

      // update_diagram touched only that block: the BPMN block is intact.
      const bpmnAfter = await callTool(client, 'get_diagram', {
        page_id: pageId,
        block_id: bpmn.payload.block_id,
      });
      expect(String(bpmnAfter.payload.source)).toContain('Company B');
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('accepts the six mermaid families and changes nothing for broken sources', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d8-families-'));
    const { app, port, token, bookId } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      const pageId = (
        await callTool(client, 'create_page', {
          bookId,
          title: 'Families',
          markdown: '# Families\n',
        })
      ).payload.id as string;
      await callTool(client, 'publish_page', { id: pageId });
      const before = await callTool(client, 'get_page', { id: pageId });

      for (const [family, source] of Object.entries(VALID_MERMAID)) {
        const checked = await callTool(client, 'validate_diagram', {
          type: 'mermaid',
          source,
        });
        expect(checked.payload.valid, family).toBe(true);
        expect(checked.payload.source, family).toBe(source);
      }

      for (const [family, source] of Object.entries(BROKEN_MERMAID)) {
        const checked = await callTool(client, 'validate_diagram', {
          type: 'mermaid',
          source,
        });
        expect(checked.payload.valid, family).toBe(false);
        const errors = checked.payload.errors as { message: string; line?: number }[];
        expect(errors[0]?.message, family).not.toBe('');
        expect(errors[0]?.line, family).toBeGreaterThan(0);

        const stored = await callTool(client, 'create_diagram', {
          page_id: pageId,
          type: 'mermaid',
          source,
        });
        expect(stored.result.isError, family).toBe(true);
        expect(stored.payload.code, family).toBe('invalid_diagram');
      }

      // Nothing was stored for any broken source.
      const after = await callTool(client, 'get_page', { id: pageId });
      expect(after.payload.version).toBe(before.payload.version);
      expect(after.payload.markdown).toBe(before.payload.markdown);
      const diagrams = (await callTool(client, 'list_diagrams', { page_id: pageId })).payload
        .diagrams;
      expect(diagrams).toEqual([]);
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('answers version_conflict on a stale base_version and writes nothing', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d8-conflict-'));
    const { app, port, token, bookId } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      const pageId = (
        await callTool(client, 'create_page', { bookId, title: 'Conflict', markdown: '# C\n' })
      ).payload.id as string;
      await callTool(client, 'publish_page', { id: pageId });
      const created = await callTool(client, 'create_diagram', {
        page_id: pageId,
        type: 'mermaid',
        source: FLOWCHART,
      });
      const stale = await callTool(client, 'update_diagram', {
        page_id: pageId,
        block_id: created.payload.block_id,
        source: CLASS_DIAGRAM,
        base_version: 1, // the diagram write made the page version 2
      });
      expect(stale.result.isError).toBe(true);
      expect(stale.payload.code).toBe('version_conflict');
      expect(stale.payload.details).toEqual({ current_version: 2 });
      expect(String(stale.payload.message)).toContain('changed since it was read');
      const read = await callTool(client, 'get_diagram', {
        page_id: pageId,
        block_id: created.payload.block_id,
      });
      expect(read.payload.source).toBe(FLOWCHART);
      expect(read.payload.version).toBe(2);
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('inserts after a block inside a column into that column', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d8-column-'));
    const { app, port, token, bookId } = await openAdminTest({ DATA_DIR: dataDir });
    const client = await connectClient(port, token);
    try {
      const leftId = newId();
      const rightId = newId();
      const pageId = (
        await callTool(client, 'create_page', {
          bookId,
          title: 'Columns',
          contentJson: {
            type: 'doc',
            content: [
              { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Cols' }] },
              {
                type: 'columns',
                attrs: { blockId: newId() },
                content: [
                  {
                    type: 'column',
                    content: [
                      {
                        type: 'paragraph',
                        attrs: { blockId: leftId },
                        content: [{ type: 'text', text: 'Left text' }],
                      },
                    ],
                  },
                  {
                    type: 'column',
                    content: [
                      {
                        type: 'paragraph',
                        attrs: { blockId: rightId },
                        content: [{ type: 'text', text: 'Right text' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        })
      ).payload.id as string;
      await callTool(client, 'publish_page', { id: pageId });

      const created = await callTool(client, 'create_diagram', {
        page_id: pageId,
        type: 'mermaid',
        source: FLOWCHART,
        position: { after_block_id: leftId },
      });
      expect(created.result.isError).toBeFalsy();

      const list = await callTool(client, 'list_diagrams', { page_id: pageId });
      const diagrams = list.payload.diagrams as { block_id: string; heading: string | null }[];
      expect(diagrams.map((d) => d.block_id)).toEqual([created.payload.block_id]);
      expect(diagrams[0]?.heading).toBe('Cols');

      // Structured proof: the mermaid node sits inside the FIRST column now.
      const meta = await callTool(client, 'get_page_meta', { id: pageId });
      const doc = JSON.parse(String(meta.payload.contentJson)) as JSONContent;
      const columns = (doc.content as JSONContent[]).find((n) => n.type === 'columns');
      const columnContents = (columns?.content as JSONContent[]).map((column) =>
        (column.content as JSONContent[]).map((block) => block.type),
      );
      expect(columnContents[0]).toEqual(['paragraph', 'mermaid']);
      expect(columnContents[1]).toEqual(['paragraph']);

      // And the markdown round-trip keeps it in the left column.
      const page = await callTool(client, 'get_page', { id: pageId });
      const markdown = String(page.payload.markdown);
      const firstColumn = markdown.indexOf('<!-- moniki:column -->');
      const secondColumn = markdown.indexOf('<!-- moniki:column -->', firstColumn + 1);
      const fence = markdown.indexOf('```mermaid');
      expect(fence).toBeGreaterThan(firstColumn);
      expect(fence).toBeLessThan(secondColumn);
    } finally {
      await client.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('plain tenant users may list and read but never create or update', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d8-reader-'));
    const { app, port, token, bookId, db, tenantId } = await openAdminTest({ DATA_DIR: dataDir });
    const admin = await connectClient(port, token);
    try {
      const pageId = (
        await callTool(admin, 'create_page', { bookId, title: 'Boundary', markdown: '# B\n' })
      ).payload.id as string;
      await callTool(admin, 'publish_page', { id: pageId });
      const diagram = await callTool(admin, 'create_diagram', {
        page_id: pageId,
        type: 'mermaid',
        source: FLOWCHART,
      });

      const readerId = await seedUser(db, 'reader@d8.example');
      await seedMembership(db, tenantId, readerId, 'user');
      await openBook(db, tenantId);
      const { token: readerToken } = await mintToken(db, tenantId, readerId);
      const reader = await connectClient(port, readerToken);
      try {
        const listed = await callTool(reader, 'list_diagrams', { page_id: pageId });
        expect(listed.result.isError).toBeFalsy();
        expect((listed.payload.diagrams as unknown[]).length).toBe(1);
        const read = await callTool(reader, 'get_diagram', {
          page_id: pageId,
          block_id: diagram.payload.block_id,
        });
        expect(read.result.isError).toBeFalsy();
        expect(read.payload.source).toBe(FLOWCHART);

        const deniedCreate = await callTool(reader, 'create_diagram', {
          page_id: pageId,
          type: 'mermaid',
          source: FLOWCHART,
        });
        expect(deniedCreate.result.isError).toBe(true);
        expect(deniedCreate.payload.code).toBe('forbidden');
        const deniedUpdate = await callTool(reader, 'update_diagram', {
          page_id: pageId,
          block_id: diagram.payload.block_id,
          source: CLASS_DIAGRAM,
          base_version: 2,
        });
        expect(deniedUpdate.result.isError).toBe(true);
        expect(deniedUpdate.payload.code).toBe('forbidden');
      } finally {
        await reader.close();
      }
    } finally {
      await admin.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('draft writes stay unpublished and invisible to readers until publish', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'moniki-d8-draft-'));
    const { app, port, token, bookId, db, tenantId } = await openAdminTest({ DATA_DIR: dataDir });
    const admin = await connectClient(port, token);
    try {
      const pageId = (
        await callTool(admin, 'create_page', { bookId, title: 'Drafty', markdown: '# D\n' })
      ).payload.id as string;
      const created = await callTool(admin, 'create_diagram', {
        page_id: pageId,
        type: 'bpmn',
        source: TWO_POOL_BPMN,
      });
      expect(created.payload.published).toBe(false);

      const readerId = await seedUser(db, 'draft-reader@d8.example');
      await seedMembership(db, tenantId, readerId, 'user');
      await openBook(db, tenantId);
      const { token: readerToken } = await mintToken(db, tenantId, readerId);
      const reader = await connectClient(port, readerToken);
      try {
        const hidden = await callTool(reader, 'list_diagrams', { page_id: pageId });
        expect(hidden.result.isError).toBe(true);
        expect(hidden.payload.code).toBe('not_found');

        const published = await callTool(admin, 'publish_page', { id: pageId });
        expect(published.result.isError).toBeFalsy();
        const visible = await callTool(reader, 'list_diagrams', { page_id: pageId });
        expect((visible.payload.diagrams as unknown[]).length).toBe(1);
      } finally {
        await reader.close();
      }
    } finally {
      await admin.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
