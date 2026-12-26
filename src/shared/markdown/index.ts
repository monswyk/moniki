import type { JSONContent } from '@tiptap/core';

/**
 * The Markdown exchange format (docs/spec/08, card U3).
 *
 * This first slice of `src/shared/markdown/` implements what the two columns
 * card needs: a lossless round trip for a document whose blocks live inside
 * or outside a `columns` block — headings, paragraphs (with bold, italic,
 * code, strike, underline, highlight and links), the three list kinds,
 * block quotes, fenced code, rules, tables, images, panels (GitHub callouts),
 * details sections, the toc atom, mermaid diagrams, status pills and the
 * `columns` block itself.
 *
 * Columns have no Markdown equivalent, so they are carried in HTML comments
 * (spec 08 only says "comment markers"; the exact shape is this card's
 * decision and shared with the import parser):
 *
 * ```
 * <!-- moniki:columns id=<blockId> -->
 * <!-- moniki:column -->
 * left column blocks, in order
 * <!-- moniki:column -->
 * right column blocks, in order
 * <!-- /moniki:columns -->
 * ```
 *
 * Both columns are written one after the other, so a reader without Moniki
 * still sees every block in reading order. The block's own `blockId` rides
 * in the opening marker and is restored; ids of contained blocks are plain
 * Markdown text and get fresh ids when the block is edited (spec 08: "ids
 * are plain text").
 *
 * Documented losses (this slice; spec 08 lists further losses for the full
 * export card): table column widths and merged cells (the export writes the
 * GFM pipe table, merged spans flatten), image width/align, status pill
 * colors (the `[STATUS: text]` code span carries text only), attachment
 * nodes (exported as a Markdown link to the filename), commentAnchor marks
 * and unknown future block types (exported as plain paragraphs of their
 * text content — spec 08's "unknown nodes become paragraphs").
 */

/** The opening marker of a columns block, with its blockId when known. */
export function columnsOpenMarker(blockId: string | null): string {
  return blockId === null || blockId === ''
    ? '<!-- moniki:columns -->'
    : `<!-- moniki:columns id=${blockId} -->`;
}
export const COLUMN_MARKER = '<!-- moniki:column -->';
export const COLUMNS_CLOSE_MARKER = '<!-- /moniki:columns -->';

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Panel kind <-> GitHub callout kind (spec 08 mapping table). */
const PANEL_TO_CALLOUT: Record<string, string> = {
  info: 'NOTE',
  note: 'TIP',
  warning: 'WARNING',
  success: 'IMPORTANT',
};
const CALLOUT_TO_PANEL: Record<string, string> = {
  NOTE: 'info',
  TIP: 'note',
  WARNING: 'warning',
  IMPORTANT: 'success',
};

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

type Marks = { marks?: { type: string; attrs?: Record<string, unknown> }[] };
type TextNode = { type: 'text'; text: string } & Marks;
type InlineNode = { type: string; attrs?: Record<string, unknown> } & Marks;

function markTypes(node: Marks): Set<string> {
  return new Set((node.marks ?? []).map((mark) => mark.type));
}

function markAttr(node: Marks, type: string, name: string): string | undefined {
  const mark = (node.marks ?? []).find((entry) => entry.type === type);
  const value = mark?.attrs?.[name];
  return typeof value === 'string' ? value : undefined;
}

/** One inline leaf to Markdown. The mark order is fixed (code innermost) so
 * the import parser can find the same nesting again. */
