import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import {
  finalIndexForDropGap,
  indexOfTopLevelChild,
  moveBlockTransaction,
  moveCurrentTopLevelBlock,
} from './block-move.js';

/**
 * Block drag handle (docs/spec/04 "Drag & drop": "Block handle — move block
 * within the page", card 26). A `⋮⋮` grip appears left of the top-level
 * block under the pointer while editing; dragging it re-inserts that block
 * at the drop position.
 *
 * Own ProseMirror plugin — `@tiptap/extension-drag-handle` is MIT as well,
 * but its current release hard-imports `@tiptap/y-tiptap` and
 * `@tiptap/extension-node-range`, a second Yjs/ProseMirror binding stack
 * that contradicts this project's y-prosemirror collaboration setup
 * (cards 23/24); pulling it in just for the grip would bundle a parallel
 * collab implementation. The keyboard alternative of the spec
 * (`Alt+Shift+Up/Down`) lives in `block-move.ts`.
 */

interface DragHandleState {
  /** Document position of the top-level block under the pointer. */
  hoverPos: number | null;
  /** Document position of the block currently being dragged. */
  fromPos: number | null;
}

interface DragHandleMeta {
  hoverPos?: number | null;
  fromPos?: number | null;
}

const dragKey = new PluginKey<DragHandleState>('blockDragHandle');

/** The grip glyph: two columns of three dots, per the card ("⋮⋮"). */
const GRIP = '⋮⋮';

/** Gap between the block's left edge and the grip. */
const HANDLE_GAP = 4;

function topLevelPosAt(view: EditorView, event: MouseEvent): number | null {
  if (!view.editable) {
    return null;
  }
  const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (coords === null) {
    return null;
  }
  const $pos = view.state.doc.resolve(coords.pos);
  // Only top-level blocks get a grip; pointer positions between blocks
  // (depth 0) resolve to nothing.
  return $pos.depth >= 1 ? $pos.before(1) : null;
}

