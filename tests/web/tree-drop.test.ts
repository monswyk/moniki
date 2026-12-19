// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import {
  applyOptimisticMove,
  anchorPlan,
  buildUndo,
  containerPlan,
  insertRow,
  nodeKey,
  removeRow,
  type MoveVariables,
  type UndoVariables,
} from '../../src/web/api/queries';
import type { TreeNode } from '../../src/web/api/types';
import {
  canDropSomewhere,
  dropZoneAt,
  planDrop,
  rowRatio,
  type DropRow,
} from '../../src/web/components/tree-drop';
import type { NodeRef } from '../../src/shared/hierarchy/moveRules';

/**
 * Card 18: the pure drop planner. `planDrop` decides which drops are offered
 * at all (shared spec-03 rules), which endpoint/body the accepted drop sends
 * (the card 14b contract: `move` names the new PARENT, before/afterId place
 * among its siblings; `reorder` stays within one container) and how the
 * toast's "Undo" re-anchors the row. The optimistic cache patch works on the
 * wrapped `tree.get` shapes (root node with nested children).
 */

function node(type: TreeNode['type'], id: string, children?: TreeNode[]): TreeNode {
  return {
    type,
    id,
    title: id,
    position: 0,
    hasChildren: children !== undefined,
    ...(children !== undefined ? { children } : {}),
  };
}

function dropRow(
  n: TreeNode,
  parent: NodeRef | null,
  ancestorIds: readonly string[] = [],
  siblings: readonly TreeNode[] = [n],
): DropRow {
  return { node: n, parent, ancestorIds, siblings };
}

const org1 = node('organization', 'org-1');
const org2 = node('organization', 'org-2');
const book1 = node('book', 'book-1');
const ch1 = node('chapter', 'ch-1');
const pgA = node('page', 'pg-a');
const pgB = node('page', 'pg-b');
const pgDeep = node('page', 'pg-deep');
const prj1 = node('project', 'prj-1');

const bookRef: NodeRef = { type: 'book', id: 'book-1' };

describe('drop zone bands', () => {
  it('splits the row into top 25 % / middle / bottom 25 %', () => {
    expect(dropZoneAt(0)).toBe('before');
    expect(dropZoneAt(0.24)).toBe('before');
    expect(dropZoneAt(0.25)).toBe('inside');
    expect(dropZoneAt(0.5)).toBe('inside');
    expect(dropZoneAt(0.75)).toBe('inside');
    expect(dropZoneAt(0.76)).toBe('after');
    expect(dropZoneAt(1)).toBe('after');
  });

  it('maps pointer y onto the row ratio and tolerates empty rects', () => {
    expect(rowRatio(150, 100, 50)).toBe(1);
    expect(rowRatio(112.5, 100, 50)).toBe(0.25);
    expect(rowRatio(100, 100, 0)).toBe(0.5);
  });
});

describe('planDrop — accepted drops', () => {
  it('page into a chapter: nodes.move against the chapter as new parent', () => {
    const vars = planDrop(
      dropRow(pgA, bookRef, ['book-1'], [pgA]),
      dropRow(ch1, bookRef, ['book-1'], [ch1, pgA]),
      'inside',
    );
    expect(vars).not.toBeNull();
    expect(vars?.endpoint).toBe('move');
    expect(vars?.body).toEqual({ targetType: 'chapter', targetId: 'ch-1' });
    expect(vars?.target).toEqual({ kind: 'inside', containerType: 'chapter', containerId: 'ch-1' });
  });

  it('page before its container sibling: plain reorder', () => {
    const vars = planDrop(
      dropRow(pgB, bookRef, ['book-1'], [pgA, pgB]),
      dropRow(pgA, bookRef, ['book-1'], [pgA, pgB]),
      'before',
    );
    expect(vars?.endpoint).toBe('reorder');
    expect(vars?.body).toEqual({ beforeId: 'pg-a' });
  });

  it('cross-container drop names the anchor PARENT as move target', () => {
    // A chapter of book-1 lands next to a top-level page of book-2 (shared
    // grid per container): move target is book-2, not the page itself.
    const vars = planDrop(
      dropRow(ch1, { type: 'book', id: 'book-2' }, ['book-2'], [ch1]),
      dropRow(pgA, { type: 'book', id: 'book-2' }, ['book-2'], [pgA]),
      'after',
    );
    expect(vars).not.toBeNull();
    // Same book here: reorder. Move the anchor into another book instead.
    const cross = planDrop(
      dropRow(ch1, bookRef, ['book-1'], [ch1]),
      dropRow(pgA, { type: 'book', id: 'book-2' }, ['book-2'], [pgA]),
      'before',
    );
    expect(cross?.endpoint).toBe('move');
    expect(cross?.body).toEqual({ targetType: 'book', targetId: 'book-2', beforeId: 'pg-a' });
    expect(vars?.endpoint).toBe('reorder');
  });

  it('chapter beside a top-level page is offered, beside a nested page it is not', () => {
    const topPage = dropRow(pgA, bookRef, ['book-1'], [ch1, pgA]);
    const nestedPage = dropRow(pgDeep, { type: 'page', id: 'pg-a' }, ['book-1', 'pg-a'], [pgDeep]);
    expect(
      planDrop(dropRow(ch1, bookRef, ['book-1'], [ch1, pgA]), topPage, 'before'),
    ).not.toBeNull();
    expect(
      planDrop(dropRow(ch1, bookRef, ['book-1'], [ch1, pgA]), nestedPage, 'before'),
    ).toBeNull();
  });

  it('organizations only reorder among themselves', () => {
    const vars = planDrop(
      dropRow(org2, null, [], [org1, org2]),
      dropRow(org1, null, [], [org1, org2]),
      'before',
    );
    expect(vars?.endpoint).toBe('reorder');
    expect(vars?.body).toEqual({ beforeId: 'org-1' });
    // Even the sibling check cannot be bypassed by aiming `inside` anywhere.
    expect(
      planDrop(dropRow(org2, null, [], [org1, org2]), dropRow(prj1, null), 'inside'),
    ).toBeNull();
  });
});

