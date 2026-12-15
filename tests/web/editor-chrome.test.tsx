// @vitest-environment jsdom
import type { Editor, JSONContent } from '@tiptap/core';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { PageEditor } from '../../src/web/editor/PageEditor';
import { installCleanup, renderWithProviders } from './helpers';

installCleanup();

// jsdom Range shims ProseMirror's coordsAtPos needs (see page-editor.test.tsx).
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

const t = (key: string): string => String(i18next.t(key));

const DOC: JSONContent = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'chrome probe' }] }],
};

const editors: Editor[] = [];

afterEach(() => {
  while (editors.length > 0) {
    editors.pop()?.destroy();
  }
});

function renderEditor(pageId?: string): Promise<{ editor: Editor }> {
  let resolveEditor: ((editor: Editor) => void) | null = null;
  const ready = new Promise<Editor>((resolve) => {
    resolveEditor = resolve;
  });
  renderWithProviders(
    <PageEditor
      content={DOC}
      pageId={pageId}
      onReady={(instance) => {
        editors.push(instance);
        resolveEditor?.(instance);
      }}
    />,
  );
  return ready.then((editor) => ({ editor }));
}

function typeStr(editor: Editor, text: string): void {
  for (const char of text) {
    const { view } = editor;
    const { from, to } = view.state.selection;
    const handled =
      view.someProp('handleTextInput', (fn) => fn(view, from, to, char, () => view.state.tr)) ===
      true;
    if (!handled) {
      view.dispatch(view.state.tr.insertText(char));
    }
  }
}

describe('Editor chrome (U7, Editor.dc.html)', () => {
  it('every top-toolbar button carries the screen aria-label', async () => {
    const { editor } = await renderEditor('p-1');
    expect(editor.isEditable).toBe(true);
    const toolbar = await screen.findByRole('toolbar', { name: t('editor:toolbarLabel') });
    const buttons = Array.from(toolbar.querySelectorAll('button'));
    // bold, italic, strike, bullet, ordered, task, table, image, code block.
    expect(buttons).toHaveLength(9);
    for (const button of buttons) {
      expect(button.getAttribute('aria-label')).toBeTruthy();
    }
    const labels = buttons.map((button) => button.getAttribute('aria-label'));
    expect(labels).toEqual([
      t('editor:bold'),
      t('editor:italic'),
      t('editor:strike'),
      t('editor:bulletList'),
      t('editor:orderedList'),
      t('editor:taskList'),
      t('editor:table'),
      t('editor:image'),
      t('editor:codeBlock'),
    ]);
    // The block-type select is named as well.
    expect(screen.getByRole('combobox', { name: t('editor:blockTypeLabel') })).toBeTruthy();
  });

  it('hides the image button without an upload context', async () => {
    const { editor } = await renderEditor();
    expect(editor.isEditable).toBe(true);
    const toolbar = await screen.findByRole('toolbar', { name: t('editor:toolbarLabel') });
    expect(Array.from(toolbar.querySelectorAll('button'))).toHaveLength(8);
    expect(screen.queryByRole('button', { name: t('editor:image') })).toBeNull();
  });

  it('the block select lists paragraph and the four heading levels', async () => {
    const { editor } = await renderEditor();
    const select = screen.getByRole('combobox', { name: t('editor:blockTypeLabel') });
    const options = Array.from((select as HTMLSelectElement).options).map((o) => o.textContent);
    expect(options).toEqual([
      t('editor:paragraph'),
      t('editor:heading1'),
      t('editor:heading2'),
      t('editor:heading3'),
      t('editor:heading4'),
    ]);
    // Switching to Heading 2 applies it to the cursor block.
    select.focus();
    fireEvent.change(select, { target: { value: 'h2' } });
    await waitFor(() => expect(editor.isActive('heading', { level: 2 })).toBe(true));
  });

  it('the slash menu marks exactly the selected option with aria-selected', async () => {
    const { editor } = await renderEditor();
    editor.commands.setTextSelection(1); // trigger condition: line start
    typeStr(editor, '/');
    const popup = await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
    const selectedTitles = () =>
      Array.from(popup.querySelectorAll('[role="option"][aria-selected="true"]')).map(
        (row) => row.querySelector('.slash-menu__title')?.textContent,
      );
    expect(selectedTitles()).toEqual([t('editor:heading1')]);
    // Rows carry the screen anatomy: icon tile, title and hint.
    const first = popup.querySelector('[role="option"]');
    expect(first?.querySelector('.slash-menu__tile svg')).toBeTruthy();
    expect(first?.querySelector('.slash-menu__hint')?.textContent).toBe(t('editor:hintHeading1'));
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowDown' });
    expect(selectedTitles()).toEqual([t('editor:heading2')]);
  });

  it('the bubble menu keeps accessible names on its 30 px buttons', async () => {
    const { editor } = await renderEditor();
    editor.commands.setTextSelection({ from: 1, to: 8 });
    const bubble = await screen.findByRole('toolbar', {
      name: t('editor:selectionToolbarLabel'),
    });
    for (const key of ['bold', 'italic', 'underline', 'strike', 'code', 'highlight', 'link']) {
      expect(bubble.querySelector(`[aria-label="${t(`editor:${key}`)}"]`)).toBeTruthy();
    }
  });
});
