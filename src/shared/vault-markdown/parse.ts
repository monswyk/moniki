import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFootnoteFromMarkdown } from 'mdast-util-gfm-footnote';
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTaskListItemFromMarkdown } from 'mdast-util-gfm-task-list-item';
import { gfmFootnote } from 'micromark-extension-gfm-footnote';
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item';
import type { BlockContent, List, ListItem, Parent, PhrasingContent, Root, TableRow } from 'mdast';
import { v7 as uuidv7 } from 'uuid';
import type {
  VaultBlock,
  VaultBlockNode,
  VaultFrontmatter,
  VaultFrontmatterLine,
  VaultInlineNode,
  VaultListItemNode,
  VaultSegments,
  VaultSourceDoc,
  VaultStyle,
} from './types.js';
import { convertInline } from './inline.js';
import { eolOf, splitLines } from './utils.js';

/**
 * Lossless split of a Markdown file (card V2). Parsing is based on
 * mdast-util-from-markdown + GFM extensions (micromark, MIT), which supply
 * exact source offsets; the document is segmented from those offsets, so
 * leading + block ranges + gaps + trailing always reassemble the input
 * byte for byte. Anything the model cannot carry becomes a `raw` block.
 */

export function parseVaultMarkdown(text: string): VaultSourceDoc {
  const { frontmatter, bodyStart } = splitFrontmatter(text);
  const body = text.slice(bodyStart);
  // GFM without the autolink-literal extension: Obsidian does not autolink
  // bare URLs either, and that extension can emit nodes without source
  // positions, which the byte-exact round trip must not rely on.
  const tree: Root = fromMarkdown(body, {
    extensions: [gfmFootnote(), gfmStrikethrough(), gfmTable(), gfmTaskListItem()],
    mdastExtensions: [
      gfmFootnoteFromMarkdown(),
      gfmStrikethroughFromMarkdown(),
      gfmTableFromMarkdown(),
      gfmTaskListItemFromMarkdown(),
    ],
  });
  const ctx: Ctx = { text: body };

  const blocks: VaultBlock[] = [];
  const gaps: string[] = [];
  let cursor = 0;
  let leading = '';
  const positioned = tree.children.every((node) => node.position?.start.offset !== undefined);
  if (!positioned) {
    // Safety valve (never reached with autolink literals off): without
    // positions the only lossless split is one source block over the body.
    blocks.push({
      id: uuidv7(),
      start: bodyStart,
      end: bodyStart + body.length,
      raw: body,
      node: { type: 'raw', text: body },
    });
    return {
      text,
      frontmatter: frontmatter ?? undefined,
      leading: '',
      blocks,
      gaps: [],
      trailing: '',
      style: profileStyle(text),
    };
  }
  for (const node of tree.children) {
    const [start, end] = range(node);
    const gap = body.slice(cursor, start);
    if (blocks.length === 0) {
      leading = gap;
    } else {
      gaps.push(gap);
    }
    cursor = end;
    blocks.push(buildBlock(node as BlockContent, ctx, bodyStart));
  }
  const trailing = blocks.length > 0 ? body.slice(cursor) : body;
  return {
    text,
    frontmatter: frontmatter ?? undefined,
    leading,
    blocks,
    gaps,
    trailing,
    style: profileStyle(text),
  };
}

interface Ctx {
  text: string;
}