describe('canDropSomewhere — drag-start framing per row (spec 10 §3)', () => {
  const orgRow1 = dropRow(org1, null, [], [org1, org2]);
  const orgRow2 = dropRow(org2, null, [], [org1, org2]);
  const projectRow = dropRow(prj1, { type: 'organization', id: 'org-1' }, ['org-1']);
  const bookRow = dropRow(book1, { type: 'project', id: 'prj-1' }, ['org-1', 'prj-1']);
  const chapterRow = dropRow(ch1, bookRef, ['org-1', 'prj-1', 'book-1']);
  const topPage = dropRow(pgA, bookRef, ['org-1', 'prj-1', 'book-1'], [ch1, pgA]);
  const otherTopPage = dropRow(pgB, bookRef, ['org-1', 'prj-1', 'book-1'], [ch1, pgA]);
  const ownSubtreePage = dropRow(
    pgDeep,
    { type: 'page', id: 'pg-a' },
    ['org-1', 'prj-1', 'book-1', 'pg-a'],
    [pgDeep],
  );

  it('frames every row that accepts the source at some position', () => {
    expect(canDropSomewhere(topPage, chapterRow)).toBe(true); // page inside a chapter
    expect(canDropSomewhere(topPage, bookRow)).toBe(true); // page inside a book
    expect(canDropSomewhere(topPage, otherTopPage)).toBe(true); // page beside a page
    expect(canDropSomewhere(chapterRow, bookRow)).toBe(true); // chapter inside a book
    expect(canDropSomewhere(chapterRow, topPage)).toBe(true); // shared book-level grid
    expect(canDropSomewhere(projectRow, orgRow1)).toBe(true); // project inside an org
    expect(canDropSomewhere(bookRow, projectRow)).toBe(true); // book inside a project
    expect(canDropSomewhere(orgRow2, orgRow1)).toBe(true); // orgs reorder among orgs
  });

  it('fades every row that accepts the source at no position', () => {
    expect(canDropSomewhere(topPage, topPage)).toBe(false); // never onto itself
    expect(canDropSomewhere(topPage, ownSubtreePage)).toBe(false); // own subtree
    expect(canDropSomewhere(chapterRow, ownSubtreePage)).toBe(false); // not beside a nested page
    expect(canDropSomewhere(topPage, orgRow1)).toBe(false); // no org takes a page
    expect(canDropSomewhere(topPage, projectRow)).toBe(false); // no project takes a page
    expect(canDropSomewhere(bookRow, orgRow1)).toBe(false); // book only into a project
    expect(canDropSomewhere(projectRow, bookRow)).toBe(false); // project never below a book
    expect(canDropSomewhere(orgRow1, projectRow)).toBe(false); // orgs have no other target
  });
});

describe('planDrop — rejected drops reach no API', () => {
  it.each([
    [
      'organization inside a page',
      () => dropRow(org1, null),
      () => dropRow(pgA, bookRef),
      'inside',
    ],
    ['book inside a chapter', () => dropRow(book1, null), () => dropRow(ch1, bookRef), 'inside'],
    ['project next to a book', () => dropRow(prj1, null), () => dropRow(book1, null), 'before'],
    ['page inside itself', () => dropRow(pgA, bookRef), () => dropRow(pgA, bookRef), 'inside'],
    [
      'page inside its own subtree (target ancestors carry the source)',
      () => dropRow(pgA, bookRef, ['book-1'], [pgA]),
      () => dropRow(pgDeep, { type: 'page', id: 'pg-a' }, ['book-1', 'pg-a'], [pgDeep]),
      'inside',
    ],
  ] as const)('%s: no plan, so no request', (_label, source, target, position) => {
    expect(planDrop(source(), target(), position)).toBeNull();
  });
});

