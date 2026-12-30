/**
 * Mapping between the vault Markdown source model (card V2) and the shared
 * TipTap document (card V8, spec 13 §3). The editor edits ProseMirror JSON;
 * the file is only ever written through `serializeVaultMarkdown`, so this
 * module never touches bytes itself — it turns blocks into nodes and back.
 *
 * Round-trip discipline: an untouched block must come back out of the
 * editor with a node that `canonical()` sees as identical to the parsed
 * one, because `serialize` copies the verbatim source exactly then. Fields
 * that were absent in the source stay absent; an untouched block is handed
 * back as the source node itself, so its raw spans survive byte for byte.
 */

import type { JSONContent } from '@tiptap/core';
import type {
  VaultBlock,
  VaultBlockNode,
  VaultEditedDoc,
  VaultInlineNode,
  VaultListItemNode,
  VaultMark,
  VaultSourceDoc,
  VaultTextRun,
} from '../../shared/vault-markdown';
import { canonical } from '../../shared/vault-markdown';
import type { VaultNodeRow } from '../api/vaults';

/** Kinds the shared panel node can carry; a callout of another kind — or
 * with a title/fold marker the panel cannot express — stays a source block
 * instead of silently losing those parts on the next save. */
const PANEL_KINDS: readonly string[] = ['info', 'note', 'warning', 'success'];

/** Context the page provides around the pure mapping: attachment URLs and
 * the file's rendering style for nodes the editor cannot show (rendered
 * back to Markdown for their source block). */
export interface VaultLinkContext {
  /** Markdown url (as stored) -> display src; an attachment of the vault
   * becomes its serving URL, anything else passes through. */
  imageSrc(url: string): string;
  /** Display src (as the editor holds it) -> Markdown url to store. */
  imageMarkdownUrl(src: string): string;
  /** Markdown spelling of a node the schema lacks, in this file's style. */
  renderFallback(node: VaultBlockNode): string;
}

// ---------------------------------------------------------------------------
// Source model -> ProseMirror document
// ---------------------------------------------------------------------------

/** The level-1 heading at the very start of a file is the page title
 * (card V8 §2); it stays a text block, only displayed as the title. */
export function titleBlockOf(doc: VaultSourceDoc): VaultBlock | null {
  const first = doc.blocks[0];
  if (first !== undefined && first.node.type === 'heading' && first.node.level === 1) {
    return first;
  }
  return null;
}

/** Plain text of a block's inlines, for the title input. */
export function plainTitle(block: VaultBlock): string {
  return block.node.type === 'heading' ? inlinesPlainText(block.node.content) : '';
}

function inlinesPlainText(parts: VaultInlineNode[]): string {
  return parts
    .map((part) => {
      switch (part.type) {
        case 'text':
          return part.text;
        case 'wikiLink':
          return part.alias ?? part.target;
        case 'embed':
          return part.target;
        case 'image':
          return part.alt ?? part.url;
        case 'hardBreak':
          return ' ';
      }
    })
    .join('');
}

/** Full document JSON for the editor: every top-level block once, title
 * heading included (it is part of the text). */
export function vaultDocToPmDoc(doc: VaultSourceDoc, ctx: VaultLinkContext): JSONContent {
  return {
    type: 'doc',
    content: doc.blocks.map((block) => topBlockToPm(block, ctx)),
  };
}

function topBlockToPm(block: VaultBlock, ctx: VaultLinkContext): JSONContent {
  const node = block.node;
  switch (node.type) {
    case 'heading':
      return {
        type: 'heading',
        attrs: { level: node.level, blockId: block.id },
        content: inlinesToPm(node.content),
      };
    case 'paragraph':
      return {
        type: 'paragraph',
        attrs: { blockId: block.id },
        content: inlinesToPm(node.content),
      };
    case 'blockquote':
      return {
        type: 'blockquote',
        attrs: { blockId: block.id },
        content: node.content.map((child) => childToPm(child, ctx)),
      };
    case 'callout':
      if (node.title === undefined && node.foldable === undefined && isPanelKind(node.kind)) {
        return {
          type: 'panel',
          attrs: { kind: node.kind, blockId: block.id },
          content: node.content.map((child) => childToPm(child, ctx)),
        };
      }
      // the fallback keeps the exact source in a source block
      return vaultRawBlock(block.raw, block.id);
    case 'codeBlock':
      if (node.lang === 'mermaid') {
        return {
          type: 'mermaid',
          attrs: { code: node.text, blockId: block.id },
        };
      }
      return {
        type: 'codeBlock',
        attrs: { language: node.lang ?? null, blockId: block.id },
        content: node.text === '' ? [] : [{ type: 'text', text: node.text }],
      };
    case 'horizontalRule':
      return { type: 'horizontalRule', attrs: { blockId: block.id } };
    case 'image':
      return {
        type: 'image',
        attrs: { src: ctx.imageSrc(node.url), alt: node.alt ?? null, blockId: block.id },
      };
    case 'bulletList':
      return {
        type: 'bulletList',
        attrs: { blockId: block.id },
        content: node.items.map((item) => listItemToPm(item, ctx)),
      };
    case 'orderedList':
      return {
        type: 'orderedList',
        attrs: { start: node.start ?? null, blockId: block.id },
        content: node.items.map((item) => listItemToPm(item, ctx)),
      };
    case 'table':
      return tableToPm(node, block.id, ctx);
    case 'raw':
      return vaultRawBlock(node.text, block.id);
  }
  // a node type the editor cannot express still shows its Markdown
  return { type: 'vaultRaw', attrs: { text: ctx.renderFallback(node), srcId: block.id } };
}