function range(node: { position?: Parent['position'] }): [number, number] {
  const position = node.position;
  const start = position?.start.offset;
  const end = position?.end.offset;
  if (start === undefined || end === undefined) {
    throw new Error('mdast node without position offset');
  }
  return [start, end];
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

function splitFrontmatter(text: string): {
  frontmatter: VaultFrontmatter | null;
  bodyStart: number;
} {
  const lines = splitLines(text);
  if (lines.length === 0 || lines[0]!.trimEnd() !== '---') {
    return { frontmatter: null, bodyStart: 0 };
  }
  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trimEnd();
    if (trimmed === '---' || trimmed === '...') {
      closingIndex = i;
      break;
    }
  }
  if (closingIndex === -1) {
    return { frontmatter: null, bodyStart: 0 };
  }
  const out: VaultFrontmatterLine[] = [];
  for (let i = 1; i < closingIndex; i += 1) {
    const line = lines[i]!;
    const entry: VaultFrontmatterLine = { raw: line };
    const bare = line.replace(/(?:\r\n|\r|\n)$/, '');
    const match = /^[A-Za-z]/.test(bare) ? bare.match(/^([A-Za-z][A-Za-z0-9_.-]*):(.*)$/) : null;
    if (match) {
      const rest = match[2] ?? '';
      const scalar = scalarValue(rest);
      entry.key = match[1];
      // a plain `[..]` value is a flow list whether scalarValue saw it as
      // structural or kept it as a plain string; quoted strings win
      const flow =
        scalar.kind === 'other'
          ? flowListValue(rest)
          : scalar.quote === 'none'
            ? flowListValue(String(scalar.value))
            : null;
      if (flow !== null) {
        entry.value = { items: flow, style: 'flow', span: 1 };
        if (scalar.kind === 'scalar' && scalar.comment !== undefined) {
          entry.comment = scalar.comment;
        }
      } else if (scalar.kind === 'scalar') {
        entry.value = scalar.value;
        entry.quote = scalar.quote;
        if (scalar.comment) {
          entry.comment = scalar.comment;
        }
      } else if (rest.trim() === '') {
        // possible block sequence: simple `- item` lines below the key
        const block = blockListValue(lines, i + 1, closingIndex);
        if (block !== null) {
          entry.value = { items: block.items, style: 'block', span: 1 + block.count };
          out.push(entry); // key line first, then its `- item` lines
          for (const cont of block.lines) {
            out.push({ raw: cont, listContinuation: true });
          }
          i += block.count;
          continue;
        }
      }
    }
    out.push(entry);
  }
  const raw = lines.slice(0, closingIndex + 1).join('');
  return {
    frontmatter: { raw, opening: lines[0]!, closing: lines[closingIndex]!, lines: out },
    bodyStart: raw.length,
  };
}

function scalarValue(rest: string):
  | {
      kind: 'scalar';
      value: string | number | boolean;
      quote: 'single' | 'double' | 'none';
      comment?: string;
    }
  | { kind: 'other' } {
  const v = rest.trim();
  const q = v[0];
  if (q === '"' || q === "'") {
    const close = v.indexOf(q, 1);
    if (close > 0) {
      const after = v.slice(close + 1);
      if (after.trim() === '' || /^\s*#/.test(after)) {
        const inner = v.slice(1, close);
        const value =
          q === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner.replace(/''/g, "'");
        const comment = after.trim().startsWith('#') ? after.trim() : undefined;
        return {
          kind: 'scalar',
          value,
          quote: q === '"' ? 'double' : 'single',
          ...(comment !== undefined ? { comment } : {}),
        };
      }
    }
  }
  if (v === 'true' || v === 'false') {
    return { kind: 'scalar', value: v === 'true', quote: 'none' };
  }
  if (/^-?\d+$/.test(v) || /^-?\d*\.\d+$/.test(v)) {
    return { kind: 'scalar', value: Number(v), quote: 'none' };
  }
  if (v === '' || /^[>|&*[]]/.test(v) || v.includes(': ')) {
    return { kind: 'other' };
  }
  const ci = v.indexOf(' #');
  if (ci > 0) {
    return { kind: 'scalar', value: v.slice(0, ci), quote: 'none', comment: v.slice(ci + 1) };
  }
  return { kind: 'scalar', value: v, quote: 'none' };
}

/** `[a, b, "c d"]` — a one-line flow list of plain scalars; anything the
 * property row could not show as chips answers null (stays complex). */
