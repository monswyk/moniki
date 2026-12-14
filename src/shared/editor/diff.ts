import type { JSONContent } from '@tiptap/core';
import { diffWords } from 'diff';

/**
 * Block-level document diff (docs/spec/04 "Publish and versions": the history
 * diff is "block level with inline text changes"; card 28). Pure JSON
 * in/out — the same function serves the server's `versions.diff` service and
 * the web history view (card 29) without a DOM or schema instance.
 *
 * Blocks are matched by their stable `blockId` first; blocks that never
 * carry the attribute (tables, lists, panels) fall back to a position+type
 * alignment (an LCS over the node types of the unmatched id-less blocks, so
 * a match survives blocks inserted earlier in the doc). Blocks that do carry
 * an id are only ever matched by that id.
 * Matched pairs are classified `unchanged` (identical JSON) or `changed`;
 * unchanged runs are collapsed to a single count. Matched pairs whose
 * relative order broke are `moved`. Unmatched blocks are `added`/`removed`.
 *
 * Attribute changes (heading level, panel kind, …) are reported as `changed`
 * entries carrying short description keys (`heading.level`, `panel.kind`,
 * `table.cells`, …); text blocks additionally carry a word-level inline diff
 * computed with the BSD-3-Clause `diff` package.
 */

/** One word-level segment of an inline text diff. */
export interface InlineTextOp {
  type: 'equal' | 'insert' | 'delete';
  text: string;
}

/** Compact block rendering data — enough for a history list; the full JSON
 * of any version is reachable through `versions.get`. */
export interface BlockSummary {
  blockId: string | null;
  type: string;
  /** Plain text of the block (inline text nodes concatenated, child blocks
   * separated by newlines) — a display summary, not a schema round-trip. */
  text: string;
}

export type BlockChange =
  /** Present in `to`, absent in `from`; `index` is the position in `to`. */
  | { kind: 'added'; index: number; block: BlockSummary }
  /** Present in `from`, absent in `to`; `index` is the position in `from`. */
  | { kind: 'removed'; index: number; block: BlockSummary }
  /** One changed block; `from`/`to` are the positions in each document and
   * differ exactly when the block also moved. `keys` are short description
   * keys for attribute/content changes (`heading.level`, `table.cells`,
   * `text`, …); `textDiff` is present for text blocks. */
  | {
      kind: 'changed';
      blockId: string | null;
      type: string;
      from: number;
      to: number;
      keys: string[];
      textDiff?: InlineTextOp[];
    }
  /** An unchanged block whose relative order changed. */
  | { kind: 'moved'; blockId: string | null; type: string; from: number; to: number };

export interface DocsDiff {
  /** Grouped by kind (added, removed, changed, moved), position-ordered
   * within each group. Unchanged blocks never appear individually. */
  changes: BlockChange[];
  /** Collapsed count of the matched pairs whose JSON is identical. */
  unchanged: number;
}

/** Block types whose content is plain enough for a word-level inline diff. */
const TEXT_DIFF_TYPES = new Set(['paragraph', 'heading', 'blockquote', 'codeBlock']);

/** Nodes that render inline inside a block; their text is concatenated
 * without a separator, everything else starts a new text line. */
const INLINE_NODE_TYPES = new Set(['text', 'hardBreak']);

/** Above this many comparison cells the position+type fallback is skipped
 * (the documents are pathological; everything becomes added/removed). */
const MAX_LCS_CELLS = 4_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function childNodes(node: JSONContent): JSONContent[] {
  return Array.isArray(node.content) ? node.content.filter(isRecord) : [];
}

/** A block's `blockId` attribute, or null when it has none (containers and
 * blocks that predate the attribute never carry one). */
function blockIdOf(node: JSONContent): string | null {
  const value = isRecord(node.attrs) ? node.attrs['blockId'] : undefined;
  return typeof value === 'string' ? value : null;
}

/** All attributes that carry content identity: `attrs` without `blockId`
 * (which is identity for matching, not content). */
function contentAttrs(node: JSONContent): Record<string, unknown> {
  const source = isRecord(node.attrs) ? node.attrs : {};
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key !== 'blockId') copy[key] = value;
  }
  return copy;
}

/** Plain text of a node subtree: inline text nodes concatenated, child
 * blocks separated by newlines (so a list diff reads per item). */
