/**
 * Pure move rules shared by the server (`nodes.move` validation) and the web
 * tree (drag & drop offer, card 18). Binding source: docs/spec/03 Hierarchy —
 * "Valid move targets: organization → (none, reorder only); project →
 * organization; book → project; chapter → book; page → book (top level),
 * chapter, or page (as sub-page, no cycles)."
 *
 * Positions describe how the source lands relative to the target row:
 * - `inside` — the target becomes the source's parent.
 * - `before` / `after` — the source lands as a sibling of the target, i.e.
 *   into whatever container accepts the target. At the book level siblings
 *   are the shared chapter ∪ book-top-page grid (docs/spec/02, card 14), so
 *   a chapter and a top-level page may sit next to each other; the anchor
 *   needs its `parent` to tell a top-level page from a nested one.
 *
 * Cycle check (page sources only — pages are the only nodes that nest under
 * themselves): a move is a cycle when the source is the target itself or an
 * ancestor of the target. Either side can supply the evidence:
 * - `target.ancestorIds` (the web tree knows the chain of every rendered row)
 * - `source.descendantIds` (the server loads the page subtree anyway)
 * When ids are omitted (e.g. the server's early type-only container probe)
 * the self check is skipped and `canMove` answers the container question
 * alone — that keeps the server's existing validation order byte-for-byte.
 */

export type HierarchyNodeType = 'organization' | 'project' | 'book' | 'chapter' | 'page';

export type MovePosition = 'before' | 'after' | 'inside';

/** A concrete structural reference (id included by definition). */
export interface NodeRef {
  type: HierarchyNodeType;
  id: string;
}

/** The structural facts `canMove` reads about one side of the move. */
export interface MoveNode {
  type: HierarchyNodeType;
  /** Node id; omit it when cycle detection must not apply (type-only probe). */
  id?: string;
  /** Immediate structural parent; `null` for tenant-level organizations,
   * omitted when unknown. Required to place `before`/`after` next to a page. */
  parent?: NodeRef | null;
  /** Ancestor ids of the target, root-most first (web tree: the rendered
   * chain). Powers the cycle check from the target side. */
  ancestorIds?: readonly string[];
  /** Live descendant ids of the source (server: `listPageDescendantIds`).
   * Powers the cycle check from the source side. */
  descendantIds?: readonly string[];
}

/** Valid new containers per source type (docs/spec/03: Hierarchy). */
export const MOVE_CONTAINERS: Record<HierarchyNodeType, readonly HierarchyNodeType[]> = {
  organization: [],
  project: ['organization'],
  book: ['project'],
  chapter: ['book'],
  page: ['book', 'chapter', 'page'],
};

/** Source types that may sit beside a target of the given type (the
 * containers that accept the target also accept the source). Organizations
 * have no move target at all but may reorder among themselves. */
const SIBLING_COMPAT: Record<HierarchyNodeType, readonly HierarchyNodeType[]> = {
  organization: ['organization'],
  project: ['project'],
  book: ['book'],
  chapter: ['chapter', 'page'], // book level: chapter ∪ top-page grid
  page: ['page', 'chapter'], // chapter only beside a TOP-LEVEL page
};

/** True when a page source would land inside its own subtree. */
function createsCycle(source: MoveNode, target: MoveNode): boolean {
  // Only pages nest under pages; every other type moves strictly upwards.
  if (source.type !== 'page' || source.id === undefined) {
    return false;
  }
  if (source.id === target.id) {
    return true;
  }
  if (target.ancestorIds !== undefined && target.ancestorIds.includes(source.id)) {
    return true;
  }
  return target.id !== undefined && source.descendantIds !== undefined
    ? source.descendantIds.includes(target.id)
    : false;
}

/**
 * `true` when moving `source` onto `target` at `position` is a valid target
 * per docs/spec/03. Unknown information (`parent`, chains, ids) resolves to
 * `false` where it could hide an invalid move — the UI must never offer a
 * drop the server would reject; it may withhold an allowed one (the server
 * stays authoritative either way).
 */
export function canMove(source: MoveNode, target: MoveNode, position: MovePosition): boolean {
  if (source.id !== undefined && source.id === target.id) {
    return false; // a row never moves onto itself
  }
  if (createsCycle(source, target)) {
    return false;
  }
  if (position === 'inside') {
    return MOVE_CONTAINERS[source.type].includes(target.type);
  }
  // before/after: the source lands into the target's container. Without the
  // anchor's parent that placement cannot be verified.
  if (target.parent === undefined) {
    return false;
  }
  if (!SIBLING_COMPAT[target.type].includes(source.type)) {
    return false;
  }
  if (target.type === 'page' && source.type === 'chapter') {
    // Shared grid only at the book level: the anchor must be a top-level page.
    return target.parent !== null && target.parent.type === 'book';
  }
  return true;
}
