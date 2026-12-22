// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { PageEditor, pageEditorExtensions } from '../../src/web/editor/PageEditor';
import { PageContent } from '../../src/web/components/PageContent';
import { installCleanup, renderWithProviders } from './helpers';

/**
 * Card 25 — custom blocks A in the editing web surface: slash insertion of
 * the three block families, the panel toolbar (kind switch, unwrap), the
 * status popover, the Enter-exits-the-panel rule and the read-view markup.
 * The schema side lives in `tests/shared/editor-schema.test.ts`, the Yjs
 * serialisation in `tests/shared/editor-custom-blocks.test.ts`.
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

/** All nodes of one type in document order. */
function collect(json: JSONContent, name: string): JSONContent[] {
  const found: JSONContent[] = [];
  const walk = (node: JSONContent): void => {
    if (node.type === name) {
      found.push(node);
    }
    for (const child of node.content ?? []) {
      walk(child);
    }
  };
  walk(json);
  return found;
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('slash menu inserts the custom blocks (card 25)', () => {
  const kinds = ['info', 'note', 'warning', 'success'] as const;

  for (const [index, kind] of kinds.entries()) {
    it(`inserts a ${kind} panel from the slash menu`, async () => {
      const editor = makeEditor();
      typeStr(editor, '/panel');
      const popup = await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
      // The filtered rows are the four kinds in menu order; walk to this one.
      for (let step = 0; step < index; step += 1) {
        fireEvent.keyDown(editor.view.dom, { key: 'ArrowDown' });
      }
      const rows = Array.from(popup.querySelectorAll('.slash-menu__title')).map(
        (el) => el.textContent,
      );
      expect(rows).toEqual([
        t('editor:panelInfo'),
        t('editor:panelNote'),
        t('editor:panelWarning'),
        t('editor:panelSuccess'),
      ]);
      fireEvent.keyDown(editor.view.dom, { key: 'Enter' });
      await waitFor(() => expect(nodeNames(editor.getJSON())).toContain('panel'));
      const [panel] = collect(editor.getJSON(), 'panel');
      expect(panel?.attrs).toMatchObject({ kind });
      // Fresh panels start with one empty paragraph (content `block+`).
      expect(panel?.content).toHaveLength(1);
      expect(panel?.content?.[0]?.type).toBe('paragraph');
      // The BlockId plugin adopts the new panel with a UUIDv7.
      expect(String(panel?.attrs?.['blockId'])).toMatch(UUID_V7);
    });
  }

  it('inserts a collapsible section with the caret in the summary', async () => {
    const editor = makeEditor();
    // Card U2 filters on the canonical id, so the keyword is "details".
    typeStr(editor, '/details');
    await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
    fireEvent.keyDown(editor.view.dom, { key: 'Enter' });
    await waitFor(() => expect(nodeNames(editor.getJSON())).toContain('details'));
    const doc = editor.getJSON();
    expect(nodeNames(doc)).toEqual(expect.arrayContaining(['detailsSummary', 'detailsContent']));
    const [details] = collect(doc, 'details');
    expect(details?.attrs).toMatchObject({ open: true });
    // The caret sits in the summary so the first keystrokes name the section.
    expect(editor.state.selection.$from.parent.type.name).toBe('detailsSummary');
  });

  it('inserts a status pill with placeholder text', async () => {
    const editor = makeEditor();
    typeStr(editor, '/status');
    await screen.findByRole('listbox', { name: t('editor:slashMenuLabel') });
    fireEvent.keyDown(editor.view.dom, { key: 'Enter' });
    await waitFor(() => expect(nodeNames(editor.getJSON())).toContain('status'));
    const [status] = collect(editor.getJSON(), 'status');
    expect(status?.attrs).toMatchObject({ text: t('editor:status'), color: 'grey' });
  });
});

const panelDoc = (kind: string, text: string): JSONContent => ({
  type: 'doc',
  content: [
    {
      type: 'panel',
      attrs: { kind },
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    },
  ],
});

describe('panel toolbar (card 25)', () => {
  async function renderPanelEditor(kind = 'info'): Promise<Editor> {
    const holder: { editor: Editor | null } = { editor: null };
    renderWithProviders(
      <PageEditor
        content={panelDoc(kind, 'inside')}
        onReady={(instance) => {
          holder.editor = instance;
        }}
      />,
    );
    await waitFor(() => expect(holder.editor).not.toBeNull());
    const editor = holder.editor as Editor;
    // Caret into the panel paragraph (doc > panel > paragraph).
    editor.commands.setTextSelection(3);
    await waitFor(() => expect(document.querySelector('.panel-menu')).not.toBeNull());
    return editor;
  }

  it('changes the kind of the panel under the caret', async () => {
    const editor = await renderPanelEditor();
    const success = document
      .querySelector('.panel-menu')
      ?.querySelector(`[aria-label="${t('editor:kindSuccess')}"]`);
    expect(success?.getAttribute('aria-pressed')).toBe('false');
    // The buttons keep the selection alive via mousedown.
    fireEvent.mouseDown(success as Element);
    await waitFor(() => {
      expect(collect(editor.getJSON(), 'panel')[0]?.attrs).toMatchObject({ kind: 'success' });
    });
  });

  it('unwraps the panel and keeps its content', async () => {
    const editor = await renderPanelEditor('warning');
    const remove = document
      .querySelector('.panel-menu')
      ?.querySelector(`[aria-label="${t('editor:removePanel')}"]`);
    fireEvent.mouseDown(remove as Element);
    await waitFor(() => {
      const doc = editor.getJSON();
      expect(nodeNames(doc)).not.toContain('panel');
      // The paragraph moved up instead of vanishing.
      expect(doc.content?.[0]).toMatchObject({
        type: 'paragraph',
        content: [{ type: 'text', text: 'inside' }],
      });
    });
  });
});

describe('status popover (card 25)', () => {
  async function renderStatusEditor(): Promise<{ editor: Editor; pill: Element }> {
    const holder: { editor: Editor | null } = { editor: null };
    const { container } = renderWithProviders(
      <PageEditor
        content={{
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Status: ' },
                { type: 'status', attrs: { text: 'Blocked', color: 'red' } },
              ],
            },
          ],
        }}
        onReady={(instance) => {
          holder.editor = instance;
        }}
      />,
    );
    await waitFor(() => expect(holder.editor).not.toBeNull());
    const pill = container.querySelector('.editor-status');
    expect(pill?.textContent).toBe('Blocked');
    expect(pill?.getAttribute('data-color')).toBe('red');
    return { editor: holder.editor as Editor, pill: pill as Element };
  }

  const statusAttrs = (editor: Editor): JSONContent['attrs'] =>
    collect(editor.getJSON(), 'status')[0]?.attrs;

  it('edits the text with the 30 character cap', async () => {
    const { editor, pill } = await renderStatusEditor();
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog', { name: t('editor:status') });
    const input = dialog.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('Blocked');
    expect(input.maxLength).toBe(30);
    fireEvent.change(input, { target: { value: 'Blocked by legal' } });
    await waitFor(() => {
      expect(statusAttrs(editor)).toMatchObject({ text: 'Blocked by legal' });
    });
    fireEvent.change(input, { target: { value: 'x'.repeat(40) } });
    await waitFor(() => {
      expect(String(statusAttrs(editor)?.['text'])).toHaveLength(30);
    });
  });

  it('switches the colour and closes', async () => {
    const { editor, pill } = await renderStatusEditor();
    fireEvent.click(pill);
    const dialog = await screen.findByRole('dialog', { name: t('editor:status') });
    const green = dialog.querySelector(`[aria-label="${t('editor:colorGreen')}"]`) as Element;
    expect(green.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(green);
    await waitFor(() => {
      expect(statusAttrs(editor)).toMatchObject({ color: 'green' });
    });
    fireEvent.click(dialog.querySelector(`[aria-label="${t('editor:done')}"]`) as Element);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Enter exits the panel (card 25)', () => {
  it('moves the caret out instead of growing the panel', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [
        {
          type: 'panel',
          attrs: { kind: 'info' },
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'keep' }] },
            { type: 'paragraph' },
          ],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'after' }] },
      ],
    });
    // Caret in the EMPTY LAST paragraph of the panel: the panel starts at 0,
    // its paragraph children span [1,7) and [7,9) — the caret is at 8.
    editor.commands.setTextSelection(8);
    fireEvent.keyDown(editor.view.dom, { key: 'Enter' });

    const doc = editor.getJSON();
    // A fresh paragraph was inserted AFTER the panel …
    expect(doc.content?.map((node) => node.type)).toEqual(['panel', 'paragraph', 'paragraph']);
    expect(doc.content?.[2]).toMatchObject({
      content: [{ type: 'text', text: 'after' }],
    });
    // … and the caret moved out of the panel into it.
    const { $from } = editor.state.selection;
    expect($from.depth).toBe(1);
    expect($from.parent.type.name).toBe('paragraph');
    expect($from.parentOffset).toBe(0);
  });

  it('a plain Enter inside a non-empty paragraph still splits', () => {
    const editor = makeEditor(panelDoc('info', 'keep'));
    editor.commands.setTextSelection(3);
    fireEvent.keyDown(editor.view.dom, { key: 'Enter' });
    const [panel] = collect(editor.getJSON(), 'panel');
    // The rule does not fire: the split paragraph stays inside the panel.
    expect(panel?.content ?? []).toHaveLength(2);
  });
});

