/**
 * Block-wise three-way merge for vault files (card V9, docs/spec/13 §5).
 *
 * Base, own and foreign texts are parsed with the V2 source model, so the
 * merge unit is exactly one top-level Markdown block (plus the frontmatter
 * region as its own unit). The algorithm is diff3 over block raws:
 *
 * - a region only one side changed → that side's version wins,
 * - a region both sides changed identically → stored once,
 * - two different insertions at the same anchor → both are kept, own first
 *   (they are different blocks, so they merge),
 * - the same blocks changed differently (including deletion against a
 *   change) → conflict: the foreign blocks stay in the file unchanged and
 *   the own blocks are inserted above them between the two marker lines
 *   below; resolving is a separate text operation (`resolveVaultConflict`).
 *
 * Byte discipline: every kept unit is emitted with the gap and raw it had in
 * the side it came from, so all bytes outside the touched regions stay
 * identical. The function is a pure library: the web UI calls it for the
 * merge-on-event flow, the server may call it for import tooling, and MCP
 * keeps the strict rule (a conflict answers 409, nothing is written).
 */

import { parseVaultMarkdown } from './parse.js';
import type { VaultSourceDoc, VaultStyle } from './types.js';

/** Marker line that opens the "own version" block of a conflict. */
export const VAULT_CONFLICT_BEGIN = '<!-- moniki:conflict-begin -->';
/** Marker line that closes the "own version" block of a conflict. */
export const VAULT_CONFLICT_END = '<!-- moniki:conflict-end -->';

/**
 * END marker for a conflict whose foreign region holds `foreignBlockCount`
 * top-level blocks: `<!-- moniki:conflict-end blocks=2 -->`. The count makes
 * the region self-describing — an agent that replaced one block by several
 * must not leave orphans behind when a decision is applied. `0` is written
 * for the frontmatter conflict (its foreign side sits *above* the begin
 * marker, so nothing follows the END marker). A single foreign block keeps
 * the plain marker, which is also the legacy reading of the parser.
 */
export function vaultConflictEndMarker(foreignBlockCount: number): string {
  return foreignBlockCount === 1
    ? VAULT_CONFLICT_END
    : `<!-- moniki:conflict-end blocks=${foreignBlockCount} -->`;
}

const CONFLICT_END_RE = /^<!-- moniki:conflict-end(?: blocks=(\d+))? -->$/;

/**
 * Is this block line an END marker? Returns the declared number of foreign
 * blocks that follow it — `1` for a marker without the attribute (the only
 * form V9 round 1 ever wrote) — and `null` for anything else.
 */
export function parseVaultConflictEndMarker(raw: string): number | null {
  const match = CONFLICT_END_RE.exec(raw.trim());
  if (match === null) {
    return null;
  }
  return match[1] === undefined ? 1 : Number.parseInt(match[1]!, 10);
}

/** One merge unit: a block raw plus the separator that preceded it. */
interface Unit {
  raw: string;
  gap: string;
}

/** One segment of the diff between base and one side. */
type DiffSegment =
  | { kind: 'same'; baseIndex: number; sideIndex: number }
  | { kind: 'region'; baseFrom: number; baseTo: number; sideFrom: number; sideTo: number };

/** What the merge produced for the caller. */
export interface VaultMergeResult {
  /** The merged file text; conflicts are marked with the marker lines. */
  text: string;
  /** Number of conflict regions inside `text` (0 → safe to store). */
  conflicts: number;
  /** True when the base had no frontmatter and both sides added one that
   * differs — the only case where the frontmatter itself becomes a marked
   * block. Reported so the UI can mention it in the merge toast. */
  frontmatterConflict: boolean;
}

/** Separator written between conflict pieces and inserted neighbours. */
function defaultGap(style: VaultStyle): string {
  return `${style.eol}${style.eol}`;
}

/** The unit sequence of one text: blocks with their preceding gaps. */
function blockUnits(doc: VaultSourceDoc): Unit[] {
  return doc.blocks.map((block, index) => ({
    raw: block.raw,
    gap: index === 0 ? doc.leading : (doc.gaps[index - 1] ?? defaultGap(doc.style)),
  }));
}

