import { z } from 'zod';
import type { JSONContent } from '@tiptap/core';
import { isBlockId } from '../../../shared/editor/blockId.js';
import { emptyDoc } from '../../../shared/editor/schema.js';
import { getLiveJson } from '../../collab/live.js';
import { newId } from '../../db/util.js';
import { defineService } from '../define.js';
import type { AnyServiceDefinition } from '../define.js';
import { NotFoundError, ValidationError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/organizations.js';
import { contentHash, writeLivePage } from '../content/live-write.js';
import { livePageRow, pagesGetService } from '../content/pages.js';
import { normaliseMermaid } from './mermaid.js';

/**
 * Diagram tools on a page (card D8, docs/spec/12 "MCP tools"): an agent
 * lists the diagrams of a page, reads one source, inserts a new block and
 * replaces an existing source — without ever touching ProseMirror JSON.
 * Reads follow the `get_page` visibility doctrine (editors the live working
 * state, readers the published state); writes go through the D4 live-write
 * helper, so `version_conflict`, the publish rule and the live transaction
 * are identical to `update_page`. MCP-only — no HTTP routes.
 */

const idSchema = z.string().min(1).max(64);

const diagramTypeSchema = z.enum(['mermaid', 'bpmn']);
type DiagramType = z.infer<typeof diagramTypeSchema>;

/** The document attribute carrying the source of each diagram type. */
const SOURCE_ATTR: Record<DiagramType, string> = { mermaid: 'code', bpmn: 'xml' };

const PREVIEW_CHARS = 80;

function blockIdOf(node: JSONContent): string | null {
  const value = node.attrs?.['blockId'];
  return isBlockId(value) ? value : null;
}

function diagramSourceOf(node: JSONContent): { type: DiagramType; source: string } | null {
  if (node.type !== 'mermaid' && node.type !== 'bpmn') {
    return null;
  }
  const source = node.attrs?.[SOURCE_ATTR[node.type]];
  return { type: node.type, source: typeof source === 'string' ? source : '' };
}

function textOf(node: unknown): string {
  if (node === null || typeof node !== 'object') {
    return '';
  }
  const record = node as Record<string, unknown>;
  if (record['type'] === 'text' && typeof record['text'] === 'string') {
    return record['text'];
  }
  const children = record['content'];
  return Array.isArray(children) ? children.map(textOf).join('') : '';
}

interface DiagramEntry {
  block_id: string;
  type: DiagramType;
  heading: string | null;
  preview: string;
}

/**
 * Document-order walk collecting every diagram block — columns, panels and
 * collapsible sections are entered like any other container, so a diagram
 * in a column is found. `heading` is the nearest preceding heading text in
 * that reading order, `preview` the first 80 characters of the source.
 */
function collectDiagrams(
  node: JSONContent,
  heading: string | null,
  out: DiagramEntry[],
): string | null {
  let current = heading;
  if (node.type === 'heading') {
    const text = textOf(node).trim().replace(/\s+/g, ' ');
    if (text !== '') {
      current = text;
    }
  }
  const diagram = diagramSourceOf(node);
  if (diagram !== null) {
    const blockId = blockIdOf(node);
    if (blockId !== null) {
      out.push({
        block_id: blockId,
        type: diagram.type,
        heading: current,
        preview: Array.from(diagram.source).slice(0, PREVIEW_CHARS).join(''),
      });
    }
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content as JSONContent[]) {
      current = collectDiagrams(child, current, out);
    }
  }
  return current;
}

/**
 * The visibility-rules document of a page (docs/spec/06 "Content format"):
 * editors read the live working state, readers the published one. Reuses
 * `pagesGetService`, so 404 and role behaviour cannot drift from `get_page`.
 */
async function readVisibleDoc(
  ctx: Parameters<typeof pagesGetService.handler>[0],
  pageId: string,
): Promise<{ doc: JSONContent; version: number }> {
  const { tenantId } = requireTenantContext(ctx, 'Reading page content');
  const meta = await pagesGetService.handler(ctx, { id: pageId });
  const isEditor = meta.role === 'editor' || meta.role === 'admin';
  const published: JSONContent =
    meta.contentJson === null ? emptyDoc() : (JSON.parse(meta.contentJson) as JSONContent);
  const doc = isEditor ? ((await getLiveJson(tenantId, pageId, ctx.db)) ?? published) : published;
  return { doc: doc as JSONContent, version: meta.version };
}