function flowListValue(rest: string): (string | number | boolean | null)[] | null {
  const v = rest.trim();
  if (!v.startsWith('[') || !v.endsWith(']')) {
    return null;
  }
  const inner = v.slice(1, -1);
  if (inner.trim() === '') {
    return [];
  }
  const items: (string | number | boolean | null)[] = [];
  let current = '';
  let quote: string | null = null;
  const parts: string[] = [];
  for (const ch of inner) {
    if (quote !== null) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (quote !== null) {
    return null; // unterminated quote — too complex for chips
  }
  parts.push(current);
  for (const part of parts) {
    const scalar = scalarValue(part);
    if (scalar.kind !== 'scalar' || scalar.comment !== undefined) {
      return null;
    }
    if (scalar.value === 'null' || scalar.value === '~') {
      items.push(null);
    } else {
      items.push(scalar.value);
    }
  }
  return items;
}

/** Simple block sequence below an empty-valued `key:` line: every line an
 * un-commented single-line `- scalar`, same indent. Anything else ends the
 * scan; a list of zero items is not a list (the key stays complex). */
function blockListValue(
  lines: string[],
  start: number,
  closingIndex: number,
): { items: (string | number | boolean | null)[]; count: number; lines: string[] } | null {
  const items: (string | number | boolean | null)[] = [];
  const raws: string[] = [];
  let indent = -1;
  for (let i = start; i < closingIndex; i += 1) {
    const bare = lines[i]!.replace(/(?:\r\n|\r|\n)$/, '');
    const m = bare.match(/^(\s+)-(.*)$/);
    if (m === null) {
      break;
    }
    const lineIndent = m[1]!.length;
    if (indent === -1) {
      indent = lineIndent;
    } else if (lineIndent !== indent) {
      return null; // nested or dedented content — stays complex
    }
    const text = m[2]!.trim();
    if (text === '' || text.startsWith('#')) {
      return null; // empty or commented item — stays complex
    }
    const scalar = scalarValue(text);
    if (scalar.kind !== 'scalar' || scalar.comment !== undefined) {
      return null;
    }
    items.push(scalar.value === 'null' || scalar.value === '~' ? null : scalar.value);
    raws.push(lines[i]!);
  }
  if (items.length === 0) {
    return null;
  }
  return { items, count: raws.length, lines: raws };
}

// ---------------------------------------------------------------------------
// Style profile
// ---------------------------------------------------------------------------

export function profileStyle(text: string): VaultStyle {
  const lines = text.split(/\r\n|\r|\n/);
  let bullet: string | undefined;
  let orderedDelimiter: '.' | ')' | undefined;
  let indent: number | undefined;
  const noCode = text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]*`/g, '');
  for (const line of lines) {
    if (bullet === undefined) {
      const m = line.match(/^([-*+])(?:[ \t]|$)/);
      if (m) bullet = m[1];
    }
    if (orderedDelimiter === undefined) {
      const m = line.match(/^\d+([.)])(?:[ \t]|$)/);
      if (m) orderedDelimiter = m[1] as '.' | ')';
    }
    if (indent === undefined) {
      const m = line.match(/^( +)(?:[-*+]|\d+[.)])(?:[ \t]|$)/);
      if (m) indent = m[1]!.length;
    }
  }
  const emStar = (noCode.match(/(?<![*\w])\*(?=[^\s*])/g) ?? []).length;
  const emUnder = (noCode.match(/(?<![_\w])_(?=[^\s_])/g) ?? []).length;
  let tablePadding = true;
  let tableSeen = false;
  let fence: string | undefined;
  for (const line of lines) {
    if (!tableSeen && /^\s*\|/.test(line)) {
      tableSeen = true;
      tablePadding = /^\s*\|\s/.test(line);
    }
    if (fence === undefined) {
      const m = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (m) fence = m[1];
    }
  }
  return {
    eol: eolOf(text),
    finalNewline: /\n$|\r$/.test(text),
    bullet: bullet ?? '-',
    orderedDelimiter: orderedDelimiter ?? '.',
    indent: indent ?? 2,
    emphasis: emUnder > emStar ? '_' : '*',
    strong: (noCode.match(/__/g) ?? []).length > (noCode.match(/\*\*/g) ?? []).length ? '__' : '**',
    tablePadding,
    fence: fence ?? '```',
  };
}

// ---------------------------------------------------------------------------
// Block conversion
// ---------------------------------------------------------------------------

/** One segment of a container: the exact source range of one child plus the
 * model node it converts to. `marker` is the physical source prefix a
 * re-rendered copy of this child keeps (list marker, quote marker). */
interface Part {
  start: number;
  end: number;
  node: VaultBlockNode | VaultInlineNode[][];
  marker?: string;
  header?: boolean;
}

interface ContainerMeta {
  blockStart: number;
  blockEnd: number;
  parts: Part[];
}

const containerMeta = new WeakMap<object, ContainerMeta>();

function buildBlock(node: BlockContent, ctx: Ctx, baseOffset: number): VaultBlock {
  const [start, end] = range(node);
  const raw = ctx.text.slice(start, end);
  const converted = convertAny(node, ctx);
  const block: VaultBlock = {
    id: uuidv7(),
    start: start + baseOffset,
    end: end + baseOffset,
    raw,
    node: converted ?? { type: 'raw', text: raw },
  };
  if (!converted) {
    const kind = rawKindOf(node);
    block.rawKind =
      kind === 'structure' && /\$\$|\$\S[^$\n]*\$|%%/.test(raw) ? 'math-or-comment' : kind;
    return block;
  }
  const segments = buildSegments(converted, ctx);
  if (segments) {
    block.segments = segments;
  }
  return block;
}