/**
 * LCS tokens: the exact source bytes of a block *with* the separator before
 * it — a changed gap is a real change of those bytes, so the diff must see
 * it. The separator never contains a NUL, so the join cannot collide.
 */
function tokensOf(units: Unit[]): string[] {
  return units.map((unit) => `${unit.gap}\u0000${unit.raw}`);
}

/**
 * LCS diff of two raw sequences. Quadratic memory; callers cap the block
 * count and fall back to a coarse single region beyond the cap.
 */
function diffSegments(base: string[], side: string[]): DiffSegment[] {
  const n = base.length;
  const m = side.length;
  if (n * m > 4_000_000) {
    // safety valve: huge, very different documents merge as one big region
    return [{ kind: 'region', baseFrom: 0, baseTo: n, sideFrom: 0, sideTo: m }];
  }
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] =
        base[i] === side[j]
          ? table[i + 1]![j + 1]! + 1
          : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const segments: DiffSegment[] = [];
  let i = 0;
  let j = 0;
  let regionBase = -1;
  let regionSide = -1;
  const closeRegion = (baseTo: number, sideTo: number): void => {
    if (regionBase !== -1 && (baseTo > regionBase || sideTo > regionSide)) {
      segments.push({
        kind: 'region',
        baseFrom: regionBase,
        baseTo,
        sideFrom: regionSide,
        sideTo,
      });
      regionBase = -1;
    }
  };
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === side[j]) {
      closeRegion(i, j);
      segments.push({ kind: 'same', baseIndex: i, sideIndex: j });
      i += 1;
      j += 1;
    } else if (j < m && (i >= n || table[i]![j + 1]! >= table[i + 1]![j]!)) {
      if (regionBase === -1) {
        regionBase = i;
        regionSide = j;
      }
      j += 1;
    } else {
      if (regionBase === -1) {
        regionBase = i;
        regionSide = j;
      }
      i += 1;
    }
  }
  closeRegion(n, m);
  return segments;
}

/** Per-side view of the base axis: same blocks, changed regions, inserts. */
interface SideView {
  units: Unit[];
  /** For every base index: the side unit replacing it when touched. */
  sameAtBase: (Unit | undefined)[];
  /** Regions as [baseFrom, baseTo) with their side units. */
  regions: { baseFrom: number; baseTo: number; units: Unit[] }[];
  /** Units inserted directly before a base index (and at the very end). */
  inserts: Map<number, Unit[]>;
}

function buildSideView(baseUnits: Unit[], segments: DiffSegment[], units: Unit[]): SideView {
  const view: SideView = {
    units,
    sameAtBase: new Array<Unit | undefined>(baseUnits.length),
    regions: [],
    inserts: new Map(),
  };
  for (const segment of segments) {
    if (segment.kind === 'same') {
      view.sameAtBase[segment.baseIndex] = units[segment.sideIndex];
    } else {
      const regionUnits = units.slice(segment.sideFrom, segment.sideTo);
      if (segment.baseFrom === segment.baseTo) {
        view.inserts.set(segment.baseFrom, [
          ...(view.inserts.get(segment.baseFrom) ?? []),
          ...regionUnits,
        ]);
      } else {
        view.regions.push({
          baseFrom: segment.baseFrom,
          baseTo: segment.baseTo,
          units: regionUnits,
        });
      }
    }
  }
  return view;
}

/** Units this side holds for base range [from, to) (same + region mixed). */
function sideRange(view: SideView, from: number, to: number): Unit[] {
  const found: Unit[] = [];
  let cursor = from;
  for (const region of view.regions) {
    if (region.baseTo <= from || region.baseFrom >= to) {
      continue;
    }
    if (region.baseFrom > cursor) {
      for (let i = cursor; i < region.baseFrom; i += 1) {
        const unit = view.sameAtBase[i];
        if (unit !== undefined) {
          found.push(unit);
        }
      }
    }
    found.push(...region.units);
    cursor = Math.max(cursor, region.baseTo);
    if (cursor >= to) {
      return found;
    }
  }
  for (let i = cursor; i < to; i += 1) {
    const unit = view.sameAtBase[i];
    if (unit !== undefined) {
      found.push(unit);
    }
  }
  return found;
}