/** Callout kinds the panel cannot carry, and every nested construct the
 * schema lacks, become source blocks rendered from the model — the text
 * stays visible and the bytes of untouched files stay identical. */
function vaultRawBlock(text: string, srcId: string): JSONContent {
  return { type: 'vaultRaw', attrs: { text, srcId } };
}

function listItemToPm(item: VaultListItemNode, ctx: VaultLinkContext): JSONContent {
  const content = item.content.map((child) => childToPm(child, ctx));
  if (item.checked === undefined || item.checked === null) {
    return { type: 'listItem', content };
  }
  return { type: 'taskItem', attrs: { checked: item.checked }, content };
}

function childToPm(node: VaultBlockNode, ctx: VaultLinkContext): JSONContent {
  switch (node.type) {
    case 'listItem':
      return listItemToPm(node, ctx);
    case 'heading':
      return { type: 'heading', attrs: { level: node.level }, content: inlinesToPm(node.content) };
    case 'paragraph':
      return { type: 'paragraph', content: inlinesToPm(node.content) };
    case 'blockquote':
      return { type: 'blockquote', content: node.content.map((child) => childToPm(child, ctx)) };
    case 'callout':
      if (node.title === undefined && node.foldable === undefined && isPanelKind(node.kind)) {
        return {
          type: 'panel',
          attrs: { kind: node.kind },
          content: node.content.map((child) => childToPm(child, ctx)),
        };
      }
      return { type: 'vaultRaw', attrs: { text: ctx.renderFallback(node), srcId: null } };
    case 'codeBlock':
      return {
        type: 'codeBlock',
        attrs: { language: node.lang ?? null },
        content: node.text === '' ? [] : [{ type: 'text', text: node.text }],
      };
    case 'horizontalRule':
      return { type: 'horizontalRule' };
    case 'image':
      return { type: 'image', attrs: { src: ctx.imageSrc(node.url), alt: node.alt ?? null } };
    case 'bulletList':
      return { type: 'bulletList', content: node.items.map((item) => listItemToPm(item, ctx)) };
    case 'orderedList':
      return {
        type: 'orderedList',
        attrs: { start: node.start ?? null },
        content: node.items.map((item) => listItemToPm(item, ctx)),
      };
    case 'table':
      return tableToPm(node, null, ctx);
    case 'raw':
      return { type: 'vaultRaw', attrs: { text: node.text, srcId: null } };
  }
}

function tableToPm(
  node: Extract<VaultBlockNode, { type: 'table' }>,
  blockId: string | null,
  _ctx: VaultLinkContext,
): JSONContent {
  const columnCount = Math.max(node.header.length, ...node.rows.map((row) => row.length), 1);
  const cell = (
    parts: VaultInlineNode[] | undefined,
    column: number,
    header: boolean,
  ): JSONContent => {
    const align = node.align[column] ?? null;
    return {
      type: header ? 'tableHeader' : 'tableCell',
      attrs: {
        textAlign: align === 'left' || align === 'center' || align === 'right' ? align : null,
      },
      content: [{ type: 'paragraph', content: parts === undefined ? [] : inlinesToPm(parts) }],
    };
  };
  const row = (cells: VaultInlineNode[][] | undefined, header: boolean): JSONContent => ({
    type: 'tableRow',
    content: Array.from({ length: columnCount }, (_, column) =>
      cell(cells?.[column], column, header),
    ),
  });
  const rows: JSONContent[] = [];
  if (node.header.length > 0) {
    rows.push(row(node.header, true));
  }
  for (const tableRow of node.rows) {
    rows.push(row(tableRow, false));
  }
  return {
    type: 'table',
    ...(blockId === null ? {} : { attrs: { blockId } }),
    content: rows,
  };
}

