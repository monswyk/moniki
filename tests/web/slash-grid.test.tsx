// @vitest-environment jsdom
/**
 * Card U2 — the slash menu as a multi-column grid. Covers the three
 * behaviours the card names: grouping into the category columns (unit
 * level over slashItems and DOM level over the open popup), the live
 * keyword filter with empty categories hidden ("/tab" → the table alone),
 * and the 2D keyboard navigation (Up/Down inside a column, Left/Right
 * across columns, Enter inserts, Esc closes).
 */
import { Editor } from '@tiptap/core';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { pageEditorExtensions } from '../../src/web/editor/PageEditor';
import {
  filterSlashItems,
  groupSlashItems,
  slashItems,
  type SlashItem,
} from '../../src/web/editor/slash-menu';
import { installCleanup } from './helpers';

installCleanup();

// jsdom implements neither Range method; ProseMirror's coordsAtPos (used by
// the BubbleMenu anchor) calls both and accepts zero rects.
Range.prototype.getClientRects ??= () =>
  ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () =>
  ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    toJSON: () => ({}),
  }) as unknown as DOMRect;

// Tests build the translation function outside React; the typed i18next
// overloads do not model untyped test usage, hence the deliberate cast.
const t = ((key: string) => String(i18next.t(key))) as unknown as TFunction;

const editors: Editor[] = [];

afterEach(() => {
  while (editors.length > 0) {
    editors.pop()?.destroy();
  }
});

function makeEditor(): Editor {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({ element, extensions: pageEditorExtensions(t) });
  editors.push(editor);
  return editor;
}

/** One typed character: routes through ProseMirror's `handleTextInput` so
 * the slash suggestion fires exactly as during real typing. */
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

function nodeNames(doc: ReturnType<Editor['getJSON']>, acc: string[] = []): string[] {
  const record = doc as { type?: string; content?: Record<string, unknown>[] };
  if (record.type !== undefined) {
    acc.push(record.type);
  }
  for (const child of record.content ?? []) {
    nodeNames(child as ReturnType<Editor['getJSON']>, acc);
  }
  return acc;
}

const mediaStub = { pickImage: () => undefined, pickFile: () => undefined };

const ids = (items: SlashItem[]): string[] => items.map((item) => item.id);

describe('slash grid grouping (card U2)', () => {
  it('groups every entry into the category column and order of the card', () => {
    const columns = groupSlashItems(slashItems(t, mediaStub));
    expect(columns.map((column) => column.id)).toEqual([
      'text',
      'lists',
      'blocks',
      'panels',
      'media',
    ]);
    expect(columns.map((column) => ids(column.items))).toEqual([
      ['heading1', 'heading2', 'heading3', 'heading4', 'quote', 'codeBlock'],
      ['bulletList', 'orderedList', 'taskList'],
      ['table', 'twoColumn', 'toc', 'divider', 'details', 'mermaid', 'bpmn', 'status'],
      ['panelInfo', 'panelNote', 'panelWarning', 'panelSuccess'],
      ['image', 'file'],
    ]);
  });

  it('covers every offered entry exactly once (no entry may vanish)', () => {
    const offered = ids(slashItems(t, mediaStub)).sort();
    const grouped = groupSlashItems(slashItems(t, mediaStub)).flatMap((c) => ids(c.items));
    expect([...grouped].sort()).toEqual(offered);
    expect(new Set(grouped).size).toBe(grouped.length);
  });

  it('renders the category columns with headings around their rows', async () => {
    const editor = makeEditor();
    typeStr(editor, '/');
    const popup = await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
    const columns = Array.from(popup.querySelectorAll('.slash-menu__column'));
    // No media upload context in this editor: the Media column is absent.
    expect(columns.map((c) => c.getAttribute('data-slash-category'))).toEqual([
      'text',
      'lists',
      'blocks',
      'panels',
    ]);
    expect(
      Array.from(popup.querySelectorAll('.slash-menu__category')).map((h) => h.textContent),
    ).toEqual([
      t('editor:catText'),
      t('editor:catLists'),
      t('editor:catBlocks'),
      t('editor:catPanels'),
    ]);
    const titles = (column: Element): string[] =>
      Array.from(column.querySelectorAll('.slash-menu__title')).map((el) => el.textContent!);
    expect(titles(columns[0]!)).toEqual([
      t('editor:heading1'),
      t('editor:heading2'),
      t('editor:heading3'),
      t('editor:heading4'),
      t('editor:quote'),
      t('editor:codeBlock'),
    ]);
    expect(titles(columns[2]!)).toEqual([
      t('editor:table'),
      t('editor:twoColumn'),
      t('editor:toc'),
      t('editor:divider'),
      t('editor:details'),
      t('editor:mermaid'),
      t('editor:bpmn'),
      t('editor:status'),
    ]);
    // The hint moved into the row tooltip (card U2).
    const table = popup.querySelector('.slash-menu__column:nth-child(3) .slash-menu__item');
    expect(table?.getAttribute('title')).toBe(t('editor:hintTable'));
  });
});

