import { describe, expect, it } from 'vitest';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { ensureBlockIds } from '../../src/shared/editor/blockId.js';
import { getEditorSchema } from '../../src/shared/editor/schema.js';

/**
 * The blockId repair logic (card 19) runs headless: `ensureBlockIds` works on
 * a plain ProseMirror transaction, so the same code path that
 * `BlockId.appendTransaction` runs in the browser is verified in Node.
 */

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const schema = getEditorSchema();

function stateOf(content: unknown[]): EditorState {
  return EditorState.create({ schema, doc: schema.nodeFromJSON({ type: 'doc', content }) });
}

/** Every `blockId` attribute value in document order. */
function ids(doc: PmNode): unknown[] {
  const found: unknown[] = [];
  doc.descendants((node) => {
    if ('blockId' in node.attrs) {
      found.push(node.attrs['blockId']);
    }
  });
  return found;
}

const ID_A = '01987abc-0000-7000-8000-00000000000a';
const ID_B = '01987abc-0000-7000-8000-00000000000b';

describe('blockId (card 19)', () => {
  it('assigns a UUIDv7 to every block node without one', () => {
    const state = stateOf([
      { type: 'paragraph' },
      { type: 'heading', attrs: { level: 2 } },
      { type: 'blockquote', content: [{ type: 'paragraph' }] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }] },
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph' }] },
        ],
      },
      { type: 'codeBlock', attrs: { language: 'javascript' } },
      { type: 'horizontalRule' },
    ]);
    const tr = state.tr;
    expect(ensureBlockIds(tr)).toBe(true);
    const assigned = ids(tr.doc);
    // paragraph + heading + blockquote + p + listItem + p + taskItem + p +
    // codeBlock + horizontalRule — the list containers themselves carry none.
    expect(assigned).toHaveLength(10);
    for (const id of assigned) {
      expect(id).toMatch(UUID_V7);
    }
    expect(new Set(assigned).size).toBe(assigned.length);
  });

  it('keeps valid ids and is idempotent', () => {
    const state = stateOf([
      { type: 'paragraph', attrs: { blockId: ID_A } },
      { type: 'paragraph', attrs: { blockId: ID_B } },
    ]);
    const tr = state.tr;
    expect(ensureBlockIds(tr)).toBe(false);
    expect(ids(tr.doc)).toEqual([ID_A, ID_B]);
  });

  it('replaces duplicates so only the first occurrence keeps the id', () => {
    // The paste/copy case: a copied block arrives with the id still set.
    const state = stateOf([
      { type: 'paragraph', attrs: { blockId: ID_A }, content: [{ type: 'text', text: 'a' }] },
      { type: 'paragraph', attrs: { blockId: ID_A }, content: [{ type: 'text', text: 'b' }] },
      { type: 'paragraph', attrs: { blockId: ID_B }, content: [{ type: 'text', text: 'c' }] },
      { type: 'paragraph', attrs: { blockId: ID_B }, content: [{ type: 'text', text: 'd' }] },
    ]);
    const tr = state.tr;
    expect(ensureBlockIds(tr)).toBe(true);
    const after = ids(tr.doc);
    expect(after[0]).toBe(ID_A);
    expect(after[2]).toBe(ID_B);
    expect(after[1]).toMatch(UUID_V7);
    expect(after[3]).toMatch(UUID_V7);
    expect(after[1]).not.toBe(ID_A);
    expect(after[3]).not.toBe(ID_B);
    expect(new Set(after).size).toBe(4);
  });

  it('replaces malformed ids (not a UUIDv7) but never re-draws a valid one', () => {
    const state = stateOf([
      { type: 'paragraph', attrs: { blockId: 'copy-me' } },
      { type: 'paragraph', attrs: { blockId: null } },
      { type: 'paragraph', attrs: { blockId: ID_A } },
    ]);
    const tr = state.tr;
    expect(ensureBlockIds(tr)).toBe(true);
    const after = ids(tr.doc);
    expect(after[0]).toMatch(UUID_V7);
    expect(after[1]).toMatch(UUID_V7);
    expect(after[2]).toBe(ID_A);
    // Re-running over the repaired document changes nothing.
    const repaired = EditorState.create({ schema, doc: tr.doc });
    expect(ensureBlockIds(repaired.tr)).toBe(false);
  });

  it('leaves existing ids untouched when a later edit adds new blocks', () => {
    const paragraph = schema.nodes.paragraph;
    if (paragraph === undefined) {
      throw new Error('the core schema must provide paragraph');
    }
    const fresh = paragraph.createAndFill();
    if (fresh === null) {
      throw new Error('paragraph must be creatable without content');
    }
    const state = stateOf([{ type: 'paragraph', attrs: { blockId: ID_A } }]);
    const tr = state.tr;
    tr.insert(tr.doc.content.size, fresh);
    expect(ensureBlockIds(tr)).toBe(true);
    const after = ids(tr.doc);
    expect(after).toHaveLength(2);
    expect(after[0]).toBe(ID_A);
    expect(after[1]).toMatch(UUID_V7);
  });
});
