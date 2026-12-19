// @vitest-environment jsdom
import type { Editor, JSONContent } from '@tiptap/core';
import { fireEvent, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PageEditor } from '../../src/web/editor/PageEditor';
import { installCleanup, renderWithProviders } from './helpers';

/**
 * Card L7 (docs/spec/10 §5): move a top-level block by holding the mouse
 * 1 s. Timer lift, cancel by movement before the lift, drop at the marked
 * gap in one transaction, Esc cancel, and the code-block selection guard.
 */

installCleanup();

// jsdom has no layout: stack the top-level blocks as fixed 300x20 rects
// from y = 0 and answer posAtCoords with a position inside the block whose
// band contains the y. The plugin's coordinate maths then runs for real on
// deterministic numbers.
const BLOCK_H = 20;

function fakeRect(y: number): DOMRect {
  return {
    x: 0,
    y,
    left: 0,
    top: y,
    right: 300,
    bottom: y + BLOCK_H,
    width: 300,
    height: BLOCK_H,
    toJSON: () => ({}),
  } as unknown as DOMRect;
}

function stubLayout(editor: Editor): void {
  const elements = Array.from(editor.view.dom.children) as HTMLElement[];
  elements.forEach((el, index) => {
    el.getBoundingClientRect = () => fakeRect(index * BLOCK_H);
  });
  vi.spyOn(editor.view, 'posAtCoords').mockImplementation((coords) => {
    const count = editor.state.doc.childCount;
    const band = Math.min(Math.max(Math.floor(coords.top / BLOCK_H), 0), count - 1);
    let pos = 1;
    for (let i = 0; i < band; i++) {
      pos += editor.state.doc.child(i).nodeSize;
    }
    return { pos, inside: -1, affinity: 0 };
  });
}

