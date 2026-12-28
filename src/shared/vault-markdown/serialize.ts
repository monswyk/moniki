import type { VaultEditedDoc, VaultFrontmatter, VaultSourceDoc, VaultStyle } from './types.js';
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
    const lines = edited.props.map(
      (prop) => `${prop.key}: ${renderScalar(prop.value, 'auto')}${eol}`,
    );
    return `---${eol}${lines.join('')}---${eol}`;
  }
  const props = new Map(edited.props.map((prop) => [prop.key, prop.value]));
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const line of original.lines) {
    if (line.key !== undefined && line.value !== undefined) {
      if (props.has(line.key)) {
        seen.add(line.key);
        const value = props.get(line.key)!;
        if (sameScalar(value, line.value)) {
          lines.push(line.raw); // unchanged property: byte for byte
        } else {
          lines.push(
            rewritePropertyLine(line.raw, line.quote ?? 'none', value, style, line.comment),
          );
        }
      } else {
        continue; // editable property removed
      }
      continue;
    }
    // comments, blank lines and structural lines (block scalars, nested
    // values) are never touched by the property editor
    lines.push(line.raw);
  }
  for (const prop of edited.props) {
    if (!seen.has(prop.key)) {
      lines.push(`${prop.key}: ${renderScalar(prop.value, 'auto')}${style.eol}`);
    }
  }
  return original.opening + lines.join('') + original.closing;
}

/** Unchanged means identical type and value, compared by content. */
function sameScalar(
  a: string | number | boolean,
  b: string | number | boolean | undefined,
): boolean {
  return b !== undefined && (typeof a === typeof b ? a === b : String(a) === String(b));
}

function rewritePropertyLine(
  raw: string,
  quote: 'single' | 'double' | 'none',
  value: string | number | boolean,
  style: VaultStyle,
  comment?: string,
): string {
  const eolMatch = /(\r\n|\r|\n)$/.exec(raw);
  const eol = eolMatch ? eolMatch[1]! : '';
  const body = raw.slice(0, raw.length - eol.length);
  const head = /^([A-Za-z][A-Za-z0-9_.-]*:[ \t]*)/.exec(body)?.[1] ?? '';
  void style;
  const scalar = renderScalar(value, quote === 'none' ? 'auto' : quote);
  return `${head}${scalar}${comment ? ` ${comment}` : ''}${eol}`;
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