function inlinesToPm(parts: VaultInlineNode[]): JSONContent[] {
  const out: JSONContent[] = [];
  for (const part of parts) {
    switch (part.type) {
      case 'text': {
        const marks = marksToPm(part.marks ?? []);
        out.push({
          type: 'text',
          text: part.text,
          ...(marks.length === 0 ? {} : { marks }),
        });
        break;
      }
      case 'wikiLink':
        out.push({
          type: 'vaultWikiLink',
          attrs: {
            target: part.target,
            alias: part.alias ?? null,
            heading: part.heading ?? null,
            embed: false,
          },
        });
        break;
      case 'embed':
        out.push({
          type: 'vaultWikiLink',
          attrs: { target: part.target, alias: null, heading: null, embed: true },
        });
        break;
      case 'image':
        // inline images inside running text stay their source span — the
        // shared image node is a block and cannot sit in a paragraph.
        out.push({ type: 'text', text: part.raw ?? `![${part.alt ?? ''}](${part.url})` });
        break;
      case 'hardBreak':
        out.push({ type: 'hardBreak' });
        break;
    }
  }
  return out;
}

const MARK_NAMES: Record<VaultMark, string> = {
  bold: 'bold',
  italic: 'italic',
  strike: 'strike',
  code: 'code',
  link: 'link',
};

type PmMarks = NonNullable<JSONContent['marks']>;

function marksToPm(marks: { type: VaultMark; href?: string }[]): PmMarks {
  return marks.map((mark) =>
    mark.type === 'link'
      ? { type: 'link', attrs: { href: mark.href ?? '' } }
      : { type: MARK_NAMES[mark.type] },
  );
}

// ---------------------------------------------------------------------------
// ProseMirror document -> edited blocks
// ---------------------------------------------------------------------------

/** Fresh ids for blocks a paste introduced: they are absent from the
 * parsed source and `serialize` renders them at their position. */
function newBlockId(): string {
  return `b-${crypto.randomUUID()}`;
}

/** The edited document for `serializeVaultMarkdown`, in editor order. */
export function pmDocToVaultBlocks(
  json: JSONContent,
  source: VaultSourceDoc,
  ctx: VaultLinkContext,
): VaultEditedDoc {
  const known = new Set(source.blocks.map((block) => block.id));
  const byId = new Map(source.blocks.map((block) => [block.id, block]));
  const blocks: VaultEditedDoc['blocks'] = [];
  for (const child of json.content ?? []) {
    if (child.type === null || child.type === undefined) {
      continue;
    }
    const attrs = child.attrs as Record<string, unknown> | undefined;
    const stamped = attrs?.['blockId'];
    const sourceId = attrs?.['srcId'];
    const id =
      typeof sourceId === 'string' && known.has(sourceId)
        ? sourceId
        : typeof stamped === 'string' && known.has(stamped)
          ? stamped
          : newBlockId();
    const node = blockFromPm(child, ctx);
    if (node === null) {
      continue;
    }
    // The editor does not carry the source bytes of a run (raw). When a
    // block is identical to its source except for those raw fields it was
    // never touched: hand back the source node itself, so serialization
    // keeps its bytes and the block never re-renders.
    const src = byId.get(id);
    const untouched =
      src !== undefined && canonical(stripRaw(node)) === canonical(stripRaw(src.node));
    blocks.push({ id, node: untouched ? src.node : node });
  }
  return { blocks };
}

/** Deep copy without every `raw` field (the source bytes V2 attaches to
 * runs) — the equality measure for "this block was not touched". */
function stripRaw(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripRaw);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'raw') {
      continue;
    }
    out[key] = stripRaw(entry);
  }
  return out;
}

/** A pasted unsupported node degrades to its text as a paragraph — visible
 * to the editor, never silently dropped on save. */
function textFallback(child: JSONContent): VaultBlockNode | null {
  const text = pmTextOf(child);
  return text === '' ? null : { type: 'paragraph', content: [{ type: 'text', text }] };
}

function pmTextOf(child: JSONContent): string {
  if (child.type === 'text') {
    return child.text ?? '';
  }
  return (child.content ?? []).map(pmTextOf).join('');
}

