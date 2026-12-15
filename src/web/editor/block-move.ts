import type { Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state';

/**
 * Moving top-level blocks (docs/spec/04 "Drag & drop": block handle moves a
 * block within the page, card 26). One document-level primitive backs both
 * entrances: the drag handle resolves indices from drop coordinates, the
 * keyboard alternative (`Alt+Shift+Up/Down`) resolves them from the current
 * selection.
 */

/** Sum of the sizes of the first `index` top-level children. */
function childPos(doc: Node, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) {
    pos += doc.child(i).nodeSize;
  }
  return pos;
}

/** Index of the top-level child that starts exactly at `pos`. */
export function indexOfTopLevelChild(doc: Node, pos: number): number | null {
  let current = 0;
  for (let i = 0; i < doc.childCount; i++) {
    if (current === pos) {
      return i;
    }
    current += doc.child(i).nodeSize;
  }
  return null;
}

/**
 * Transaction moving the top-level block at `fromIndex` so it ends up at
 * `targetIndex` — the block's FINAL index in the resulting document, valid
 * `0..childCount-1`; `childCount-1` appends it at the very end. `null` for a
 * no-op or out of range — callers surface that as an unhandled key/drop.
 */
export function moveBlockTransaction(
  editor: Editor,
  fromIndex: number,
  targetIndex: number,
): Transaction | null {
  const doc = editor.state.doc;
  if (
    fromIndex === targetIndex ||
    fromIndex < 0 ||
    fromIndex >= doc.childCount ||
    targetIndex < 0 ||
    targetIndex >= doc.childCount
  ) {
    return null;
  }
  const from = childPos(doc, fromIndex);
  const node = doc.child(fromIndex);
  const tr = editor.state.tr.delete(from, from + node.nodeSize);
  // The guard bounds `targetIndex` by the ORIGINAL childCount, whose maximum
  // equals the post-delete childCount — the legal "append at the end"
  // insertion index. Clamping to `childCount - 1` here made the final slot
  // unreachable (card 26 review round 1: [A,B] -> Alt+Shift+Down was a
  // no-op); this min is purely defensive.
  const insert = childPos(tr.doc, Math.min(targetIndex, tr.doc.childCount));
  tr.insert(insert, node);
  return tr;
}

/**
 * Translate a drop gap of the ORIGINAL document (gap g = "insert after the
 * first g current blocks"; dropBlock derives it from the hovered block's
 * half or the between-blocks position) into the FINAL index that
 * `moveBlockTransaction` expects. When the dragged block itself sat before
 * the gap (fromIndex < g) its removal shifts every later gap one left;
 * without this adjustment downward drags overshot by one block and, together
 * with the cap, never appended at the very end. The cap at `childCount - 1`
 * is the confirmed "append at the end" limit from review round 1.
 */
export function finalIndexForDropGap(
  fromIndex: number,
  gapIndex: number,
  childCount: number,
): number {
  const finalIndex = gapIndex > fromIndex ? gapIndex - 1 : gapIndex;
  return Math.min(finalIndex, childCount - 1);
}

/**
 * Keyboard alternative to the drag handle: move the top-level block holding
 * the selection one step up (-1) or down (+1); the selection travels with
 * the block. Inside a list or panel this moves the whole top-level block —
 * inner structures keep their own keyboard reordering (Enter/Tab).
 */
export function moveCurrentTopLevelBlock(editor: Editor, delta: -1 | 1): boolean {
  const state = editor.state;
  const doc = state.doc;
  if (doc.childCount === 0) {
    return false;
  }
  const { $from } = state.selection;
  // A selection sitting between blocks (depth 0) refers to the block that
  // follows it; clamp so the last such position still addresses the last
  // block.
  const rawIndex = $from.index(0);
  const fromIndex = $from.depth === 0 ? Math.min(rawIndex, doc.childCount - 1) : rawIndex;
  const tr = moveBlockTransaction(editor, fromIndex, fromIndex + delta);
  if (tr === null) {
    return false;
  }
  // Put the selection back onto the moved block at the same inner offset.
  const oldStart = childPos(doc, fromIndex);
  const newStart = childPos(tr.doc, fromIndex + delta);
  const node = tr.doc.child(fromIndex + delta);
  if (state.selection instanceof NodeSelection) {
    tr.setSelection(NodeSelection.create(tr.doc, newStart));
  } else {
    const max = newStart + node.nodeSize - 1;
    const anchor = Math.min(
      Math.max(newStart + 1, state.selection.from - oldStart + newStart),
      max,
    );
    tr.setSelection(TextSelection.create(tr.doc, anchor));
  }
  editor.view.dispatch(tr);
  return true;
}
