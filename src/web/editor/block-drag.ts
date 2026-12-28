/**
 * Tile drag for the editor (docs/spec/10 §5, card B3; grip per card 26).
 *
 * Two pointer affordances move ONE object onto ONE schema-valid slot:
 *
 * - Long press (3 s, ≤ 5 px travel): the object under the pointer — the
 *   innermost movable object at ANY depth (block-slots.ts) — lifts as a
 *   tile: accent box, radius, shadow. The page is underlaid with the slot
 *   grid: every gap the object may legally occupy is drawn as a dashed
 *   band (invalid gaps per schema never appear). Releasing snaps the object
 *   into the highlighted slot; Esc or releasing outside the page cancels.
 *   Moving more than 5 px before 3 s stays ordinary text selection.
 * - The ⋮⋮ grip (hover a block, grab): starts the SAME session immediately
 *   at the hovered object — grid, snapping and undo are identical.
 *
 * Root cause of the reported "grip drag does nothing" (card B3): the grip
 * lives OUTSIDE view.dom, so moving the pointer from the block onto the
 * grip fired `mouseleave` on view.dom, which nulled the hover state — the
 * grip vanished and the native dragstart handler refused to start without
 * a hover position. On top, the grip only ever knew TOP-LEVEL blocks. The
 * grip is now pointer-driven like the long press, keeps its anchor while
 * the pointer is on it, and resolves nested objects through block-slots.
 * Card B6 completed the picture: the hover also has to SURVIVE the real
 * pointer travel from the block text to the grip — the keep band between
 * grip and element (see THE GRIP HOVER below) — or flush-edge blocks lose
 * the grip in the corridor in front of them.
 *
 * Why not `@tiptap/extension-drag-handle`: MIT, yes, but its release
 * hard-imports `@tiptap/y-tiptap` plus `@tiptap/pm-node-pos-to-dom`, a
 * second Yjs/ProseMirror binding stack next to this project's
 * y-prosemirror setup from cards 23/24. Rejected in favour of this
 * self-contained plugin (docs/rules/hermes-rules.md rule h).
 *
 * Moves run as ONE transaction through `moveNodeToSlotTransaction`, so
 * Yjs sees one undoable change (one Cmd/Ctrl+Z) and collaborators receive
 * it through the normal sync path, exactly like the keyboard move.
 */
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import {
  moveNodeToSlotTransaction,
  objectRangeAtPos,
  validSlotsFor,
  type MoveSlot,
  type ObjectRange,
} from '../../shared/editor/block-slots';
import { moveCurrentTopLevelBlock } from './block-move';
import { ensureBlockIds } from '../../shared/editor/blockId.js';

interface DragHandleState {
  /** Document `from` position of the object under the pointer (any depth). */
  hoverPos: number | null;
  /** `from` position of the object of the running tile session. */
  fromPos: number | null;
}

interface DragHandleMeta {
  hoverPos?: number | null;
  fromPos?: number | null;
}

const dragKey = new PluginKey<DragHandleState>('blockDragHandle');

/** The grip glyph: two columns of three dots, per the card ("⋮⋮"). */
const GRIP = '⋮⋮';

/** Gap between the object's left edge and the grip. */
const HANDLE_GAP = 4;

/** Extra hit tolerance around the grip-keep band (card B6). */
const BAND_PAD = 4;

/**
 * Tile hold (docs/spec/10 §5, card B3): 3 s of stillness turn a press into
 * a tile. The fade-in in editor.css reads this value through the
 * `--block-hold-ms` custom property, so the constant is the single source
 * of truth.
 */
export const TILE_HOLD_MS = 3000;

/** Pointer travel that cancels the hold (ordinary text selection resumes). */
const HOLD_MOVE_LIMIT_PX = 5;

const FADE_CLASS = 'block-hold-fade';
const FADE_ON_CLASS = 'block-hold-fade--on';
const TILE_SOURCE_CLASS = 'tile-source';
const TILE_GRID_CLASS = 'tile-grid';
const TILE_SLOT_CLASS = 'tile-slot';
const TILE_SLOT_ACTIVE_CLASS = 'tile-slot--active';
const TILE_GHOST_CLASS = 'tile-ghost';
const DRAG_ROOT_CLASS = 'block-drag-source';