function blockFromPm(child: JSONContent, ctx: VaultLinkContext): VaultBlockNode | null {
  switch (child.type) {
    case 'paragraph':
      return { type: 'paragraph', content: inlinesFromPm(child.content ?? [], ctx) };
    case 'heading':
      return {
        type: 'heading',
        level: typeof child.attrs?.['level'] === 'number' ? (child.attrs['level'] as number) : 1,
        content: inlinesFromPm(child.content ?? [], ctx),
      };
    case 'blockquote':
      return { type: 'blockquote', content: childrenFromPm(child.content ?? [], ctx) };
    case 'panel':
      return {
        type: 'callout',
        kind: typeof child.attrs?.['kind'] === 'string' ? (child.attrs['kind'] as string) : 'info',
        content: childrenFromPm(child.content ?? [], ctx),
      };
    case 'codeBlock': {
      const language = child.attrs?.['language'];
      return {
        type: 'codeBlock',
        ...(typeof language === 'string' && language !== '' ? { lang: language } : {}),
        text: pmTextOf({ type: 'fragment', content: child.content ?? [] }),
      };
    }
    case 'mermaid':
      return {
        type: 'codeBlock',
        lang: 'mermaid',
        text: typeof child.attrs?.['code'] === 'string' ? (child.attrs['code'] as string) : '',
      };
    case 'horizontalRule':
      return { type: 'horizontalRule' };
    case 'image': {
      const src = child.attrs?.['src'];
      const alt = child.attrs?.['alt'];
      return {
        type: 'image',
        url: ctx.imageMarkdownUrl(typeof src === 'string' ? src : ''),
        ...(typeof alt === 'string' && alt !== '' ? { alt } : {}),
      };
    }
    case 'bulletList':
      return { type: 'bulletList', items: listItemsFromPm(child.content ?? [], ctx, false) };
    case 'taskList':
      return { type: 'bulletList', items: listItemsFromPm(child.content ?? [], ctx, true) };
    case 'orderedList': {
      // the parser always spells `start` out; the round trip must too
      const start = child.attrs?.['start'];
      return {
        type: 'orderedList',
        start: typeof start === 'number' ? start : 1,
        items: listItemsFromPm(child.content ?? [], ctx, false),
      };
    }
    case 'table':
      return tableFromPm(child, ctx);
    case 'vaultRaw':
      return {
        type: 'raw',
        text: typeof child.attrs?.['text'] === 'string' ? (child.attrs['text'] as string) : '',
      };
    case 'columns':
    case 'details':
    case 'status':
    case 'toc':
    case 'bpmn':
      return textFallback(child);
    default:
      return textFallback(child);
  }
}

function childrenFromPm(content: JSONContent[], ctx: VaultLinkContext): VaultBlockNode[] {
  const out: VaultBlockNode[] = [];
  for (const child of content) {
    const node = blockFromPm(child, ctx);
    if (node !== null) {
      out.push(node);
    }
  }
  return out;
}

function listItemsFromPm(
  content: JSONContent[],
  ctx: VaultLinkContext,
  task: boolean,
): VaultListItemNode[] {
  return content.map((item) => {
    const node = childrenFromPm(item.content ?? [], ctx);
    if (task || item.type === 'taskItem') {
      const checked = item.attrs?.['checked'];
      return {
        type: 'listItem',
        checked: checked === true,
        content: node,
      };
    }
    return { type: 'listItem', content: node };
  });
}

function tableFromPm(child: JSONContent, ctx: VaultLinkContext): VaultBlockNode {
  const rows = (child.content ?? []).map((row) => row.content ?? []);
  const columnCount = Math.max(1, ...rows.map((row) => row.length));
  const align: (string | null)[] = Array.from({ length: columnCount }, () => null);
  const firstRow = rows[0] ?? [];
  firstRow.forEach((cell, column) => {
    const textAlign = cell.attrs?.['textAlign'];
    align[column] =
      textAlign === 'center' || textAlign === 'right' || textAlign === 'left' ? textAlign : null;
  });
  const parseCells = (row: JSONContent[]): VaultInlineNode[][] =>
    Array.from({ length: columnCount }, (_, column) => {
      const cell = row[column];
      if (cell === undefined) {
        return [];
      }
      const paragraph = (cell.content ?? [])[0];
      return inlinesFromPm(paragraph?.content ?? [], ctx);
    });
  const headerRow = rows.find((row) => row.some((cell) => cell.type === 'tableHeader'));
  const header = headerRow === undefined ? [] : parseCells(headerRow);
  const bodyRows = rows.filter((row) => row !== headerRow).map((row) => parseCells(row));
  return { type: 'table', align, header, rows: bodyRows };
}

