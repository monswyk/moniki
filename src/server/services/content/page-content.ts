import { z } from 'zod';
import type { JSONContent } from '@tiptap/core';
import { BLOCK_ID_TYPES, isBlockId } from '../../../shared/editor/blockId.js';
import { emptyDoc } from '../../../shared/editor/schema.js';
import { docToMarkdown, markdownToDoc } from '../../../shared/markdown/index.js';
import { titleSchema } from '../../../shared/hierarchy/createFields.js';
import { getLiveJson } from '../../collab/live.js';
import { newId } from '../../db/util.js';
import { defineService } from '../define.js';
import { ValidationError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/organizations.js';
import { contentHash, writeLivePage } from './live-write.js';
import { canonicalJson, pagesGetService } from './pages.js';

/**
 * Page content tools in Markdown (card D4, docs/spec/06 "Content format"):
 * an agent reads and writes pages as GitHub-flavoured Markdown without ever
 * touching ProseMirror JSON. All three ride the same converter as
 * export/import (docs/spec/08) and the shared live-write helper of card D4.
 * They are MCP-only — no HTTP routes, nothing in the web UI needs them
 * (card D4 point 8).
 */

const idSchema = z.string().min(1).max(64);

function conversionError(error: unknown): ValidationError {
  return new ValidationError([
    {
      path: 'markdown',
      message: error instanceof Error ? error.message : String(error),
    },
  ]);
}

// --- block id bookkeeping -----------------------------------------------------

function blockIdOf(node: JSONContent): string | null {
  const value = node.attrs?.['blockId'];
  return isBlockId(value) ? value : null;
}

function carriesBlockId(node: JSONContent): boolean {
  return (BLOCK_ID_TYPES as readonly string[]).includes(node.type ?? '');
}

function stripBlockIds(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripBlockIds);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'blockId') {
        continue;
      }
      out[key] = stripBlockIds(item);
    }
    // An `attrs` object that only carried a blockId (or was empty to begin
    // with, as the Yjs round trip emits it) must not count as a difference
    // against a parsed node without any `attrs` key at all.
    const attrs = out['attrs'];
    if (
      attrs !== null &&
      typeof attrs === 'object' &&
      !Array.isArray(attrs) &&
      Object.keys(attrs as Record<string, unknown>).length === 0
    ) {
      delete out['attrs'];
    }
    return out;
  }
  return value;
}

/** Content equality independent of block ids (canonical, sorted keys). */
function sameContent(a: unknown, b: unknown): boolean {
  return canonicalJson(stripBlockIds(a)) === canonicalJson(stripBlockIds(b));
}

function assignBlockIds(node: JSONContent): JSONContent {
  const copy: JSONContent = { ...node };
  if (Array.isArray(node.content)) {
    copy.content = node.content.map(assignBlockIds);
  }
  if (carriesBlockId(node) && blockIdOf(node) === null) {
    copy.attrs = { ...(node.attrs ?? {}), blockId: newId() };
  }
  return copy;
}

/**
 * A full replacement must not churn block ids of content nobody edited
 * (card D4): walk new and old top-level blocks in document order; a new
 * block whose content equals the current old block IS that block — it keeps
 * the old node with every id inside it. Anything else gets fresh ids.
 */
function carryBlockIds(nextDoc: JSONContent, currentDoc: unknown): JSONContent {
  const oldBlocks = Array.isArray((currentDoc as JSONContent).content)
    ? ((currentDoc as JSONContent).content as JSONContent[])
    : [];
  const newBlocks = Array.isArray(nextDoc.content) ? (nextDoc.content as JSONContent[]) : [];
  const out: JSONContent[] = [];
  let oi = 0;
  for (const block of newBlocks) {
    const old = oi < oldBlocks.length ? oldBlocks[oi]! : undefined;
    if (old !== undefined && sameContent(old, block)) {
      out.push(old);
      oi += 1;
    } else {
      out.push(assignBlockIds(block));
    }
  }
  return { ...nextDoc, content: out };
}

// --- heading sections (edit_section) -------------------------------------------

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

interface HeadingEntry {
  index: number;
  level: number;
  blockId: string;
  text: string;
}