describe('collapsible section while editing (card 25)', () => {
  it('mirrors a native toggle into the open attr', async () => {
    const holder: { editor: Editor | null } = { editor: null };
    const { container } = renderWithProviders(
      <PageEditor
        content={{
          type: 'doc',
          content: [
            {
              type: 'details',
              attrs: { open: false },
              content: [
                { type: 'detailsSummary', content: [{ type: 'text', text: 'More' }] },
                { type: 'detailsContent', content: [{ type: 'paragraph' }] },
              ],
            },
          ],
        }}
        onReady={(instance) => {
          holder.editor = instance;
        }}
      />,
    );
    await waitFor(() => expect(holder.editor).not.toBeNull());
    const editor = holder.editor as Editor;
    const details = container.querySelector('details.editor-details') as HTMLDetailsElement;
    expect(details.hasAttribute('open')).toBe(false);
    // A real summary activation flips `open` in the DOM and fires `toggle`
    // without a ProseMirror transaction — jsdom does neither on its own.
    details.open = true;
    details.dispatchEvent(new Event('toggle', { bubbles: true }));
    await waitFor(() => {
      expect(collect(editor.getJSON(), 'details')[0]?.attrs).toMatchObject({ open: true });
    });
  });
});

describe('read view renders the custom blocks (card 25)', () => {
  it('renders a native details, the kinded panel and the status pill', () => {
    const { container } = renderWithProviders(
      <PageContent
        contentJson={JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'panel',
              attrs: { kind: 'warning' },
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'Status: ' },
                    { type: 'status', attrs: { text: 'Blocked', color: 'red' } },
                  ],
                },
              ],
            },
            {
              type: 'details',
              attrs: { open: false },
              content: [
                { type: 'detailsSummary', content: [{ type: 'text', text: 'More' }] },
                {
                  type: 'detailsContent',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hidden' }] }],
                },
              ],
            },
            {
              type: 'details',
              attrs: { open: true },
              content: [
                { type: 'detailsSummary', content: [{ type: 'text', text: 'Shown' }] },
                { type: 'detailsContent', content: [{ type: 'paragraph' }] },
              ],
            },
          ],
        })}
      />,
    );

    const panel = container.querySelector('div.editor-panel');
    expect(panel?.getAttribute('data-kind')).toBe('warning');
    const status = panel?.querySelector('span.editor-status');
    expect(status?.getAttribute('data-color')).toBe('red');
    expect(status?.textContent).toBe('Blocked');

    const sections = container.querySelectorAll('details.editor-details');
    expect(sections).toHaveLength(2);
    // Stored closed stays closed, stored open stays open — the browser does
    // the collapsing from here, no JavaScript involved.
    expect(sections[0]?.hasAttribute('open')).toBe(false);
    expect(sections[0]?.querySelector('summary')?.textContent).toBe('More');
    expect(sections[0]?.querySelector('.editor-details__body')?.textContent).toBe('hidden');
    expect(sections[1]?.hasAttribute('open')).toBe(true);
  });
});
