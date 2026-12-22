/**
 * Model-level tile-move rules (card B3, docs/spec/10 §5): innermost-object
 * resolution at any depth, schema-valid slot discovery and the single-
 * transaction move — all against the shared schema, without a DOM.
 */
import { describe, expect, it } from 'vitest';
import { EditorState, NodeSelection, TextSelection } from '@tiptap/pm/state';
import { getEditorSchema } from '../../src/shared/editor/schema.js';
import {
  moveNodeToSlotTransaction,
  objectRangeAtPos,
  sourceIndexInParent,
  validSlotsFor,
} from '../../src/shared/editor/block-slots.js';

const schema = getEditorSchema();

function docOf(content: unknown[]) {
  const doc = schema.nodeFromJSON({ type: 'doc', content });
  doc.check();
  return doc;
}

const stateOf = (doc: ReturnType<typeof docOf>) => EditorState.create({ schema, doc });

/** Absolute document position of the first node of this type. */
function firstPosOfType(doc: ReturnType<typeof docOf>, typeName: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found < 0 && node.type.name === typeName) {
      found = pos;
    }
  });
  if (found < 0) {
    throw new Error(`node ${typeName} not in doc`);
  }
  return found;
}

const text = (s: string) => ({ type: 'text', text: s });
const para = (s: string) => ({ type: 'paragraph', content: [text(s)] });
const heading = (s: string, level = 2) => ({
  type: 'heading',
  attrs: { level },
  content: [text(s)],
});
const bullet = (...items: string[]) => ({
  type: 'bulletList',
  content: items.map((item) => ({ type: 'listItem', content: [para(item)] })),
});
const tasks = (...items: string[]) => ({
  type: 'taskList',
  content: items.map((item) => ({
    type: 'taskItem',
    attrs: { checked: false },
    content: [para(item)],
  })),
});
const panel = (...blocks: unknown[]) => ({
  type: 'panel',
  attrs: { kind: 'info' },
  content: blocks,
});
const details = (summary: string, blocks: unknown[]) => ({
  type: 'details',
  content: [
    { type: 'detailsSummary', content: [text(summary)] },
    { type: 'detailsContent', content: blocks },
  ],
});
const table = () => ({
  type: 'table',
  content: [
    {
      type: 'tableRow',
      content: [
        { type: 'tableHeader', content: [para('H1')] },
        { type: 'tableHeader', content: [para('H2')] },
      ],
    },
    {
      type: 'tableRow',
      content: [
        { type: 'tableCell', content: [para('A')] },
        { type: 'tableCell', content: [para('B')] },
      ],
    },
  ],
});
const image = { type: 'image', attrs: { src: '/favicon-32.png', alt: 'x' } };
const code = (s: string) => ({ type: 'codeBlock', content: [text(s)] });

/** Offset of `needle` inside the document text. */
function posOfText(doc: ReturnType<typeof docOf>, needle: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found >= 0 || !node.isText) {
      return;
    }
    const index = node.text?.indexOf(needle) ?? -1;
    if (index >= 0) {
      found = pos + index + 1;
    }
  });
  if (found < 0) {
    throw new Error(`text ${JSON.stringify(needle)} not in doc`);
  }
  return found;
}

function rangeOfText(doc: ReturnType<typeof docOf>, needle: string) {
  const range = objectRangeAtPos(doc, posOfText(doc, needle));
  if (range === null) {
    throw new Error(`no object at ${needle}`);
  }
  return range;
}

/** The whole-object range of the first node of `typeName` (addresses the
 * object itself the way pressing its chrome does). */
function rangeOfType(doc: ReturnType<typeof docOf>, typeName: string) {
  const pos = firstPosOfType(doc, typeName);
  const node = doc.nodeAt(pos);
  if (node === null) {
    throw new Error(`node ${typeName} not addressable at ${String(pos)}`);
  }
  return {
    from: pos,
    to: pos + node.nodeSize,
    depth: doc.resolve(pos).depth + 1,
    typeName,
  };
}