function inlineLeaf(node: TextNode | InlineNode): string {
  const type = node.type;
  if (type === 'status') {
    return `[STATUS: ${String(node.attrs?.['text'] ?? '')}]`;
  }
  if (type === 'attachment') {
    // Card D4: the old plain reference did not round-trip (the parser could
    // not restore the node), which would silently drop the attachment on
    // update. The internal-link form keeps id and filename and is parsed
    // back into an attachment node; size and mime are documented losses.
    const filename = String(node.attrs?.['filename'] ?? 'attachment');
    const attachmentId = String(node.attrs?.['attachmentId'] ?? '');
    if (attachmentId === '') {
      throw new Error(
        `Markdown export cannot express attachment "${filename}" without its attachmentId`,
      );
    }
    return `[${filename}](moniki://attachment/${attachmentId})`;
  }
  if (type === 'hardBreak') {
    return '\n';
  }
  if (type !== 'text') {
    // Same doctrine as the block fallback: an inline node that has no
    // mapping above must never vanish from the Markdown.
    throw new Error(`Markdown export cannot express node type "${type}"`);
  }
  const knownMarks = new Set([
    'bold',
    'italic',
    'code',
    'strike',
    'underline',
    'highlight',
    'link',
  ]);
  for (const mark of markTypes(node as TextNode)) {
    if (!knownMarks.has(mark)) {
      throw new Error(`Markdown export cannot express mark "${mark}"`);
    }
  }
  let text = (node as TextNode).text ?? '';
  const marks = markTypes(node);
  if (marks.has('code')) {
    text = '`' + text + '`';
  }
  if (marks.has('bold')) {
    text = `**${text}**`;
  }
  if (marks.has('italic')) {
    text = `*${text}*`;
  }
  if (marks.has('strike')) {
    text = `~~${text}~~`;
  }
  if (marks.has('underline')) {
    text = `<u>${text}</u>`;
  }
  if (marks.has('highlight')) {
    text = `<mark>${text}</mark>`;
  }
  const linkHref = markAttr(node, 'link', 'href');
  if (linkHref !== undefined) {
    text = `[${text}](${linkHref})`;
  }
  return text;
}

function inlineToMarkdown(content: JSONContent[] | undefined): string {
  if (content === undefined) {
    return '';
  }
  return content.map((node) => inlineLeaf(node as TextNode)).join('');
}

function blocksToLines(content: JSONContent[] | undefined, indent: number, gap = true): string[] {
  if (content === undefined) {
    return [];
  }
  const lines: string[] = [];
  let previousType: string | null = null;
  for (const block of content) {
    // GFM list runs may not contain blank lines. Two blocks only join
    // directly when they are two runs of the SAME list type; every other
    // pair is separated by a blank line so paragraphs never merge on import.
    const sameListRun =
      previousType !== null &&
      previousType === block.type &&
      (block.type === 'bulletList' || block.type === 'orderedList' || block.type === 'taskList');
    if (lines.length > 0 && gap && !sameListRun) {
      lines.push('');
    }
    previousType = block.type ?? null;
    lines.push(...blockToLines(block, indent));
  }
  return lines;
}

const pad = (indent: number): string => '  '.repeat(indent);

/** The shortest backtick fence that can hold a diagram source losslessly:
 * three backticks normally, one longer than the longest backtick run inside
 * the source when the source itself contains a fence (CommonMark; card D5 —
 * needed for bpmn XML quotations and mermaid sources with code fences). */
