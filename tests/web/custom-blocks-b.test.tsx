// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PageContent } from '../../src/web/components/PageContent';
import { PageEditor } from '../../src/web/editor/PageEditor';
import { installCleanup, renderWithProviders } from './helpers';
import { finalIndexForDropGap, moveBlockTransaction } from '../../src/web/editor/block-move';

/**
 * Card 26 — custom blocks B in the web surfaces: the live `toc` list, the
 * lazily loaded mermaid preview (chunk, error path), the code block language
 * picker and the Alt+Shift+↑/↓ block move. The schema/Yjs side of the two
 * new nodes lives in `tests/shared/editor-custom-blocks-b.test.ts`.
 */

// The mermaid mock records WHEN the dynamic import ran, which is exactly the
// card's "chunk not imported when no mermaid node is present" assertion.
const mm = vi.hoisted(() => ({ loaded: false, fail: false }));
vi.mock('mermaid', () => {
  mm.loaded = true;
  return {
    default: {
      initialize: () => undefined,
      render: async () => {
        if (mm.fail) {
          throw new Error('Parse error on line 1');
        }
        return { svg: '<svg class="fake-diagram"></svg>', diagramType: 'flowchart' };
      },
    },
  };
});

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

const TOC_ID = '01927abf-0000-7000-8000-0000000000a0';
const H1_ID = '01927abf-0000-7000-8000-0000000000a1';
const H2_ID = '01927abf-0000-7000-8000-0000000000a2';
const H2B_ID = '01927abf-0000-7000-8000-0000000000a3';
const H3_ID = '01927abf-0000-7000-8000-0000000000a4';

const heading = (level: number, blockId: string, text: string): JSONContent => ({
  type: 'heading',
  attrs: { level, blockId },
  content: [{ type: 'text', text }],
});

const tocDoc = (): JSONContent => ({
  type: 'doc',
  content: [
    { type: 'toc', attrs: { blockId: TOC_ID } },
    heading(1, H1_ID, 'Start'),
    heading(2, H2_ID, 'Details'),
    heading(2, H2B_ID, 'More'),
    heading(3, H3_ID, 'Deep'),
    { type: 'paragraph', content: [{ type: 'text', text: 'Body' }] },
  ],
});

async function renderEditor(content: JSONContent): Promise<Editor> {
  const holder: { editor: Editor | null } = { editor: null };
  renderWithProviders(
    <PageEditor
      content={content}
      onReady={(instance) => {
        holder.editor = instance;
      }}
    />,
  );
  await waitFor(() => expect(holder.editor).not.toBeNull());
  return holder.editor as Editor;
}

beforeEach(() => {
  mm.fail = false;
});

describe('toc block (card 26)', () => {
  it('lists the headings in document order with #blockId links, nested', async () => {
    await renderEditor(tocDoc());
    await waitFor(() => {
      expect(document.querySelectorAll('.editor-toc__link').length).toBe(4);
    });
    const links = [...document.querySelectorAll('.editor-toc__link')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      `#${H1_ID}`,
      `#${H2_ID}`,
      `#${H2B_ID}`,
      `#${H3_ID}`,
    ]);
    expect(links.map((a) => a.textContent)).toEqual(['Start', 'Details', 'More', 'Deep']);
    // Nesting: the H2s live inside the H1 entry, the H3 inside the second H2.
    const topLevel = document.querySelectorAll('.editor-toc__list--level-1 > .editor-toc__item');
    expect(topLevel).toHaveLength(1);
    expect(
      topLevel[0]?.querySelectorAll('.editor-toc__list--level-2 > .editor-toc__item'),
    ).toHaveLength(2);
    const secondH2 = topLevel[0]?.querySelectorAll(
      '.editor-toc__list--level-2 > .editor-toc__item',
    )[1];
    expect(secondH2?.querySelector('.editor-toc__list--level-3 a')?.getAttribute('href')).toBe(
      `#${H3_ID}`,
    );
  });

  it('updates live when a heading appears', async () => {
    const editor = await renderEditor(tocDoc());
    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: 'heading',
      attrs: { level: 1 },
      content: [{ type: 'text', text: 'Fresh' }],
    });
    await waitFor(() => {
      const links = [...document.querySelectorAll('.editor-toc__link')];
      expect(links.map((a) => a.textContent)).toContain('Fresh');
      const fresh = links.find((a) => a.textContent === 'Fresh');
      // The blockId repair plugin gave the new heading an id to link to.
      expect(fresh?.getAttribute('href')).toMatch(/^#[0-9a-f-]{36}$/);
    });
  });
});