/** True when a region of this side overlaps [from, to) on the base axis. */
function touches(view: SideView, from: number, to: number): boolean {
  return view.regions.some((region) => region.baseFrom < to && region.baseTo > from);
}

/** Side equality over the full bytes of the units (gap and raw). */
function sameUnits(left: Unit[], right: Unit[]): boolean {
  return (
    left.length === right.length &&
    left.every((unit, index) => unit.gap === right[index]!.gap && unit.raw === right[index]!.raw)
  );
}
/** Content equality ignoring the separator (used for insert dedup). */
function sameContents(left: Unit[], right: Unit[]): boolean {
  return (
    left.length === right.length && left.every((unit, index) => unit.raw === right[index]!.raw)
  );
}

/** The frontmatter region of a parse, or undefined when the text has none. */
function frontmatterRaw(doc: VaultSourceDoc): string | undefined {
  return doc.frontmatter?.raw;
}

/**
 * Merge three versions of one vault file block by block. `base` is the text
 * both writers loaded, `own` the local draft, `foreign` the stored text.
 */
export function mergeVaultText(base: string, own: string, foreign: string): VaultMergeResult {
  if (own === foreign) {
    return { text: foreign, conflicts: 0, frontmatterConflict: false };
  }
  const baseDoc = parseVaultMarkdown(base);
  const ownDoc = parseVaultMarkdown(own);
  const foreignDoc = parseVaultMarkdown(foreign);
  const style = foreignDoc.style;
  const gap = defaultGap(style);
  const baseUnits = blockUnits(baseDoc);
  const ownUnits = blockUnits(ownDoc);
  const foreignUnits = blockUnits(foreignDoc);

  const ownView = buildSideView(
    baseUnits,
    diffSegments(tokensOf(baseUnits), tokensOf(ownUnits)),
    ownUnits,
  );
  const foreignView = buildSideView(
    baseUnits,
    diffSegments(tokensOf(baseUnits), tokensOf(foreignUnits)),
    foreignUnits,
  );

  // boundaries: base index 0..n plus every region end and insert point
  const boundaries = new Set<number>([0, baseUnits.length]);
  for (const view of [ownView, foreignView]) {
    for (const region of view.regions) {
      boundaries.add(region.baseFrom);
      boundaries.add(region.baseTo);
    }
    for (const point of view.inserts.keys()) {
      boundaries.add(point);
    }
  }
  const points = [...boundaries].sort((left, right) => left - right);

  const out: string[] = [];
  let conflicts = 0;
  let frontmatterConflict = false;

  // --- frontmatter unit ----------------------------------------------------
  const baseFm = frontmatterRaw(baseDoc);
  const ownFm = frontmatterRaw(ownDoc);
  const foreignFm = frontmatterRaw(foreignDoc);
  let pendingGap = foreignDoc.leading;
  if (ownFm === foreignFm || ownFm === baseFm) {
    if (foreignFm !== undefined) {
      out.push(foreignFm);
    }
  } else if (foreignFm === baseFm) {
    if (ownFm !== undefined) {
      out.push(ownFm);
      pendingGap = ownDoc.leading; // the frontmatter side change carries its gap
    }
  } else {
    // both changed the frontmatter differently: foreign stays, own becomes
    // a marked block right after it
    conflicts += 1;
    frontmatterConflict = true;
    if (foreignFm !== undefined) {
      out.push(foreignFm, pendingGap);
    }
    out.push(VAULT_CONFLICT_BEGIN, gap);
    if (ownFm !== undefined) {
      out.push(ownFm, gap);
    }
    // blocks=0: the foreign frontmatter is already above the begin marker,
    // so no foreign block follows the END marker
    out.push(vaultConflictEndMarker(0), gap);
    pendingGap = ''; // the marker region already carries the block gap
  }
  // a changed head block (or an insertion at the very front) keeps the gap
  // shape the changing side wrote
  const ownTouchedHead =
    touches(ownView, 0, Math.min(1, baseUnits.length)) || ownView.inserts.has(0);
  if (!frontmatterConflict && ownTouchedHead) {
    pendingGap = ownDoc.leading;
  }

  // --- blocks ---------------------------------------------------------------
  // The first emitted piece of the block section takes `pendingGap`; every
  // later seam uses the incoming unit's own gap, so untouched bytes (which
  // live in raws and gaps together) stay identical.
  let open = true;
  const pushUnit = (unit: Unit): void => {
    out.push(open ? pendingGap : unit.gap, unit.raw);
    open = false;
  };
  const pushUnits = (units: Unit[]): void => {
    for (const unit of units) {
      pushUnit(unit);
    }
  };
  for (let p = 0; p < points.length; p += 1) {
    const from = points[p]!;
    const to = points[p + 1] ?? baseUnits.length;
    // inserts live exactly at the boundary `from`
    const ownInsert = ownView.inserts.get(from) ?? [];
    const foreignInsert = foreignView.inserts.get(from) ?? [];
    if (ownInsert.length > 0 && foreignInsert.length > 0) {
      if (sameContents(ownInsert, foreignInsert)) {
        pushUnits(ownInsert);
      } else {
        // different blocks landing at the same place merge: own first
        pushUnits(ownInsert);
        pushUnits(foreignInsert);
      }
    } else {
      pushUnits(ownInsert.length > 0 ? ownInsert : foreignInsert);
    }
    if (from === to) {
      continue; // pure insert boundary
    }
    const ownTouched = touches(ownView, from, to);
    const foreignTouched = touches(foreignView, from, to);
    if (!ownTouched && !foreignTouched) {
      // an interval between two boundaries can hold several same blocks
      pushUnits(sideRange(foreignView, from, to));
      continue;
    }
    if (ownTouched && !foreignTouched) {
      pushUnits(sideRange(ownView, from, to));
      continue;
    }
    if (!ownTouched && foreignTouched) {
      pushUnits(sideRange(foreignView, from, to));
      continue;
    }
    const ownVersion = sideRange(ownView, from, to);
    const foreignVersion = sideRange(foreignView, from, to);
    if (sameUnits(ownVersion, foreignVersion)) {
      pushUnits(foreignVersion);
      continue;
    }
    // same blocks changed by both (or deletion against change): conflict —
    // the foreign version stays in the file, the own version is marked above
    conflicts += 1;
    const lead = open ? pendingGap : (foreignVersion[0]?.gap ?? gap);
    open = false;
    out.push(lead, VAULT_CONFLICT_BEGIN);
    ownVersion.forEach((unit, index) => {
      out.push(index === 0 ? gap : unit.gap, unit.raw);
    });
    out.push(gap, vaultConflictEndMarker(foreignVersion.length));
    foreignVersion.forEach((unit, index) => {
      out.push(index === 0 ? gap : unit.gap, unit.raw);
    });
  }

  // foreign never changed the tail → keep own's file end byte for byte
  out.push(foreign === base ? ownDoc.trailing : foreignDoc.trailing);
  return { text: out.join(''), conflicts, frontmatterConflict };
}