function diagramFence(source: string): string {
  let longest = 0;
  for (const run of source.matchAll(/`+/g)) {
    longest = Math.max(longest, run[0].length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

function blockToLines(block: JSONContent, indent: number): string[] {
  const attrs = block.attrs ?? {};
  switch (block.type) {
    case 'paragraph': {
      const text = inlineToMarkdown(block.content);
      return text === '' ? [''] : [pad(indent) + text];
    }
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(attrs['level'] ?? 1)));
      return [pad(indent) + '#'.repeat(level) + ' ' + inlineToMarkdown(block.content)];
    }
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return listToLines(block, indent);
    case 'blockquote': {
      const inner = blocksToLines(block.content, 0);
      return inner.map((line) => pad(indent) + (line === '' ? '>' : `> ${line}`));
    }
    case 'codeBlock': {
      const code = textOf(block);
      const language = typeof attrs['language'] === 'string' ? attrs['language'] : '';
      return [pad(indent) + '```' + language, ...code.split('\n'), pad(indent) + '```'];
    }
    case 'mermaid': {
      const code = typeof attrs['code'] === 'string' ? attrs['code'] : '';
      const fence = diagramFence(code);
      return [pad(indent) + fence + 'mermaid', ...code.split('\n'), pad(indent) + fence];
    }
    case 'bpmn': {
      // Card D5 (docs/spec/12): the BPMN source round-trips through a fence
      // with language `bpmn`; XML needs no escaping, only a fence longer
      // than any backtick run inside the source.
      const xml = typeof attrs['xml'] === 'string' ? attrs['xml'] : '';
      const fence = diagramFence(xml);
      return [pad(indent) + fence + 'bpmn', ...xml.split('\n'), pad(indent) + fence];
    }
    case 'horizontalRule':
      return [pad(indent) + '---'];
    case 'toc':
      return [pad(indent) + '[[_TOC_]]'];
    case 'image': {
      // The alt slot carries the caption (spec 08 `![caption](...)`); an
      // explicit alt text is the fallback, never the src — inventing a
      // caption out of the path would not round-trip.
      const caption = String(attrs['caption'] ?? attrs['alt'] ?? '');
      return [pad(indent) + `![${caption}](${String(attrs['src'] ?? '')})`];
    }
    case 'panel': {
      const kind = PANEL_TO_CALLOUT[String(attrs['kind'] ?? 'info')] ?? 'NOTE';
      const inner = blocksToLines(block.content, 0);
      return [
        pad(indent) + `> [!${kind}]`,
        ...inner.map((line) => (line === '' ? '>' : `> ${line}`)),
      ];
    }
    case 'details': {
      const summary = block.content?.[0];
      const body = block.content?.[1];
      return [
        pad(indent) + '<details' + (attrs['open'] === false ? '' : ' open') + '>',
        pad(indent) + `<summary>${inlineToMarkdown(summary?.content)}</summary>`,
        ...blocksToLines(body?.content, 0),
        pad(indent) + '</details>',
      ];
    }
    case 'table':
      return tableToLines(block, indent);
    case 'columns': {
      const blockId = typeof attrs['blockId'] === 'string' ? attrs['blockId'] : '';
      const lines = [pad(indent) + columnsOpenMarker(blockId || null)];
      for (const column of block.content ?? []) {
        lines.push(pad(indent) + COLUMN_MARKER);
        lines.push(...blocksToLines(column.content, indent));
      }
      lines.push(pad(indent) + COLUMNS_CLOSE_MARKER);
      return lines;
    }
    default: {
      // Card D4 supersedes spec 08's "unknown nodes become paragraphs":
      // content that cannot be expressed must never be dropped silently,
      // so the export refuses with the node named (the reader of the error
      // can then add the mapping or handle the page via JSON).
      throw new Error(`Markdown export cannot express node type "${block.type}"`);
    }
  }
}

/** Plain text of a subtree (fallback export and table cells). */
function textOf(node: JSONContent): string {
  if (node.type === 'text') {
    return node.text ?? '';
  }
  const attrs = node.attrs ?? {};
  if (node.type === 'status') {
    return String(attrs['text'] ?? '');
  }
  if (node.type === 'codeBlock') {
    return textOf({ type: 'doc', content: node.content });
  }
  if (node.type === 'hardBreak') {
    return '\n';
  }
  return (node.content ?? []).map(textOf).join('');
}

function listToLines(list: JSONContent, indent: number): string[] {
  const ordered = list.type === 'orderedList';
  const task = list.type === 'taskList';
  const lines: string[] = [];
  // The first marker number carries the list's `start` attribute, which the
  // parser reads back — `7. item` round-trips.
  const first = ordered ? Math.max(1, Math.trunc(Number(list.attrs?.['start'] ?? 1)) || 1) : 1;
  (list.content ?? []).forEach((item, index) => {
    const marker = task
      ? `- [${item.attrs?.['checked'] === true ? 'x' : ' '}] `
      : ordered
        ? `${first + index}. `
        : '- ';
    const inner = blocksToLines(item.content, 0, false);
    inner.forEach((line, lineIndex) => {
      if (lineIndex === 0) {
        lines.push(pad(indent) + marker + line);
      } else {
        lines.push(line === '' ? '' : pad(indent + 1) + line);
      }
    });
  });
  return lines;
}

function tableToLines(table: JSONContent, indent: number): string[] {
  const rows = (table.content ?? []).map((row) =>
    (row.content ?? []).map((cell) => textOf(cell).replace(/\|/g, '\\|').replace(/\n/g, ' ')),
  );
  if (rows.length === 0) {
    return [];
  }
  const width = Math.max(...rows.map((row) => row.length));
  const cell = (row: string[], index: number): string => row[index] ?? '';
  const lines = rows.map((row) => {
    const cells = Array.from({ length: width }, (_, index) => cell(row, index));
    return pad(indent) + '| ' + cells.join(' | ') + ' |';
  });
  const separator = '| ' + Array.from({ length: width }, () => '---').join(' | ') + ' |';
  // GFM needs the separator right below the header row; a table without a
  // header row gets an empty one.
  const headerIsMarked = (table.content?.[0]?.content ?? []).some(
    (cell) => cell.type === 'tableHeader',
  );
  if (headerIsMarked) {
    lines.splice(1, 0, pad(indent) + separator);
  } else {
    lines.unshift(pad(indent) + '| ' + Array.from({ length: width }, () => '').join(' | ') + ' |');
    lines.splice(1, 0, pad(indent) + separator);
  }
  return lines;
}

/** A whole document to Markdown (the body of a page; the export card adds
 * the frontmatter above it). */
export function docToMarkdown(doc: JSONContent): string {
  return blocksToLines(doc.content, 0).join('\n').trim() + '\n';
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

type ParsedInline = JSONContent[];

/** Inline Markdown parser: `code`, **bold**, *italic*, ~~strike~~, <u>,
 * <mark>, [links](url), `[STATUS: text]` and hard breaks. Deliberately
 * small — the grammar is exactly what `inlineLeaf` above writes out, so the
 * round trip closes. */
function parseInline(text: string): ParsedInline {
  const out: JSONContent[] = [];
  const push = (
    content: string,
    marks: { type: string; attrs?: Record<string, unknown> }[],
  ): void => {
    if (content === '') {
      return;
    }
    out.push({ type: 'text', text: content, ...(marks.length > 0 ? { marks } : {}) });
  };
  const patterns: [RegExp, (match: RegExpMatchArray) => JSONContent[] | string][] = [
    [/^`([^`]+)`/, (m) => [{ type: 'text', text: m[1] ?? '', marks: [{ type: 'code' }] }]],
    [/^\*\*([\s\S]+?)\*\*/, (m) => wrap(m[1] ?? '', { type: 'bold' })],
    [/^\*([\s\S]+?)\*/, (m) => wrap(m[1] ?? '', { type: 'italic' })],
    [/^~~([\s\S]+?)~~/, (m) => wrap(m[1] ?? '', { type: 'strike' })],
    [/^<u>([\s\S]+?)<\/u>/, (m) => wrap(m[1] ?? '', { type: 'underline' })],
    [/^<mark>([\s\S]+?)<\/mark>/, (m) => wrap(m[1] ?? '', { type: 'highlight' })],
    [
      /^\[STATUS:\s*([\s\S]+?)\]/,
      (m) => [{ type: 'status', attrs: { text: m[1] ?? '', color: 'grey' } }],
    ],
    [
      /^\[([^\]]*)\]\(moniki:\/\/attachment\/([^)\s]+)\)/,
      (m) => [
        {
          type: 'attachment',
          attrs: { attachmentId: m[2] ?? '', filename: m[1] ?? '', size: null, mime: null },
        },
      ],
    ],
    [
      // Internal `moniki://` links carry their own scheme back unchanged
      // (spec 06: converted to link marks on write).
      /^\[([^\]]*)\]\((?:https?:|mailto:|moniki:)[^)\s]+\)/,
      (m) => {
        const href = m[0]!.slice(m[0]!.lastIndexOf('(') + 1, m[0]!.lastIndexOf(')'));
        return parseInline(m[1] ?? '').map((node) =>
          addMark(node, { type: 'link', attrs: { href } }),
        );
      },
    ],
  ];

  function wrap(
    inner: string,
    mark: { type: string; attrs?: Record<string, unknown> },
  ): JSONContent[] {
    return parseInline(inner).map((node) => addMark(node, mark));
  }

  let buffer = '';
  let index = 0;
  while (index < text.length) {
    const rest = text.slice(index);
    if (rest.startsWith('\n')) {
      push(buffer, []);
      buffer = '';
      out.push({ type: 'hardBreak' });
      index += 1;
      continue;
    }
    const hit = patterns.find(([pattern]) => pattern.test(rest));
    if (hit !== undefined) {
      push(buffer, []);
      buffer = '';
      const result = hit[1](rest.match(hit[0]) as RegExpMatchArray);
      if (typeof result === 'string') {
        buffer += result;
      } else {
        out.push(...result);
      }
      index += (rest.match(hit[0]) as RegExpMatchArray)[0].length;
      continue;
    }
    buffer += text[index];
    index += 1;
  }
  push(buffer, []);
  return out;
}

