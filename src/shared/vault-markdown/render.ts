import type {
  VaultBlock,
  VaultBlockNode,
  VaultInlineNode,
  VaultListItemNode,
  VaultSegments,
  VaultStyle,
  VaultTextRun,
} from './types.js';
import { canonical, eolOf } from './utils.js';
import { inlineSourceMatches } from './inline.js';

/** Rendering of editor nodes to Markdown. Anything taken over unchanged is
 * copied verbatim before this module is ever reached; what is rendered here
 * either came fresh from the editor or is a single spliced child, and it is
 * written in the detected style of the file (style.eol applies last). */

interface RenderCtx {
  /** Source prefix a copy of this child keeps: list marker with its indent,
   * quote marker, … */
  marker?: string;
}

export function renderNode(node: VaultBlockNode, style: VaultStyle, ctx: RenderCtx = {}): string {
  return finish(nodeToLines(node, style, ctx), style);
}

function nodeToLines(node: VaultBlockNode, style: VaultStyle, ctx: RenderCtx): string[] {
  switch (node.type) {
    case 'heading':
      return [`${'#'.repeat(node.level)} ${renderInline(node.content, style)}`];
    case 'paragraph':
      return renderInline(node.content, style).split('\n');
    case 'horizontalRule':
      return ['---'];
    case 'image':
      return [renderImage(node.url, node.alt)];
    case 'codeBlock':
      return renderCode(node.lang, node.text, style);
    case 'blockquote':
      return quoteLines(node.content.map((c) => nodeToLines(c, style, {})).flat(), '> ');
    case 'callout': {
      const head = `> [!${node.kind}]${node.foldable ? '+' : '-'}${node.title ? ` ${node.title}` : ''}`;
      const rest =
        node.content.length === 0
          ? []
          : quoteLines(node.content.map((c) => nodeToLines(c, style, {})).flat(), '> ');
      return [head, ...rest];
    }
    case 'bulletList':
      return node.items.map((item) => renderItem(item, style, markerFor(item, ctx, style))).flat();
    case 'orderedList': {
      const start = node.start ?? 1;
      return node.items
        .map((item, index) => renderItem(item, style, `${start + index}${style.orderedDelimiter} `))
        .flat();
    }
    case 'listItem':
      // Only reached when a bare item is rendered outside a list; render as
      // an unordered item so the result stays valid Markdown.
      return renderItem(node, style, markerFor(node, ctx, style));
    case 'table':
      return renderTable(node.header, node.rows, node.align, style);
    case 'raw':
      return node.text.split(/\r\n|\r|\n/);
  }
}

function renderItem(item: VaultListItemNode, style: VaultStyle, marker: string): string[] {
  const indent = ' '.repeat(Math.max(2, marker.length));
  const lines: string[] = [];
  if (item.content.length === 0) {
    return [marker.trimEnd()]; // empty item: bare marker line
  }
  item.content.forEach((child, index) => {
    const childLines = nodeToLines(child, style, {});
    if (index === 0) {
      const first = childLines[0] ?? '';
      lines.push(`${marker}${first}`);
      for (const line of childLines.slice(1)) {
        lines.push(line.trim() === '' ? '' : `${indent}${line}`);
      }
    } else {
      for (const line of childLines) {
        lines.push(line.trim() === '' ? '' : `${indent}${line}`);
      }
    }
  });
  return lines.length > 0 ? lines : [marker.trimEnd()];
}

function markerFor(item: VaultListItemNode, ctx: RenderCtx, style: VaultStyle): string {
  if (ctx.marker) {
    // Reuse the file's own marker; swap only the checkbox state when the
    // edit changed it.
    if (item.checked === null || item.checked === undefined) {
      return ctx.marker.replace(/\[[ xX]\]\s+/, '');
    }
    const box = `[${item.checked ? 'x' : ' '}] `;
    const plain = ctx.marker.replace(/\[[ xX]\]\s+/, '');
    return /\[[ xX]\]/.test(ctx.marker)
      ? ctx.marker.replace(/\[[ xX]\]\s+/, box)
      : `${plain}${box}`;
  }
  const base = `${style.bullet} `;
  if (item.checked === null || item.checked === undefined) {
    return base;
  }
  return `${base}[${item.checked ? 'x' : ' '}] `;
}

function renderImage(url: string, alt?: string): string {
  return `![${alt ?? ''}](${url})`;
}

function renderCode(lang: string | undefined, text: string, style: VaultStyle): string[] {
  let fence = style.fence || '```';
  while (text.split(/\r\n|\r|\n/).some((line) => line.trimStart().startsWith(fence))) {
    fence += '`';
  }
  return [fence + (lang ?? ''), ...text.split(/\r\n|\r|\n/), fence];
}