function describeBlock(node: JSONContent): string {
  const diagram = diagramSourceOf(node);
  if (diagram === null) {
    return '';
  }
  const blockId = blockIdOf(node);
  return blockId === null ? '' : `${diagram.type} block ${blockId}`;
}

/** All diagram blocks of a document as `type blockId` descriptions (the
 * candidate list an unknown `block_id` error names back to the agent). */
function knownDiagrams(node: JSONContent, out: string[]): string[] {
  const description = describeBlock(node);
  if (description !== '') {
    out.push(description);
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content as JSONContent[]) {
      knownDiagrams(child, out);
    }
  }
  return out;
}

function unknownBlockError(page: JSONContent, blockId: string): ValidationError {
  const known = knownDiagrams(page, []);
  return new ValidationError([
    {
      path: 'block_id',
      message:
        `No diagram block with blockId "${blockId}" on this page. Diagrams on the page: ` +
        (known.length > 0 ? known.join('; ') : 'none'),
    },
  ]);
}

// --- insertion (create_diagram) ----------------------------------------------

type InsertPosition = 'start' | 'end' | { after_block_id: string };

function withContent(node: JSONContent, content: JSONContent[]): JSONContent {
  return { ...node, content };
}

/**
 * Pure insertion of one block into a document. `start`/`end` address the
 * top level; an `after_block_id` is searched recursively, so a block inside
 * a column, panel or collapsible section gets its sibling inserted IN that
 * container — the reader sees the diagram where the agent aimed it.
 */
function insertBlock(
  node: JSONContent,
  position: InsertPosition,
  block: JSONContent,
  isRoot: boolean,
): { doc: JSONContent; inserted: boolean } {
  const children = Array.isArray(node.content) ? (node.content as JSONContent[]) : null;
  if (typeof position !== 'string' && children !== null) {
    const target = position.after_block_id;
    const found = children.map((child) => insertBlock(child, position, block, false));
    const childHit = found.some((entry) => entry.inserted);
    if (childHit) {
      return {
        doc: withContent(
          node,
          found.map((entry) => entry.doc),
        ),
        inserted: true,
      };
    }
    const at = children.findIndex((child) => blockIdOf(child) === target);
    if (at >= 0) {
      const next = [...children];
      next.splice(at + 1, 0, block);
      return { doc: withContent(node, next), inserted: true };
    }
    return { doc: node, inserted: false };
  }
  if (isRoot && children !== null) {
    const next = [...children];
    if (position === 'start') {
      next.unshift(block);
    } else {
      next.push(block);
    }
    return { doc: withContent(node, next), inserted: true };
  }
  return { doc: node, inserted: false };
}

function applyInsert(current: unknown, position: InsertPosition, block: JSONContent): JSONContent {
  const doc = current as JSONContent;
  if (doc.content === undefined || doc.content === null) {
    // An empty document node has no content array yet — the block becomes it.
    return { ...doc, content: [block] };
  }
  const result = insertBlock(doc, position, block, true);
  if (!result.inserted) {
    const known: string[] = [];
    const walk = (node: JSONContent): void => {
      const id = blockIdOf(node);
      if (id !== null) {
        known.push(`${node.type ?? 'block'} ${id}`);
      }
      if (Array.isArray(node.content)) {
        for (const child of node.content as JSONContent[]) {
          walk(child);
        }
      }
    };
    walk(doc);
    throw new ValidationError([
      {
        path: 'position',
        message:
          `No block with blockId "${String((position as { after_block_id: string }).after_block_id)}" ` +
          `on this page. Known blocks: ${known.slice(0, 30).join(', ') || 'none'}`,
      },
    ]);
  }
  return result.doc;
}

// --- replacement (update_diagram) ---------------------------------------------

/** Pure source replacement of ONE diagram block; the blockId and every
 * other block (and every other attribute) stay exactly as they are. */