describe('mermaid block (card 26)', () => {
  it('loads the mermaid chunk only once a mermaid node appears', async () => {
    const editor = await renderEditor(tocDoc());
    // A rendered editor without any mermaid node never touched the chunk.
    await waitFor(() => expect(document.querySelector('.editor-toc__link')).not.toBeNull());
    expect(mm.loaded).toBe(false);

    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: 'mermaid',
      attrs: { code: 'graph TD; A-->B' },
    });
    // The edit-view preview renders debounced (500 ms), then the SVG shows.
    await waitFor(
      () => {
        expect(document.querySelector('.editor-mermaid__preview .fake-diagram')).not.toBeNull();
      },
      { timeout: 3000 },
    );
    expect(mm.loaded).toBe(true);
  });

  it('shows the i18n error message for a broken source instead of throwing', async () => {
    mm.fail = true;
    renderWithProviders(
      <PageContent
        contentJson={JSON.stringify({
          type: 'doc',
          content: [{ type: 'mermaid', attrs: { code: 'graph TD; >>>' } }],
        })}
      />,
    );
    // The read view renders without debounce; the message is the i18n text.
    await waitFor(() =>
      expect(document.querySelector('.editor-mermaid__error')?.textContent).toBe(
        'The diagram could not be rendered.',
      ),
    );
  });
});

describe('code block language picker (card 26)', () => {
  it('changing the language updates the language attr', async () => {
    const editor = await renderEditor({
      type: 'doc',
      content: [
        {
          type: 'codeBlock',
          attrs: { language: 'javascript' },
          content: [{ type: 'text', text: 'const a = 1;' }],
        },
      ],
    });
    await waitFor(() => expect(document.querySelector('.editor-code__language')).not.toBeNull());
    const select = document.querySelector('.editor-code__language') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'typescript' } });
    await waitFor(() => {
      const block = editor.getJSON().content?.[0];
      expect(block?.attrs?.['language']).toBe('typescript');
    });
    // The grammar arrived through the on-demand loader, so the code tag
    // carries the matching class.
    await waitFor(() =>
      expect(document.querySelector('.editor-code pre code')?.className).toContain(
        'language-typescript',
      ),
    );
  });
});

