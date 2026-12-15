// @vitest-environment jsdom
import { Editor, type JSONContent } from '@tiptap/core';
import { CellSelection } from '@tiptap/pm/tables';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { PageEditor, pageEditorExtensions } from '../../src/web/editor/PageEditor';
import { tableMenuItems } from '../../src/web/editor/table-menu';
import { PageContent } from '../../src/web/components/PageContent';
import { installCleanup, renderWithProviders } from './helpers';

/**
 * Tables (card 22, docs/spec/04): the menu commands against real documents,
 * the floating menu over the editor, the slash insert, Tab navigation and
 * the read-only rendering with wrapper and column widths.
 */

installCleanup();

// jsdom implements neither Range method; ProseMirror's coordsAtPos (used by
// the BubbleMenu anchor) calls both and accepts zero rects.
const zeroRect = {
  x: 0,
  y: 0,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  width: 0,
  height: 0,
  toJSON: () => ({}),
} as unknown as DOMRect;
Range.prototype.getClientRects ??= () =>
  ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => zeroRect;

// Tests build the translation function outside React; the typed i18next
// overloads do not model untyped test usage, hence the deliberate cast.
const t = ((key: string) => String(i18next.t(key))) as unknown as TFunction;

const editors: Editor[] = [];

afterEach(() => {
  while (editors.length > 0) {
    editors.pop()?.destroy();
  }
});

/** An editor with the full page-editor surface (shared schema, slash menu). */
function makeEditor(content?: JSONContent): Editor {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: pageEditorExtensions(t),
    content,
  });
  editors.push(editor);
  return editor;
}

/** One typed character: routes through ProseMirror's `handleTextInput` so
 * input rules and the slash suggestion fire exactly as during typing. */
function typeChar(editor: Editor, char: string): void {
  const { view } = editor;
  const { from, to } = view.state.selection;
  const handled =
    view.someProp('handleTextInput', (fn) => fn(view, from, to, char, () => view.state.tr)) ===
    true;
  if (!handled) {
    view.dispatch(view.state.tr.insertText(char));
  }
}

function typeStr(editor: Editor, text: string): void {
  for (const char of text) {
    typeChar(editor, char);
  }
}

function nodeNames(doc: JSONContent, acc: string[] = []): string[] {
  if (doc.type !== undefined) {
    acc.push(doc.type);
  }
  for (const child of doc.content ?? []) {
    nodeNames(child, acc);
  }
  return acc;
}

/** The first table of the document as JSON. */
function tableOf(doc: JSONContent): JSONContent {
  const table = (doc.content ?? []).find((node) => node.type === 'table');
  if (table === undefined) {
    throw new Error('document has no table');
  }
  return table;
}

function rowsOf(table: JSONContent): JSONContent[] {
  return table.content ?? [];
}

function cellTypes(row: JSONContent): string[] {
  return (row.content ?? []).map((cell) => String(cell.type));
}

/** Positions of every cell node (tableCell/tableHeader), in doc order. */
function cellPositions(editor: Editor): number[] {
  const positions: number[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'tableCell' || node.type.name === 'tableHeader') {
      positions.push(pos);
    }
  });
  return positions;
}

/** A fresh editor holding a 3×3 table with header row, cursor in the
 * first cell — the starting point of every command assertion. */
function editorWithTable(): Editor {
  const editor = makeEditor();
  editor.commands.insertTable({ rows: 3, cols: 3, withHeaderRow: true });
  return editor;
}

function menuItem(id: string) {
  const item = tableMenuItems(t).find((entry) => entry.id === id);
  if (item === undefined) {
    throw new Error(`menu item ${id} is missing`);
  }
  return item;
}

function selectCells(editor: Editor, first: number, second: number): void {
  const positions = cellPositions(editor);
  const anchor = positions[first];
  const head = positions[second];
  if (anchor === undefined || head === undefined) {
    throw new Error(`cell ${String(first)}/${String(second)} not found`);
  }
  editor.commands.command(({ tr, state }) => {
    tr.setSelection(CellSelection.create(state.doc, anchor, head));
    return true;
  });
}