function rawKindOf(node: BlockContent): string {
  const kinds = new Set<string>();
  const walk = (n: { type: string; children?: unknown[] }): void => {
    switch (n.type) {
      case 'html':
      case 'footnoteDefinition':
      case 'footnoteReference':
      case 'definition':
      case 'linkReference':
      case 'imageReference':
        kinds.add(
          n.type === 'footnoteDefinition' || n.type === 'footnoteReference' ? 'footnote' : n.type,
        );
        break;
      default:
        break;
    }
    for (const child of (n.children ?? []) as { type: string; children?: unknown[] }[]) {
      walk(child);
    }
  };
  walk(node);
  if (kinds.size > 0) {
    return [...kinds].sort().join('+');
  }
  return 'structure';
}

/** Convert any block node; null when the model cannot carry it. */
function convertAny(node: BlockContent, ctx: Ctx): VaultBlockNode | null {
  switch (node.type) {
    case 'heading': {
      const content = convertInline(node as Parent, ctx);
      return content
        ? { type: 'heading', level: (node as { depth: number }).depth, content }
        : null;
    }
    case 'paragraph': {
      const paragraph = node as Parent;
      if (paragraph.children.length === 1 && paragraph.children[0]!.type === 'image') {
        const converted = convertInline(paragraph, ctx);
        const image = converted?.[0];
        if (image && image.type === 'image') {
          return { type: 'image', url: image.url, alt: image.alt };
        }
        return null;
      }
      const content = convertInline(paragraph, ctx);
      if (!content || containsMathOrComment(content)) {
        return null; // math or Obsidian comments: keep as source block
      }
      return { type: 'paragraph', content };
    }
    case 'code': {
      const code = node as { value: string; lang?: string | null };
      return { type: 'codeBlock', ...(code.lang ? { lang: code.lang } : {}), text: code.value };
    }
    case 'thematicBreak':
      return { type: 'horizontalRule' };
    case 'list':
      return convertList(node as List, ctx);
    case 'blockquote':
      return convertBlockquote(node as Parent, ctx);
    case 'table':
      return convertTable(node as Parent, ctx);
    default:
      // html, footnoteDefinition, definition, …: not safely convertible.
      return null;
  }
}

function convertList(node: List, ctx: Ctx): VaultBlockNode | null {
  const items: VaultListItemNode[] = [];
  const parts: Part[] = [];
  for (const item of node.children) {
    const listItem = item as ListItem;
    const converted = convertListItem(listItem, ctx);
    if (!converted) {
      return null;
    }
    const [start, end] = range(listItem);
    const firstChild = listItem.children[0];
    const marker = firstChild ? ctx.text.slice(start, range(firstChild)[0]) : '';
    items.push(converted);
    parts.push({ start, end, node: converted, marker });
  }
  const list: VaultBlockNode = node.ordered
    ? { type: 'orderedList', start: node.start ?? 1, items }
    : { type: 'bulletList', items };
  containerMeta.set(list, { blockStart: range(node)[0], blockEnd: range(node)[1], parts });
  return list;
}

function convertListItem(item: ListItem, ctx: Ctx): VaultListItemNode | null {
  const content: VaultBlockNode[] = [];
  const parts: Part[] = [];
  for (const child of item.children) {
    const block = child as BlockContent;
    const converted = convertAny(block, ctx);
    if (!converted) {
      return null;
    }
    const [start, end] = range(block);
    content.push(converted);
    parts.push({ start, end, node: converted });
  }
  const node: VaultListItemNode = { type: 'listItem', content };
  if (item.checked !== null && item.checked !== undefined) {
    node.checked = item.checked;
  }
  containerMeta.set(node, { blockStart: range(item)[0], blockEnd: range(item)[1], parts });
  return node;
}

const CALLOUT_HEAD = /^\[!([^\]\n]+)\]([+-])?[ \t]*(.*)$/;