function quoteLines(lines: string[], marker: string): string[] {
  return lines.map((line) => (line === '' ? marker.trimEnd() : `${marker}${line}`));
}

export function renderInline(
  nodes: VaultInlineNode[],
  style: VaultStyle,
  forTable = false,
): string {
  return nodes.map((node) => renderOne(node, style, forTable)).join('');
}

function renderOne(node: VaultInlineNode, style: VaultStyle, forTable: boolean): string {
  if ('raw' in node && node.raw !== undefined && inlineSourceMatches(node.raw, node)) {
    return forTable ? node.raw.replace(/\|/g, '\\|') : node.raw;
  }
  if (node.type === 'wikiLink') {
    const head = node.embed ? '![[' : '[[';
    return `${head}${node.target}${node.heading ? `#${node.heading}` : ''}${
      node.alias ? `|${node.alias}` : ''
    }]]`;
  }
  if (node.type === 'embed') {
    return `![[${node.target}]]`;
  }
  if (node.type === 'image') {
    return renderImage(node.url, node.alt);
  }
  if (node.type === 'hardBreak') {
    return node.raw ?? `\\\n`;
  }
  const run = node as VaultTextRun;
  if (run.raw !== undefined && (run.marks?.length ?? 0) === 0) {
    // Unmarked runs keep their source span: entity spellings and escapes
    // survive exactly. Marked runs re-render from text + marks, because the
    // span of the underlying text node does not include the delimiters.
    return forTable ? run.raw.replace(/\|/g, '\\|') : run.raw;
  }
  let text = forTable ? run.text.replace(/\|/g, '\\|') : run.text;
  const marks = run.marks ?? [];
  // Marks render outside-in in reverse list order: the last mark entered
  // during conversion is the innermost one in the source.
  for (const mark of [...marks].reverse()) {
    switch (mark.type) {
      case 'code':
        text = `\`${text.replace(/`/g, '')}\``;
        break;
      case 'bold':
        text = `${style.strong}${text}${style.strong}`;
        break;
      case 'italic':
        text = `${style.emphasis}${text}${style.emphasis}`;
        break;
      case 'strike':
        text = `~~${text}~~`;
        break;
      case 'link':
        text = mark.title
          ? `[${text}](${mark.href ?? ''} "${mark.title}")`
          : `[${text}](${mark.href ?? ''})`;
        break;
    }
  }
  return text;
}

function renderTable(
  header: VaultInlineNode[][],
  rows: VaultInlineNode[][][],
  align: (string | null)[],
  style: VaultStyle,
): string[] {
  const width = align.length;
  const row = (cells: VaultInlineNode[][]): string => {
    const rendered = Array.from({ length: width }, (_, i) =>
      renderInline(cells[i] ?? [], style, true),
    );
    return style.tablePadding ? `| ${rendered.join(' | ')} |` : `|${rendered.join('|')}|`;
  };
  const delim = Array.from({ length: width }, (_, i) => {
    const a = align[i] ?? null;
    if (a === 'left') return ':--';
    if (a === 'right') return '--:';
    if (a === 'center') return ':-:';
    return '--';
  });
  const headerRow: VaultInlineNode[][] =
    header.length > 0 ? header : Array.from({ length: width }, () => [] as VaultInlineNode[]);
  return [
    row(headerRow),
    style.tablePadding ? `| ${delim.join(' | ')} |` : `|${delim.join('|')}|`,
    ...rows.map(row),
  ];
}

// ---------------------------------------------------------------------------
// Segment-aware rewriting: one changed list item or table row rewrites only
// that segment; every other segment of the block is copied verbatim.
// ---------------------------------------------------------------------------

type SegmentChild = VaultBlockNode | VaultInlineNode[][];

/** Children of an edited node in segment order, for the spliced renderer.
 * A table's "children" are its rows (each row a list of cell contents). */
function segmentChildren(node: VaultBlockNode): SegmentChild[] | null {
  switch (node.type) {
    case 'bulletList':
    case 'orderedList':
      return node.items as SegmentChild[];
    case 'blockquote':
    case 'callout':
    case 'listItem':
      return node.content as SegmentChild[];
    case 'table':
      return [node.header, ...node.rows] as SegmentChild[];
    default:
      return null;
  }
}