/** One conflict found in a marked text: span offsets for the UI. */
export interface VaultConflictSpan {
  /** Index of the conflict in document order (0-based). */
  index: number;
  /**
   * Character offset of the first byte of the own region. The invariant
   * `text.slice(ownStart, ownStart + ownText.length) === ownText` holds
   * exactly (an empty own region points just past the gap at the END marker).
   */
  ownStart: number;
  /**
   * Character offset at the end of the last foreign block. The invariant
   * `text.slice(foreignEnd - foreignText.length, foreignEnd) === foreignText`
   * holds exactly.
   */
  foreignEnd: number;
  /** The own version of the region. */
  ownText: string;
  /** The foreign version of the region that is currently stored. */
  foreignText: string;
}

/** Locate every conflict region in a marked file text, in document order. */
export function findVaultConflicts(text: string): VaultConflictSpan[] {
  const doc = parseVaultMarkdown(text);
  const spans: VaultConflictSpan[] = [];
  const blocks = doc.blocks;
  const joinRegion = (from: number, to: number): string => {
    // `to` exclusive; the region is rebuilt with its real separators, so a
    // multi-block text round-trips instead of running its blocks together
    let region = '';
    for (let m = from; m < to; m += 1) {
      if (m > from) {
        region += doc.gaps[m - 1] ?? defaultGap(doc.style);
      }
      region += blocks[m]!.raw;
    }
    return region;
  };
  for (let i = 0; i < blocks.length; i += 1) {
    const begin = blocks[i]!;
    if (begin.raw.trim() !== VAULT_CONFLICT_BEGIN) {
      continue;
    }
    let end = -1;
    let foreignCount = 1;
    for (let j = i + 1; j < blocks.length; j += 1) {
      const declared = parseVaultConflictEndMarker(blocks[j]!.raw);
      if (declared !== null) {
        end = j;
        foreignCount = declared;
        break;
      }
    }
    if (end === -1) {
      continue; // malformed (hand-edited): not presented as a conflict
    }
    // a hand-edited file must not push the region past the document end
    foreignCount = Math.max(0, Math.min(foreignCount, blocks.length - 1 - end));
    const foreignLast = end + foreignCount;
    spans.push({
      index: spans.length,
      ownStart: blocks[i + 1]?.start ?? begin.end,
      foreignEnd: blocks[foreignCount > 0 ? foreignLast : end]!.end,
      ownText: joinRegion(i + 1, end),
      foreignText: joinRegion(end + 1, foreignLast + 1),
    });
    i = foreignLast;
  }
  return spans;
}

