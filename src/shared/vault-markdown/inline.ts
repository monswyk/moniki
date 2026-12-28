import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFootnoteFromMarkdown } from 'mdast-util-gfm-footnote';
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTaskListItemFromMarkdown } from 'mdast-util-gfm-task-list-item';
import { gfmFootnote } from 'micromark-extension-gfm-footnote';
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item';
import type {
  Break,
  Delete,
  Emphasis,
  Image,
  InlineCode,
  Link,
  Parent,
  PhrasingContent,
  Strong,
  Text,
} from 'mdast';
import type { VaultInlineNode, VaultMark } from './types.js';
import { canonical } from './utils.js';

/** Inline conversion shared by parse and by the renderer's verbatim-reuse
 * check, so the two views of a source span always agree. Returns null when
 * the subtree contains something the model cannot carry (html, footnote
 * references, …) — the caller then keeps the whole block raw. */

interface Slice {
  /** Source text the subtree was cut from (positions are offsets into it). */
  text: string;
}

interface Mark {
  type: VaultMark;
  href?: string;
  title?: string;
}

const WIKI = /(!?)\[\[([^\[\]]+)\]\]/g;

export function convertInline(parent: Parent, slice: Slice): VaultInlineNode[] | null {
  if (!hasPositions(parent)) {
    return null; // no source offsets: the caller keeps the block raw (V-E6)
  }
  const out: VaultInlineNode[] = [];
  const walk = (node: PhrasingContent, marks: Mark[]): boolean => {
    switch (node.type) {
      case 'text':
        return pushText(node, marks);
      case 'strong':
        return descend(node, [...marks, { type: 'bold' }]);
      case 'emphasis':
        return descend(node, [...marks, { type: 'italic' }]);
      case 'delete':
        return descend(node, [...marks, { type: 'strike' }]);
      case 'inlineCode': {
        const code = node as InlineCode;
        out.push({
          type: 'text',
          text: code.value,
          ...(marks.length > 0
            ? { marks: [...marks, { type: 'code' }] }
            : { marks: [{ type: 'code' }] }),
          raw: span(code),
        });
        return true;
      }
      case 'link':
        return descend(node, [
          ...marks,
          {
            type: 'link',
            href: (node as Link).url,
            ...(node.title ? { title: node.title } : {}),
          },
        ]);
      case 'image': {
        const image = node as Image;
        out.push({
          type: 'image',
          url: image.url,
          alt: image.alt || undefined,
          raw: span(image),
        });
        return true;
      }
      case 'break': {
        const br = node as Break;
        out.push({ type: 'hardBreak', raw: span(br) });
        return true;
      }
      default:
        // html, footnoteReference, math, … — not safely convertible.
        return false;
    }
  };
  const descend = (node: Strong | Emphasis | Delete | Link, marks: Mark[]): boolean => {
    for (const child of node.children as PhrasingContent[]) {
      if (!walk(child, marks)) {
        return false;
      }
    }
    return true;
  };
  const span = (node: { position?: Parent['position'] }): string => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) {
      throw new Error('inline node without position');
    }
    return slice.text.slice(start, end);
  };
  function pushText(node: Text, marks: Mark[]): boolean {
    const raw = span(node);
    WIKI.lastIndex = 0;
    const matches = [...node.value.matchAll(WIKI)];
    if (matches.length === 0) {
      out.push({ type: 'text', text: node.value, ...(marks.length > 0 ? { marks } : {}), raw });
      return true;
    }
    // Only split when value and source are index-aligned (no escapes inside
    // the text node), so every produced piece can keep its raw span.
    if (
      node.value !== raw.slice(0, node.value.length) ||
      matches.some((m) => m.index === undefined)
    ) {
      out.push({ type: 'text', text: node.value, ...(marks.length > 0 ? { marks } : {}) });
      return true;
    }
    let last = 0;
    for (const match of matches) {
      const start = match.index as number;
      const end = start + match[0].length;
      if (start > last) {
        out.push({ type: 'text', text: node.value.slice(last, start) });
      }
      out.push(wikiNode(match[1] === '!', match[2] ?? '', match[0]));
      last = end;
    }
    if (last < node.value.length) {
      out.push({ type: 'text', text: node.value.slice(last) });
    }
    return true;
  }
  for (const child of parent.children as PhrasingContent[]) {
    if (!walk(child, [])) {
      return null;
    }
  }
  return out;
}

function wikiNode(embed: boolean, inner: string, raw: string): VaultInlineNode {
  if (embed) {
    return { type: 'embed', target: inner, raw };
  }
  const pipe = inner.indexOf('|');
  const left = pipe === -1 ? inner : inner.slice(0, pipe);
  const alias = pipe === -1 ? undefined : inner.slice(pipe + 1);
  const hash = left.indexOf('#');
  const target = hash === -1 ? left : left.slice(0, hash);
  const heading = hash === -1 ? undefined : left.slice(hash + 1);
  return {
    type: 'wikiLink',
    target,
    ...(heading ? { heading } : {}),
    ...(alias ? { alias } : {}),
    raw,
  };
}

/** Re-parse a source span the same way parse did — the renderer only reuses
 * the span verbatim when the re-parse agrees with the run it is asked to
 * write (content equality, not identity). */
export function inlineSourceMatches(raw: string, node: VaultInlineNode): boolean {
  const expected = canonical(stripRaw(node));
  if (node.type === 'wikiLink' || node.type === 'embed') {
    const parsed = parseWikiSpan(raw);
    return parsed !== undefined && canonical(stripRaw(parsed)) === expected;
  }
  try {
    const tree = fromMarkdown(raw, {
      extensions: [gfmFootnote(), gfmStrikethrough(), gfmTable(), gfmTaskListItem()],
      mdastExtensions: [
        gfmFootnoteFromMarkdown(),
        gfmStrikethroughFromMarkdown(),
        gfmTableFromMarkdown(),
        gfmTaskListItemFromMarkdown(),
      ],
    });
    const first = tree.children[0];
    if (!first || first.type !== 'paragraph' || tree.children.length !== 1) {
      return false;
    }
    const runs = convertInline(first as Parent, { text: raw });
    if (!runs || runs.length !== 1) {
      return false;
    }
    return canonical(stripRaw(runs[0]!)) === expected;
  } catch {
    return false;
  }
}

function parseWikiSpan(raw: string): VaultInlineNode | undefined {
  WIKI.lastIndex = 0;
  const match = WIKI.exec(raw);
  if (!match || match[0] !== raw) {
    return undefined;
  }
  return wikiNode(match[1] === '!', match[2] ?? '', raw);
}

function stripRaw<T extends object>(node: T): Record<string, unknown> {
  const record = { ...node } as Record<string, unknown>;
  delete record['raw'];
  return record;
}

function hasPositions(node: Parent): boolean {
  for (const child of node.children as PhrasingContent[]) {
    if (child.position?.start.offset === undefined || child.position?.end.offset === undefined) {
      return false;
    }
    if ('children' in child && !hasPositions(child as unknown as Parent)) {
      return false;
    }
  }
  return true;
}