function convertBlockquote(node: Parent, ctx: Ctx): VaultBlockNode | null {
  const [blockStart, blockEnd] = range(node);
  const children = node.children as BlockContent[];
  const first = children[0];
  let kind: string | undefined;
  let title: string | undefined;
  let foldable: boolean | undefined;
  let parts: Part[];
  const content: VaultBlockNode[] = [];

  const rest = children.slice(1);
  if (first && first.type === 'paragraph') {
    const paragraph = first as Parent;
    const rawParagraph = ctx.text.slice(...range(paragraph));
    const headLine = rawParagraph.split(/\r\n|\r|\n/)[0]!;
    const header = CALLOUT_HEAD.exec(headLine);
    if (header) {
      kind = header[1] ?? '';
      foldable = header[2] === '-' ? true : header[2] === '+' ? false : undefined;
      title = header[3]?.trim() || undefined;
      const marker = ctx.text.slice(blockStart, range(paragraph)[0]);
      if (!rawParagraph.includes('\n')) {
        // header paragraph fully consumed; further children keep their own
        // parts (the header line stays inside the computed prefix)
        const tailParts = convertParts(rest, ctx);
        if (!tailParts) {
          return null;
        }
        parts = tailParts.parts;
        content.push(...tailParts.content);
        const callout: VaultBlockNode = {
          type: 'callout',
          kind,
          ...(title ? { title } : {}),
          ...(foldable !== undefined ? { foldable } : {}),
          content,
        };
        if (parts.length > 0) {
          containerMeta.set(callout, { blockStart, blockEnd, parts });
        }
        return callout;
      }
      // header line and body share one lazy-continuation paragraph: the
      // header becomes its own synthetic segment
      const convertedRest = convertAny({ ...paragraph } as BlockContent, ctx);
      if (!convertedRest || convertedRest.type !== 'paragraph') {
        return null;
      }
      const paragraphEnd = range(paragraph)[1];
      const paragraphRange0 = range(paragraph)[0];
      const headerLineEnd = paragraphRange0 + headLine.length;
      const afterHeader = ctx.text.slice(headerLineEnd);
      const bodyEol = /^(?:\r\n|\r|\n)/.exec(afterHeader)?.[0] ?? '';
      const restQuotePrefix = /^[ \t]*>[ \t]*/.exec(afterHeader.slice(bodyEol.length))?.[0] ?? '';
      const bodyStart = headerLineEnd + bodyEol.length + restQuotePrefix.length;
      const restNode = stripHeaderLine(convertedRest, headLine);
      if (!restNode) {
        return null;
      }
      content.push(restNode);
      parts = [
        {
          start: paragraphRange0,
          end: headerLineEnd,
          node: { type: 'paragraph', content: [{ type: 'text', text: headLine }] },
          marker,
          header: true,
        },
        { start: bodyStart, end: paragraphEnd, node: restNode, marker: restQuotePrefix },
      ];
      const tail = convertParts(rest, ctx);
      if (!tail) {
        return null;
      }
      content.push(...tail.content);
      parts.push(...tail.parts);
      const callout: VaultBlockNode = {
        type: 'callout',
        kind,
        ...(title ? { title } : {}),
        ...(foldable !== undefined ? { foldable } : {}),
        content,
      };
      containerMeta.set(callout, { blockStart, blockEnd, parts });
      return callout;
    }
  }
  const all = convertParts(children, ctx);
  if (!all || children.length === 0) {
    return null;
  }
  parts = all.parts;
  content.push(...all.content);
  const quote: VaultBlockNode = { type: 'blockquote', content };
  containerMeta.set(quote, { blockStart, blockEnd, parts });
  return quote;
}

/** Convert the remaining children of a quote into parts + model nodes. */
function convertParts(
  children: BlockContent[],
  ctx: Ctx,
): { parts: Part[]; content: VaultBlockNode[] } | null {
  const parts: Part[] = [];
  const content: VaultBlockNode[] = [];
  for (const child of children) {
    const converted = convertAny(child, ctx);
    if (!converted) {
      return null;
    }
    const [start, end] = range(child);
    content.push(converted);
    parts.push({ start, end, node: converted });
  }
  return { parts, content };
}

/** Remove the callout header line from the converted lazy paragraph. Model
 * text values carry the line break but not the quote markers, so the skip
 * is computed on the model text itself. */