function normalizeHeadingText(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function describeHeading(h: HeadingEntry): string {
  return `"${h.text}" (blockId: ${h.blockId === '' ? 'none yet' : h.blockId})`;
}

/**
 * Replace or append the section of one heading (card D4): the section
 * reaches from just after the heading to the next heading of the same or a
 * higher level; the heading itself always stays. `target` is a heading's
 * blockId or its exact text (whitespace-normalized); unknown or ambiguous
 * text answers a validation error listing the candidates with their
 * blockIds.
 */
function applySection(
  current: unknown,
  target: string,
  mode: 'replace' | 'append',
  markdown: string,
): JSONContent {
  const doc = current as JSONContent;
  const content = Array.isArray(doc.content) ? [...(doc.content as JSONContent[])] : [];
  const headings: HeadingEntry[] = [];
  content.forEach((node, index) => {
    if (node.type === 'heading') {
      const rawId = node.attrs?.['blockId'];
      headings.push({
        index,
        level: Number(node.attrs?.['level'] ?? 1),
        blockId: typeof rawId === 'string' ? rawId : '',
        text: normalizeHeadingText(textOf(node)),
      });
    }
  });
  let matches = headings.filter((h) => h.blockId !== '' && h.blockId === target);
  if (matches.length === 0) {
    const wanted = normalizeHeadingText(target);
    matches = headings.filter((h) => h.text === wanted);
  }
  if (matches.length === 0) {
    throw new ValidationError([
      {
        path: 'target',
        message:
          `No heading "${target}" on this page. Headings with blockId: ` +
          (headings.map(describeHeading).join('; ') || 'the page has no headings'),
      },
    ]);
  }
  if (matches.length > 1) {
    throw new ValidationError([
      {
        path: 'target',
        message:
          `Heading "${target}" is ambiguous. Candidates: ` +
          matches.map(describeHeading).join('; '),
      },
    ]);
  }
  const heading = matches[0]!;
  let end = content.length;
  for (let j = heading.index + 1; j < content.length; j += 1) {
    const candidate = content[j]!;
    if (candidate.type === 'heading' && Number(candidate.attrs?.['level'] ?? 1) <= heading.level) {
      end = j;
      break;
    }
  }
  let parsed: unknown;
  try {
    parsed = markdownToDoc(markdown);
  } catch (error) {
    throw conversionError(error);
  }
  const inserted = (
    Array.isArray((parsed as JSONContent).content)
      ? ((parsed as JSONContent).content as JSONContent[])
      : []
  ).map(assignBlockIds);
  if (mode === 'replace') {
    content.splice(heading.index + 1, end - (heading.index + 1), ...inserted);
  } else {
    content.splice(end, 0, ...inserted);
  }
  return { ...doc, content };
}

// --- services -----------------------------------------------------------------

const crumbSchema = z.object({ id: z.string(), title: z.string() });

/**
 * `get_page` (docs/spec/06): editors read the live working state, readers
 * the published state; drafts stay invisible to readers exactly like in
 * `get_page_meta` (this service reuses that handler, so 404 and role
 * behaviour cannot drift apart).
 */
export const pageGetContentService = defineService({
  name: 'pages.getContent',
  description:
    'Reads one page as GitHub-flavoured Markdown. Editors see the live working state, readers the published state; drafts are invisible to readers. The response carries version and contentHash — update_page demands both back.',
  input: z.object({ id: idSchema }),
  output: z.object({
    id: z.string(),
    title: z.string(),
    status: z.enum(['draft', 'published']),
    version: z.number().int().nonnegative(),
    hasUnpublishedChanges: z.boolean(),
    path: z.array(crumbSchema),
    markdown: z.string(),
    contentHash: z.string(),
  }),
  permission: {
    action: 'read',
    object(input: { id: string }) {
      return { type: 'page', id: input.id };
    },
  },
  // MCP-only variant without an HTTP binding: reads the page content and
  // changes nothing, so it is explicitly classified read-only (card F4).
  readOnly: true,
  mcp: { tool: 'get_page' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Reading page content');
    const meta = await pagesGetService.handler(ctx, { id });
    const isEditor = meta.role === 'editor' || meta.role === 'admin';
    const published: unknown =
      meta.contentJson === null ? emptyDoc() : (JSON.parse(meta.contentJson) as unknown);
    const content = isEditor ? ((await getLiveJson(tenantId, id, ctx.db)) ?? published) : published;
    let markdown: string;
    try {
      markdown = docToMarkdown(content as JSONContent);
    } catch (error) {
      // Something in the document cannot be expressed in Markdown: name it,
      // never hand back silently truncated content (card D4 point 6).
      throw conversionError(error);
    }
    const b = meta.breadcrumb;
    const path: { id: string; title: string }[] = [
      { id: b.organization.id, title: b.organization.title },
      { id: b.project.id, title: b.project.title },
      { id: b.book.id, title: b.book.title },
      ...(b.chapter === null || b.chapter === undefined
        ? []
        : [{ id: b.chapter.id, title: b.chapter.title }]),
      ...b.parents.map((p: { id: string; title: string }) => ({ id: p.id, title: p.title })),
      { id: meta.id, title: meta.title },
    ];
    return {
      id: meta.id,
      title: meta.title,
      status: meta.status,
      version: meta.version,
      hasUnpublishedChanges: meta.hasUnpublishedChanges,
      path,
      markdown,
      contentHash: contentHash(content),
    };
  },
});

/**
 * `update_page` (docs/spec/06): full replacement from Markdown. Both guards
 * must pass or nothing is written: `base_version` still equals the row
 * version, and `base_hash` still equals the live content hash — an agent
 * can never overwrite edits it has not seen, even inside one version.
 */
export const pageUpdateContentService = defineService({
  name: 'pages.updateContent',
  description:
    'Replaces the whole page content with GitHub-flavoured Markdown (optional rename). Demands version and contentHash from get_page; a stale read answers version_conflict with the current version and writes nothing. Blocks whose content is unchanged keep their block ids.',
  input: z.object({
    id: idSchema,
    markdown: z.string(),
    title: titleSchema.optional(),
    base_version: z.number().int().nonnegative(),
    base_hash: z.string().regex(/^[0-9a-f]{64}$/, 'base_hash must be a sha-256 hex digest'),
  }),
  output: z.object({
    version: z.number().int().nonnegative(),
    published: z.boolean(),
  }),
  permission: {
    action: 'edit',
    object(input: { id: string }) {
      return { type: 'page', id: input.id };
    },
  },
  mcp: { tool: 'update_page' },
  handler: async (ctx, input) =>
    writeLivePage(ctx, {
      pageId: input.id,
      baseVersion: input.base_version,
      baseHash: input.base_hash,
      title: input.title,
      change: (current) => carryBlockIds(markdownToDoc(input.markdown) as JSONContent, current),
    }),
});

/**
 * `edit_section` (docs/spec/06): replace or append the section under one
 * heading without sending the full page — everything outside the section,
 * including concurrent edits in other blocks, is untouched by construction.
 */
export const pageEditSectionService = defineService({
  name: 'pages.editSection',
  description:
    'Replaces or appends the section of one heading (heading text or heading blockId) with GitHub-flavoured Markdown. The section ends at the next heading of the same or a higher level; the heading itself stays. Unknown or ambiguous headings answer a validation error listing the candidates with their block ids.',
  input: z.object({
    id: idSchema,
    base_version: z.number().int().nonnegative(),
    target: z.string().min(1).max(500),
    mode: z.enum(['replace', 'append']),
    markdown: z.string(),
  }),
  output: z.object({
    version: z.number().int().nonnegative(),
    published: z.boolean(),
  }),
  permission: {
    action: 'edit',
    object(input: { id: string }) {
      return { type: 'page', id: input.id };
    },
  },
  mcp: { tool: 'edit_section' },
  handler: async (ctx, input) =>
    writeLivePage(ctx, {
      pageId: input.id,
      baseVersion: input.base_version,
      baseHash: null,
      change: (current) => applySection(current, input.target, input.mode, input.markdown),
    }),
});

export const pageContentServices = [
  pageGetContentService,
  pageUpdateContentService,
  pageEditSectionService,
];