function replaceDiagramSource(
  node: JSONContent,
  blockId: string,
  source: string,
): { doc: JSONContent; replaced: boolean } {
  const diagram = diagramSourceOf(node);
  if (diagram !== null && blockIdOf(node) === blockId) {
    return {
      doc: { ...node, attrs: { ...(node.attrs ?? {}), [SOURCE_ATTR[diagram.type]]: source } },
      replaced: true,
    };
  }
  if (Array.isArray(node.content)) {
    const found = (node.content as JSONContent[]).map((child) =>
      replaceDiagramSource(child, blockId, source),
    );
    if (found.some((entry) => entry.replaced)) {
      return {
        doc: withContent(
          node,
          found.map((entry) => entry.doc),
        ),
        replaced: true,
      };
    }
  }
  return { doc: node, replaced: false };
}

const writeOutput = z.object({
  version: z.number().int().nonnegative(),
  published: z.boolean(),
});

// --- services -----------------------------------------------------------------

/** `list_diagrams` (docs/spec/12): every diagram block in reading order,
 * nested containers included. */
export const diagramsListService = defineService({
  name: 'diagrams.listOnPage',
  description:
    'Lists all diagram blocks of a page in reading order, including diagrams inside columns, panels and collapsible sections. Each entry: block_id, type (mermaid|bpmn), heading (nearest preceding heading text or null), preview (first 80 characters of the source). Use get_diagram to read a full source.',
  input: z.object({ page_id: idSchema }),
  output: z.object({
    diagrams: z.array(
      z.object({
        block_id: z.string(),
        type: diagramTypeSchema,
        heading: z.string().nullable(),
        preview: z.string(),
      }),
    ),
  }),
  permission: {
    action: 'read',
    object(input: { page_id: string }) {
      return { type: 'page', id: input.page_id };
    },
  },
  // MCP-only variant without an HTTP binding: reads diagram blocks and
  // changes nothing, so it is explicitly classified read-only (card F4).
  readOnly: true,
  mcp: { tool: 'list_diagrams' },
  handler: async (ctx, { page_id }) => {
    const { doc } = await readVisibleDoc(ctx, page_id);
    const diagrams: DiagramEntry[] = [];
    collectDiagrams(doc, null, diagrams);
    return { diagrams };
  },
});

/** `get_diagram` (docs/spec/12): one block's type, full source, page version. */
export const diagramsGetService = defineService({
  name: 'diagrams.getOnPage',
  description:
    'Reads one diagram block: type, full source and the page version. Send that version back as base_version of update_diagram; it is also the version get_page reports.',
  input: z.object({ page_id: idSchema, block_id: idSchema }),
  output: z.object({
    block_id: z.string(),
    type: diagramTypeSchema,
    source: z.string(),
    version: z.number().int().nonnegative(),
    content_hash: z.string(),
  }),
  permission: {
    action: 'read',
    object(input: { page_id: string }) {
      return { type: 'page', id: input.page_id };
    },
  },
  // MCP-only variant without an HTTP binding: reads diagram blocks and
  // changes nothing, so it is explicitly classified read-only (card F4).
  readOnly: true,
  mcp: { tool: 'get_diagram' },
  handler: async (ctx, { page_id, block_id }) => {
    const { doc, version } = await readVisibleDoc(ctx, page_id);
    const found = knownDiagramByBlockId(doc, block_id);
    if (found === null) {
      throw unknownBlockError(doc, block_id);
    }
    return {
      block_id,
      type: found.type,
      source: found.source,
      version,
      content_hash: contentHash(doc),
    };
  },
});

function knownDiagramByBlockId(
  doc: JSONContent,
  blockId: string,
): { type: DiagramType; source: string } | null {
  const diagram = diagramSourceOf(doc);
  if (diagram !== null && blockIdOf(doc) === blockId) {
    return diagram;
  }
  if (Array.isArray(doc.content)) {
    for (const child of doc.content as JSONContent[]) {
      const nested = knownDiagramByBlockId(child, blockId);
      if (nested !== null) {
        return nested;
      }
    }
  }
  return null;
}

