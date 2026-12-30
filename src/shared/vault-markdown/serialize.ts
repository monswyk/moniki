import type {
  VaultEditedDoc,
  VaultFrontmatter,
  VaultPropertyValue,
  VaultSourceDoc,
  VaultStyle,
} from './types.js';
import { canonical } from './utils.js';
import { defaultGap, renderNode, renderSpliced } from './render.js';

/**
 * Write the edited document back (card V2). Blocks whose model content is
 * unchanged are copied verbatim from the original text; only changed, new,
 * moved or deleted blocks touch the bytes in between. `doc` must be the
 * parse result of exactly `original` — the splice source is never guessed.
 */
export function serializeVaultMarkdown(
  original: string,
  doc: VaultSourceDoc,
  edited: VaultEditedDoc,
): string {
  if (doc.text !== original) {
    throw new Error('serialize: the source doc was parsed from a different text');
  }
  const style = doc.style;
  const indexById = new Map(doc.blocks.map((block, index) => [block.id, index]));
  const byId = new Map(doc.blocks.map((block) => [block.id, block]));

  const out: string[] = [serializeFrontmatter(doc.frontmatter, edited.frontmatter, style)];

  if (edited.blocks.length === 0) {
    // everything deleted: only the whitespace structure of the file stays
    out.push(doc.leading + doc.gaps.join('') + doc.trailing);
    return out.join('');
  }

  let previousIndex: number | undefined;
  let previousWasOriginal = false;
  edited.blocks.forEach((entry, position) => {
    const src = byId.get(entry.id);
    let text: string;
    if (src) {
      text =
        canonical(entry.node) === canonical(src.node)
          ? src.raw
          : ((src.segments ? renderSpliced(src, entry.node, style) : null) ??
            renderNode(entry.node, style));
    } else {
      text = renderNode(entry.node, style);
    }

    let gap: string;
    if (position === 0) {
      gap = doc.leading;
      if (src && indexById.get(entry.id) !== 0 && doc.leading.trim() === '' && doc.leading !== '') {
        gap = firstGapShape(doc, style);
      }
    } else if (
      src &&
      previousWasOriginal &&
      previousIndex !== undefined &&
      indexById.get(entry.id) === previousIndex + 1
    ) {
      gap = doc.gaps[previousIndex]!; // untouched neighbours keep their separator
    } else {
      gap = defaultGap(style); // insertion, deletion seam or move
    }
    out.push(gap, text);
    previousIndex = src ? indexById.get(entry.id) : undefined;
    previousWasOriginal = src !== undefined;
  });

  const last = edited.blocks[edited.blocks.length - 1]!;
  const lastSrc = byId.get(last.id);
  if (lastSrc && indexById.get(last.id) === doc.blocks.length - 1) {
    out.push(doc.trailing);
  } else {
    out.push(style.finalNewline ? style.eol : '');
  }
  return out.join('');
}

/** Shape of a separator when a block was prepended before the old first
 * block: follow the file's own blank-line pattern. */
function firstGapShape(doc: VaultSourceDoc, style: VaultStyle): string {
  return doc.gaps[0] ?? defaultGap(style);
}

// ---------------------------------------------------------------------------
// Frontmatter: one changed property rewrites only its line
// ---------------------------------------------------------------------------

function serializeFrontmatter(
  original: VaultFrontmatter | undefined,
  edited: VaultEditedDoc['frontmatter'],
  style: VaultStyle,
): string {
  if (!edited) {
    return original?.raw ?? '';
  }
  if (!original) {
    const eol = style.eol;
    const lines = edited.props.flatMap((prop) =>
      renderPropertyLines(prop.key, prop.value, style, 'none', undefined, eol),
    );
    return `---${eol}${lines.join('')}---${eol}`;
  }
  const props = new Map(edited.props.map((prop) => [prop.key, prop.value]));
  const complex = new Map((edited.complex ?? []).map((entry) => [entry.id, entry.text]));
  const seen = new Set<string>();
  const lines: string[] = [];
  const src = original.lines;
  let i = 0;
  while (i < src.length) {
    const line = src[i]!;
    if (line.listContinuation === true) {
      i += 1; // belongs to the `key:` line above, handled with its span
      continue;
    }
    if (line.key === undefined || line.value === undefined) {
      // complex YAML region: a maximal run of lines the property row
      // cannot show as chips — replaced as text, or kept byte for byte
      const start = i;
      let end = i;
      while (
        end < src.length &&
        (src[end]!.key === undefined || src[end]!.value === undefined) &&
        src[end]!.listContinuation !== true
      ) {
        end += 1;
      }
      if (complex.has(start)) {
        const text = complex.get(start)!;
        if (text !== '') {
          const eol = eolOf(line.raw) || style.eol;
          for (const replacement of text.split(/\r\n|\r|\n/)) {
            lines.push(replacement + eol);
          }
        }
      } else {
        for (let j = start; j < end; j += 1) {
          lines.push(src[j]!.raw);
        }
      }
      i = end;
      continue;
    }
    const span = typeof line.value === 'object' ? line.value.span : 1;
    if (props.has(line.key)) {
      seen.add(line.key);
      const value = props.get(line.key)!;
      if (sameValue(value, line.value)) {
        for (let j = i; j < i + span && j < src.length; j += 1) {
          lines.push(src[j]!.raw); // unchanged property: byte for byte
        }
      } else {
        lines.push(
          ...renderPropertyLines(
            line.key,
            value,
            style,
            line.quote ?? 'none',
            line.comment,
            eolOf(line.raw) || style.eol,
          ),
        );
      }
    }
    // a property not present in `props` is removed: its whole span is dropped
    i += span;
  }
  for (const prop of edited.props) {
    if (!seen.has(prop.key)) {
      lines.push(...renderPropertyLines(prop.key, prop.value, style, 'none', undefined, style.eol));
    }
  }
  return original.opening + lines.join('') + original.closing;
}

