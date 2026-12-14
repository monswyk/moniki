import { describe, expect, it } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import { blockText, diffDocs } from '../../src/shared/editor/diff.js';

/**
 * Block-level diff (docs/spec/04 "Publish and versions", card 28). The
 * fixtures are raw ProseMirror JSON — `diffDocs` never consults the schema,
 * so types the server schema does not carry yet (panels) work too.
 */

function doc(...blocks: JSONContent[]): JSONContent {
  return { type: 'doc', content: blocks };
}

function para(text: string, blockId?: string): JSONContent {
  return {
    type: 'paragraph',
    ...(blockId !== undefined ? { attrs: { blockId } } : {}),
    content: text === '' ? [] : [{ type: 'text', text }],
  };
}

function heading(level: number, text: string, blockId?: string): JSONContent {
  return {
    type: 'heading',
    attrs: { level, ...(blockId !== undefined ? { blockId } : {}) },
    content: [{ type: 'text', text }],
  };
}

function table(cells: string[][], blockId?: string): JSONContent {
  void blockId;
  return {
    type: 'table',
    content: cells.map((row) => ({
      type: 'tableRow',
      content: row.map((cell) => ({
        type: 'tableCell',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: cell }] }],
      })),
    })),
  };
}

function textOps(entries: ReturnType<typeof diffDocs>['changes'], blockId: string) {
  const entry = entries.find((c) => c.kind === 'changed' && c.blockId === blockId);
  if (entry === undefined || entry.kind !== 'changed') {
    throw new Error(`no changed entry for ${blockId}`);
  }
  return entry;
}