function addMark(
  node: JSONContent,
  mark: { type: string; attrs?: Record<string, unknown> },
): JSONContent {
  const marks = [...(node.marks ?? []), mark];
  return { ...node, marks };
}

function paragraph(text: string): JSONContent {
  const content = parseInline(text);
  return content.length === 0 ? { type: 'paragraph' } : { type: 'paragraph', content };
}

const MARKER_CLEAN = /^\s*<!--\s*moniki:column\s*-->\s*$/;
const COLUMNS_OPEN = /^\s*<!--\s*moniki:columns(?:\s+id=([0-9a-zA-Z-]+))?\s*-->\s*$/;
const COLUMNS_CLOSE = /^\s*<!--\s*\/moniki:columns\s*-->\s*$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const LIST_ITEM = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/;
const TASK_ITEM = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const IMAGE_LINE = /^!\[([^\]]*)\]\(([^)\s]+)\)\s*$/;
const CALLOUT = /^\[!(\w+)\]$/;
const QUOTE_LINE = /^>\s?(.*)$/;
const TABLE_SEP = /^\s*\|?[\s:|-]+\|?\s*$/;

function isTableSeparator(line: string | undefined): boolean {
  return line !== undefined && TABLE_SEP.test(line) && line.includes('-') && line.includes('|');
}

