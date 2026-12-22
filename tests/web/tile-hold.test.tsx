// @vitest-environment jsdom
import type { Editor, JSONContent } from '@tiptap/core';
import { fireEvent, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PageEditor } from '../../src/web/editor/PageEditor';
import { installCleanup, renderWithProviders } from './helpers';

/**
 * Card B3 (docs/spec/10 §5): hold the mouse 3 s on an object and it lifts
 * into a tile over a slot grid. Timer lift, cancel by movement before the
 * lift, drop into the nearest slot in one transaction, Esc cancel, and the
 * code-block selection guard. All overlays (fade, source, ghost, grid) are
 * body-level because y-prosemirror may replace the node DOM while holding.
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

const fades = (): HTMLElement[] => Array.from(document.querySelectorAll('.block-hold-fade'));

const tileState = (): { source: number; grid: number; slots: number; ghost: number } => ({
  source: document.querySelectorAll('.tile-source').length,
  grid: document.querySelectorAll('.tile-grid').length,
  slots: document.querySelectorAll('.tile-slot').length,
  ghost: document.querySelectorAll('.tile-ghost').length,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('tile hold interaction (spec 10 §5)', () => {
  it('lifts the object into a tile after holding 3 s and clears the text selection', async () => {
    const editor = await renderEditor(textDoc('alpha', 'beta', 'gamma'));
    trim(editor, 3);
    stubLayout(editor);
    editor.commands.setTextSelection({ from: 2, to: 6 });
    expect(editor.state.selection.empty).toBe(false);

    vi.useFakeTimers();
    fireEvent.pointerDown(blockElements(editor)[0] as HTMLElement, {
      clientX: 10,
      clientY: 5,
      button: 0,
    });
    // The outline fade is a body overlay from the first press (the node DOM
    // is unstable while holding — y-prosemirror may replace it at any time).
    expect(fades()).toHaveLength(1);

    vi.advanceTimersByTime(2999);
    expect(tileState()).toEqual({ source: 0, grid: 0, slots: 0, ghost: 0 });

    vi.advanceTimersByTime(1);
    // Three top-level blocks -> four gaps: before the first, two between,
    // after the last.
    expect(tileState()).toEqual({ source: 1, grid: 1, slots: 4, ghost: 1 });
    expect(document.querySelector('.tile-ghost')?.textContent).toContain('alpha');
    expect(editor.state.selection.empty).toBe(true);

    // Leave no session behind for the cleanup.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(tileState()).toEqual({ source: 0, grid: 0, slots: 0, ghost: 0 });
  });

  it('cancels when the pointer moves more than 5 px before 3 s', async () => {
    const editor = await renderEditor(textDoc('alpha', 'beta', 'gamma'));
    trim(editor, 3);
    stubLayout(editor);

    vi.useFakeTimers();
    fireEvent.pointerDown(blockElements(editor)[0] as HTMLElement, {
      clientX: 10,
      clientY: 5,
      button: 0,
    });
    expect(fades()).toHaveLength(1);
    // 25 px of travel at 500 ms — the hold dies, normal selection rules.
    vi.advanceTimersByTime(500);
    fireEvent.pointerMove(window, { clientX: 10, clientY: 30 });
    expect(fades()).toHaveLength(0);

    vi.advanceTimersByTime(3000);
    expect(tileState().ghost).toBe(0);
    fireEvent.pointerUp(window, { clientX: 10, clientY: 30 });
    expect(texts(editor)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('drops the lifted tile into the nearest slot in exactly one document-changing transaction', async () => {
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
    vi.advanceTimersByTime(3000);
    // Drag into the lower half of beta (band 20..40): the nearest slot band
    // is the gap after beta.
    fireEvent.pointerMove(window, { clientX: 10, clientY: 35 });
    expect(document.querySelectorAll('.tile-slot--active')).toHaveLength(1);

    fireEvent.pointerUp(window, { clientX: 10, clientY: 35 });
    expect(texts(editor)).toEqual(['beta', 'alpha', 'gamma']);
    // The move is one transaction (collaboration-safe as the grip drag);
    // the selection/meta transactions leave the doc untouched.
    expect(docChanges).toBe(1);
    expect(tileState()).toEqual({ source: 0, grid: 0, slots: 0, ghost: 0 });
  });

  it('cancels the lift on Escape without moving anything', async () => {
    const editor = await renderEditor(textDoc('alpha', 'beta', 'gamma'));
    trim(editor, 3);
    stubLayout(editor);

    vi.useFakeTimers();
    fireEvent.pointerDown(blockElements(editor)[0] as HTMLElement, {
      clientX: 10,
      clientY: 5,
      button: 0,
    });
    vi.advanceTimersByTime(3000);
    expect(tileState().ghost).toBe(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(tileState()).toEqual({ source: 0, grid: 0, slots: 0, ghost: 0 });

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
    vi.advanceTimersByTime(3000);
    expect(fades()).toHaveLength(0);
    expect(tileState().ghost).toBe(0);
    expect(texts(editor)).toEqual(['const a = 1;', 'after']);
  });
});