/** Complex YAML regions of a parsed file (card V8b): the maximal runs of
 * frontmatter lines that are no editable property — shown and edited as
 * text by the properties row. `id` is the frontmatter line index the region
 * starts at; `text` holds the region without end-of-line markers. */
export function frontmatterRegions(doc: VaultSourceDoc): { id: number; text: string }[] {
  if (doc.frontmatter === undefined) {
    return [];
  }
  const regions: { id: number; text: string }[] = [];
  const src = doc.frontmatter.lines;
  let i = 0;
  while (i < src.length) {
    if (
      (src[i]!.key !== undefined && src[i]!.value !== undefined) ||
      src[i]!.listContinuation === true
    ) {
      i += 1;
      continue;
    }
    const start = i;
    const parts: string[] = [];
    while (
      i < src.length &&
      (src[i]!.key === undefined || src[i]!.value === undefined) &&
      src[i]!.listContinuation !== true
    ) {
      parts.push(src[i]!.raw.replace(/(?:\r\n|\r|\n)$/, ''));
      i += 1;
    }
    regions.push({ id: start, text: parts.join('\n') });
  }
  return regions;
}

function eolOf(raw: string): string {
  return /(\r\n|\r|\n)$/.exec(raw)?.[1] ?? '';
}

/** Unchanged means identical type and value, compared by content; lists
 * compare item by item. */
function sameValue(a: VaultPropertyValue, b: VaultPropertyValue | undefined): boolean {
  if (b === undefined) {
    return false;
  }
  if (typeof a === 'object') {
    return (
      typeof b === 'object' &&
      a.items.length === b.items.length &&
      a.items.every((item, index) => sameScalar(item, b.items[index]))
    );
  }
  if (typeof b === 'object') {
    return false;
  }
  return sameScalar(a, b);
}

function sameScalar(
  a: string | number | boolean | null,
  b: string | number | boolean | null | undefined,
): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return b !== undefined && (typeof a === typeof b ? a === b : String(a) === String(b));
}

/** The source lines of one property, each ending in `eol`. Scalars keep
 * their quote style; lists keep their flow or block shape. */
function renderPropertyLines(
  key: string,
  value: VaultPropertyValue,
  style: VaultStyle,
  quote: 'single' | 'double' | 'none',
  comment: string | undefined,
  eol: string,
): string[] {
  const suffix = comment !== undefined && comment !== '' ? ` ${comment}` : '';
  if (typeof value === 'object') {
    const items = value.items.map((item) => {
      if (item === null) {
        return 'null';
      }
      if (typeof item === 'string' && /[,#[\]]/.test(item)) {
        // commas and comment/flow markers must survive the next parse
        return renderScalar(item, 'double');
      }
      return renderScalar(item, 'auto');
    });
    if (value.style === 'flow' || items.length === 0) {
      return [`${key}: [${items.join(', ')}]${suffix}${eol}`];
    }
    const marker = ' '.repeat(Math.max(style.indent, 1)) + `${style.bullet} `;
    return [`${key}:${suffix}${eol}`, ...items.map((item) => `${marker}${item}${eol}`)];
  }
  const scalar = renderScalar(value, quote === 'none' ? 'auto' : quote);
  return [`${key}: ${scalar}${suffix}${eol}`];
}

export function renderScalar(
  value: string | number | boolean,
  quote: 'single' | 'double' | 'none' | 'auto',
): string {
  if (typeof value !== 'string') {
    return String(value);
  }
  const effective =
    quote === 'auto'
      ? value === '' || /^[\s>|&*#@%`'"[\]{},-]|[: #]\s|\s$|^:$/.test(value)
        ? 'double'
        : 'none'
      : quote;
  if (effective === 'double') {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  if (effective === 'single') {
    return `'${value.replace(/'/g, "''")}'`;
  }
  return value;
}