function stripHeaderLine(paragraph: VaultBlockNode, headLine: string): VaultBlockNode | null {
  if (paragraph.type !== 'paragraph') {
    return null;
  }
  const content = [...paragraph.content];
  let skip = headLine.length;
  const first = content[0];
  if (first && first.type === 'text') {
    const lineBreak = /^\r\n|^\r|^\n/.exec(first.text.slice(skip))?.[0] ?? '';
    if (lineBreak === '') {
      return null;
    }
    skip += lineBreak.length;
  }
  while (skip > 0 && content.length > 0) {
    const run = content[0]!;
    if (run.type !== 'text') {
      return null;
    }
    if (run.text.length <= skip) {
      skip -= run.text.length;
      content.shift();
    } else {
      const { raw: _raw, ...rest } = run;
      content[0] = { ...rest, text: run.text.slice(skip) };
      skip = 0;
    }
  }
  return content.length > 0 ? { type: 'paragraph', content } : null;
}

function convertTable(node: Parent, ctx: Ctx): VaultBlockNode | null {
  const rows = node.children as TableRow[];
  if (rows.length < 1) {
    return null; // a table always has its header row
  }
  let width = rows[0]!.children.length;
  for (const row of rows) {
    if (row.children.length > width) {
      width = row.children.length; // a row wider than the header cannot be
      // represented faithfully: keep the whole table as source (broken).
      return null;
    }
  }
  const align = ((node as { align?: (string | null)[] }).align ?? []).slice(0, width);
  while (align.length < width) {
    align.push(null);
  }
  const header: VaultInlineNode[][] = [];
  const body: VaultInlineNode[][][] = [];
  const parts: Part[] = [];
  let failed = false;
  rows.forEach((row, index) => {
    const cells: VaultInlineNode[][] = [];
    for (const cell of row.children as Parent[]) {
      const converted = convertInline(cell, ctx);
      if (!converted || containsMathOrComment(converted)) {
        failed = true;
      }
      cells.push(converted ?? []);
    }
    while (cells.length < width) {
      cells.push([]); // GFM pads short rows with empty cells
    }
    const [start, end] = range(row);
    parts.push({ start, end, node: cells });
    if (index === 0) {
      header.push(...cells);
    } else {
      body.push(cells);
    }
  });
  if (failed || header.length !== width) {
    return null; // broken table
  }
  const table: VaultBlockNode = { type: 'table', align, header, rows: body };
  containerMeta.set(table, { blockStart: range(node)[0], blockEnd: range(node)[1], parts });
  return table;
}

// ---------------------------------------------------------------------------
// Segmentation for spliced rewrites (part-level source splicing)
// ---------------------------------------------------------------------------

function buildSegments(converted: VaultBlockNode, ctx: Ctx): VaultSegments | null {
  const meta = containerMeta.get(converted);
  if (!meta || meta.parts.length === 0) {
    return null;
  }
  const raw = ctx.text.slice(meta.blockStart, meta.blockEnd);
  const prefix = ctx.text.slice(meta.blockStart, meta.parts[0]!.start);
  const suffix = ctx.text.slice(meta.parts[meta.parts.length - 1]!.end, meta.blockEnd);
  const parts: VaultSegments['parts'] = [];
  let previousEnd = meta.parts[0]!.start;
  for (const part of meta.parts) {
    const childSegments =
      typeof part.node === 'object' && 'type' in part.node
        ? buildSegments(part.node as VaultBlockNode, ctx)
        : null;
    const gapBefore = ctx.text.slice(previousEnd, part.start);
    parts.push({
      raw: ctx.text.slice(part.start, part.end),
      node: part.node,
      ...(gapBefore ? { gapBefore } : {}),
      ...(childSegments ? { segments: childSegments } : {}),
      ...(part.marker !== undefined ? { marker: part.marker } : {}),
      ...(part.header ? { header: true } : {}),
    });
    previousEnd = part.end;
  }
  const joined = prefix + parts.map((part) => (part.gapBefore ?? '') + part.raw).join('') + suffix;
  if (joined !== raw) {
    return null; // belt and braces: segments must reproduce the block exactly
  }
  return { prefix, parts, suffix };
}

/** Math (`$$…$$`, `$x$`) and Obsidian comments (`%%…%%`) are out of scope;
 * they are detected in model text runs, so inline code may still mention
 * them. */
export function containsMathOrComment(runs: VaultInlineNode[]): boolean {
  for (const run of runs) {
    if (run.type !== 'text') {
      continue;
    }
    const inCode = run.marks?.some((mark) => mark.type === 'code') ?? false;
    if (!inCode && (/\$\$|\$\S[^$\n]*\$/.test(run.text) || /%%/.test(run.text))) {
      return true;
    }
  }
  return false;
}
