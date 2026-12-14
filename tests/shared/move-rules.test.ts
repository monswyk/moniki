import { describe, expect, it } from 'vitest';
import {
  canMove,
  MOVE_CONTAINERS,
  type HierarchyNodeType,
  type MoveNode,
  type MovePosition,
  type NodeRef,
} from '../../src/shared/hierarchy/moveRules.js';

/**
 * Card 18: exhaustive table over the shared spec-03 move rules — all type
 * pairs × all positions, plus the page-cycle check from both evidence sides
 * (target ancestor chain, source descendant list) and the anchor-parent
 * requirement that distinguishes the book-level shared grid.
 */

const TYPES: readonly HierarchyNodeType[] = ['organization', 'project', 'book', 'chapter', 'page'];
const POSITIONS: readonly MovePosition[] = ['before', 'after', 'inside'];

const orgRef: NodeRef = { type: 'organization', id: 'org-1' };
const prjRef: NodeRef = { type: 'project', id: 'prj-1' };
const bookRef: NodeRef = { type: 'book', id: 'book-1' };

const ORG: MoveNode = { type: 'organization', id: 'org-1' };
const PRJ: MoveNode = { type: 'project', id: 'prj-1', parent: orgRef };
const BOOK: MoveNode = { type: 'book', id: 'book-1', parent: prjRef };
const CH: MoveNode = { type: 'chapter', id: 'ch-1', parent: bookRef };
// Top-level page (book grid) and nested page (page chain) with equal shape
// except for the anchor parent — the only thing that splits the cases.
const PAGE_TOP: MoveNode = { type: 'page', id: 'pg-top', parent: bookRef };
const PAGE_SUB: MoveNode = { type: 'page', id: 'pg-sub', parent: { type: 'page', id: 'pg-top' } };

const row = (source: HierarchyNodeType, target: HierarchyNodeType, pos: MovePosition): string =>
  `${source} ${pos} ${target}`;

/** The realistic target rows (with parents) used for the matrix run. */
function targetRow(type: HierarchyNodeType): MoveNode {
  switch (type) {
    case 'organization':
      return { type, id: 'org-2', parent: null };
    case 'project':
      return { type, id: 'prj-2', parent: orgRef };
    case 'book':
      return { type, id: 'book-2', parent: prjRef };
    case 'chapter':
      return { type, id: 'ch-2', parent: bookRef };
    case 'page':
      return { type, id: 'pg-2', parent: bookRef };
  }
}

describe('canMove — inside (new parent)', () => {
  // docs/spec/03 Hierarchy, verbatim.
  const expected: Record<HierarchyNodeType, readonly HierarchyNodeType[]> = {
    organization: [],
    project: ['organization'],
    book: ['project'],
    chapter: ['book'],
    page: ['book', 'chapter', 'page'],
  };

  it('matches spec 03 for every type pair', () => {
    for (const sourceType of TYPES) {
      for (const targetType of TYPES) {
        const source = { type: sourceType, id: `src-${sourceType}` };
        const target = targetRow(targetType);
        expect(canMove(source, target, 'inside'), row(sourceType, targetType, 'inside')).toBe(
          expected[sourceType].includes(targetType),
        );
      }
    }
  });

  it('exposes the same container table to any other consumer', () => {
    for (const sourceType of TYPES) {
      expect([...MOVE_CONTAINERS[sourceType]]).toEqual([...expected[sourceType]]);
    }
  });

  it('answers the pure container question when ids are omitted (server probe)', () => {
    // The server's early probe passes types only; self/cycle must not apply.
    expect(canMove({ type: 'page' }, { type: 'page' }, 'inside')).toBe(true);
    expect(canMove({ type: 'organization' }, { type: 'organization' }, 'inside')).toBe(false);
  });
});