/** `create_diagram` (docs/spec/12): insert a new diagram block. */
export const diagramsCreateService = defineService({
  name: 'diagrams.createOnPage',
  description:
    'Inserts a diagram block into a page. Types: mermaid (flowchart, sequence, class, state, ER, gantt — flows, interactions, structures, schedules) and bpmn (BPMN 2.0 XML — business processes). Send BPMN WITHOUT coordinates (no BPMNDI section): the server computes the layout, including pools, lanes and message flows. Minimal mermaid example: "flowchart TD\\n  A[Start] --> B[Done]". Minimal BPMN example: a <definitions> element with the bpmn/bpmndi namespace attributes and one <bpmn:task> inside <bpmn:process>. position: "end" (default), "start" or { "after_block_id": "<id>" } — an id inside a column or panel inserts there. Invalid sources answer invalid_diagram with message and line and write nothing. The page version is NOT demanded: an insert is a positional write. A published page without pending changes publishes the write (published: true); otherwise it stays a draft.',
  input: z.object({
    page_id: idSchema,
    type: diagramTypeSchema,
    source: z.string().min(1),
    position: z
      .union([z.enum(['start', 'end']), z.object({ after_block_id: z.string().min(1).max(64) })])
      .default('end'),
  }),
  output: z.object({
    block_id: z.string(),
    version: z.number().int().nonnegative(),
    published: z.boolean(),
  }),
  permission: {
    action: 'edit',
    object(input: { page_id: string }) {
      return { type: 'page', id: input.page_id };
    },
  },
  mcp: { tool: 'create_diagram' },
  handler: async (ctx, input) => {
    const { tenantId } = requireTenantContext(ctx, 'Writing page content');
    if (input.type === 'mermaid') {
      await normaliseMermaid(input.source);
    }
    // BPMN validation and layout run inside the D4 helper over the whole
    // prospective document — an invalid source fails there with
    // invalid_diagram before anything is written (docs/spec/12).
    const page = await livePageRow(ctx.db, tenantId, input.page_id);
    if (page === undefined) {
      throw new NotFoundError();
    }
    const blockId = newId();
    const block: JSONContent = {
      type: input.type,
      attrs: { blockId, [SOURCE_ATTR[input.type]]: input.source },
    };
    const outcome = await writeLivePage(ctx, {
      pageId: input.page_id,
      baseVersion: page.version,
      baseHash: null,
      change: (current) => applyInsert(current, input.position as InsertPosition, block),
    });
    return { block_id: blockId, version: outcome.version, published: outcome.published };
  },
});

/** `update_diagram` (docs/spec/12): replace exactly one block's source. */
export const diagramsUpdateService = defineService({
  name: 'diagrams.updateOnPage',
  description:
    'Replaces the source of one diagram block; the block_id and every other block stay untouched. base_version: take the version from get_diagram or get_page. A stale base_version answers version_conflict with the current version and writes nothing — re-read the diagram with get_diagram and retry with the returned version. Invalid sources answer invalid_diagram with message and line and write nothing; for bpmn, send the source without coordinates and the server lays it out again.',
  input: z.object({
    page_id: idSchema,
    block_id: idSchema,
    source: z.string().min(1),
    base_version: z.number().int().nonnegative(),
  }),
  output: writeOutput,
  permission: {
    action: 'edit',
    object(input: { page_id: string }) {
      return { type: 'page', id: input.page_id };
    },
  },
  mcp: { tool: 'update_diagram' },
  handler: async (ctx, input) => {
    const { doc } = await readVisibleDoc(ctx, input.page_id);
    const existing = knownDiagramByBlockId(doc, input.block_id);
    if (existing === null) {
      throw unknownBlockError(doc, input.block_id);
    }
    if (existing.type === 'mermaid') {
      await normaliseMermaid(input.source);
    }
    const outcome = await writeLivePage(ctx, {
      pageId: input.page_id,
      baseVersion: input.base_version,
      baseHash: null,
      change: (current) => {
        const result = replaceDiagramSource(current as JSONContent, input.block_id, input.source);
        if (!result.replaced) {
          // The block vanished between the read and the transaction.
          throw unknownBlockError(current as JSONContent, input.block_id);
        }
        return result.doc;
      },
    });
    return { version: outcome.version, published: outcome.published };
  },
});

export const pageDiagramServices: readonly AnyServiceDefinition[] = [
  diagramsListService,
  diagramsGetService,
  diagramsCreateService,
  diagramsUpdateService,
];
