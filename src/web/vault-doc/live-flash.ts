// Live-change flash (card V9): the blocks an external write touched glow for
// a moment after the adopt. This is a ProseMirror NODE DECORATION rather
// than a one-shot DOM class — the editor may repaint its DOM right after
// the adopt (wiki-chip repaint, tree refresh), and a decoration reapplies
// the class on every repaint until the moment passes.

import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

const FLASH_MS = 2600;

export const vaultLiveFlashKey = new PluginKey('vaultLiveFlash');

interface FlashState {
  indexes: number[];
}

/** Highlight the top-level blocks at `indexes` for a short moment. */
export function setLiveFlash(view: EditorView, indexes: number[]): void {
  view.dispatch(view.state.tr.setMeta(vaultLiveFlashKey, { indexes } satisfies FlashState));
  window.setTimeout(() => {
    if (!view.isDestroyed) {
      view.dispatch(view.state.tr.setMeta(vaultLiveFlashKey, { indexes: [] } satisfies FlashState));
    }
  }, FLASH_MS);
}

export const VaultLiveFlash = Extension.create({
  name: 'vaultLiveFlash',

  addProseMirrorPlugins() {
    return [
      new Plugin<FlashState>({
        key: vaultLiveFlashKey,
        state: {
          init: () => ({ indexes: [] }),
          apply: (tr, value) => {
            const meta = tr.getMeta(vaultLiveFlashKey);
            return meta === undefined ? value : (meta as FlashState);
          },
        },
        props: {
          decorations: (state) => {
            const { indexes } = (vaultLiveFlashKey.getState(state) ?? {
              indexes: [],
            }) as FlashState;
            if (indexes.length === 0) {
              return DecorationSet.empty;
            }
            const picked = new Set(indexes);
            const found: Decoration[] = [];
            let index = 0;
            state.doc.forEach((node, nodePos) => {
              if (picked.has(index)) {
                found.push(
                  Decoration.node(nodePos, nodePos + node.nodeSize, {
                    class: 'vault-block-flash',
                  }),
                );
              }
              index += 1;
            });
            return DecorationSet.create(state.doc, found);
          },
        },
      }),
    ];
  },
});
