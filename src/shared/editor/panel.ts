import { mergeAttributes, Node } from '@tiptap/core';

/**
 * Shared panel node (docs/spec/04 "Editor schema": panel with
 * info/note/warning/success kinds). Card 25 builds the editing UX for it;
 * this node carries the read view (card U6, Page.dc.html info panel), so a
 * stored panel round-trips through `validateDoc`, the collab schema and the
 * read-only renderer without waiting for the editor card.
 *
 * The read view renders `div.editor-panel[data-kind] > span.editor-panel__icon
 * + div.editor-panel__body` (icon is a masked CSS shape like the attachment
 * chip, colors come from the tokens). The parse rule reads that same markup
 * back, mirroring the doctrine of `image.ts`.
 */

/** Panel kinds of the spec (docs/spec/04). */
export const PANEL_KINDS = ['info', 'note', 'warning', 'success'] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];

export function isPanelKind(value: unknown): value is PanelKind {
  return (PANEL_KINDS as readonly unknown[]).includes(value);
}

/** Stored kind with fallback: anything unknown becomes `info`. */
export function readPanelKind(value: unknown): PanelKind {
  return isPanelKind(value) ? value : 'info';
}

export const MonikiPanel = Node.create({
  name: 'panel',
  group: 'block',
  content: 'block+',

  addAttributes() {
    return {
      kind: {
        default: 'info' as PanelKind,
        parseHTML: (element) => readPanelKind(element.getAttribute('data-kind')),
        renderHTML: (attributes) => ({ 'data-kind': readPanelKind(attributes['kind']) }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div.editor-panel' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { class: 'editor-panel' }),
      ['span', { class: 'editor-panel__icon', 'aria-hidden': 'true' }],
      ['div', { class: 'editor-panel__body' }, 0],
    ];
  },
});
