import type { Node as PMNode } from '@tiptap/pm/model';
import { Fragment, Slice } from '@tiptap/pm/model';
import { ReplaceStep } from '@tiptap/pm/transform';
import { NodeSelection, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';

/**
 * Tile moves at any depth (card B3, docs/spec/10 §5): which object the
 * pointer under the tile targets, which slots the dragged tile may drop
 * into, and the single transaction that performs the move. Model-level and
 * DOM-free on purpose — the browser plugin in `src/web/editor/block-drag.ts`
 * only adds geometry; every rule below holds for the shared schema alone
 * and is unit-tested against it (tests/shared/block-slots.test.ts).
 */

/** Block types that behave as tiles (docs/spec/10 §5): every object a page
 * can show, including list items and containers themselves. Marks, table
 * internals and the structural parts of `details` are deliberately absent. */
export const MOVABLE_BLOCK_TYPES: ReadonlySet<string> = new Set([
  'heading',
  'paragraph',
  'blockquote',
  'codeBlock',
  'horizontalRule',
  'image',
  'table',
  'panel',
  'details',
  'toc',
  'mermaid',
  // Card D5: the BPMN block moves like the other atom diagram blocks.
  'bpmn',
  'bulletList',
  'orderedList',
  'taskList',
  'listItem',
  'taskItem',
  // Card U3: the whole two columns block moves as one object.
  'columns',
]);

const ITEM_TYPES: ReadonlySet<string> = new Set(['listItem', 'taskItem']);

/** Nodes a table is built from: pressing inside one targets the table —
 * cells are part of the table object, not free-standing objects (decision
 * card B3: the one-column object flow stops at the table border). */
const TABLE_INTERNALS: ReadonlySet<string> = new Set(['tableRow', 'tableCell', 'tableHeader']);

/** Container nodes whose child gaps are slot candidates (besides the
 * document itself). `details`/`table` are not listed: their direct children
 * are structural, and the content match would reject every candidate
 * anyway; `detailsContent` is where a section's body actually lives. */
const SLOT_CONTAINER_TYPES: ReadonlySet<string> = new Set([
  'panel',
  'detailsContent',
  'blockquote',
  'listItem',
  'taskItem',
  'bulletList',
  'orderedList',
  'taskList',
  // Card U3: grid slots are drawn inside each column of the two columns
  // block; COLUMN_CONTENT decides which objects may land there (a columns
  // block itself never finds a slot inside a column).
  'column',
]);

/** The movable object addressed by a document position, with its range. */
export interface ObjectRange {
  from: number;
  to: number;
  /** Depth of the object node (doc children have depth 1). */
  depth: number;
  typeName: string;
}

function rangeAtDepth(doc: PMNode, pos: number, depth: number): ObjectRange {
  const $pos = doc.resolve(pos);
  return {
    from: $pos.before(depth),
    to: $pos.after(depth),
    depth,
    typeName: $pos.node(depth).type.name,
  };
}

/**
 * The object the tile interaction grabs at `pos`: the innermost movable
 * object at ANY depth (docs/spec/10 §5, card B3). Rules:
 * - inside a table the table itself is the object (cells are not objects);
 * - the leading paragraph of a list item belongs to the item — pressing it
 *   targets the item so items reorder as units; deeper blocks keep their
 *   own identity;
 * - positions between top-level blocks address no object (`null`).
 */
export function objectRangeAtPos(doc: PMNode, pos: number): ObjectRange | null {
  const $pos = doc.resolve(pos);
  if ($pos.depth === 0) {
    // Between top-level blocks. Atom leaf blocks (image, toc, mermaid)
    // render non-editable NodeViews, so coordinates inside them resolve to
    // the junction next to the node — the junction targets that node, just
    // like a press on its pixels. Plain junctions between text blocks
    // address no object (a plain click there places the cursor).
    const atom = (node: PMNode | null): boolean =>
      node !== null && node.isAtom && MOVABLE_BLOCK_TYPES.has(node.type.name);
    if (atom($pos.nodeBefore)) {
      const before = $pos.nodeBefore as PMNode;
      return { from: pos - before.nodeSize, to: pos, depth: 1, typeName: before.type.name };
    }
    if (atom($pos.nodeAfter)) {
      const after = $pos.nodeAfter as PMNode;
      return { from: pos, to: pos + after.nodeSize, depth: 1, typeName: after.type.name };
    }
    return null;
  }
  for (let depth = $pos.depth; depth >= 1; depth -= 1) {
    if (TABLE_INTERNALS.has($pos.node(depth).type.name)) {
      for (let table = depth; table >= 1; table -= 1) {
        if ($pos.node(table).type.name === 'table') {
          return rangeAtDepth(doc, pos, table);
        }
      }
      return null;
    }
  }
  for (let depth = $pos.depth; depth >= 1; depth -= 1) {
    if (!MOVABLE_BLOCK_TYPES.has($pos.node(depth).type.name)) {
      continue;
    }
    let target = depth;
    while (
      target >= 2 &&
      $pos.node(target).type.name === 'paragraph' &&
      ITEM_TYPES.has($pos.node(target - 1).type.name) &&
      $pos.index(target - 1) === 0
    ) {
      target -= 1;
    }
    return rangeAtDepth(doc, pos, target);
  }
  return null;
}

/** One legal insertion point: the gap before child `gapIndex` (or after
 * the last child when `gapIndex === childCount`) inside the container at
 * `parentPos` (the document itself when `parentDepth === 0` — `parentPos`
 * alone cannot tell the document from a top-level container at 0). */
export interface MoveSlot {
  parentPos: number;
  parentDepth: number;
  parentType: string;
  gapIndex: number;
}

/** The content match in front of child `index`, or `null` when the stored
 * prefix itself does not parse. */
function matchBefore(parent: PMNode, index: number) {
  let match = parent.type.contentMatch;
  for (let i = 0; i < index; i += 1) {
    const next = match?.matchType(parent.child(i).type);
    if (next === null || next === undefined) {
      return null;
    }
    match = next;
  }
  return match ?? null;
}

/** Whether removing the child at `index` leaves valid content behind (a
 * panel must keep at least one block, a details body likewise). */
function parentStaysValidAfterDelete(parent: PMNode, index: number): boolean {
  let match = parent.type.contentMatch;
  for (let i = 0; i < parent.childCount; i += 1) {
    if (i === index) {
      continue;
    }
    const next = match?.matchType(parent.child(i).type);
    if (next === null || next === undefined) {
      return false;
    }
    match = next;
  }
  return match?.validEnd === true;
}

/**
 * The object's direct parent and its index there, found by descending the
 * child offsets. Deliberately no `resolve`: node start positions resolve to
 * boundary depths that make `$pos.node(depth)` unreliable for leaves and
 * junctions.
 */
function locateSource(
  doc: PMNode,
  range: ObjectRange,
): { parent: PMNode; parentPos: number; index: number } | null {
  const node = doc.nodeAt(range.from);
  if (node === null || range.from + node.nodeSize !== range.to) {
    return null;
  }
  let parent: PMNode = doc;
  let parentPos = 0;
  let contentStart = 0; // absolute position of parent's first child
  let index = -1;
  // Descend to the object's parent (depth range.depth - 1); the final
  // scan finds the object itself as that parent's child.
  for (let level = 1; level <= range.depth; level += 1) {
    index = -1;
    let chosen: PMNode | null = null;
    let chosenPos = 0;
    let pos = contentStart;
    for (let i = 0; i < parent.childCount; i += 1) {
      const child = parent.child(i);
      if (range.from >= pos && range.from < pos + child.nodeSize) {
        chosen = child;
        index = i;
        chosenPos = pos;
        break;
      }
      pos += child.nodeSize;
    }
    if (chosen === null) {
      return null;
    }
    if (level === range.depth) {
      break; // `index` is the object's slot inside `parent`
    }
    parent = chosen;
    parentPos = chosenPos;
    contentStart = chosenPos + 1;
  }
  if (index < 0) {
    return null;
  }
  return { parent, parentPos, index };
}

/** The index of the moved node inside its own parent. */
export function sourceIndexInParent(doc: PMNode, range: ObjectRange): number {
  return locateSource(doc, range)?.index ?? -1;
}

/**
 * Every slot the tile for `range` may snap into: the gaps between objects
 * at every allowed level (docs/spec/10 §5) — document level, inside every
 * container (lists, panels, sections, items, quotes), before the first and
 * after the last child. A slot is only produced when the schema accepts the
 * moved object at exactly that gap (no invalid nesting — invalid slots are
 * never drawn) AND removing the object from its current parent leaves that
 * parent valid. Slots inside the moved object's own range are skipped.
 */
export function validSlotsFor(doc: PMNode, range: ObjectRange): MoveSlot[] {
  const source = locateSource(doc, range);
  const node = doc.nodeAt(range.from);
  if (source === null || node === null) {
    return [];
  }
  if (!parentStaysValidAfterDelete(source.parent, source.index)) {
    return [];
  }
  const parents: { pos: number; depth: number; node: PMNode }[] = [];
  // Exact depths — resolve() at node start tokens resolves one level
  // shallower and would confuse the document with a top-level container.
  const collect = (node: PMNode, pos: number, depth: number): void => {
    if (depth > 0 && SLOT_CONTAINER_TYPES.has(node.type.name)) {
      parents.push({ pos, depth, node });
    }
    let childPos = depth === 0 ? 0 : pos + 1;
    node.forEach((child, offset) => {
      collect(child, childPos + offset, depth + 1);
    });
  };
  // doc itself first, then every container below it.
  parents.push({ pos: 0, depth: 0, node: doc });
  doc.forEach((child, offset) => {
    collect(child, offset, 1);
  });
  const slots: MoveSlot[] = [];
  for (const parent of parents) {
    // No slots inside the object being dragged — the parent the object
    // lives IN is of course still a candidate (shallower depth).
    if (parent.depth >= range.depth && parent.pos >= range.from && parent.pos < range.to) {
      continue;
    }
    for (let gap = 0; gap <= parent.node.childCount; gap += 1) {
      const match = matchBefore(parent.node, gap);
      if (match === null || match.matchType(node.type) === null) {
        continue;
      }
      slots.push({
        parentPos: parent.pos,
        parentDepth: parent.depth,
        parentType: parent.node.type.name,
        gapIndex: gap,
      });
    }
  }
  return slots;
}

/** Absolute document position of a slot (before the deletion happens). */
function slotInsertPos(doc: PMNode, slot: MoveSlot): number {
  const isDoc = slot.parentDepth === 0;
  let pos = isDoc ? 0 : slot.parentPos + 1;
  const parent = isDoc ? doc : doc.nodeAt(slot.parentPos);
  if (parent === null) {
    return pos;
  }
  for (let i = 0; i < slot.gapIndex; i += 1) {
    pos += parent.child(i).nodeSize;
  }
  return pos;
}

/**
 * The one-transaction move of `range` into `slot` (docs/spec/10 §5): the
 * object lands at the gap, the selection follows the moved node, and a
 * single Cmd/Ctrl+Z reverts it — Yjs tracks exactly one undoable change
 * per transaction (card B3). `null` when the slot would not change the
 * document (same gap before/after the object) or does not fit.
 */
export function moveNodeToSlotTransaction(
  state: EditorState,
  range: ObjectRange,
  slot: MoveSlot,
): Transaction | null {
  const doc = state.doc;
  const source = locateSource(doc, range);
  const node = doc.nodeAt(range.from);
  if (source === null || node === null) {
    return null;
  }
  if (
    slot.parentDepth === range.depth - 1 &&
    slot.parentPos === source.parentPos &&
    (slot.gapIndex === source.index || slot.gapIndex === source.index + 1)
  ) {
    return null;
  }
  const insertPos = slotInsertPos(doc, slot);
  if (insertPos > range.from && insertPos < range.to) {
    return null; // into the object's own content
  }
  const tr = state.tr.delete(range.from, range.to);
  const mapped = insertPos > range.to ? insertPos - (range.to - range.from) : insertPos;
  try {
    // A strict ReplaceStep — unlike the lenient replaceWith it refuses a
    // slice that does not fit instead of quietly re-fitting the context.
    tr.step(new ReplaceStep(mapped, mapped, new Slice(Fragment.from(node), 0, 0)));
    tr.doc.check();
  } catch {
    return null;
  }
  if (node.isLeaf || node.isAtom) {
    try {
      tr.setSelection(NodeSelection.create(tr.doc, mapped));
    } catch {
      tr.setSelection(TextSelection.near(tr.doc.resolve(mapped), 1));
    }
  } else {
    tr.setSelection(TextSelection.near(tr.doc.resolve(mapped + 1), 1));
  }
  return tr;
}