function inlinesFromPm(content: JSONContent[], ctx: VaultLinkContext): VaultInlineNode[] {
  const out: VaultInlineNode[] = [];
  for (const part of content) {
    switch (part.type) {
      case 'text': {
        const marks = marksFromPm(part.marks ?? []);
        const run: VaultTextRun = { type: 'text', text: part.text ?? '' };
        if (marks.length > 0) {
          run.marks = marks;
        }
        out.push(run);
        break;
      }
      case 'hardBreak':
        out.push({ type: 'hardBreak' });
        break;
      case 'vaultWikiLink': {
        const attrs = part.attrs as Record<string, unknown> | undefined;
        const target = typeof attrs?.['target'] === 'string' ? (attrs['target'] as string) : '';
        if (attrs?.['embed'] === true) {
          out.push({ type: 'embed', target });
          break;
        }
        const alias = attrs?.['alias'];
        const heading = attrs?.['heading'];
        out.push({
          type: 'wikiLink',
          target,
          ...(typeof alias === 'string' && alias !== '' ? { alias } : {}),
          ...(typeof heading === 'string' && heading !== '' ? { heading } : {}),
        });
        break;
      }
      case 'image': {
        // an image pasted into running text stays a Markdown span
        const src = part.attrs?.['src'];
        const alt = part.attrs?.['alt'];
        out.push({
          type: 'text',
          text: `![${typeof alt === 'string' ? alt : ''}](${ctx.imageMarkdownUrl(typeof src === 'string' ? src : '')})`,
        });
        break;
      }
      default: {
        const text = pmTextOf(part);
        if (text !== '') {
          out.push({ type: 'text', text });
        }
      }
    }
  }
  return out;
}

function marksFromPm(marks: JSONContent[]): { type: VaultMark; href?: string }[] {
  const out: { type: VaultMark; href?: string }[] = [];
  for (const mark of marks) {
    switch (mark.type) {
      case 'bold':
      case 'italic':
      case 'strike':
      case 'code':
        out.push({ type: mark.type });
        break;
      case 'link': {
        const href = mark.attrs?.['href'];
        out.push({ type: 'link', href: typeof href === 'string' ? href : '' });
        break;
      }
      default:
        break; // underline/highlight have no Markdown spelling
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Wiki target resolution (spec 13 §7)
// ---------------------------------------------------------------------------

export interface ResolvedWikiTarget {
  node: VaultNodeRow;
  /** the routed node id of the found file or attachment */
  id: string;
}

/** Obsidian-style resolution: full path, then `.md` completion, then the
 * file name anywhere in the vault (shortest path wins). */
export function resolveWikiTarget(target: string, nodes: VaultNodeRow[]): VaultNodeRow | null {
  const wanted = target.replace(/^\.\//, '').trim();
  if (wanted === '') {
    return null;
  }
  const candidates = nodes.filter((row) => row.kind !== 'folder');
  const lower = wanted.toLowerCase();
  const exact = candidates.find((row) => row.path.toLowerCase() === lower);
  if (exact !== undefined) {
    return exact;
  }
  const withMd = candidates.find((row) => row.path.toLowerCase() === `${lower}.md`);
  if (withMd !== undefined) {
    return withMd;
  }
  const byName = candidates.filter((row) => {
    const name = row.name.toLowerCase();
    return name === lower || name === `${lower}.md`;
  });
  if (byName.length === 0) {
    return null;
  }
  const markdown = byName.filter((row) => row.name.toLowerCase().endsWith('.md'));
  const pool = markdown.length > 0 ? markdown : byName;
  return pool.reduce((shortest, row) => (row.path.length < shortest.path.length ? row : shortest));
}

/** The shortest form that still resolves back to `node` (card V8b: the
 * completion inserts the shortest unique spelling): the name without `.md`,
 * then the name, then the path without `.md`, then the full path — each
 * candidate must resolve to exactly this node under the ladder above, the
 * full path is the last resort when a shorter form is ambiguous. */
export function shortestWrittenTarget(node: VaultNodeRow, nodes: VaultNodeRow[]): string {
  const name = node.name;
  const stem = name.toLowerCase().endsWith('.md') ? name.slice(0, -3) : name;
  const pathNoMd = node.path.toLowerCase().endsWith('.md') ? node.path.slice(0, -3) : node.path;
  const candidates = stem === name ? [name, node.path] : [stem, name, pathNoMd, node.path];
  for (const candidate of candidates) {
    if (resolveWikiTarget(candidate, nodes)?.id === node.id) {
      return candidate;
    }
  }
  return node.path;
}

export function isPanelKind(kind: string): boolean {
  return PANEL_KINDS.includes(kind);
}
