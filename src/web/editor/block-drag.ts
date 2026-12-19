import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state';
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
 *
 * The same extension also carries the long-press drag of docs/spec/10 §5
 * (card L7): holding the mouse 1 s on a top-level block lifts it and drags
 * it through the same drop-gap move path, without touching the grip.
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

/**
 * Long-press drag (docs/spec/10 §5): hold duration until the block lifts.
 * The hold-outline fade in editor.css reads this value through the
 * `--block-hold-ms` custom property the plugin writes onto the block, so
 * the constant stays the single source of truth.
 */
export const LONG_PRESS_MS = 1000;

/** Pointer travel that counts as "moving more than 5 px" and cancels the hold. */
const HOLD_MOVE_LIMIT_PX = 5;

/** State classes written onto the block and the overlay elements. */
const HOLD_CLASS = 'block-hold';
const HOLD_ON_CLASS = 'block-hold--active';
const LIFT_CLASS = 'block-lift';
const GHOST_CLASS = 'block-ghost';
const DROP_LINE_CLASS = 'block-drop-line';
const DRAG_ROOT_CLASS = 'block-drag-source';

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

const longPressKey = new PluginKey('blockLongPress');

/** True while a text selection is in progress inside the code block that
 * starts at `blockPos` — the long press must not steal it (card L7). */
function selectingInCodeBlock(view: EditorView, blockPos: number): boolean {
  const { doc, selection } = view.state;
  const index = indexOfTopLevelChild(doc, blockPos);
  if (index === null || doc.child(index).type.name !== 'codeBlock') {
    return false;
  }
  return (
    selection instanceof TextSelection &&
    !selection.empty &&
    selection.$from.depth >= 1 &&
    selection.$from.before(1) === blockPos
  );
}

/** One running hold/lift; `null` means no long-press session. */
interface LongPressSession {
  lifted: boolean;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  blockPos: number;
  blockEl: HTMLElement;
  timer: number;
  ghost: HTMLElement | null;
  line: HTMLElement | null;
  offsetX: number;
  offsetY: number;
}

/**
 * Long-press block drag (docs/spec/10 §5, card L7). Pressing a top-level
 * block starts a hold; the outline fades in over `LONG_PRESS_MS`. Moving
 * more than 5 px or releasing before the timer ends cancels it and normal
 * text selection continues. At 1 s the block lifts (shadow class), a ghost
 * clone follows the pointer and a 2 px accent line marks the drop gap; the
 * text selection is cleared at that moment. Releasing drops through the
 * shared `dropBlock` path — one transaction, collaboration-safe exactly as
 * the grip drag — Esc cancels. The grip and the keyboard move are untouched.
 */