describe('slash grid filtering (card U2)', () => {
  it('"/tab" answers with the table alone — the keyword id decides', () => {
    const items = slashItems(t, mediaStub);
    expect(ids(filterSlashItems(items, 'tab'))).toEqual(['table']);
    expect(ids(filterSlashItems(items, ''))).toEqual(ids(items));
  });

  it('hides empty categories while filtering', async () => {
    const editor = makeEditor();
    typeStr(editor, '/tab');
    const popup = await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
    const options = popup.querySelectorAll('.slash-menu__item');
    expect(options).toHaveLength(1);
    expect(options[0]?.querySelector('.slash-menu__title')?.textContent).toBe(t('editor:table'));
    expect(popup.querySelectorAll('.slash-menu__column')).toHaveLength(1);
    expect(popup.querySelector('.slash-menu__category')?.textContent).toBe(t('editor:catBlocks'));

    // A multi-category query keeps exactly the matching columns.
    // The suggestion resolves its item list asynchronously per keystroke;
    // wait for the resolved paint instead of racing it.
    typeChar(editor, 'l'); // "/tabl" → still only the table
    await waitFor(() => expect(popup.querySelectorAll('.slash-menu__item')).toHaveLength(1));
  });

  it('the panel query keeps a single compact Panels column', async () => {
    const editor = makeEditor();
    typeStr(editor, '/panel');
    const popup = await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
    const columns = popup.querySelectorAll('.slash-menu__column');
    expect(columns).toHaveLength(1);
    expect(columns[0]?.getAttribute('data-slash-category')).toBe('panels');
    expect(popup.querySelectorAll('.slash-menu__item')).toHaveLength(4);
  });
});

describe('slash grid keyboard navigation (card U2)', () => {
  async function open(): Promise<{ editor: Editor; popup: HTMLElement }> {
    const editor = makeEditor();
    typeStr(editor, '/');
    const popup = await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
    return { editor, popup };
  }

  function selectedTitle(popup: HTMLElement): string {
    const rows = Array.from(popup.querySelectorAll('[role="option"][aria-selected="true"]'));
    expect(rows).toHaveLength(1);
    return rows[0]!.querySelector('.slash-menu__title')!.textContent!;
  }

  it('moves in 2D: vertical inside the column, horizontal across columns', async () => {
    const { editor, popup } = await open();
    expect(selectedTitle(popup)).toBe(t('editor:heading1'));

    fireEvent.keyDown(editor.view.dom, { key: 'ArrowDown' });
    expect(selectedTitle(popup)).toBe(t('editor:heading2'));

    // Right crosses into the Lists column and keeps the row position.
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowRight' });
    expect(selectedTitle(popup)).toBe(t('editor:orderedList'));
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowRight' });
    expect(selectedTitle(popup)).toBe(t('editor:twoColumn'));
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowLeft' });
    expect(selectedTitle(popup)).toBe(t('editor:orderedList'));

    // Up stays inside the column and clamps at its top.
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowUp' });
    expect(selectedTitle(popup)).toBe(t('editor:bulletList'));
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowUp' });
    expect(selectedTitle(popup)).toBe(t('editor:bulletList'));
    // Left from the Lists row 0 lands on the Text column row 0.
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowLeft' });
    expect(selectedTitle(popup)).toBe(t('editor:heading1'));
    // Left at the grid's left edge is a no-op.
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowLeft' });
    expect(selectedTitle(popup)).toBe(t('editor:heading1'));
  });

  it('Enter inserts the selected entry of the cross-column position', async () => {
    const { editor, popup } = await open();
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowDown' });
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowRight' });
    expect(selectedTitle(popup)).toBe(t('editor:orderedList'));
    fireEvent.keyDown(editor.view.dom, { key: 'Enter' });
    await waitFor(() => expect(nodeNames(editor.getJSON())).toContain('orderedList'));
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it('Esc closes the grid without inserting', async () => {
    const { editor, popup } = await open();
    fireEvent.keyDown(editor.view.dom, { key: 'Escape' });
    await waitFor(() => expect(document.querySelector('[role="listbox"]')).toBeNull());
    expect(popup.isConnected).toBe(false);
    // The typed "/" stays in the document — nothing was inserted.
    const doc = editor.getJSON() as { content?: { content?: { text?: string }[] }[] };
    expect(doc.content?.[0]?.content?.[0]?.text).toBe('/');
  });
});