/** Band height of a drawn slot (matches .tile-slot in editor.css). */
const SLOT_BAND_PX = 12;

interface SlotVisual {
  slot: MoveSlot;
  el: HTMLElement;
  left: number;
  right: number;
  centerY: number;
}

interface TileSession {
  lifted: boolean;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  range: ObjectRange;
  blockEl: HTMLElement;
  timer: number;
  ghost: HTMLElement | null;
  grid: HTMLElement | null;
  slots: SlotVisual[];
  activeSlot: number;
  offsetX: number;
  offsetY: number;
  fade: HTMLElement | null;
  sourceEl: HTMLElement | null;
}

function isHtmlElement(node: Node | null | undefined): node is HTMLElement {
  return node instanceof HTMLElement;
}

/** The DOM element rendering the node that starts at `pos`. */
/** Card B3: ProseMirror rebuilds a block's DOM the moment its blockId
 * attribute is first assigned — which used to erase the hold/tile classes
 * added mid-press on freshly opened pages. Assign the missing ids BEFORE
 * styling the element, so the fade and tile survive the hold. */
function settleBlockIds(view: EditorView): void {
  const tr = view.state.tr;
  if (ensureBlockIds(tr)) {
    view.dispatch(tr);
  }
}

/** Keep the hold-fade overlay glued to the block being pressed. */
function positionFade(fade: HTMLElement, blockEl: HTMLElement): void {
  const rect = blockEl.getBoundingClientRect();
  fade.style.left = `${rect.left - 3}px`;
  fade.style.top = `${rect.top - 3}px`;
  fade.style.width = `${rect.width + 6}px`;
  fade.style.height = `${rect.height + 6}px`;
}

function elementForPos(view: EditorView, pos: number): HTMLElement | null {
  const direct = view.nodeDOM(pos);
  if (isHtmlElement(direct)) {
    return direct;
  }
  if (direct !== null && direct !== undefined && isHtmlElement(direct.parentElement)) {
    return direct.parentElement;
  }
  const fromCoords = view.domAtPos(pos).node;
  return isHtmlElement(fromCoords) ? fromCoords : fromCoords.parentElement;
}

/** True while a text selection is in progress inside a code block — the
 * tile hold must not steal it (card L7 heritage). */
function selectingInCodeBlock(view: EditorView, range: ObjectRange): boolean {
  if (range.typeName !== 'codeBlock') {
    return false;
  }
  const { selection } = view.state;
  return selection instanceof TextSelection && !selection.empty;
}