describe('block move keyboard alternative (card 26)', () => {
  // The editor surface keeps a trailing empty paragraph; only the named
  // blocks order the assertion.
  const topLevelTexts = (editor: Editor): string[] => {
    const texts: string[] = [];
    editor.state.doc.forEach((node) => {
      if (node.textContent !== '') {
        texts.push(node.textContent);
      }
    });
    return texts;
  };

  // Shrink the document to exactly the two named blocks so a downward move
  // aims at the final slot (review round 1: that slot was unreachable).
  const trimTrailingEmptyBlock = (editor: Editor): void => {
    const last = editor.state.doc.lastChild;
    if (last !== null && last.textContent === '' && editor.state.doc.childCount > 2) {
      const size = editor.state.doc.content.size;
      editor.view.dispatch(editor.state.tr.delete(size - last.nodeSize, size));
    }
    expect(editor.state.doc.childCount).toBe(2);
  };

  it('Alt+Shift+ArrowDown moves the current top-level block down', async () => {
    const editor = await renderEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'first' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'second' }] },
        heading(2, H1_ID, 'kept'),
      ],
    });
    editor.commands.setTextSelection(2);
    fireEvent.keyDown(editor.view.dom, {
      key: 'ArrowDown',
      altKey: true,
      shiftKey: true,
      cancelable: true,
    });
    await waitFor(() => expect(topLevelTexts(editor)).toEqual(['second', 'first', 'kept']));
    // And back up again.
    fireEvent.keyDown(editor.view.dom, {
      key: 'ArrowUp',
      altKey: true,
      shiftKey: true,
      cancelable: true,
    });
    await waitFor(() => expect(topLevelTexts(editor)).toEqual(['first', 'second', 'kept']));
  });

  it('Alt+Shift+ArrowDown moves a block into the FINAL slot ([A,B] -> [B,A])', async () => {
    // Review round 1: with exactly two blocks the keyboard move reported
    // "handled" but left the document unchanged, because the insertion
    // index childCount (append at the end) was clamped away.
    const editor = await renderEditor({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'alpha' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'omega' }] },
      ],
    });
    trimTrailingEmptyBlock(editor);
    editor.commands.setTextSelection(2);
    fireEvent.keyDown(editor.view.dom, {
      key: 'ArrowDown',
      altKey: true,
      shiftKey: true,
      cancelable: true,
    });
    await waitFor(() => expect(topLevelTexts(editor)).toEqual(['omega', 'alpha']));
  });
});

describe('moveBlockTransaction index semantics (card 26 review round)', () => {
  const textDoc = (...texts: string[]): JSONContent => ({
    type: 'doc',
    content: texts.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
  });

  it('moveBlockTransaction can insert at the post-delete childCount (last slot)', async () => {
    const editor = await renderEditor(textDoc('A', 'B', 'C'));
    const last = editor.state.doc.lastChild;
    if (last !== null && last.textContent === '' && editor.state.doc.childCount > 3) {
      const size = editor.state.doc.content.size;
      editor.view.dispatch(editor.state.tr.delete(size - last.nodeSize, size));
    }
    expect(editor.state.doc.childCount).toBe(3);
    // [A,B,C], move index 1 to the final index 2 -> [A,C,B].
    const tr = moveBlockTransaction(editor, 1, 2);
    if (tr === null) {
      throw new Error('expected a move transaction into the final slot');
    }
    editor.view.dispatch(tr);
    const texts: string[] = [];
    editor.state.doc.forEach((node) => texts.push(node.textContent));
    expect(texts).toEqual(['A', 'C', 'B']);
    // The index AFTER the last slot stays out of range (no-op contract).
    expect(moveBlockTransaction(editor, 0, editor.state.doc.childCount)).toBeNull();
  });

  it('a drop gap in the original document maps to the block-adjacent final index', () => {
    // Four blocks [A,B,C,D], gap indices as dropBlock computes them
    // (upper half of block i -> gap i, lower half -> gap i+1, doc end -> gap 4).
    // Dragging A (0) onto B's lower half (gap 2) lands DIRECTLY behind B.
    expect(finalIndexForDropGap(0, 2, 4)).toBe(1);
    // Dragging A onto the lower half of the LAST block (gap 4) appends at
    // the end (index 3) instead of stopping in front of it (round-1 defect).
    expect(finalIndexForDropGap(0, 4, 4)).toBe(3);
    // Dragging A onto B's upper half keeps its slot (no-op via moveBlockTransaction).
    expect(finalIndexForDropGap(0, 1, 4)).toBe(0);
    // Upward drags (block before the gap removed nothing left of it): D (3)
    // onto B's lower half (gap 2) lands directly behind B at index 2.
    expect(finalIndexForDropGap(3, 2, 4)).toBe(2);
    // Dropped into the very gap the block itself occupies -> same slot.
    expect(finalIndexForDropGap(1, 1, 4)).toBe(1);
  });
});