describe('objectRangeAtPos — innermost object at any depth', () => {
  it('targets the top-level paragraph itself', () => {
    const doc = docOf([para('Alpha'), para('Bravo')]);
    const range = rangeOfText(doc, 'Bravo');
    expect(range.typeName).toBe('paragraph');
    expect(range.depth).toBe(1);
  });

  it('targets the list item, not its label paragraph', () => {
    const doc = docOf([bullet('One', 'Two')]);
    const range = rangeOfText(doc, 'Two');
    expect(range.typeName).toBe('listItem');
    // doc > bulletList > listItem (paragraph is depth 3)
    expect(range.depth).toBe(2);
  });

  it('targets the task item', () => {
    const doc = docOf([tasks('Do it')]);
    expect(rangeOfText(doc, 'Do it').typeName).toBe('taskItem');
  });

  it('targets the nested paragraph inside a panel', () => {
    const doc = docOf([panel(para('Inside panel'))]);
    const range = rangeOfText(doc, 'Inside panel');
    expect(range.typeName).toBe('paragraph');
    expect(range.depth).toBe(2);
  });

  it('targets the paragraph inside a section body', () => {
    const doc = docOf([details('Expandable', [para('Hidden text')])]);
    const range = rangeOfText(doc, 'Hidden text');
    expect(range.typeName).toBe('paragraph');
    expect(range.depth).toBe(3);
  });

  it('targets the section when the summary is pressed', () => {
    const doc = docOf([details('Expandable', [para('Hidden text')])]);
    const range = rangeOfText(doc, 'Expandable');
    expect(range.typeName).toBe('details');
    expect(range.depth).toBe(1);
  });

  it('targets the table, never a cell or its paragraph', () => {
    const doc = docOf([table()]);
    const range = rangeOfText(doc, 'A');
    expect(range.typeName).toBe('table');
    expect(range.depth).toBe(1);
  });

  it('targets a table inside a panel as the panel-level table', () => {
    const doc = docOf([panel(table())]);
    const range = rangeOfText(doc, 'B');
    expect(range.typeName).toBe('table');
    expect(range.depth).toBe(2);
  });

  it('targets a nested list item inside a list item', () => {
    const doc = docOf([
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              para('Outer'),
              { type: 'bulletList', content: [{ type: 'listItem', content: [para('Inner')] }] },
            ],
          },
        ],
      },
    ]);
    const range = rangeOfText(doc, 'Inner');
    expect(range.typeName).toBe('listItem');
    // depth 4: doc > list > item > nested list > nested item
    expect(range.depth).toBe(4);
  });

  it('keeps a deeper block inside a list item its own object', () => {
    const doc = docOf([
      {
        type: 'bulletList',
        content: [{ type: 'listItem', content: [para('Outer'), code('let x = 1;')] }],
      },
    ]);
    const range = rangeOfText(doc, 'let x');
    expect(range.typeName).toBe('codeBlock');
  });

  it('targets the leaf block at the junction beside it (atom NodeViews)', () => {
    const doc = docOf([para('Above'), image, para('Below')]);
    const leafPos = firstPosOfType(doc, 'image');
    // A press on the image's pixels resolves to a doc-level junction
    // (NodeViews are non-editable): both sides must target the image.
    expect(objectRangeAtPos(doc, leafPos)?.typeName).toBe('image');
    expect(objectRangeAtPos(doc, leafPos + 1)?.typeName).toBe('image');
  });

  it('returns null between top-level blocks', () => {
    const doc = docOf([para('Alpha'), para('Bravo')]);
    // exactly at the boundary between the two blocks (depth 0)
    expect(objectRangeAtPos(doc, doc.child(0).nodeSize)).toBeNull();
  });
});

