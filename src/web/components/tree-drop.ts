import { anchorPlan, buildUndo, containerPlan, nodeKey, type MoveVariables } from '../api/queries';
import type { TreeNode } from '../api/types';
import {
  canMove,
  type MoveNode,
  type MovePosition,
  type NodeRef,
} from '../../shared/hierarchy/moveRules';

/**
 * Drop planning for the navigation tree (card 18, docs/spec/04 Drag & drop).
 * All decisions live here as pure functions so the dnd-kit wiring in
 * `NavTree.tsx` stays thin: the pointer band inside the hovered row selects
 * the position (top 25 % before / middle inside / bottom 25 % after), the
 * shared `canMove` rules decide whether the drop is offered at all, and a
 * valid drop becomes the exact `nodes.move`/`nodes.reorder` payload plus its
 * inverse (the toast's "Undo").
 */

/** Structural context of one rendered tree row (the tree.get rows themselves
 * carry no parent, so NavTree derives it from the render position). */
export interface DropRow {
  node: TreeNode;
  /** Immediate structural parent; null at the tenant root level. */
  parent: NodeRef | null;
  /** Ids of the rendered ancestors, root-most first (cycle evidence). */
  ancestorIds: readonly string[];
  /** The child list the row was rendered in, still including the row itself
   * (Undo re-anchors between these neighbours). */
  siblings: readonly TreeNode[];
}

/** Top 25 % / bottom 25 % / middle of a row (card 18, point 2). */
export function dropZoneAt(ratio: number, band = 0.25): MovePosition {
  if (ratio < band) {
    return 'before';
  }
  if (ratio > 1 - band) {
    return 'after';
  }
  return 'inside';
}

/** Pointer ratio inside a row: y relative to the row rect (0..1, may
 * exceed the band for points on the border of neighbouring rows). */
export function rowRatio(clientY: number, rectTop: number, height: number): number {
  return height <= 0 ? 0.5 : (clientY - rectTop) / height;
}

/**
 * Spec 10 §3 drag-start classification: can the dragged node land on `over`
 * at ANY position (before, inside or after)? Valid rows get the dashed
 * accent frame while the drag runs, rows answering `false` fade to 40 %.
 * Same evidence as `planDrop` (self-check plus the shared `canMove` rules),
 * just answering "some position" instead of picking one.
 */
export function canDropSomewhere(active: DropRow, over: DropRow): boolean {
  if (active.node.type === over.node.type && active.node.id === over.node.id) {
    return false;
  }
  const source: MoveNode = { type: active.node.type, id: active.node.id };
  const target: MoveNode = {
    type: over.node.type,
    id: over.node.id,
    parent: over.parent,
    ancestorIds: over.ancestorIds,
  };
  return (['before', 'inside', 'after'] as const).some((zone) => canMove(source, target, zone));
}

/**
 * The move for dropping `active` onto `over` at `zone`, or null when the
 * shared spec-03 rules reject the target — the caller must then show no
 * indicator and send no request (docs/spec/04: invalid targets are not
 * offered).
 */
export function planDrop(active: DropRow, over: DropRow, zone: MovePosition): MoveVariables | null {
  if (active.node.type === over.node.type && active.node.id === over.node.id) {
    return null;
  }
  const source: MoveNode = { type: active.node.type, id: active.node.id };
  const target: MoveNode = {
    type: over.node.type,
    id: over.node.id,
    parent: over.parent,
    ancestorIds: over.ancestorIds,
  };
  if (!canMove(source, target, zone)) {
    return null;
  }
  const plan =
    zone === 'inside'
      ? containerPlan({ type: over.node.type, id: over.node.id })
      : anchorPlan(active.parent, over.node, over.parent, zone);
  return {
    endpoint: plan.endpoint,
    type: active.node.type,
    id: active.node.id,
    rowKey: nodeKey(active.node),
    row: active.node,
    target: plan.target,
    body: plan.body,
    undo: buildUndo(active.node, active.siblings, active.parent, plan.endpoint),
  };
}

/** Keyboard moves on the focused row (card 18b, docs/spec/04: "Every drag
 * action has a keyboard alternative"): Alt+Up/Down reorder among siblings,
 * Alt+Right makes a page the sub-page of its previous sibling page, Alt+Left
 * moves a page up one level (out of a page/chapter container, anchored right
 * after that container). `grandparent` is the parent of the source's parent
 * whenever the renderer knows it — an unknown container is never guessed,
 * the move is simply withheld (the UI may withhold an allowed move, but
 * must never offer one the server would reject). */
export type KeyboardMove = 'up' | 'down' | 'indent' | 'outdent';

function siblingRow(source: DropRow, sibling: TreeNode): DropRow {
  return {
    node: sibling,
    parent: source.parent,
    ancestorIds: source.ancestorIds,
    siblings: source.siblings,
  };
}

export function keyboardMove(
  source: DropRow,
  grandparent: NodeRef | null | undefined,
  action: KeyboardMove,
): MoveVariables | null {
  const key = nodeKey(source.node);
  const at = source.siblings.findIndex((row) => nodeKey(row) === key);
  if (at < 0) {
    return null;
  }
  switch (action) {
    case 'up': {
      const prev = source.siblings[at - 1];
      return prev === undefined ? null : planDrop(source, siblingRow(source, prev), 'before');
    }
    case 'down': {
      const next = source.siblings[at + 1];
      return next === undefined ? null : planDrop(source, siblingRow(source, next), 'after');
    }
    case 'indent': {
      if (source.node.type !== 'page') {
        return null;
      }
      const prev = source.siblings[at - 1];
      if (prev === undefined || prev.type !== 'page') {
        return null;
      }
      return planDrop(source, siblingRow(source, prev), 'inside');
    }
    case 'outdent': {
      if (source.node.type !== 'page') {
        return null;
      }
      const parent = source.parent;
      if (parent === null || (parent.type !== 'page' && parent.type !== 'chapter')) {
        return null;
      }
      if (grandparent === undefined || grandparent === null) {
        return null;
      }
      // The container itself becomes the anchor: the page lands right after
      // it in the container's own child list.
      const anchor: TreeNode = {
        type: parent.type,
        id: parent.id,
        title: '',
        position: 0,
        hasChildren: false,
      };
      return planDrop(
        source,
        { node: anchor, parent: grandparent, ancestorIds: [], siblings: [] },
        'after',
      );
    }
  }
}