export function blockText(node: JSONContent): string {
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : '';
  if (node.type === 'hardBreak') return '\n';
  let out = '';
  let previousInline = true;
  for (const child of childNodes(node)) {
    const part = blockText(child);
    if (part === '') continue;
    const inline = INLINE_NODE_TYPES.has(child.type ?? '');
    if (out !== '' && (!inline || !previousInline)) out += '\n';
    out += part;
    previousInline = inline;
  }
  return out;
}

/** Structural equality of two JSON subtrees (stored documents are plain
 * JSON, so a recursive walk is exact and cycle-free). */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    return (
      aKeys.length === Object.keys(b).length &&
      aKeys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]))
    );
  }
  return false;
}

interface BlockSnap {
  index: number;
  type: string;
  blockId: string | null;
  text: string;
  node: JSONContent;
}

function snapshot(node: JSONContent, index: number): BlockSnap {
  return {
    index,
    type: node.type ?? 'unknown',
    blockId: blockIdOf(node),
    text: blockText(node),
    node,
  };
}

function summary(snap: BlockSnap): BlockSummary {
  return { blockId: snap.blockId, type: snap.type, text: snap.text };
}

function topBlocks(doc: JSONContent): BlockSnap[] {
  return childNodes(doc).map(snapshot);
}

/** Word-level diff via the `diff` package (BSD-3-Clause). */
function wordDiff(from: string, to: string): InlineTextOp[] {
  const ops: InlineTextOp[] = [];
  for (const part of diffWords(from, to)) {
    if (part.value === '') continue;
    ops.push({
      type: part.added === true ? 'insert' : part.removed === true ? 'delete' : 'equal',
      text: part.value,
    });
  }
  return ops;
}

/**
 * Compare one matched pair. Returns null when the blocks are identical,
 * otherwise the short description keys and, for text blocks, the inline
 * word diff.
 */
function classify(from: BlockSnap, to: BlockSnap): { keys: string[]; textDiff?: InlineTextOp[] } {
  const keys: string[] = [];
  if (from.type !== to.type) keys.push('type');
  const fromAttrs = contentAttrs(from.node);
  const toAttrs = contentAttrs(to.node);
  for (const key of [...new Set([...Object.keys(fromAttrs), ...Object.keys(toAttrs)])].sort()) {
    if (!jsonEqual(fromAttrs[key], toAttrs[key])) keys.push(`${to.type}.${key}`);
  }
  if (!jsonEqual(from.node.content ?? null, to.node.content ?? null)) {
    if (from.type === 'table' || to.type === 'table') {
      // Cell content is structural (rows/cols/merges), not a flat text run.
      keys.push('table.cells');
    } else if (
      TEXT_DIFF_TYPES.has(from.type) &&
      TEXT_DIFF_TYPES.has(to.type) &&
      from.text !== to.text
    ) {
      keys.push('text');
      return { keys, textDiff: wordDiff(from.text, to.text) };
    } else if (TEXT_DIFF_TYPES.has(from.type) && TEXT_DIFF_TYPES.has(to.type)) {
      // Same text, different JSON: only marks changed inside the block.
      keys.push('marks');
    } else {
      keys.push('content');
    }
  }
  return { keys };
}

/** Longest strictly-increasing subsequence; returns the CHOSEN positions in
 * `values` (lowest indices on ties, so the earliest blocks stay put). */
function increasingSubsequence(values: number[]): Set<number> {
  const tails: number[] = []; // tails[k] = index in values of the smallest tail of length k+1
  const previous = new Map<number, number>(); // position -> previous position on its chain
  values.forEach((value, i) => {
    // Binary search: first tail whose value >= current value.
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const tailValue = values[tails[mid]!];
      if (tailValue !== undefined && tailValue < value) low = mid + 1;
      else high = mid;
    }
    if (low > 0) previous.set(i, tails[low - 1]!);
    tails[low] = i;
  });
  const chosen = new Set<number>();
  let cursor = tails.length === 0 ? -1 : tails[tails.length - 1]!;
  while (cursor !== -1) {
    chosen.add(cursor);
    cursor = previous.get(cursor) ?? -1;
  }
  return chosen;
}

/**
 * Pair the unmatched blocks by position+type: an LCS over the node type
 * sequences, so blocks keep their match across insertions/removals earlier
 * in the document. Skipped entirely for pathologically large inputs.
 */