describe('canMove — before/after (sibling anchor)', () => {
  const expected: Record<HierarchyNodeType, readonly HierarchyNodeType[]> = {
    // Beside an anchor the source joins the anchor's container (spec 03:
    // organizations reorder among themselves; the book level is the shared
    // chapter ∪ top-page grid).
    organization: ['organization'],
    project: ['project'],
    book: ['book'],
    chapter: ['chapter', 'page'],
    page: ['page', 'chapter'],
  };

  for (const pos of ['before', 'after'] as const) {
    it(`accepts exactly the same-container kinds beside each anchor (${pos})`, () => {
      for (const targetType of TYPES) {
        for (const sourceType of TYPES) {
          const source = { type: sourceType, id: `src-${sourceType}` };
          const target = targetRow(targetType);
          expect(canMove(source, target, pos), row(sourceType, targetType, pos)).toBe(
            expected[targetType].includes(sourceType),
          );
        }
      }
    });
  }

  it('rejects every anchor without a resolvable parent', () => {
    for (const pos of ['before', 'after'] as const) {
      expect(canMove({ type: 'page', id: 'pg-a' }, { type: 'page', id: 'pg-b' }, pos)).toBe(false);
    }
  });

  it('allows a chapter only beside a TOP-LEVEL page (shared grid)', () => {
    const chapter: MoveNode = { type: 'chapter', id: 'ch-x' };
    expect(canMove(chapter, PAGE_TOP, 'before')).toBe(true);
    expect(canMove(chapter, PAGE_SUB, 'before')).toBe(false);
    // The mirror direction works for every page anchor: the chapter's
    // container is a book and pages may sit there.
    expect(canMove({ type: 'page', id: 'pg-x' }, CH, 'after')).toBe(true);
  });
});

describe('canMove — cycles', () => {
  it('never lands a row onto itself', () => {
    for (const pos of POSITIONS) {
      expect(canMove(PAGE_TOP, PAGE_TOP, pos)).toBe(false);
      expect(canMove(CH, CH, pos)).toBe(false);
      expect(canMove({ ...ORG, parent: null }, { ...ORG, parent: null }, pos)).toBe(false);
    }
  });

  it('rejects a page moved into its own subtree via target ancestors', () => {
    // pg-sub hangs under pg-a (the source): pg-a is in the target chain.
    const source: MoveNode = { type: 'page', id: 'pg-a', parent: bookRef };
    const deepTarget: MoveNode = {
      type: 'page',
      id: 'pg-deep',
      parent: { type: 'page', id: 'pg-top' },
      ancestorIds: ['book-1', 'pg-a', 'pg-top'],
    };
    expect(canMove(source, deepTarget, 'inside')).toBe(false);
    expect(canMove(source, deepTarget, 'before')).toBe(false);
    expect(canMove(source, deepTarget, 'after')).toBe(false);
  });

  it('rejects the same cycle via the source descendant list (server side)', () => {
    const source: MoveNode = {
      type: 'page',
      id: 'pg-a',
      descendantIds: ['pg-deep', 'pg-more'],
    };
    expect(canMove(source, { type: 'page', id: 'pg-deep', parent: bookRef }, 'inside')).toBe(false);
    // A page into its own subtree via a chapter is impossible by type: a
    // chapter is never a descendant of a page, so the container rule stands.
    expect(canMove(source, { type: 'chapter', id: 'ch-1' }, 'inside')).toBe(true);
  });

  it('still allows a page move under a non-ancestor page', () => {
    const source: MoveNode = { type: 'page', id: 'pg-a', parent: bookRef };
    expect(canMove(source, PAGE_SUB, 'inside')).toBe(true);
  });

  it('ignores cycle evidence for non-page sources (they only move upwards)', () => {
    const chapter: MoveNode = { type: 'chapter', id: 'ch-1', descendantIds: ['pg-deep'] };
    expect(canMove(chapter, { type: 'book', id: 'book-2', ancestorIds: ['ch-1'] }, 'inside')).toBe(
      true,
    );
  });
});