function createDragPlugin(label: string, addLabel: string): Plugin {
  return new Plugin<DragHandleState>({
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
        // Card B3: the tile drag owns the pointer. Browsers start native
        // text dragging a few pixels into a held press; ProseMirror's own
        // drop handling then moved content a SECOND time on release,
        // corrupting the document next to our snapped move. Native drag
        // never moves editor content here (files dropped from the OS
        // arrive via the drop event and stay handled).
        dragstart: () => true,
      },
    },
    view(view) {
      const grip = document.createElement('button');
      grip.type = 'button';
      grip.className = 'block-handle';
      grip.title = label;
      grip.setAttribute('aria-label', label);
      grip.setAttribute('aria-hidden', 'true');
      grip.setAttribute('tabindex', '-1');
      grip.textContent = GRIP;
      grip.draggable = false;
      grip.style.display = 'none';
      (view.dom.parentElement ?? document.body).appendChild(grip);

      // F3 (Editor.dc.html block hover): a "+" left of the grip opens the
      // slash menu for a NEW block after the hovered one. It shares the
      // grip's keep band (see inGripBand) so the hover survives the walk
      // from the text across both buttons (card B6 heritage).
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'block-add';
      addBtn.title = addLabel;
      addBtn.setAttribute('aria-label', addLabel);
      addBtn.setAttribute('tabindex', '-1');
      addBtn.draggable = false;
      addBtn.style.display = 'none';
      // Plus glyph, stroke geometry of the Editor.dc.html hover row.
      {
        const ns = 'http://www.w3.org/2000/svg';
        const plus = document.createElementNS(ns, 'svg');
        plus.setAttribute('width', '15');
        plus.setAttribute('height', '15');
        plus.setAttribute('viewBox', '0 0 24 24');
        plus.setAttribute('fill', 'none');
        plus.setAttribute('stroke', 'currentColor');
        plus.setAttribute('stroke-width', '2');
        plus.setAttribute('stroke-linecap', 'round');
        plus.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('d', 'M12 5v14M5 12h14');
        plus.appendChild(path);
        addBtn.appendChild(plus);
      }
      (view.dom.parentElement ?? document.body).appendChild(addBtn);

      // The soft row background of the hover (viewport geometry like the
      // grip overlays, pointer-transparent, below the text layer).
      const hoverBg = document.createElement('div');
      hoverBg.className = 'block-hover-bg';
      hoverBg.setAttribute('aria-hidden', 'true');
      hoverBg.style.display = 'none';
      (view.dom.parentElement ?? document.body).appendChild(hoverBg);

      /** The object the grip currently points at; kept while the pointer
       * is ON the grip — the heart of the card B3 grip bug fix. */
      let anchorRange: ObjectRange | null = null;

      let session: TileSession | null = null;

      const detachWindow = (): void => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('keydown', onKeyDown);
      };

      /** Nearest slot to the pointer; -1 when no slots are drawn. */
      const nearestSlot = (x: number, y: number): number => {
        if (session === null) {
          return -1;
        }
        let best = -1;
        let bestScore = Number.POSITIVE_INFINITY;
        session.slots.forEach((slotVisual, index) => {
          const pad = SLOT_BAND_PX; // generous hit area around the band
          const dx = Math.max(0, slotVisual.left - pad - x, x - slotVisual.right - pad);
          const dy = Math.max(0, slotVisual.centerY - pad - y, y - slotVisual.centerY - pad);
          const score = dx * dx + dy * dy;
          if (score < bestScore) {
            bestScore = score;
            best = index;
          }
        });
        return best;
      };

      const highlightSlot = (index: number): void => {
        if (session === null || session.activeSlot === index) {
          return;
        }
        session.slots.forEach((slotVisual, i) => {
          slotVisual.el.classList.toggle(TILE_SLOT_ACTIVE_CLASS, i === index);
        });
        session.activeSlot = index;
      };

      /** Build the slot grid: one dashed band per schema-valid gap. */
      const buildGrid = (s: TileSession): void => {
        const grid = document.createElement('div');
        grid.className = TILE_GRID_CLASS;
        grid.setAttribute('aria-hidden', 'true');
        document.body.appendChild(grid);
        s.grid = grid;
        const doc = view.state.doc;
        for (const slot of validSlotsFor(doc, s.range)) {
          const parentEl = slot.parentDepth === 0 ? view.dom : elementForPos(view, slot.parentPos);
          if (parentEl === null) {
            continue;
          }
          const parent = slot.parentDepth === 0 ? doc : doc.nodeAt(slot.parentPos);
          const childCount = parent?.childCount ?? 0;
          const parentRect = parentEl.getBoundingClientRect();
          let left = parentRect.left + 12;
          let right = parentRect.right - 12;
          let centerY = parentRect.top + SLOT_BAND_PX / 2;
          // Anchor element for the band: the object AFTER the gap, the
          // last one for the after-last slot, none when empty.
          if (childCount > 0) {
            const anchorChild = slot.gapIndex < childCount ? slot.gapIndex : childCount - 1;
            let anchorPos = slot.parentDepth === 0 ? 0 : slot.parentPos + 1;
            for (let i = 0; i < anchorChild; i += 1) {
              anchorPos += parent!.child(i).nodeSize;
            }
            const anchorRect = elementForPos(view, anchorPos)?.getBoundingClientRect();
            if (anchorRect !== undefined) {
              left = Math.max(parentRect.left + 4, anchorRect.left - 8);
              right = Math.min(parentRect.right - 4, anchorRect.right + 8);
              centerY =
                slot.gapIndex < childCount
                  ? anchorRect.top - SLOT_BAND_PX / 2
                  : anchorRect.bottom - SLOT_BAND_PX / 2;
            }
          }
          const band = document.createElement('div');
          band.className = TILE_SLOT_CLASS;
          band.dataset.slotType = slot.parentType;
          band.dataset.slotGap = String(slot.gapIndex);
          band.style.left = `${left}px`;
          band.style.width = `${Math.max(right - left, 40)}px`;
          band.style.top = `${centerY - SLOT_BAND_PX / 2}px`;
          grid.appendChild(band);
          s.slots.push({ slot, el: band, left, right, centerY });
        }
      };

      const lift = (): void => {
        if (session === null) {
          return;
        }
        const s = session;
        s.lifted = true;
        // The tile takes the pointer — any text selection is cleared (spec §5).
        if (!view.state.selection.empty) {
          view.dispatch(view.state.tr.setSelection(TextSelection.atStart(view.state.doc)));
        }
        view.dispatch(view.state.tr.setMeta(dragKey, { fromPos: s.range.from }));
        s.fade?.remove();
        s.fade = null;
        // The block-Id settling (or any remote echo while the button was held)
        // can replace the element captured at pointerdown — so the tile box is
        // a fixed OVERLAY in body (like the hold fade), never a class on a
        // ProseMirror-managed element; only its GEOMETRY re-reads the current
        // DOM each tick.
        const sourceEl = document.createElement('div');
        sourceEl.className = TILE_SOURCE_CLASS;
        document.body.appendChild(sourceEl);
        s.sourceEl = sourceEl;
        view.dom.classList.add(DRAG_ROOT_CLASS);
        s.blockEl = elementForPos(view, s.range.from) ?? s.blockEl;
        const rect = s.blockEl.getBoundingClientRect();
        sourceEl.style.left = `${rect.left - 2}px`;
        sourceEl.style.top = `${rect.top - 2}px`;
        sourceEl.style.width = `${rect.width + 4}px`;
        sourceEl.style.height = `${rect.height + 4}px`;
        s.offsetX = s.x - rect.left;
        s.offsetY = s.y - rect.top;
        const ghost = s.blockEl.cloneNode(true) as HTMLElement;
        ghost.classList.add(TILE_GHOST_CLASS);
        ghost.style.width = `${rect.width}px`;
        ghost.style.left = `${rect.left}px`;
        ghost.style.top = `${rect.top}px`;
        document.body.appendChild(ghost);
        s.ghost = ghost;
        buildGrid(s);
        highlightSlot(nearestSlot(s.x, s.y));
      };

      const endSession = (): void => {
        if (session === null) {
          return;
        }
        const s = session;
        session = null;
        window.clearTimeout(s.timer);
        detachWindow();
        s.sourceEl?.remove();
        s.sourceEl = null;
        s.fade?.remove();
        s.fade = null;
        s.ghost?.remove();
        s.grid?.remove();
        view.dom.classList.remove(DRAG_ROOT_CLASS);
        if (s.lifted && !view.isDestroyed) {
          view.dispatch(view.state.tr.setMeta(dragKey, { fromPos: null }));
        }
      };

      /** Releasing left of the page column, right of it or above it
       * cancels; releasing below the last object drops into the
       * after-last slot (the pointer is still "over the page"). */
      const releaseOutsidePage = (x: number, y: number): boolean => {
        const pageEl = view.dom.parentElement;
        if (pageEl === null) {
          return false;
        }
        const rect = pageEl.getBoundingClientRect();
        return x < rect.left - 24 || x > rect.right + 24 || y < rect.top - 24;
      };

      const commitDrop = (s: TileSession): void => {
        const slotVisual = s.activeSlot >= 0 ? s.slots[s.activeSlot] : undefined;
        if (slotVisual === undefined) {
          return;
        }
        const tr = moveNodeToSlotTransaction(view.state, s.range, slotVisual.slot);
        if (tr !== null) {
          view.dispatch(tr.scrollIntoView());
        }
      };

      const startSession = (
        event: PointerEvent,
        range: ObjectRange,
        blockEl: HTMLElement,
        immediate: boolean,
      ): void => {
        session = {
          lifted: false,
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          x: event.clientX,
          y: event.clientY,
          range,
          blockEl,
          timer: immediate ? 0 : window.setTimeout(lift, TILE_HOLD_MS),
          ghost: null,
          grid: null,
          slots: [],
          activeSlot: -1,
          offsetX: 0,
          offsetY: 0,
          fade: null,
          sourceEl: null,
        };
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerCancel);
        window.addEventListener('keydown', onKeyDown);
        if (immediate) {
          lift();
        } else {
          // The fade is an overlay, not a class on the block: ProseMirror
          // rebuilds a node's DOM the moment a blockId attribute lands
          // (including the Yjs echo of our own settle), which erased the
          // class mid-press. A body-level overlay survives every rebuild.
          const fade = document.createElement('div');
          fade.className = FADE_CLASS;
          fade.style.setProperty('--block-hold-ms', `${TILE_HOLD_MS}ms`);
          positionFade(fade, blockEl);
          document.body.appendChild(fade);
          session.fade = fade;
          void fade.offsetWidth; // force reflow so the fade transition starts
          fade.classList.add(FADE_ON_CLASS);
        }
      };

      const onPointerMove = (event: PointerEvent): void => {
        if (session === null || event.pointerId !== session.pointerId) {
          return;
        }
        const s = session;
        s.x = event.clientX;
        s.y = event.clientY;
        if (!s.lifted && s.fade !== null) {
          positionFade(s.fade, s.blockEl);
        }
        if (!s.lifted) {
          const travel = Math.hypot(event.clientX - s.startX, event.clientY - s.startY);
          if (travel > HOLD_MOVE_LIMIT_PX) {
            // Ordinary text selection wins before the 3 s (spec §5).
            endSession();
          }
          return;
        }
        if (s.ghost !== null) {
          s.ghost.style.left = `${event.clientX - s.offsetX}px`;
          s.ghost.style.top = `${event.clientY - s.offsetY}px`;
        }
        if (s.sourceEl !== null) {
          s.blockEl = elementForPos(view, s.range.from) ?? s.blockEl;
          const r = s.blockEl.getBoundingClientRect();
          s.sourceEl.style.left = `${r.left - 2}px`;
          s.sourceEl.style.top = `${r.top - 2}px`;
          s.sourceEl.style.width = `${r.width + 4}px`;
          s.sourceEl.style.height = `${r.height + 4}px`;
        }
        highlightSlot(nearestSlot(event.clientX, event.clientY));
      };

      const onPointerUp = (event: PointerEvent): void => {
        if (session === null || event.pointerId !== session.pointerId) {
          return;
        }
        const s = session;
        if (s.lifted && !releaseOutsidePage(event.clientX, event.clientY)) {
          commitDrop(s);
        }
        endSession();
      };

      const onPointerCancel = (): void => {
        endSession();
      };

      const onKeyDown = (event: KeyboardEvent): void => {
        if (session !== null && session.lifted && event.key === 'Escape') {
          event.preventDefault();
          endSession();
        }
      };

      const onPointerDown = (event: PointerEvent): void => {
        if (
          session !== null ||
          event.button !== 0 ||
          !view.editable ||
          (event.target as HTMLElement).closest?.('.block-handle, input, textarea, select, button')
        ) {
          return;
        }
        const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
        if (coords === null) {
          return;
        }
        const range = objectRangeAtPos(view.state.doc, coords.pos);
        if (range === null || selectingInCodeBlock(view, range)) {
          return;
        }
        settleBlockIds(view);
        const blockEl = elementForPos(view, range.from);
        if (blockEl === null) {
          return;
        }
        startSession(event, range, blockEl, false);
      };

      // Grip: grabbing starts the SAME session at once (spec §5), anchored
      // on the hovered object — which survives the pointer crossing onto
      // the grip itself.
      const onGripPointerDown = (event: PointerEvent): void => {
        if (session !== null || event.button !== 0 || anchorRange === null || !view.editable) {
          return;
        }
        event.preventDefault();
        settleBlockIds(view);
        const blockEl = elementForPos(view, anchorRange.from);
        if (blockEl === null) {
          return;
        }
        startSession(event, anchorRange, blockEl, true);
      };
      grip.addEventListener('pointerdown', onGripPointerDown);

      // "+" (F3, hover row of Editor.dc.html): insert an empty block after
      // the hovered one and TYPE the "/" there — the exact trigger the
      // slash menu's suggestion plugin reacts to when a user types it.
      const onAddClick = (): void => {
        if (session !== null || anchorRange === null || !view.editable) {
          return;
        }
        const $pos = view.state.doc.resolve(anchorRange.from);
        const topFrom = $pos.depth === 0 ? anchorRange.from : $pos.before(1);
        const topNode = view.state.doc.nodeAt(topFrom);
        const paraType = view.state.schema.nodes.paragraph;
        if (topNode === null || paraType === undefined || paraType === null) {
          return;
        }
        const insertAt = topFrom + topNode.nodeSize;
        const fresh = paraType.createAndFill();
        if (fresh === null) {
          return;
        }
        let tr = view.state.tr.insert(insertAt, fresh);
        tr = tr.insertText('/', insertAt + 1);
        tr.setSelection(TextSelection.create(tr.doc, insertAt + 2));
        view.dispatch(tr.scrollIntoView());
        view.focus();
      };
      addBtn.addEventListener('pointerdown', (event) => {
        event.preventDefault(); // the hover row never eats the selection
      });
      addBtn.addEventListener('click', onAddClick);

      // THE GRIP HOVER (cards B3 + B6): the grip lives OUTSIDE view.dom (in
      // its parent container, to the left of the block). B3 moved hover
      // tracking from view.dom onto the CONTAINER that spans block and grip.
      // B6 found the rest: for a block that sits flush against the
      // container's left edge, the few pixels between the block and its grip
      // belong to the surrounding page element (MAIN) — crossing that
      // corridor fires a mouseleave on the container with a REAL
      // relatedTarget, the old code nulled the hover there, the grip hid
      // itself (display:none also stops it receiving events) and never came
      // back before the pointer arrived: the reported "grip vanishes on the
      // way to it". List items survived only because the list's padding
      // indents them, putting the grip over the container's own box.
      const container = (view.dom.parentElement ?? view.dom) as HTMLElement;

      /** True while (x, y) is inside the KEEP BAND of the grip's current
       * target: the grip itself, the corridor between grip and element and
       * the editor padding, in the element's vertical extent (docs/spec/10
       * §5, card B6). Inside the band the grip keeps its target; leaving it
       * normally re-resolves or clears the hover. */
      const inGripBand = (x: number, y: number): boolean => {
        if (anchorRange === null) {
          return false;
        }
        const el = elementForPos(view, anchorRange.from);
        if (el === null) {
          return false;
        }
        const e = el.getBoundingClientRect();
        const g = grip.getBoundingClientRect();
        const a = addBtn.getBoundingClientRect();
        return (
          x >= Math.min(g.left, a.left, e.left) - BAND_PAD &&
          x <= Math.max(g.right, e.left) + BAND_PAD &&
          y >= Math.min(g.top, e.top) - BAND_PAD &&
          y <= Math.max(g.bottom, e.bottom) + BAND_PAD
        );
      };

      const onMouseMove = (event: MouseEvent): void => {
        if (session !== null) {
          return; // the grip keeps its target while a tile drag runs
        }
        if (inGripBand(event.clientX, event.clientY)) {
          return; // grip or corridor: the hover target stays as it is
        }
        const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
        if (coords === null) {
          return; // outside the text — keep the hover (the grip may be there)
        }
        const range = objectRangeAtPos(view.state.doc, coords.pos);
        if (range === null) {
          return; // a junction between blocks never clears the hover (card B6)
        }
        anchorRange = range;
        const next = range.from;
        const state = dragKey.getState(view.state);
        if (next !== (state?.hoverPos ?? null)) {
          view.dispatch(view.state.tr.setMeta(dragKey, { hoverPos: next }));
        }
      };
      container.addEventListener('mousemove', onMouseMove);

      const onMouseLeave = (event: MouseEvent): void => {
        if (inGripBand(event.clientX, event.clientY)) {
          return; // crossing into the grip corridor is NOT leaving the target
        }
        const related = event.relatedTarget as Element | null;
        if (related !== null && container.contains(related)) {
          return; // still inside the editor area
        }
        anchorRange = null;
        const state = dragKey.getState(view.state);
        if ((state?.hoverPos ?? null) !== null) {
          view.dispatch(view.state.tr.setMeta(dragKey, { hoverPos: null }));
        }
      };
      container.addEventListener('mouseleave', onMouseLeave);

      view.dom.addEventListener('pointerdown', onPointerDown);
      // The overlays are position: fixed — they follow VIEWPORT coordinates,
      // so any scroll (the page scrolls in the window, spec 10 §8) must
      // re-place them or they float over the wrong block.
      const onScroll = (): void => {
        placeOverlays();
      };
      view.dom.addEventListener('scroll', onScroll);
      window.addEventListener('scroll', onScroll, true);

      const hideGrip = (): void => {
        grip.style.display = 'none';
        grip.style.pointerEvents = 'none'; // never eat presses while hidden
        grip.classList.remove('is-visible');
        addBtn.style.display = 'none';
        hoverBg.style.display = 'none';
      };

      /** Place grip, "+" and the hover row at the hovered block (viewport
       * coordinates — every overlay is position: fixed, see editor.css).
       * The old code wrote container-relative numbers here, which pushed
       * the grip off-screen (negative x) whenever the editor column had
       * less than a handle of gutter — half of the deployed "grip shows
       * but drags nothing" bug: the few clipped pixels were ungrabbable
       * and the old hover tracking lost the target across the gap
       * anyway (card B3). */
      function placeOverlays(): void {
        const state = dragKey.getState(view.state);
        if (state === undefined) {
          return;
        }
        if (state.fromPos !== null) {
          hideGrip(); // a tile session owns the pointer
          return;
        }
        if (state.hoverPos === null) {
          hideGrip();
          return;
        }
        const el = elementForPos(view, state.hoverPos);
        if (el === null) {
          hideGrip();
          return;
        }
        const rect = el.getBoundingClientRect();
        grip.style.display = '';
        grip.style.pointerEvents = '';
        grip.classList.add('is-visible');
        grip.style.left = `${Math.max(6, rect.left - grip.offsetWidth - HANDLE_GAP)}px`;
        grip.style.top = `${rect.top}px`;
        addBtn.style.display = 'flex';
        addBtn.style.left = `${Math.max(
          2,
          rect.left - grip.offsetWidth - HANDLE_GAP - addBtn.offsetWidth - 2,
        )}px`;
        addBtn.style.top = `${rect.top}px`;
        hoverBg.style.display = '';
        hoverBg.style.left = `${rect.left - 10}px`;
        hoverBg.style.top = `${rect.top - 4}px`;
        hoverBg.style.width = `${rect.width + 20}px`;
        hoverBg.style.height = `${rect.height + 8}px`;
      }

      return {
        update() {
          placeOverlays();
        },
        destroy() {
          container.removeEventListener('mousemove', onMouseMove);
          container.removeEventListener('mouseleave', onMouseLeave);
          view.dom.removeEventListener('pointerdown', onPointerDown);
          view.dom.removeEventListener('scroll', onScroll);
          window.removeEventListener('scroll', onScroll, true);
          grip.removeEventListener('pointerdown', onGripPointerDown);
          addBtn.removeEventListener('click', onAddClick);
          detachWindow();
          endSession();
          grip.remove();
          addBtn.remove();
          hoverBg.remove();
        },
      };
    },
  });
}

export const BlockDragHandle = Extension.create<{ label: string; addLabel: string }>({
  name: 'blockDragHandle',

  addOptions() {
    return { label: 'Move block', addLabel: 'Insert block' };
  },

  addKeyboardShortcuts() {
    return {
      'Alt-Shift-ArrowUp': () => moveCurrentTopLevelBlock(this.editor, -1),
      'Alt-Shift-ArrowDown': () => moveCurrentTopLevelBlock(this.editor, 1),
    };
  },

  addProseMirrorPlugins() {
    return [createDragPlugin(this.options.label, this.options.addLabel)];
  },
});
