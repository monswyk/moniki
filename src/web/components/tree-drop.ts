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
