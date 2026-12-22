// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { fireEvent, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { PageEditor, pageEditorExtensions } from '../../src/web/editor/PageEditor';
import { cleanPasteHtml } from '../../src/shared/editor/paste/cleanHtml.js';
import { installCleanup, renderWithProviders } from './helpers';

/**
 * Card U3 — the two columns block on the editing web surface: the slash
 * entry inserts the block with the caret in the left column, the node view
 * shows the empty-column placeholder, the context actions unwrap and delete,
 * and the Confluence importer maps two-cell layouts onto the block. The
 * schema, slot model and Markdown round trip live in
 * `tests/shared/columns-block.test.ts`; the pointer-driven tile moves in
 * `tests/e2e/two-columns.test.ts`.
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

function columnsDoc(): JSONContent {
  return {
    type: 'doc',
    content: [
      {
        type: 'columns',
        content: [
          {
            type: 'column',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'links' }] }],
          },
          {
            type: 'column',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'rechts' }] }],
          },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'danach' }] },
    ],
  };
}

describe('slash entry inserts the two columns block (card U3)', () => {
  it('inserts the block via the slash menu and types into the left column', async () => {
    const editor = makeEditor();
    typeStr(editor, '/two');
    const popup = await screen_find(editor, 'listbox');
    const titles = Array.from(popup.querySelectorAll('.slash-menu__title')).map(
      (el) => el.textContent,
    );
    expect(titles).toContain(t('editor:twoColumn'));
    fireEvent.keyDown(editor.view.dom, { key: 'Enter' });
    await waitFor(() => expect(collect(editor.getJSON(), 'columns').length).toBe(1));
    // The caret sits in the LEFT column so typing and "/" land there.
    const $from = editor.state.selection.$from;
    const ancestors = ((): string[] => {
      const names: string[] = [];
      for (let depth = 1; depth <= $from.depth; depth += 1) {
        names.push($from.node(depth).type.name);
      }
      return names;
    })();
    expect(ancestors[0]).toBe('columns');
    expect(ancestors[1]).toBe('column');
    expect($from.parentOffset).toBe(0);
    typeStr(editor, 'Hallo');
    const columns = collect(editor.getJSON(), 'columns')[0] as JSONContent;
    const left = (columns.content ?? [])[0] as JSONContent;
    expect(JSON.stringify(left)).toContain('Hallo');
    // Both columns exist and the empty right one carries a paragraph so the
    // placeholder (and typing) works there as well.
    const right = (columns.content ?? [])[1] as JSONContent;
    expect((right.content ?? []).map((block) => block.type)).toEqual(['paragraph']);
  });
});

async function screen_find(editor: Editor, role: string): Promise<Element> {
  const selector = `[role="${role}"]`;
  await waitFor(() => {
    const found = document.querySelector(selector);
    if (found === null) {
      throw new Error(`no ${role} yet`);
    }
  });
  void editor;
  return document.querySelector(selector) as Element;
}

describe('empty column placeholder (card U3)', () => {
  it('shows the placeholder text in empty columns only', async () => {
    const holder: { editor: Editor | null } = { editor: null };
    renderWithProviders(
      <PageEditor
        content={{
          type: 'doc',
          content: [
            {
              type: 'columns',
              content: [
                {
                  type: 'column',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'voll' }] }],
                },
                { type: 'column', content: [{ type: 'paragraph' }] },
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
    await waitFor(() =>
      expect(document.body.textContent).toContain(t('editor:columnsEmptyColumn')),
    );
    const placeholders = document.querySelectorAll('.editor-column__placeholder');
    expect(placeholders.length).toBe(1);
    // A filled column shows none; both columns render their markup.
    expect(document.querySelectorAll('.editor-column').length).toBe(2);
    expect(placeholders[0]?.parentElement?.classList.contains('editor-column')).toBe(true);
    // The placeholder never eats clicks: it is not editable content.
    expect(placeholders[0]?.getAttribute('contenteditable')).toBe('false');
    void editor;
  });
});

describe('columns context actions (card U3)', () => {
  async function renderColumnsEditor(): Promise<Editor> {
    const holder: { editor: Editor | null } = { editor: null };
    renderWithProviders(
      <PageEditor
        content={columnsDoc()}
        onReady={(instance) => {
          holder.editor = instance;
        }}
      />,
    );
    await waitFor(() => expect(holder.editor).not.toBeNull());
    const editor = holder.editor as Editor;
    // Caret into the left column paragraph (doc > columns > column > p).
    editor.commands.setTextSelection(3);
    await waitFor(() =>
      expect(document.querySelector(`[aria-label="${t('editor:columnsUnwrap')}"]`)).not.toBeNull(),
    );
    return editor;
  }

  it('unwraps back to a single column flow, left column first', async () => {
    const editor = await renderColumnsEditor();
    const unwrap = document.querySelector(`[aria-label="${t('editor:columnsUnwrap')}"]`) as Element;
    fireEvent.mouseDown(unwrap);
    await waitFor(() => {
      const doc = editor.getJSON();
      expect(collect(doc, 'columns')).toEqual([]);
      expect(collect(doc, 'column')).toEqual([]);
      // The editor assigns blockIds on the fly; compare structure + text.
      const blocks = (editor.getJSON() as JSONContent).content ?? [];
      expect(
        blocks.map((block) => [block.type, String(block.content?.[0]?.['text'] ?? '')]),
      ).toEqual([
        ['paragraph', 'links'],
        ['paragraph', 'rechts'],
        ['paragraph', 'danach'],
      ]);
    });
  });

  it('deletes the whole block as one object', async () => {
    const editor = await renderColumnsEditor();
    const remove = document.querySelector(`[aria-label="${t('editor:columnsDelete')}"]`) as Element;
    fireEvent.mouseDown(remove);
    await waitFor(() => {
      const doc = editor.getJSON() as JSONContent;
      expect(collect(doc, 'columns')).toEqual([]);
      expect(
        (doc.content ?? []).map((block) => [
          block.type,
          String(block.content?.[0]?.['text'] ?? ''),
        ]),
      ).toEqual([['paragraph', 'danach']]);
    });
  });
});

describe('Confluence two-column layouts map onto the block (card U3)', () => {
  it('maps a table.layout with two cells onto editor-columns', () => {
    const cleaned = cleanPasteHtml(
      '<table class="layout"><tbody><tr class="layout-tr">' +
        '<td class="layout-cell"><p>links</p></td>' +
        '<td class="layout-cell"><p>rechts</p></td>' +
        '</tr></tbody></table>',
    );
    expect(cleaned).toContain('class="editor-columns"');
    expect(cleaned).toContain('class="editor-column"');
    expect(cleaned).toContain('links');
    expect(cleaned).toContain('rechts');
    // No stray table markup survives the mapping.
    expect(cleaned).not.toContain('<table');
  });

  it('maps div.layout-section and keeps empty cells editable', () => {
    const cleaned = cleanPasteHtml(
      '<div class="layout-section"><div class="layout-cell"><p>A</p></div>' +
        '<div class="layout-cell"></div></div>',
    );
    expect(cleaned).toContain('class="editor-columns"');
    expect(cleaned).toContain('<p></p>');
  });

  it('leaves three-cell layouts to the generic table rules', () => {
    const cleaned = cleanPasteHtml(
      '<table class="layout"><tbody><tr>' +
        '<td class="layout-cell"><p>1</p></td>' +
        '<td class="layout-cell"><p>2</p></td>' +
        '<td class="layout-cell"><p>3</p></td>' +
        '</tr></tbody></table>',
    );
    expect(cleaned).not.toContain('editor-columns');
  });

  it('keeps editor-columns through a second cleaning pass (idempotent)', () => {
    const once = cleanPasteHtml(
      '<div class="editor-columns"><div class="editor-column"><p>x</p></div>' +
        '<div class="editor-column"><p>y</p></div></div>',
    );
    const twice = cleanPasteHtml(once);
    expect(twice).toBe(once);
    expect(twice).toContain('class="editor-columns"');
    expect(twice).toContain('class="editor-column"');
  });
});