/** Paragraph runs must not swallow the opening line of a details section. */
function detailsStartOrSummary(line: string): boolean {
  return /^<details( open)?>$/.test(line.trim()) || /^\s*<summary>/.test(line);
}

/** Parses block-level Markdown lines into schema nodes. `insideColumns`
 * forbids the columns markers (a column never nests columns). */
function parseBlocks(lines: string[], insideColumns: boolean): JSONContent[] {
  const blocks: JSONContent[] = [];
  let index = 0;

  const takeBlank = (): void => {
    while (index < lines.length && lines[index]!.trim() === '') {
      index += 1;
    }
  };

  while (index < lines.length) {
    takeBlank();
    if (index >= lines.length) {
      break;
    }
    const line = lines[index]!;

    // Fence (code block, mermaid or bpmn diagram). Card D5: fences may be
    // longer than three backticks — the diagram writers pick the shortest
    // safe one when the source itself contains a backtick fence — and a
    // closing fence must be at least as long as the opening one (CommonMark).
    const fence = line.match(/^(`{3,})\s*([-\w]*)\s*$/);
    if (fence !== null) {
      const marker = fence[1]!;
      const language = fence[2] ?? '';
      const closing = new RegExp(`^\`{${marker.length},}\\s*$`);
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !closing.test(lines[index]!)) {
        body.push(lines[index]!);
        index += 1;
      }
      index += 1; // closing fence
      if (language === 'mermaid') {
        blocks.push({ type: 'mermaid', attrs: { code: body.join('\n') } });
      } else if (language === 'bpmn') {
        blocks.push({ type: 'bpmn', attrs: { xml: body.join('\n') } });
      } else {
        const text = body.join('\n');
        blocks.push({
          type: 'codeBlock',
          ...(language === '' ? {} : { attrs: { language } }),
          content: text === '' ? [] : [{ type: 'text', text }],
        });
      }
      continue;
    }

    // Toc atom.
    if (line.trim() === '[[_TOC_]]') {
      index += 1;
      blocks.push({ type: 'toc' });
      continue;
    }

    // Columns block (card U3).
    if (!insideColumns && COLUMNS_OPEN.test(line)) {
      const idMatch = line.match(COLUMNS_OPEN);
      const rawId = idMatch?.[1];
      const blockId =
        rawId !== undefined && UUID_V7_PATTERN.test(rawId) ? rawId.toLowerCase() : null;
      const inner: string[] = [];
      index += 1;
      while (index < lines.length && !COLUMNS_CLOSE.test(lines[index]!)) {
        inner.push(lines[index]!);
        index += 1;
      }
      index += 1; // closing marker
      const segments: string[][] = [[], []];
      let current = -1;
      for (const innerLine of inner) {
        if (MARKER_CLEAN.test(innerLine)) {
          current += 1;
          if (current > 1) {
            current = 1; // a stray third marker appends to the right column
            continue;
          }
          continue;
        }
        if (current >= 0) {
          segments[current]!.push(innerLine);
        }
      }
      if (current !== 1) {
        // Malformed block: keep the text rather than losing it.
        blocks.push(paragraph([line, ...inner, COLUMNS_CLOSE_MARKER].join('\n')));
        continue;
      }
      blocks.push({
        type: 'columns',
        attrs: { blockId },
        content: segments.map((segment) => ({
          type: 'column',
          content: ensureBlock(parseBlocks(segment, true)),
        })),
      });
      continue;
    }

    // Heading.
    const heading = line.match(HEADING);
    if (heading !== null) {
      index += 1;
      const level = Math.min(6, heading[1]!.length);
      const content = parseInline(heading[2]!);
      blocks.push({
        type: 'heading',
        attrs: { level },
        ...(content.length === 0 ? {} : { content }),
      });
      continue;
    }

    // Horizontal rule.
    if (/^-{3,}$/.test(line.trim())) {
      index += 1;
      blocks.push({ type: 'horizontalRule' });
      continue;
    }

    // Details section.
    const detailsOpen = line.trim().match(/^<details( open)?>$/);
    if (detailsOpen !== null) {
      const open = detailsOpen[1] !== undefined;
      const body: string[] = [];
      index += 1;
      while (index < lines.length && lines[index]!.trim() !== '</details>') {
        body.push(lines[index]!);
        index += 1;
      }
      index += 1; // </details>
      let summary = '';
      const rest = body.filter((bodyLine) => {
        const match = bodyLine.match(/^<summary>([\s\S]*)<\/summary>\s*$/);
        if (match !== null && summary === '') {
          summary = match[1] ?? '';
          return false;
        }
        return true;
      });
      const summaryContent = parseInline(summary);
      blocks.push({
        type: 'details',
        attrs: { open },
        content: [
          {
            type: 'detailsSummary',
            ...(summaryContent.length === 0 ? {} : { content: summaryContent }),
          },
          { type: 'detailsContent', content: ensureBlock(parseBlocks(rest, insideColumns)) },
        ],
      });
      continue;
    }

    // Quote block (callout panel or blockquote).
    if (QUOTE_LINE.test(line)) {
      const quoted: string[] = [];
      while (index < lines.length && QUOTE_LINE.test(lines[index]!)) {
        quoted.push((lines[index]!.match(QUOTE_LINE) as RegExpMatchArray)[1] ?? '');
        index += 1;
      }
      const callout = quoted.length > 0 ? quoted[0]!.trim().match(CALLOUT) : null;
      if (callout !== null && CALLOUT_TO_PANEL[callout[1]!.toUpperCase()] !== undefined) {
        const kind = CALLOUT_TO_PANEL[callout[1]!.toUpperCase()]!;
        blocks.push({
          type: 'panel',
          attrs: { kind },
          content: ensureBlock(parseBlocks(quoted.slice(1), insideColumns)),
        });
      } else {
        blocks.push({
          type: 'blockquote',
          content: ensureBlock(parseBlocks(quoted, insideColumns)),
        });
      }
      continue;
    }

    // Table (header row plus separator row).
    if (line.includes('|') && isTableSeparator(lines[index + 1])) {
      const rows: string[][] = [];
      const header = splitRow(line);
      rows.push(header);
      index += 2; // header + separator
      while (index < lines.length && lines[index]!.includes('|') && lines[index]!.trim() !== '') {
        rows.push(splitRow(lines[index]!));
        index += 1;
      }
      const [headRow, ...bodyRows] = rows;
      const rowNode = (cells: string[], header: boolean): JSONContent => ({
        type: 'tableRow',
        content: cells.map((text) => ({
          type: header ? 'tableHeader' : 'tableCell',
          content: [{ type: 'paragraph', ...(text === '' ? {} : { content: parseInline(text) }) }],
        })),
      });
      blocks.push({
        type: 'table',
        content: [rowNode(headRow ?? [], true), ...bodyRows.map((cells) => rowNode(cells, false))],
      });
      continue;
    }

    // Lists (bullet, ordered, task; nesting by two-space indent).
    if (LIST_ITEM.test(line)) {
      const items: {
        indent: number;
        marker: string;
        checked: string | null;
        number: number | null;
        text: string;
      }[] = [];
      while (index < lines.length && LIST_ITEM.test(lines[index]!)) {
        const task = lines[index]!.match(TASK_ITEM);
        if (task !== null) {
          items.push({
            indent: task[1]!.length,
            marker: 'task',
            checked: task[2] ?? ' ',
            number: null,
            text: task[3] ?? '',
          });
        } else {
          const match = lines[index]!.match(LIST_ITEM) as RegExpMatchArray;
          const bullet = match[2] !== undefined && match[2] !== '';
          items.push({
            indent: match[1]!.length,
            marker: bullet ? 'bullet' : 'ordered',
            checked: null,
            number: bullet || match[3] === undefined ? null : Number(match[3]),
            text: match[4] ?? '',
          });
        }
        index += 1;
      }
      blocks.push(buildList(items, insideColumns));
      continue;
    }

    // Standalone image line.
    const image = line.match(IMAGE_LINE);
    if (image !== null) {
      index += 1;
      const altText = image[1] ?? '';
      blocks.push({
        type: 'image',
        attrs: { src: image[2] ?? '', caption: altText === '' ? null : altText },
      });
      continue;
    }

    // Paragraph: consecutive plain lines join.
    const paragraphLines: string[] = [];
    const paragraphStart = index;
    while (index < lines.length) {
      const current = lines[index]!;
      if (
        current.trim() === '' ||
        LIST_ITEM.test(current) ||
        QUOTE_LINE.test(current) ||
        IMAGE_LINE.test(current) ||
        current.startsWith('```') ||
        (!insideColumns &&
          (COLUMNS_OPEN.test(current) ||
            COLUMNS_CLOSE.test(current) ||
            MARKER_CLEAN.test(current))) ||
        detailsStartOrSummary(current) ||
        HEADING.test(current)
      ) {
        break;
      }
      paragraphLines.push(current.trim());
      index += 1;
    }
    if (index === paragraphStart) {
      // A line no branch consumed (e.g. a stray marker outside a columns
      // block, or a marker inside one) becomes text — never a stall.
      paragraphLines.push(lines[index]!.trim());
      index += 1;
    }
    blocks.push(paragraph(paragraphLines.join('\n')));
  }
  return blocks;
}