describe('table menu commands (card 22)', () => {
  it('offers exactly the command set of the card', () => {
    expect(tableMenuItems(t).map((item) => item.id)).toEqual([
      'addRowAbove',
      'addRowBelow',
      'deleteRow',
      'addColumnLeft',
      'addColumnRight',
      'deleteColumn',
      'toggleHeaderRow',
      'mergeCells',
      'splitCell',
      'deleteTable',
    ]);
  });

  it('adds and deletes rows', () => {
    const above = editorWithTable();
    menuItem('addRowAbove').run(above);
    expect(rowsOf(tableOf(above.getJSON()))).toHaveLength(4);

    const below = editorWithTable();
    menuItem('addRowBelow').run(below);
    expect(rowsOf(tableOf(below.getJSON()))).toHaveLength(4);

    const removed = editorWithTable();
    menuItem('deleteRow').run(removed);
    expect(rowsOf(tableOf(removed.getJSON()))).toHaveLength(2);
  });

  it('adds and deletes columns', () => {
    const widths = (editor: Editor): number[] =>
      rowsOf(tableOf(editor.getJSON())).map((row) => (row.content ?? []).length);

    const left = editorWithTable();
    menuItem('addColumnLeft').run(left);
    expect(widths(left)).toEqual([4, 4, 4]);

    const right = editorWithTable();
    menuItem('addColumnRight').run(right);
    expect(widths(right)).toEqual([4, 4, 4]);

    const removed = editorWithTable();
    menuItem('deleteColumn').run(removed);
    expect(widths(removed)).toEqual([2, 2, 2]);
  });

  it('toggles the header row on and off', () => {
    const editor = editorWithTable();
    const firstRow = (): string[] => cellTypes(rowsOf(tableOf(editor.getJSON()))[0] as JSONContent);
    expect(firstRow()).toEqual(['tableHeader', 'tableHeader', 'tableHeader']);
    menuItem('toggleHeaderRow').run(editor);
    expect(firstRow()).toEqual(['tableCell', 'tableCell', 'tableCell']);
    menuItem('toggleHeaderRow').run(editor);
    expect(firstRow()).toEqual(['tableHeader', 'tableHeader', 'tableHeader']);
  });

  it('merges the selected cells and splits them again', () => {
    const editor = editorWithTable();
    selectCells(editor, 0, 1);
    menuItem('mergeCells').run(editor);
    const firstRow = rowsOf(tableOf(editor.getJSON()))[0] as JSONContent;
    const mergedCell = (firstRow.content ?? [])[0] as JSONContent;
    expect(mergedCell.attrs?.['colspan']).toBe(2);
    expect(cellTypes(firstRow)).toEqual(['tableHeader', 'tableHeader']);

    // Cursor inside the merged cell, then split.
    editor.commands.setTextSelection((cellPositions(editor)[0] as number) + 1);
    menuItem('splitCell').run(editor);
    expect(cellTypes(rowsOf(tableOf(editor.getJSON()))[0] as JSONContent)).toEqual([
      'tableHeader',
      'tableHeader',
      'tableHeader',
    ]);
  });

  it('deletes the whole table', () => {
    const editor = editorWithTable();
    menuItem('deleteTable').run(editor);
    expect(nodeNames(editor.getJSON())).not.toContain('table');
  });

  it('disables merge and split where they cannot apply', () => {
    const editor = editorWithTable();
    // Plain cursor in one cell: nothing to merge, nothing merged to split.
    expect(menuItem('mergeCells').enabled(editor)).toBe(false);
    expect(menuItem('splitCell').enabled(editor)).toBe(false);
    expect(menuItem('deleteTable').enabled(editor)).toBe(true);
    // A two-cell selection enables the merge; the merged cell enables split.
    selectCells(editor, 0, 1);
    expect(menuItem('mergeCells').enabled(editor)).toBe(true);
    menuItem('mergeCells').run(editor);
    editor.commands.setTextSelection((cellPositions(editor)[0] as number) + 1);
    expect(menuItem('splitCell').enabled(editor)).toBe(true);
  });
});