function fallbackMatch(
  fromLeft: BlockSnap[],
  toLeft: BlockSnap[],
  pairs: Map<number, number>,
): void {
  const n = fromLeft.length;
  const m = toLeft.length;
  if (n === 0 || m === 0 || n * m > MAX_LCS_CELLS) return;
  // Classic LCS DP over the type sequences, then backtrack.
  const width = m + 1;
  const table = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        fromLeft[i]!.type === toLeft[j]!.type
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (fromLeft[i]!.type === toLeft[j]!.type) {
      pairs.set(fromLeft[i]!.index, toLeft[j]!.index);
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
}

const KIND_ORDER: Record<BlockChange['kind'], number> = {
  added: 0,
  removed: 1,
  changed: 2,
  moved: 3,
};

function positionOf(change: BlockChange): number {
  switch (change.kind) {
    case 'added':
      return change.index;
    case 'removed':
      return change.index;
    default:
      return change.to;
  }
}

/**
 * Diff two ProseMirror documents at block level. `from` is the older side,
 * `to` the newer one (the direction the history UI reads).
 */
export function diffDocs(from: JSONContent, to: JSONContent): DocsDiff {
  const fromBlocks = topBlocks(from);
  const toBlocks = topBlocks(to);

  // 1) Stable identity: match by blockId (first occurrence wins; a repeated
  // id in malformed data can never claim two blocks).
  const pairs = new Map<number, number>(); // fromBlock index -> toBlock index
  const usedFrom = new Set<number>();
  const usedTo = new Set<number>();
  const byBlockId = new Map<string, number>();
  fromBlocks.forEach((block, i) => {
    if (block.blockId !== null && !byBlockId.has(block.blockId)) byBlockId.set(block.blockId, i);
  });
  toBlocks.forEach((block, j) => {
    if (block.blockId === null) return;
    const i = byBlockId.get(block.blockId);
    if (i === undefined || usedFrom.has(i)) return;
    pairs.set(i, j);
    usedFrom.add(i);
    usedTo.add(j);
  });

  // 2) Fallback: position+type alignment for the unmatched remainder — only
  // blocks without a blockId participate. A block that HAS an id keeps its
  // own identity: pairing two different ids by type alone would invent a
  // "change" where a block was really deleted and another one inserted.
  const fromLeft = fromBlocks.filter(
    (block) => block.blockId === null && !usedFrom.has(block.index),
  );
  const toLeft = toBlocks.filter((block) => block.blockId === null && !usedTo.has(block.index));
  fallbackMatch(fromLeft, toLeft, pairs);
  const matchedTo = new Set<number>(pairs.values());

  // 3) Stable anchors: pairs in a longest increasing subsequence keep their
  // relative order; every other matched pair moved.
  const pairList = [...pairs.entries()].sort((a, b) => a[0] - b[0]);
  const stable = increasingSubsequence(pairList.map(([, j]) => j));

  const changes: BlockChange[] = [];
  let unchanged = 0;
  pairList.forEach(([i, j], position) => {
    const fromBlock = fromBlocks[i]!;
    const toBlock = toBlocks[j]!;
    const isAnchor = stable.has(position);
    if (jsonEqual(fromBlock.node, toBlock.node)) {
      unchanged += 1;
      if (!isAnchor) {
        changes.push({
          kind: 'moved',
          blockId: toBlock.blockId,
          type: toBlock.type,
          from: i,
          to: j,
        });
      }
      return;
    }
    const classified = classify(fromBlock, toBlock);
    changes.push({
      kind: 'changed',
      blockId: toBlock.blockId,
      type: toBlock.type,
      from: i,
      to: j,
      keys: classified.keys,
      ...(classified.textDiff !== undefined ? { textDiff: classified.textDiff } : {}),
    });
  });
  fromBlocks.forEach((block, i) => {
    if (!pairs.has(i)) changes.push({ kind: 'removed', index: i, block: summary(block) });
  });
  toBlocks.forEach((block, j) => {
    if (!matchedTo.has(j)) {
      changes.push({ kind: 'added', index: j, block: summary(block) });
    }
  });

  changes.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || positionOf(a) - positionOf(b));
  return { changes, unchanged };
}