describe('validSlotsFor — schema-valid gaps only', () => {
  const smallDoc = () =>
    docOf([
      heading('Top'),
      para('Alpha'),
      bullet('One', 'Two'),
      bullet('Other'),
      panel(para('Inside panel')),
      para('Last'),
    ]);

  it('draws every document gap for a paragraph, incl. before-first and after-last', () => {
    const doc = smallDoc();
    const range = rangeOfText(doc, 'Alpha');
    const slots = validSlotsFor(doc, range);
    const docSlots = slots.filter((slot) => slot.parentType === 'doc');
    expect(docSlots.map((slot) => slot.gapIndex)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('offers list gaps to a list item but never the document or a panel', () => {
    const doc = smallDoc();
    const range = rangeOfText(doc, 'One');
    const slots = validSlotsFor(doc, range);
    expect(slots.some((slot) => slot.parentType === 'bulletList')).toBe(true);
    expect(slots.every((slot) => slot.parentType !== 'panel')).toBe(true);
    expect(slots.every((slot) => slot.parentType !== 'doc')).toBe(true);
  });

  it('offers the second list gaps to an item of the first list', () => {
    const doc = smallDoc();
    const range = rangeOfText(doc, 'One');
    const slots = validSlotsFor(doc, range);
    const secondListAt = doc.child(0).nodeSize + doc.child(1).nodeSize + doc.child(2).nodeSize;
    expect(slots.some((slot) => slot.parentPos === secondListAt)).toBe(true);
  });

  it('never draws slots inside the dragged object itself', () => {
    const doc = docOf([bullet('One', 'Two'), para('Alpha')]);
    const range = rangeOfText(doc, 'One');
    const slots = validSlotsFor(doc, range);
    for (const slot of slots) {
      expect(slot.parentPos >= range.from && slot.parentPos < range.to).toBe(false);
    }
  });

  it('refuses every slot when the source would stay invalid (sole panel child)', () => {
    const doc = docOf([para('Free'), panel(para('Only child'))]);
    const range = rangeOfText(doc, 'Only child');
    expect(validSlotsFor(doc, range)).toEqual([]);
  });

  it('keeps moving one of two panel paragraphs valid', () => {
    const doc = docOf([panel(para('First'), para('Second')), para('Free')]);
    const range = rangeOfText(doc, 'Second');
    expect(validSlotsFor(doc, range).length).toBeGreaterThan(0);
  });

  it('draws no panel slot when dragging a panel (panels never nest)', () => {
    const doc = docOf([panel(para('Inside')), para('Outside')]);
    const range = rangeOfType(doc, 'panel');
    const slots = validSlotsFor(doc, range);
    expect(slots.length).toBeGreaterThan(0);
    expect(slots.every((slot) => slot.parentType !== 'panel')).toBe(true);
    expect(slots.some((slot) => slot.parentType === 'doc')).toBe(true);
  });

  it('offers detailsContent gaps to a paragraph', () => {
    const doc = docOf([para('Alpha'), details('Expandable', [para('Hidden text')])]);
    const range = rangeOfText(doc, 'Alpha');
    const slots = validSlotsFor(doc, range);
    expect(slots.some((slot) => slot.parentType === 'detailsContent')).toBe(true);
  });

  it('offers no slots inside table internals', () => {
    const doc = docOf([table(), para('Alpha')]);
    const range = rangeOfText(doc, 'Alpha');
    const slots = validSlotsFor(doc, range);
    expect(slots.every((slot) => !slot.parentType.startsWith('table'))).toBe(true);
  });

  it('a task item gets taskList and doc-level slots (taskItem extends listItem content)', () => {
    const doc = docOf([tasks('Task A', 'Task B'), para('Alpha')]);
    const range = rangeOfText(doc, 'Task B');
    const slots = validSlotsFor(doc, range);
    expect(slots.some((slot) => slot.parentType === 'taskList')).toBe(true);
  });
});

describe('moveNodeToSlotTransaction — one transaction, schema-safe', () => {
  it('moves a top-level paragraph into a panel interior', () => {
    const doc = docOf([para('Alpha'), panel(para('Inside panel'))]);
    const state = stateOf(doc);
    const range = rangeOfText(doc, 'Alpha');
    const panelAt = firstPosOfType(doc, 'panel');
    const slots = validSlotsFor(doc, range);
    const slot = slots.find(
      (candidate) => candidate.parentPos === panelAt && candidate.gapIndex === 1,
    );
    expect(slot).toBeDefined();
    const tr = moveNodeToSlotTransaction(state, range, slot!);
    expect(tr).not.toBeNull();
    const after = tr!.doc;
    expect(after.childCount).toBe(1);
    const panelNode = after.child(0);
    expect(panelNode.type.name).toBe('panel');
    expect(panelNode.childCount).toBe(2);
    expect(panelNode.lastChild!.textContent).toBe('Alpha');
    // The selection sits inside the moved node — one plain undo step.
    expect(tr!.selection instanceof TextSelection).toBe(true);
  });

  it('reorders a list item to the front of the same list', () => {
    const doc = docOf([bullet('One', 'Two', 'Three')]);
    const state = stateOf(doc);
    const range = rangeOfText(doc, 'Three');
    // The list itself starts at position 0 — depth distinguishes it from
    // the document slots, which carry parentDepth 0.
    const slot = validSlotsFor(doc, range).find(
      (candidate) => candidate.parentType === 'bulletList' && candidate.gapIndex === 0,
    );
    if (slot === undefined) {
      throw new Error('the list itself must offer a gap-0 slot');
    }
    const tr = moveNodeToSlotTransaction(state, range, slot);
    expect(tr).not.toBeNull();
    const after = tr!.doc;
    const list = after.child(0);
    expect(list.child(0).textContent).toBe('Three');
    expect(list.child(2).textContent).toBe('Two');
  });

  it('moves an item into another list', () => {
    const doc = docOf([bullet('One', 'Two'), bullet('Other')]);
    const state = stateOf(doc);
    const range = rangeOfText(doc, 'One');
    const secondListAt = doc.child(0).nodeSize;
    const slot = validSlotsFor(doc, range).find(
      (candidate) => candidate.parentPos === secondListAt && candidate.gapIndex === 1,
    );
    expect(slot).toBeDefined();
    const tr = moveNodeToSlotTransaction(state, range, slot!);
    expect(tr).not.toBeNull();
    const after = tr!.doc;
    expect(after.child(0).childCount).toBe(1);
    expect(after.child(1).childCount).toBe(2);
    expect(after.child(1).lastChild!.textContent).toBe('One');
  });

  it('appends after the last top-level child', () => {
    const doc = docOf([para('Alpha'), para('Bravo'), para('Last')]);
    const state = stateOf(doc);
    const range = rangeOfText(doc, 'Alpha');
    const tr = moveNodeToSlotTransaction(state, range, {
      parentPos: 0,
      parentDepth: 0,
      parentType: 'doc',
      gapIndex: 3,
    });
    expect(tr).not.toBeNull();
    const after = tr!.doc;
    expect(after.lastChild!.textContent).toBe('Alpha');
  });

  it('moves a paragraph out of a panel into the document', () => {
    const doc = docOf([para('Before'), panel(para('Inside panel'))]);
    const state = stateOf(doc);
    const range = rangeOfText(doc, 'Inside panel');
    // The only legal destinations exist while the panel keeps a child — here
    // it would be emptied, so the model refuses (schema stays valid).
    expect(validSlotsFor(doc, range)).toEqual([]);
  });

  it('moves a paragraph out of a panel into the document when the panel keeps one', () => {
    const doc = docOf([para('Before'), panel(para('First'), para('Second'))]);
    const state = stateOf(doc);
    const range = rangeOfText(doc, 'Second');
    const slot = validSlotsFor(doc, range).find(
      (candidate) => candidate.parentPos === 0 && candidate.gapIndex === 1,
    );
    expect(slot).toBeDefined();
    const tr = moveNodeToSlotTransaction(state, range, slot!);
    expect(tr).not.toBeNull();
    const after = tr!.doc;
    expect(after.child(1).textContent).toBe('Second');
    expect(after.child(2).childCount).toBe(1);
  });

  it('returns null for the identity gaps (before/after the object)', () => {
    const doc = docOf([para('Alpha'), para('Bravo')]);
    const state = stateOf(doc);
    const range = rangeOfText(doc, 'Bravo');
    const index = sourceIndexInParent(doc, range);
    for (const gap of [index, index + 1]) {
      expect(
        moveNodeToSlotTransaction(state, range, {
          parentPos: 0,
          parentDepth: 0,
          parentType: 'doc',
          gapIndex: gap,
        }),
      ).toBeNull();
    }
  });

  it('selects atom nodes with a NodeSelection', () => {
    const doc = docOf([image, para('Alpha'), para('Bravo')]);
    const state = stateOf(doc);
    const range = rangeOfType(doc, 'image');
    const tr = moveNodeToSlotTransaction(state, range, {
      parentPos: 0,
      parentDepth: 0,
      parentType: 'doc',
      gapIndex: 3,
    });
    expect(tr).not.toBeNull();
    expect(tr!.selection instanceof NodeSelection).toBe(true);
    const after = tr!.doc;
    expect(after.lastChild!.type.name).toBe('image');
  });

  it('refuses a slot that does not fit despite a hand-built slot list', () => {
    const doc = docOf([bullet('One'), panel(para('Inside'))]);
    const state = stateOf(doc);
    const range = rangeOfText(doc, 'One');
    const panelAt = firstPosOfType(doc, 'panel');
    // A list item forced into a panel must fail (PM validates the insert).
    const tr = moveNodeToSlotTransaction(state, range, {
      parentPos: panelAt,
      parentDepth: 1,
      parentType: 'panel',
      gapIndex: 1,
    });
    expect(tr).toBeNull();
  });
});