const textDoc = (...texts: string[]): JSONContent => ({
  type: 'doc',
  content: texts.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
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

// The editor surface keeps a trailing empty paragraph; shrink to `count`.
function trim(editor: Editor, count: number): void {
  const last = editor.state.doc.lastChild;
  if (last !== null && last.textContent === '' && editor.state.doc.childCount > count) {
    const size = editor.state.doc.content.size;
    editor.view.dispatch(editor.state.tr.delete(size - last.nodeSize, size));
  }
  expect(editor.state.doc.childCount).toBe(count);
}

const blockElements = (editor: Editor): HTMLElement[] =>
  Array.from(editor.view.dom.children) as HTMLElement[];

const texts = (editor: Editor): string[] => {
  const out: string[] = [];
  editor.state.doc.forEach((node) => out.push(node.textContent));
  return out;
};

afterEach(() => {
  vi.useRealTimers();
});

describe('long-press block drag (spec 10 §5)', () => {
  it('lifts the block after holding 1 s, marks the gap and clears the text selection', async () => {
    const editor = await renderEditor(textDoc('alpha', 'beta', 'gamma'));
    trim(editor, 3);
    stubLayout(editor);
    editor.commands.setTextSelection({ from: 2, to: 6 });
    expect(editor.state.selection.empty).toBe(false);

    vi.useFakeTimers();
    const first = blockElements(editor)[0] as HTMLElement;
    fireEvent.pointerDown(first, { clientX: 10, clientY: 5, button: 0 });
    // The outline fade starts immediately (transparent -> accent over 1 s).
    expect(first.classList.contains('block-hold')).toBe(true);
    expect(first.classList.contains('block-hold--active')).toBe(true);

    vi.advanceTimersByTime(999);
    expect(first.classList.contains('block-lift')).toBe(false);
    expect(document.querySelector('.block-ghost')).toBeNull();

    vi.advanceTimersByTime(1);
    expect(first.classList.contains('block-lift')).toBe(true);
    expect(first.classList.contains('block-hold')).toBe(false);
    const ghost = document.querySelector('.block-ghost');
    expect(ghost).not.toBeNull();
    expect(ghost?.textContent).toContain('alpha');
    expect(document.querySelector('.block-drop-line')).not.toBeNull();
    expect(editor.state.selection.empty).toBe(true);

    // Leave no session behind for the cleanup.
    fireEvent.keyDown(window, { key: 'Escape' });
  });

  it('cancels when the pointer moves more than 5 px before 1 s', async () => {
    const editor = await renderEditor(textDoc('alpha', 'beta', 'gamma'));
    trim(editor, 3);
    stubLayout(editor);

    vi.useFakeTimers();
    const first = blockElements(editor)[0] as HTMLElement;
    fireEvent.pointerDown(first, { clientX: 10, clientY: 5, button: 0 });
    expect(first.classList.contains('block-hold')).toBe(true);
    // 25 px of travel at 500 ms — the hold dies, normal selection rules.
    vi.advanceTimersByTime(500);
    fireEvent.pointerMove(window, { clientX: 10, clientY: 30 });
    expect(first.classList.contains('block-hold')).toBe(false);

    vi.advanceTimersByTime(1000);
    expect(first.classList.contains('block-lift')).toBe(false);
    expect(document.querySelector('.block-ghost')).toBeNull();
    fireEvent.pointerUp(window, { clientX: 10, clientY: 30 });
    expect(texts(editor)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('drops the lifted block at the marked gap in exactly one document-changing transaction', async () => {
    const editor = await renderEditor(textDoc('alpha', 'beta', 'gamma'));
    trim(editor, 3);
    stubLayout(editor);
    // A transaction counts as a document change when applying it swaps the
    // doc that is current at dispatch time (selection/meta transactions
    // keep the identical doc object).
    let docChanges = 0;
    const original = editor.view.dispatch.bind(editor.view);
    vi.spyOn(editor.view, 'dispatch').mockImplementation((tr) => {
      if (tr.doc !== editor.state.doc) {
        docChanges += 1;
      }
      original(tr);
    });

    vi.useFakeTimers();
    fireEvent.pointerDown(blockElements(editor)[0] as HTMLElement, {
      clientX: 10,
      clientY: 5,
      button: 0,
    });
    vi.advanceTimersByTime(1000);
    // Drag into the lower half of beta (band 20..40): gap after beta, the
    // insertion line sits on gamma's top edge.
    fireEvent.pointerMove(window, { clientX: 10, clientY: 35 });
    const line = document.querySelector('.block-drop-line') as HTMLElement;
    expect(line.style.display).not.toBe('none');
    expect(line.style.top).toBe('40px');
    expect(line.style.left).toBe('0px');
    expect(line.style.width).toBe('300px');

    fireEvent.pointerUp(window, { clientX: 10, clientY: 35 });
    expect(texts(editor)).toEqual(['beta', 'alpha', 'gamma']);
    // The move is one transaction (collaboration-safe as the grip drag);
    // the selection/grip-meta transactions leave the doc untouched.
    expect(docChanges).toBe(1);
    expect(document.querySelector('.block-ghost')).toBeNull();
    expect(document.querySelector('.block-drop-line')).toBeNull();
    expect(editor.view.dom.querySelectorAll('.block-lift')).toHaveLength(0);
  });

  it('cancels the lift on Escape without moving anything', async () => {
    const editor = await renderEditor(textDoc('alpha', 'beta', 'gamma'));
    trim(editor, 3);
    stubLayout(editor);

    vi.useFakeTimers();
    const first = blockElements(editor)[0] as HTMLElement;
    fireEvent.pointerDown(first, { clientX: 10, clientY: 5, button: 0 });
    vi.advanceTimersByTime(1000);
    expect(first.classList.contains('block-lift')).toBe(true);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(first.classList.contains('block-lift')).toBe(false);
    expect(document.querySelector('.block-ghost')).toBeNull();
    expect(document.querySelector('.block-drop-line')).toBeNull();

    // The session ended: releasing now drops nothing.
    fireEvent.pointerUp(window, { clientX: 10, clientY: 45 });
    expect(texts(editor)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('does not start the hold while a code block text selection is in progress', async () => {
    const editor = await renderEditor({
      type: 'doc',
      content: [
        { type: 'codeBlock', content: [{ type: 'text', text: 'const a = 1;' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'after' }] },
      ],
    });
    trim(editor, 2);
    stubLayout(editor);
    // A selection inside the code block (a text selection in progress).
    editor.commands.setTextSelection({ from: 3, to: 9 });

    vi.useFakeTimers();
    fireEvent.pointerDown(blockElements(editor)[0] as HTMLElement, {
      clientX: 10,
      clientY: 5,
      button: 0,
    });
    vi.advanceTimersByTime(1000);
    expect(blockElements(editor)[0]?.classList.contains('block-hold')).toBe(false);
    expect(document.querySelector('.block-ghost')).toBeNull();
    expect(texts(editor)).toEqual(['const a = 1;', 'after']);
  });
});