describe('table editing UX (card 22)', () => {
  const tableDoc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              {
                type: 'tableHeader',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Head' }] }],
              },
              {
                type: 'tableHeader',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }],
              },
            ],
          },
          {
            type: 'tableRow',
            content: [
              {
                type: 'tableCell',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }],
              },
              {
                type: 'tableCell',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }],
              },
            ],
          },
        ],
      },
    ],
  };

  it('moves the cursor with Tab and appends a row after the last cell', () => {
    const editor = editorWithTable();
    const positions = cellPositions(editor);
    editor.commands.setTextSelection((positions[0] as number) + 1);
    const first = editor.state.selection.from;

    fireEvent.keyDown(editor.view.dom, { key: 'Tab' });
    const afterTab = editor.state.selection.from;
    // The cursor left the first cell and sits in the second one, still in a
    // header cell.
    expect(afterTab).toBeGreaterThan(first);
    expect(afterTab).toBeGreaterThanOrEqual(positions[1] as number);
    expect(afterTab).toBeLessThan(positions[2] as number);
    expect(editor.isActive('tableHeader')).toBe(true);

    fireEvent.keyDown(editor.view.dom, { key: 'Tab', shiftKey: true });
    expect(editor.state.selection.from).toBeLessThan(afterTab);
    expect(editor.state.selection.from).toBeGreaterThanOrEqual(positions[0] as number);

    // Tab in the LAST cell of the table appends a row instead of failing.
    const lastCell = (cellPositions(editor).at(-1) as number) + 1;
    editor.commands.setTextSelection(lastCell);
    fireEvent.keyDown(editor.view.dom, { key: 'Tab' });
    expect(rowsOf(tableOf(editor.getJSON()))).toHaveLength(4);
  });

  it('shows the floating table menu in a table and adds a row on click', async () => {
    const holder: { editor: Editor | null } = { editor: null };
    renderWithProviders(
      <PageEditor
        content={tableDoc}
        onReady={(instance) => {
          holder.editor = instance;
        }}
      />,
    );
    await waitFor(() => expect(holder.editor).not.toBeNull());
    const instance = holder.editor as Editor;

    // Cursor in the first cell; a text selection there must NOT raise the
    // bubble toolbar (the table menu owns the floating slot in a table).
    const cell = (cellPositions(instance)[0] as number) + 1;
    instance.commands.setTextSelection({ from: cell + 1, to: cell + 4 });

    const menu = await screen.findByRole('toolbar', { name: t('editor:tableMenuLabel') });
    expect(document.querySelector('.bubble-toolbar')).toBeNull();
    // Merge cannot apply to a plain text selection inside one cell.
    const mergeButton = Array.from(menu.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === t('editor:mergeCells'),
    );
    expect(mergeButton?.hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: t('editor:addRowBelow') }));
    await waitFor(() => {
      expect(rowsOf(tableOf(instance.getJSON()))).toHaveLength(3);
    });
  });

  it('slash insert creates a 3×3 table with a header row', async () => {
    const editor = makeEditor();
    typeStr(editor, '/table');
    const popup = await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
    // U7: rows show title + hint, so the title element carries the label.
    // Since card 26 the query "/table" also matches "Table of contents".
    const titles = Array.from(popup.querySelectorAll('.slash-menu__title')).map(
      (button) => button.textContent,
    );
    expect(titles).toEqual([t('editor:table'), t('editor:toc')]);

    fireEvent.keyDown(editor.view.dom, { key: 'Enter' });
    await waitFor(() => expect(nodeNames(editor.getJSON())).toContain('table'));
    const rows = rowsOf(tableOf(editor.getJSON()));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(cellTypes(row)).toHaveLength(3);
    }
    expect(cellTypes(rows[0] as JSONContent)).toEqual([
      'tableHeader',
      'tableHeader',
      'tableHeader',
    ]);
  });
});

describe('table read view (card 22)', () => {
  it('renders the scroll wrapper, header cells and column widths', () => {
    const doc: JSONContent = {
      type: 'doc',
      content: [
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableHeader',
                  attrs: { colwidth: [120] },
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }],
                },
                {
                  type: 'tableHeader',
                  attrs: { colwidth: [180] },
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'B' }] }],
                },
              ],
            },
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableCell',
                  attrs: { colspan: 2, colwidth: [120, 180] },
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'merged' }] }],
                },
              ],
            },
          ],
        },
      ],
    };
    const { container } = render(<PageContent contentJson={JSON.stringify(doc)} />);
    expect(container.querySelector('div.tableWrapper table')).not.toBeNull();
    expect(container.querySelectorAll('th')).toHaveLength(2);
    // The colgroup built from the cells' colwidth attrs respects the widths.
    const widths = Array.from(container.querySelectorAll('col')).map((col) => col.style.width);
    expect(widths).toEqual(['120px', '180px']);
  });
});