/** Number of conflicts in a marked text. */
export function countVaultConflicts(text: string): number {
  return findVaultConflicts(text).length;
}

/**
 * Apply one conflict decision to a marked text and return the result with
 * the markers gone: `mine` keeps the own blocks and drops the whole foreign
 * region, `discard` keeps the foreign region (all blocks the END marker
 * declares) and drops the own markers and blocks. For the frontmatter
 * conflict (END marker `blocks=0`) `mine` instead replaces the document
 * frontmatter with the own region and discards the foreign frontmatter
 * above the begin marker. Returns null when the index does not exist.
 */
export function resolveVaultConflict(
  text: string,
  index: number,
  decision: 'mine' | 'discard',
): string | null {
  const doc = parseVaultMarkdown(text);
  const blocks = [...doc.blocks];
  const gaps = doc.blocks.map((block, position) =>
    position === 0 ? doc.leading : (doc.gaps[position - 1] ?? defaultGap(doc.style)),
  );
  let seen = -1;
  let begin = -1;
  let end = -1;
  let foreignCount = 0;
  let zeroDeclared = false;
  for (let i = 0; i < blocks.length; i += 1) {
    if (blocks[i]!.raw.trim() !== VAULT_CONFLICT_BEGIN) {
      continue;
    }
    let close = -1;
    let declared = 1;
    for (let j = i + 1; j < blocks.length; j += 1) {
      const parsed = parseVaultConflictEndMarker(blocks[j]!.raw);
      if (parsed !== null) {
        close = j;
        declared = parsed;
        break;
      }
    }
    if (close === -1) {
      continue;
    }
    seen += 1;
    if (seen === index) {
      begin = i;
      end = close;
      foreignCount = declared;
      // the UNclamped marker count: only a marker that literally says
      // `blocks=0` is a frontmatter conflict, never a clamped overrun
      zeroDeclared = declared === 0;
      break;
    }
    // skip the whole region (own blocks and foreign blocks alike)
    i = close + Math.max(0, Math.min(declared, blocks.length - 1 - close));
  }
  if (begin === -1) {
    return null;
  }
  // a hand-edited file must not push the region past the document end
  foreignCount = Math.max(0, Math.min(foreignCount, blocks.length - 1 - end));
  const foreignLast = end + foreignCount;
  const own = blocks.slice(begin + 1, end);
  const ownGaps = gaps.slice(begin + 1, end);
  // A `blocks=0` END marker is the frontmatter conflict: its foreign side is
  // the document frontmatter sitting above the begin marker (or absent when
  // the foreign side deleted it). "Use mine" therefore swaps the document
  // frontmatter for the own region byte for byte; the foreign frontmatter
  // leaves the file entirely and the own region leaves the body.
  const ownLooksLikeFrontmatter = own.length > 0 && own[0]!.raw.trim() === '---';
  const frontmatterSwap =
    decision === 'mine' &&
    zeroDeclared &&
    (doc.frontmatter !== undefined || ownLooksLikeFrontmatter);
  const kept: Unit[] = [];
  if (decision === 'mine' && !frontmatterSwap) {
    own.forEach((block, position) => {
      kept.push({
        raw: block.raw,
        gap: position === 0 ? (gaps[begin] ?? '') : ownGaps[position - 1]!,
      });
    });
  } else if (decision === 'discard') {
    for (let m = end + 1; m <= foreignLast; m += 1) {
      kept.push({
        raw: blocks[m]!.raw,
        gap: m === end + 1 ? (gaps[begin] ?? '') : (gaps[m] ?? defaultGap(doc.style)),
      });
    }
  }
  const before = blocks.slice(0, begin);
  const after = blocks.slice(foreignLast + 1);
  let head = doc.frontmatter?.raw ?? '';
  if (frontmatterSwap) {
    // The region between the markers holds the own frontmatter's exact bytes;
    // parsed as body blocks it only lost the line break after the final fence
    // (an empty own region means the own side deleted the frontmatter).
    let ownFm = '';
    own.forEach((block, position) => {
      ownFm +=
        position === 0 ? block.raw : (ownGaps[position] ?? defaultGap(doc.style)) + block.raw;
    });
    head = ownFm === '' ? '' : `${ownFm}${doc.style.eol}`;
  }
  const out: string[] = [head];
  const emitUnit = (unit: Unit): void => {
    out.push(unit.gap, unit.raw);
  };
  before.forEach((block, position) => {
    emitUnit({ raw: block.raw, gap: gaps[position]! });
  });
  kept.forEach(emitUnit);
  after.forEach((block, position) => {
    const source = foreignLast + 1 + position;
    // when nothing replaces the region, the first surviving neighbour takes
    // the gap that preceded the begin marker — keeping the bytes of files
    // whose frontmatter raw already ends in a line break. On a frontmatter
    // swap that gap follows the replaced fence: an own frontmatter needs a
    // full blank line after it, a deleted own frontmatter leaves no residue.
    let gap: string;
    if (kept.length === 0 && position === 0) {
      if (frontmatterSwap) {
        gap =
          head === ''
            ? ''
            : head.endsWith(doc.style.eol) && gaps[begin] === ''
              ? doc.style.eol
              : (gaps[begin] ?? defaultGap(doc.style));
      } else {
        gap = gaps[begin] ?? defaultGap(doc.style);
      }
    } else {
      gap = gaps[source] ?? defaultGap(doc.style);
    }
    emitUnit({ raw: block.raw, gap });
  });
  out.push(doc.trailing);
  return out.join('');
}

/**
 * Block indices of `foreign` that differ from `base` — the UI highlights
 * exactly these after adopting an external change.
 */
export function changedVaultBlocks(base: string, foreign: string): number[] {
  const baseUnits = blockUnits(parseVaultMarkdown(base));
  const foreignUnits = blockUnits(parseVaultMarkdown(foreign));
  const segments = diffSegments(tokensOf(baseUnits), tokensOf(foreignUnits));
  const changed = new Set<number>();
  for (const segment of segments) {
    if (segment.kind === 'region') {
      for (let j = segment.sideFrom; j < segment.sideTo; j += 1) {
        changed.add(j);
      }
    }
  }
  return [...changed].sort((left, right) => left - right);
}