function createLongPressPlugin(editor: Editor): Plugin {
  return new Plugin({
    key: longPressKey,
    view(view) {
      let session: LongPressSession | null = null;

      const detachWindow = (): void => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', endSession);
        window.removeEventListener('keydown', onKeyDown);
      };

      const endSession = (): void => {
        if (session === null) {
          return;
        }
        const s = session;
        session = null;
        window.clearTimeout(s.timer);
        detachWindow();
        s.blockEl.classList.remove(HOLD_CLASS, HOLD_ON_CLASS, LIFT_CLASS);
        s.blockEl.style.removeProperty('--block-hold-ms');
        s.ghost?.remove();
        s.line?.remove();
        view.dom.classList.remove(DRAG_ROOT_CLASS);
        if (s.lifted && !view.isDestroyed) {
          // Release the grip plugin's drag suppression again.
          view.dispatch(view.state.tr.setMeta(dragKey, { fromPos: null }));
        }
      };

      /** Place the ghost and the insertion line at the current pointer. */
      const followPointer = (x: number, y: number): void => {
        if (session === null) {
          return;
        }
        const s = session;
        if (s.ghost !== null) {
          s.ghost.style.left = `${x - s.offsetX}px`;
          s.ghost.style.top = `${y - s.offsetY}px`;
        }
        if (s.line === null) {
          return;
        }
        const gapIndex = gapIndexAtPointer(view, { clientX: x, clientY: y });
        const blocks = view.dom.children;
        if (gapIndex === null || blocks.length === 0) {
          s.line.style.display = 'none';
          return;
        }
        const count = blocks.length;
        const anchor = (
          blocks[Math.min(gapIndex, count - 1)] as HTMLElement
        ).getBoundingClientRect();
        s.line.style.display = '';
        s.line.style.left = `${anchor.left}px`;
        s.line.style.width = `${anchor.width}px`;
        s.line.style.top = `${gapIndex < count ? anchor.top : anchor.bottom}px`;
      };

      const lift = (): void => {
        if (session === null || session.lifted) {
          return;
        }
        const s = session;
        s.lifted = true;
        // Clear any text selection as the lift starts, and set the grip
        // plugin's fromPos so its handle stays hidden during the drag.
        const tr = view.state.tr.setMeta(dragKey, { fromPos: s.blockPos });
        if (!view.state.selection.empty) {
          const coords = view.posAtCoords({ left: s.x, top: s.y });
          const at = Math.min(
            coords === null ? s.blockPos : coords.pos,
            view.state.doc.content.size,
          );
          tr.setSelection(TextSelection.near(view.state.doc.resolve(at)));
        }
        view.dispatch(tr);
        s.blockEl.classList.remove(HOLD_CLASS, HOLD_ON_CLASS);
        s.blockEl.classList.add(LIFT_CLASS);
        view.dom.classList.add(DRAG_ROOT_CLASS);
        const rect = s.blockEl.getBoundingClientRect();
        s.offsetX = s.x - rect.left;
        s.offsetY = s.y - rect.top;
        const ghost = s.blockEl.cloneNode(true) as HTMLElement;
        ghost.classList.add(GHOST_CLASS);
        ghost.removeAttribute('id');
        for (const withId of Array.from(ghost.querySelectorAll('[id]'))) {
          withId.removeAttribute('id');
        }
        ghost.setAttribute('contenteditable', 'false');
        ghost.setAttribute('aria-hidden', 'true');
        ghost.style.width = `${rect.width}px`;
        document.body.appendChild(ghost);
        s.ghost = ghost;
        const line = document.createElement('div');
        line.className = DROP_LINE_CLASS;
        line.setAttribute('aria-hidden', 'true');
        document.body.appendChild(line);
        s.line = line;
        followPointer(s.x, s.y);
      };

      const onPointerDown = (event: PointerEvent): void => {
        if (session !== null || event.button !== 0) {
          return;
        }
        const target = event.target as HTMLElement | null;
        if (
          target !== null &&
          target.closest('.block-handle, input, textarea, select, button') !== null
        ) {
          // The grip drags on its own; form controls keep their pointer.
          return;
        }
        const blockPos = topLevelPosAt(view, event);
        if (blockPos === null || selectingInCodeBlock(view, blockPos)) {
          return;
        }
        const blockEl = view.nodeDOM(blockPos);
        if (!(blockEl instanceof HTMLElement)) {
          return;
        }
        session = {
          lifted: false,
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          x: event.clientX,
          y: event.clientY,
          blockPos,
          blockEl,
          timer: 0,
          ghost: null,
          line: null,
          offsetX: 0,
          offsetY: 0,
        };
        // Fade the outline in over the hold: the first class frames the
        // transparent start color, the second switches to `accent` and the
        // CSS transition animates the change over exactly LONG_PRESS_MS.
        blockEl.style.setProperty('--block-hold-ms', `${LONG_PRESS_MS}ms`);
        blockEl.classList.add(HOLD_CLASS);
        void blockEl.offsetWidth; // commit the start frame before switching
        blockEl.classList.add(HOLD_ON_CLASS);
        session.timer = window.setTimeout(lift, LONG_PRESS_MS);
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', endSession);
        window.addEventListener('keydown', onKeyDown);
      };

      const onPointerMove = (event: PointerEvent): void => {
        if (session === null || event.pointerId !== session.pointerId) {
          return;
        }
        session.x = event.clientX;
        session.y = event.clientY;
        if (!session.lifted) {
          const dx = event.clientX - session.startX;
          const dy = event.clientY - session.startY;
          if (Math.hypot(dx, dy) > HOLD_MOVE_LIMIT_PX) {
            // Moving before 1 s: normal text selection continues.
            endSession();
          }
          return;
        }
        // Suppress native drag text-selection while the ghost follows.
        event.preventDefault();
        followPointer(event.clientX, event.clientY);
      };

      const onPointerUp = (event: PointerEvent): void => {
        if (session === null || event.pointerId !== session.pointerId) {
          return;
        }
        if (session.lifted) {
          dropBlock(editor, view, event, session.blockPos);
        }
        endSession();
      };

      const onKeyDown = (event: KeyboardEvent): void => {
        if (session !== null && session.lifted && event.key === 'Escape') {
          event.preventDefault();
          endSession();
        }
      };

      view.dom.addEventListener('pointerdown', onPointerDown);
      return {
        destroy: () => {
          view.dom.removeEventListener('pointerdown', onPointerDown);
          endSession();
        },
      };
    },
  });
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
      createLongPressPlugin(editor),
    ];
  },
});

/**
 * The drop gap the pointer currently marks, as a gap index of the ORIGINAL
 * document: gap g means "insert after the first g top-level blocks". A
 * position between blocks is that gap directly; on a block its upper/lower
 * half decides before/after. Shared by the grip drop and the long-press
 * drop (and its insertion line) so both mark exactly the same gap.
 */
function gapIndexAtPointer(
  view: EditorView,
  event: { clientX: number; clientY: number },
): number | null {
  const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (coords === null) {
    return null;
  }
  const $pos = view.state.doc.resolve(coords.pos);
  if ($pos.depth === 0) {
    // Pointer sits in the gap between blocks: the gap right there.
    return $pos.index(0);
  }
  const currentIndex = $pos.index(0);
  const nodeStart = $pos.before(1);
  const element = view.nodeDOM(nodeStart);
  if (element instanceof HTMLElement) {
    const rect = element.getBoundingClientRect();
    // Upper half inserts before the hovered block, lower half after it.
    return event.clientY > (rect.top + rect.bottom) / 2 ? currentIndex + 1 : currentIndex;
  }
  return coords.pos > nodeStart ? currentIndex + 1 : currentIndex;
}

/** Resolve the drop target and move the dragged block there. */
function dropBlock(
  editor: Editor,
  view: EditorView,
  event: { clientX: number; clientY: number },
  fromPos: number,
): void {
  const doc = view.state.doc;
  const fromIndex = indexOfTopLevelChild(doc, fromPos);
  if (fromIndex === null) {
    return;
  }
  const gapIndex = gapIndexAtPointer(view, event);
  if (gapIndex === null) {
    return;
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