export const BlockDragHandle = Extension.create<{ label: string }>({
  name: 'blockDragHandle',

  addOptions() {
    return { label: '' };
  },

  addKeyboardShortcuts() {
    return {
      'Alt-Shift-ArrowUp': () => moveCurrentTopLevelBlock(this.editor, -1),
      'Alt-Shift-ArrowDown': () => moveCurrentTopLevelBlock(this.editor, 1),
    };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    const label = this.options.label;
    return [
      new Plugin<DragHandleState>({
        key: dragKey,
        state: {
          init: () => ({ hoverPos: null, fromPos: null }),
          apply: (transaction, value) => {
            const meta = transaction.getMeta(dragKey) as DragHandleMeta | undefined;
            return meta === undefined ? value : { ...value, ...meta };
          },
        },
        props: {
          handleDOMEvents: {
            mousemove(view, event) {
              // While a drag is running the grip must not change target.
              const state = dragKey.getState(view.state);
              if (state?.fromPos !== null && state?.fromPos !== undefined) {
                return false;
              }
              const hoverPos = topLevelPosAt(view, event as MouseEvent);
              view.dispatch(view.state.tr.setMeta(dragKey, { hoverPos }));
              return false;
            },
            mouseleave(view) {
              view.dispatch(view.state.tr.setMeta(dragKey, { hoverPos: null }));
              return false;
            },
            dragover(view, event) {
              const state = dragKey.getState(view.state);
              if (state?.fromPos === null || state?.fromPos === undefined) {
                return false;
              }
              event.preventDefault();
              if (event.dataTransfer !== null) {
                event.dataTransfer.dropEffect = 'move';
              }
              return false;
            },
            drop(view, event) {
              const state = dragKey.getState(view.state);
              const fromPos = state?.fromPos;
              if (fromPos === null || fromPos === undefined) {
                return false;
              }
              event.preventDefault();
              dropBlock(editor, view, event as DragEvent, fromPos);
              view.dispatch(view.state.tr.setMeta(dragKey, { fromPos: null, hoverPos: null }));
              return true;
            },
            dragend(view) {
              view.dispatch(view.state.tr.setMeta(dragKey, { fromPos: null }));
              return false;
            },
          },
        },
        view: (view) => {
          const grip = document.createElement('div');
          grip.className = 'block-handle';
          grip.textContent = GRIP;
          grip.title = label;
          grip.setAttribute('aria-hidden', 'true');
          grip.draggable = true;
          grip.addEventListener('dragstart', (event) => {
            const dragEvent = event as DragEvent;
            const state = dragKey.getState(view.state);
            if (state?.hoverPos === null || state?.hoverPos === undefined) {
              dragEvent.preventDefault();
              return;
            }
            if (dragEvent.dataTransfer !== null) {
              dragEvent.dataTransfer.effectAllowed = 'move';
              // Firefox starts a drag only when some data is set.
              dragEvent.dataTransfer.setData('text/plain', 'moniki-block');
            }
            view.dispatch(view.state.tr.setMeta(dragKey, { fromPos: state.hoverPos }));
          });
          view.dom.parentElement?.appendChild(grip);
          const position = (_view: EditorView, state: EditorState): void => {
            const pluginState = dragKey.getState(state) as DragHandleState;
            const visible =
              view.editable &&
              pluginState.fromPos === null &&
              pluginState.hoverPos !== null &&
              editor.isEditable;
            if (!visible || pluginState.hoverPos === null) {
              grip.classList.remove('is-visible');
              return;
            }
            const target = view.nodeDOM(pluginState.hoverPos);
            if (!(target instanceof HTMLElement)) {
              grip.classList.remove('is-visible');
              return;
            }
            const rect = target.getBoundingClientRect();
            grip.style.position = 'fixed';
            grip.style.top = `${Math.round(rect.top)}px`;
            grip.style.left = `${Math.round(rect.left) - grip.offsetWidth - HANDLE_GAP}px`;
            grip.classList.add('is-visible');
          };
          return {
            update: position,
            destroy: () => grip.remove(),
          };
        },
      }),
    ];
  },
});

/** Resolve the drop target and move the dragged block there. */
function dropBlock(editor: Editor, view: EditorView, event: DragEvent, fromPos: number): void {
  const doc = view.state.doc;
  const fromIndex = indexOfTopLevelChild(doc, fromPos);
  if (fromIndex === null) {
    return;
  }
  const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (coords === null) {
    return;
  }
  const $pos = doc.resolve(coords.pos);
  let gapIndex: number;
  if ($pos.depth === 0) {
    // Dropped into the gap between blocks: the gap right there.
    gapIndex = $pos.index(0);
  } else {
    const currentIndex = $pos.index(0);
    const nodeStart = $pos.before(1);
    const element = view.nodeDOM(nodeStart);
    let afterMidpoint = false;
    if (element instanceof HTMLElement) {
      const rect = element.getBoundingClientRect();
      afterMidpoint = event.clientY > (rect.top + rect.bottom) / 2;
    } else {
      afterMidpoint = coords.pos > nodeStart;
    }
    // Upper half inserts before the hovered block, lower half after it.
    gapIndex = afterMidpoint ? currentIndex + 1 : currentIndex;
  }
  // Gaps are original-document coordinates; the move works with final
  // indices. finalIndexForDropGap adjusts for the removed block and caps at
  // `childCount - 1` — the confirmed "append at the end" limit (review
  // round 1: a drop into the lower half of the last block must land AFTER
  // it, e.g. [A,B,C] dropping A below C gives [B,C,A]).
  const tr = moveBlockTransaction(
    editor,
    fromIndex,
    finalIndexForDropGap(fromIndex, gapIndex, doc.childCount),
  );
  if (tr === null) {
    return;
  }
  view.dispatch(tr.scrollIntoView());
}