describe('diffDocs', () => {
  it('reports two identical documents as fully collapsed unchanged', () => {
    const d = doc(para('one', 'b1'), para('two', 'b2'), para('three', 'b3'));
    expect(diffDocs(d, d)).toEqual({ changes: [], unchanged: 3 });
  });

  it('handles two empty documents', () => {
    expect(diffDocs(doc(), doc())).toEqual({ changes: [], unchanged: 0 });
  });

  it('detects an added block at its position in the new document', () => {
    const from = doc(para('one', 'b1'));
    const to = doc(para('one', 'b1'), para('two', 'b2'));
    const result = diffDocs(from, to);
    expect(result.unchanged).toBe(1);
    expect(result.changes).toEqual([
      { kind: 'added', index: 1, block: { blockId: 'b2', type: 'paragraph', text: 'two' } },
    ]);
  });

  it('detects a removed block at its position in the old document', () => {
    const from = doc(para('one', 'b1'), para('gone', 'b2'));
    const to = doc(para('one', 'b1'));
    const result = diffDocs(from, to);
    expect(result.unchanged).toBe(1);
    expect(result.changes).toEqual([
      { kind: 'removed', index: 1, block: { blockId: 'b2', type: 'paragraph', text: 'gone' } },
    ]);
  });

  it('reports a text change with a word-level inline diff', () => {
    const from = doc(para('Hello world', 'b1'));
    const to = doc(para('Hello brave world', 'b1'));
    const result = diffDocs(from, to);
    expect(result.unchanged).toBe(0);
    expect(result.changes).toHaveLength(1);
    const entry = textOps(result.changes, 'b1');
    expect(entry.keys).toEqual(['text']);
    expect(entry.from).toBe(0);
    expect(entry.to).toBe(0);
    const inserted = (entry.textDiff ?? []).filter((op) => op.type === 'insert');
    expect(inserted.map((op) => op.text).join('')).toContain('brave');
    // The equal spans must still cover the untouched words.
    const equal = (entry.textDiff ?? []).filter((op) => op.type === 'equal');
    const equalText = equal.map((op) => op.text).join('');
    expect(equalText).toContain('world');
    // Rebuilding the new text from the ops must be lossless.
    const rebuilt = (entry.textDiff ?? [])
      .filter((op) => op.type !== 'delete')
      .map((op) => op.text)
      .join('');
    expect(rebuilt).toBe('Hello brave world');
  });

  it('reports a heading level change as an attribute key without text diff', () => {
    const from = doc(heading(2, 'Title', 'h1'));
    const to = doc(heading(3, 'Title', 'h1'));
    const entry = textOps(diffDocs(from, to).changes, 'h1');
    expect(entry.keys).toEqual(['heading.level']);
    expect(entry.textDiff).toBeUndefined();
  });

  it('reports a panel kind change as panel.kind', () => {
    const panel = (kind: string): JSONContent => ({
      type: 'panel',
      attrs: { kind },
      content: [para('body', 'p1')],
    });
    const result = diffDocs(doc(panel('info')), doc(panel('warning')));
    expect(result.changes).toHaveLength(1);
    const entry = result.changes[0]!;
    expect(entry.kind).toBe('changed');
    if (entry.kind === 'changed') {
      // Panels carry no blockId; they stay matched through the fallback.
      expect(entry.blockId).toBeNull();
      expect(entry.keys).toEqual(['panel.kind']);
    }
  });

  it('reports table cell content as table.cells without fake add/remove', () => {
    const from = doc(
      table([
        ['A1', 'B1'],
        ['A2', 'B2'],
      ]),
    );
    const to = doc(
      table([
        ['A1', 'B1x'],
        ['A2', 'B2'],
      ]),
    );
    const result = diffDocs(from, to);
    expect(result.unchanged).toBe(0);
    expect(result.changes).toHaveLength(1);
    const entry = result.changes[0]!;
    expect(entry.kind).toBe('changed');
    if (entry.kind === 'changed') {
      expect(entry.type).toBe('table');
      expect(entry.keys).toEqual(['table.cells']);
      expect(entry.blockId).toBeNull();
    }
  });

  it('marks a reordered unchanged block as moved with from/to', () => {
    const from = doc(para('A', 'x'), para('B', 'y'), para('C', 'z'));
    const to = doc(para('C', 'z'), para('A', 'x'), para('B', 'y'));
    const result = diffDocs(from, to);
    expect(result.unchanged).toBe(3);
    expect(result.changes).toEqual([
      { kind: 'moved', blockId: 'z', type: 'paragraph', from: 2, to: 0 },
    ]);
  });

  it('keeps blocks without a blockId matched across an inserted paragraph', () => {
    const from = doc(table([['A1']]), para('one', 'b1'), para('two', 'b2'));
    const to = doc(para('zero', 'b0'), table([['A1']]), para('one', 'b1'), para('two', 'b2'));
    const result = diffDocs(from, to);
    // The table survives via the position+type fallback; only b0 is added.
    expect(result.unchanged).toBe(3);
    expect(result.changes).toEqual([
      { kind: 'added', index: 0, block: { blockId: 'b0', type: 'paragraph', text: 'zero' } },
    ]);
  });

  it('collapses unchanged blocks around changes into one count', () => {
    const from = doc(para('1', 'a'), para('2', 'b'), para('3', 'c'), para('4', 'd'));
    const to = doc(para('1', 'a'), para('two', 'b'), para('3', 'c'), para('4', 'd'));
    const result = diffDocs(from, to);
    expect(result.unchanged).toBe(3);
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]!.kind).toBe('changed');
  });

  it('reports a marks-only change with the marks key', () => {
    const from = doc({
      type: 'paragraph',
      attrs: { blockId: 'b1' },
      content: [{ type: 'text', text: 'plain' }],
    });
    const to = doc({
      type: 'paragraph',
      attrs: { blockId: 'b1' },
      content: [{ type: 'text', text: 'plain', marks: [{ type: 'bold' }] }],
    });
    const entry = textOps(diffDocs(from, to).changes, 'b1');
    expect(entry.keys).toEqual(['marks']);
    expect(entry.textDiff).toBeUndefined();
  });

  it('reports a node type change with the type and new-attribute keys', () => {
    const from = doc(para('Topic', 'b1'));
    const to = doc(heading(2, 'Topic', 'b1'));
    const entry = textOps(diffDocs(from, to).changes, 'b1');
    expect(entry.keys).toEqual(['type', 'heading.level']);
  });

  it('keeps a table matched when its neighbour is removed', () => {
    const from = doc(para('drop', 'gone'), table([['A']]));
    const to = doc(table([['A']]));
    // The paragraph vanishes; the table stays matched via the fallback.
    const result = diffDocs(from, to);
    expect(result.unchanged).toBe(1);
    expect(result.changes).toEqual([
      { kind: 'removed', index: 0, block: { blockId: 'gone', type: 'paragraph', text: 'drop' } },
    ]);
  });
});

describe('blockText', () => {
  it('concatenates inline text and separates child blocks by newlines', () => {
    const list: JSONContent = {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }],
        },
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'second' }] }],
        },
      ],
    };
    expect(blockText(list)).toBe('first\nsecond');
    expect(blockText(para('a', undefined))).toBe('a');
    expect(
      blockText({
        type: 'paragraph',
        content: [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'text', text: 'b' }],
      }),
    ).toBe('a\nb');
  });
});
