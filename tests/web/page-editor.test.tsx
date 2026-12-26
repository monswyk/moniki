// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { PageEditor, pageEditorExtensions } from '../../src/web/editor/PageEditor';
import { filterSlashItems, slashItems } from '../../src/web/editor/slash-menu';
import { installCleanup, renderWithProviders } from './helpers';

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

/** One typed character: routes through ProseMirror's `handleTextInput` so the
 * markdown input rules fire exactly as during real typing; falls back to a
 * plain text transaction when no rule claimed the character. */
function typeChar(editor: Editor, char: string): void {
  const { view } = editor;
  const { from, to } = view.state.selection;
  // TipTap's rule handler claims the character only when a rule applies;
  // otherwise the test inserts it as a plain text transaction.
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

function nodeText(doc: JSONContent): string {
  if (doc.type === 'text') {
    return doc.text ?? '';
  }
  return (doc.content ?? []).map(nodeText).join('');
}

describe('PageEditor (card 20)', () => {
  it('marks the empty paragraph with the i18n placeholder', () => {
    const editor = makeEditor();
    const placeholder = editor.view.dom.querySelector('p[data-placeholder]');
    expect(placeholder?.getAttribute('data-placeholder')).toBe(t('editor:placeholder'));
  });

  it('slash menu filters while typing and inserts a heading on Enter', async () => {
    const editor = makeEditor();
    typeStr(editor, '/head');
    const popup = await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
    // U7: rows show title + hint, so the title element carries the label.
    const titles = Array.from(popup.querySelectorAll('.slash-menu__title')).map(
      (b) => b.textContent,
    );
    expect(titles).toEqual([
      t('editor:heading1'),
      t('editor:heading2'),
      t('editor:heading3'),
      t('editor:heading4'),
    ]);

    fireEvent.keyDown(editor.view.dom, { key: 'Enter' });

    await waitFor(() => {
      expect(nodeNames(editor.getJSON())).toContain('heading');
    });
    // The slash query is consumed, the popup is gone.
    expect(nodeText(editor.getJSON())).toBe('');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it('arrow keys move the selection in the slash menu', async () => {
    const editor = makeEditor();
    typeStr(editor, '/');
    const popup = await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
    const optionTitles = () =>
      Array.from(popup.querySelectorAll('button')).map((b) => b.getAttribute('aria-selected'));
    expect(optionTitles()[0]).toBe('true');
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowDown' });
    // paint() rebuilds the rows, so re-query instead of keeping node refs.
    expect(optionTitles()[0]).toBe('false');
    expect(optionTitles()[1]).toBe('true');
    // Escape closes without inserting anything.
    fireEvent.keyDown(editor.view.dom, { key: 'Escape' });
    await waitFor(() => expect(document.querySelector('[role="listbox"]')).toBeNull());
    expect(nodeText(editor.getJSON())).toBe('/');
  });

  it('markdown shortcuts create lists and a task item', async () => {
    const bullet = makeEditor();
    typeStr(bullet, '- ');
    await waitFor(() => expect(nodeNames(bullet.getJSON())).toContain('bulletList'));

    const ordered = makeEditor();
    typeStr(ordered, '1. ');
    await waitFor(() => expect(nodeNames(ordered.getJSON())).toContain('orderedList'));

    const task = makeEditor();
    typeStr(task, '[x] ');
    await waitFor(() => {
      expect(nodeNames(task.getJSON())).toContain('taskList');
      expect(nodeNames(task.getJSON())).toContain('taskItem');
    });
    const item = JSON.stringify(task.getJSON());
    expect(item).toContain('"checked":true');
  });

  it('markdown shortcuts create headings, quotes and dividers', async () => {
    const heading = makeEditor();
    typeStr(heading, '## ');
    await waitFor(() => {
      const doc = heading.getJSON();
      expect(nodeNames(doc)).toContain('heading');
      const h = JSON.stringify(doc);
      expect(h).toContain('"level":2');
    });

    const quote = makeEditor();
    typeStr(quote, '> ');
    await waitFor(() => expect(nodeNames(quote.getJSON())).toContain('blockquote'));

    const rule = makeEditor();
    typeStr(rule, '--- ');
    await waitFor(() => expect(nodeNames(rule.getJSON())).toContain('horizontalRule'));
  });

  it('every block of card 20, the card 22 table, the card 25 custom blocks and the card 26 blocks are offered', () => {
    const ids = slashItems(t).map((item) => item.id);
    expect(ids).toEqual([
      'heading1',
      'heading2',
      'heading3',
      'heading4',
      'bulletList',
      'orderedList',
      'taskList',
      'quote',
      'codeBlock',
      'divider',
      'table',
      'toc',
      'twoColumn',
      'panelInfo',
      'panelNote',
      'panelWarning',
      'panelSuccess',
      'mermaid',
      'bpmn',
      'details',
      'status',
    ]);
    expect(filterSlashItems(slashItems(t), 'div').map((i) => i.id)).toEqual(['divider']);
  });

  it('the bubble toolbar appears on a text selection and toggles bold', async () => {
    const holder: { editor: Editor | null } = { editor: null };
    renderWithProviders(
      <PageEditor
        content={{
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'release notes' }] }],
        }}
        onReady={(instance) => {
          holder.editor = instance;
        }}
      />,
    );
    await waitFor(() => expect(holder.editor).not.toBeNull());
    const instance = holder.editor as Editor;
    instance.commands.setTextSelection({ from: 1, to: 8 });

    await waitFor(() => expect(document.querySelector('.bubble-toolbar')).not.toBeNull());
    // U7 added the top toolbar, which carries a Bold button too — the click
    // must target the bubble's one.
    const bold = document
      .querySelector('.bubble-toolbar')
      ?.querySelector(`[aria-label="${t('editor:bold')}"]`);
    fireEvent.click(bold as Element);

    await waitFor(() => {
      expect(JSON.stringify(instance.getJSON())).toContain('"bold"');
    });
  });

  it('heading and paragraph shortcuts work while typing', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'focus topic' }] }],
    });
    editor.commands.setTextSelection(4);
    fireEvent.keyDown(editor.view.dom, { key: '1', ctrlKey: true, altKey: true });
    expect(nodeNames(editor.getJSON())).toContain('heading');

    fireEvent.keyDown(editor.view.dom, { key: '0', ctrlKey: true, altKey: true });
    expect(nodeNames(editor.getJSON())).not.toContain('heading');
  });
});