describe('undo — the inverse of the forward drop', () => {
  const snapshot = [ch1, pgA, pgB];

  it('re-anchors between the original neighbours via a move to the old parent', () => {
    const forward = planDrop(
      dropRow(pgA, bookRef, ['book-1'], snapshot),
      dropRow(ch1, bookRef, ['book-1'], snapshot),
      'inside',
    );
    const undo: UndoVariables | undefined = forward?.undo;
    expect(undo).toBeDefined();
    // pgA was between ch1 and pgB: after ch1 inside book-1 (cross-container
    // forward move always undoes through `move`).
    expect(undo?.endpoint).toBe('move');
    expect(undo?.body).toEqual({ targetType: 'book', targetId: 'book-1', afterId: 'ch-1' });
    expect('undo' in (forward?.undo ?? {})).toBe(false); // no undo of an undo
  });

  it('a same-container reorder undoes as a reorder', () => {
    const forward = planDrop(
      dropRow(pgB, bookRef, ['book-1'], [pgA, pgB]),
      dropRow(pgA, bookRef, ['book-1'], [pgA, pgB]),
      'before',
    );
    expect(forward?.undo?.endpoint).toBe('reorder');
    expect(forward?.undo?.body).toEqual({ afterId: 'pg-a' });
  });

  it('without neighbours the row returns to the end of its old container', () => {
    const undo = buildUndo(pgA, [pgA], bookRef, 'move');
    expect(undo.body).toEqual({ targetType: 'book', targetId: 'book-1' });
    expect(undo.endpoint).toBe('move');
  });

  it('the first row of a container undoes with a beforeId on its old successor', () => {
    const undo = buildUndo(pgA, [pgA, pgB], bookRef, 'reorder');
    expect(undo.endpoint).toBe('reorder');
    expect(undo.body).toEqual({ beforeId: 'pg-b' });
  });
});

describe('plan helpers', () => {
  it('containerPlan appends inside the named container', () => {
    expect(containerPlan(bookRef)).toEqual({
      endpoint: 'move',
      body: { targetType: 'book', targetId: 'book-1' },
      target: { kind: 'inside', containerType: 'book', containerId: 'book-1' },
    });
  });

  it('anchorPlan keeps the cache anchor on the ROW even for moves', () => {
    const plan = anchorPlan(null, pgA, bookRef, 'after');
    expect(plan.endpoint).toBe('move');
    expect(plan.target).toEqual({
      kind: 'sibling',
      anchorType: 'page',
      anchorId: 'pg-a',
      position: 'after',
    });
  });
});

describe('optimistic cache patch', () => {
  const bookId = 'book-1';
  const wrapped: TreeNode = node('book', bookId, [node('chapter', 'ch-1', [pgDeep]), pgA, pgB]);

  function clientWithData(): QueryClient {
    const qc = new QueryClient();
    qc.setQueryData(['tree', 'book', bookId], { nodes: [wrapped] });
    return qc;
  }

  it('removeRow pulls a nested row out together with its subtree', () => {
    const { rows, removed } = removeRow([wrapped], nodeKey(pgDeep));
    expect(removed?.id).toBe('pg-deep');
    const chapter = rows[0]?.children?.[0];
    expect(chapter?.children).toEqual([]);
    expect(chapter?.hasChildren).toBe(true); // position/flags stay; the server is authority
  });

  it('insertRow lands beside an anchor and inside containers', () => {
    const fresh = node('page', 'pg-new');
    const beside = insertRow([wrapped], fresh, {
      kind: 'sibling',
      anchorType: 'page',
      anchorId: 'pg-a',
      position: 'before',
    });
    expect(beside.placed).toBe(true);
    expect(beside.rows[0]?.children?.map((r) => r.id)).toEqual(['ch-1', 'pg-new', 'pg-a', 'pg-b']);

    const inside = insertRow([wrapped], fresh, {
      kind: 'inside',
      containerType: 'chapter',
      containerId: 'ch-1',
    });
    expect(inside.rows[0]?.children?.[0]?.children?.map((r) => r.id)).toEqual([
      'pg-deep',
      'pg-new',
    ]);

    const missing = insertRow([wrapped], fresh, {
      kind: 'sibling',
      anchorType: 'page',
      anchorId: 'nope',
      position: 'before',
    });
    expect(missing.placed).toBe(false);
  });

  it('applyOptimisticMove patches every tree payload and the rollback restores it', () => {
    const qc = clientWithData();
    const before = qc.getQueryData(['tree', 'book', bookId]);
    const variables: MoveVariables = {
      endpoint: 'move',
      type: 'page',
      id: 'pg-a',
      rowKey: nodeKey(pgA),
      row: pgA,
      target: { kind: 'inside', containerType: 'chapter', containerId: 'ch-1' },
      body: { targetType: 'chapter', targetId: 'ch-1' },
    };
    const rollback = applyOptimisticMove(qc, variables);
    const patched = qc.getQueryData<{ nodes: TreeNode[] }>(['tree', 'book', bookId]);
    const kids = patched?.nodes[0]?.children ?? [];
    expect(kids.map((r) => r.id)).toEqual(['ch-1', 'pg-b']);
    expect(kids[0]?.children?.map((r) => r.id)).toEqual(['pg-deep', 'pg-a']);

    rollback();
    expect(qc.getQueryData(['tree', 'book', bookId])).toEqual(before);
  });
});