/** Content expressions of container nodes require at least one block. */
function ensureBlock(blocks: JSONContent[]): JSONContent[] {
  return blocks.length === 0 ? [{ type: 'paragraph' }] : blocks;
}

function splitRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let buffer = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const char = trimmed[i]!;
    if (char === '\\' && trimmed[i + 1] === '|') {
      buffer += '|';
      i += 1;
      continue;
    }
    if (char === '|') {
      cells.push(buffer.trim());
      buffer = '';
      continue;
    }
    buffer += char;
  }
  cells.push(buffer.trim());
  return cells;
}

interface ListItem {
  indent: number;
  marker: string;
  checked: string | null;
  number: number | null;
  text: string;
}

/** Builds the (possibly nested) list nodes from the flat item list. The
 * list kind per nesting level is the kind of its first item (GFM has no
 * other signal in a flat run). */
function buildList(items: ListItem[], insideColumns: boolean): JSONContent {
  interface Pending {
    type: 'bulletList' | 'orderedList' | 'taskList';
    items: JSONContent[];
    /** The list node built so far; `start` is filled from the first item's
     * marker number (card D4: `5. item` round-trips to `start: 5`). */
    node: JSONContent;
  }
  const makePending = (type: Pending['type']): Pending => {
    const pending: Pending = { type, items: [], node: { type, content: [] } };
    pending.node.content = pending.items;
    return pending;
  };
  const root = makePending(listType(items[0]!));
  const stack: { indent: number; pending: Pending }[] = [
    { indent: items[0]!.indent, pending: root },
  ];
  for (const item of items) {
    while (stack.length > 1 && item.indent > 0 && item.indent <= stack[stack.length - 1]!.indent) {
      stack.pop();
    }
    const level = stack[stack.length - 1]!;
    if (item.indent > level.indent) {
      // New nested list attached to the last item of the current level.
      const type = listType(item);
      const nested = makePending(type);
      const lastItem = level.pending.items[level.pending.items.length - 1];
      if (lastItem !== undefined) {
        lastItem.content = [...(lastItem.content ?? []), nested.node];
      } else {
        level.pending.items.push(nested.node);
      }
      stack.push({ indent: item.indent, pending: nested });
    }
    // The item belongs to the list at its own nesting level — that is the
    // freshly pushed nested list when one was just opened.
    const owner = stack[stack.length - 1]!.pending;
    if (
      owner.type === 'orderedList' &&
      owner.items.length === 0 &&
      item.number !== null &&
      Number.isFinite(item.number) &&
      item.number !== 1
    ) {
      owner.node.attrs = { start: item.number };
    }
    const itemContent: JSONContent[] = [paragraph(item.text)];
    owner.items.push(
      owner.type === 'taskList'
        ? {
            type: 'taskItem',
            attrs: { checked: (item.checked ?? ' ').toLowerCase() === 'x' },
            content: itemContent,
          }
        : { type: 'listItem', content: itemContent },
    );
  }
  void insideColumns;
  return root.node;
}

function listType(item: ListItem | undefined): 'bulletList' | 'orderedList' | 'taskList' {
  if (item === undefined) {
    return 'bulletList';
  }
  if (item.marker === 'task') {
    return 'taskList';
  }
  return item.marker === 'ordered' ? 'orderedList' : 'bulletList';
}

/** Markdown (the body of an export) to a schema document JSON. The result
 * validates with `validateDoc`; blocks without a carried id get one when the
 * document is opened in the editor (`ensureBlockIds` plugin). */
export function markdownToDoc(markdown: string): JSONContent {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  return { type: 'doc', content: parseBlocks(lines, false) };
}