export function renderSpliced(
  block: VaultBlock,
  node: VaultBlockNode,
  style: VaultStyle,
): string | null {
  const segments = block.segments;
  if (!segments) {
    return null;
  }
  if (node.type !== block.node.type) {
    return null;
  }
  // Meta on the container that segments cannot carry: changed meta forces a
  // full rewrite so it cannot be silently lost.
  if (
    node.type === 'table' &&
    block.node.type === 'table' &&
    canonical(node.align) !== canonical(block.node.align)
  ) {
    return null;
  }
  if (
    node.type === 'listItem' &&
    block.node.type === 'listItem' &&
    node.checked !== block.node.checked
  ) {
    return null;
  }
  if (
    node.type === 'orderedList' &&
    block.node.type === 'orderedList' &&
    (node.start ?? 1) !== (block.node.start ?? 1)
  ) {
    return null;
  }
  const hasSyntheticHeader = segments.parts[0]?.header === true;
  if (
    node.type === 'callout' &&
    block.node.type === 'callout' &&
    !hasSyntheticHeader &&
    (node.kind !== block.node.kind ||
      node.title !== block.node.title ||
      node.foldable !== block.node.foldable)
  ) {
    return null;
  }
  const children = segmentChildren(node);
  let editedChildren = children;
  if (hasSyntheticHeader && children && node.type === 'callout') {
    editedChildren = [derivedHeader(node), ...children];
  }
  if (!editedChildren || editedChildren.length !== segments.parts.length) {
    return null;
  }
  const calloutMetaChanged =
    node.type === 'callout' &&
    block.node.type === 'callout' &&
    (node.kind !== block.node.kind ||
      node.title !== block.node.title ||
      node.foldable !== block.node.foldable);
  const body: string[] = [];
  segments.parts.forEach((part, index) => {
    const edited = editedChildren![index]!;
    let piece: string;
    if (part.header === true) {
      // a callout header line keeps its bytes unless the callout type or
      // title itself was edited; the header child is always a block node
      piece = calloutMetaChanged ? renderShifted(part, edited as VaultBlockNode, style) : part.raw;
    } else if (canonical(part.node) === canonical(edited)) {
      piece = part.raw;
    } else if (Array.isArray(edited)) {
      piece = renderRow(edited, style);
    } else if (part.segments) {
      const nested = renderSpliced(
        {
          id: block.id,
          start: 0,
          end: 0,
          raw: part.raw,
          node: part.node as VaultBlockNode,
          segments: part.segments,
        },
        edited,
        style,
      );
      piece = nested ?? renderShifted(part, edited, style);
    } else {
      piece = renderShifted(part, edited, style);
    }
    if (index > 0) {
      body.push(part.gapBefore ?? '');
    }
    body.push(piece);
  });
  return segments.prefix + body.join('') + segments.suffix;
}

/** The synthetic callout header segment rebuilt from the edited node's
 * callout attributes. */
function derivedHeader(node: VaultBlockNode): VaultBlockNode {
  if (node.type !== 'callout') {
    return node;
  }
  const sign = node.foldable === undefined ? '' : node.foldable ? '-' : '+';
  const text = `[!${node.kind}]${sign}${node.title ? ` ${node.title}` : ''}`;
  return { type: 'paragraph', content: [{ type: 'text', text }] };
}

/** Render a changed child under its original source prefix (marker/quote
 * column), so splicing stays inside the block's own structure. */
function renderShifted(
  part: { raw: string; marker?: string },
  node: VaultBlockNode,
  style: VaultStyle,
): string {
  const markerEol = eolOf(part.raw);
  if (!part.marker) {
    return renderNode(node, style).replace(/\r\n|\r|\n/g, markerEol);
  }
  if (/^(\s*>[\t ]*)+$/.test(part.marker)) {
    // Quote column: the part starts after the marker of its first line
    // (prefix/gap supply it), only continuation lines get re-quoted.
    const lines = renderNode(node, style).split(/\r\n|\r|\n/);
    return lines
      .map((line, index) =>
        index === 0 ? line : line === '' ? part.marker!.trimEnd() : `${part.marker}${line}`,
      )
      .join(markerEol);
  }
  // List marker column: the item keeps its own marker; renderNode already
  // writes the checkbox state from the node.
  return renderNode(node, style, { marker: part.marker }).replace(/\r\n|\r|\n/g, markerEol);
}

function renderRow(cells: VaultInlineNode[][], style: VaultStyle): string {
  const rendered = cells.map((cell) => renderInline(cell, style, true));
  return style.tablePadding ? `| ${rendered.join(' | ')} |` : `|${rendered.join('|')}|`;
}

function finish(lines: string[], style: VaultStyle): string {
  return lines.join('\n').replace(/\n/g, style.eol);
}

/** Separator between two neighbouring blocks that the source model does not
 * have to keep (a block was inserted or moved between them). */
export function defaultGap(style: VaultStyle): string {
  return style.eol + style.eol;
}
