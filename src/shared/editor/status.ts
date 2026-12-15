import { Node, mergeAttributes } from '@tiptap/core';

/**
 * Status badge (docs/spec/04 "Editor schema", card 25): an inline atom
 * rendered as a small pill, e.g. "In progress" on a green ground. The text
 * and the colour are plain attrs (serialisable for y-prosemirror); the pill
 * itself is edited through the editor's click popover, never by typing into
 * the atom. Doctrine for stored values follows `panel.ts`: validation stays
 * tolerant, unknown colours render as `grey`, and the 30-character cap is a
 * editing rule (`clampStatusText`), not a storage corruption — longer
 * stored text survives but new edits clamp.
 */

/** The five colours of the spec (docs/spec/04). */
export const STATUS_COLORS = ['grey', 'blue', 'green', 'yellow', 'red'] as const;
export type StatusColor = (typeof STATUS_COLORS)[number];

export function isStatusColor(value: unknown): value is StatusColor {
  return (STATUS_COLORS as readonly unknown[]).includes(value as StatusColor);
}

/** Stored colour with fallback: anything unknown becomes `grey`. */
export function readStatusColor(value: unknown): StatusColor {
  return isStatusColor(value) ? value : 'grey';
}

/** Card 25: the badge text is at most 30 characters. */
export const STATUS_TEXT_MAX = 30;

export function clampStatusText(value: string): string {
  return value.slice(0, STATUS_TEXT_MAX);
}

export const MonikiStatus = Node.create({
  name: 'status',
  group: 'inline',
  inline: true,
  atom: true,

  addAttributes() {
    return {
      text: {
        default: '',
        parseHTML: (element) => (element.textContent ?? '').trim(),
        // The text is rendered as the pill's children, not as an attribute.
        renderHTML: () => ({}),
      },
      color: {
        default: 'grey' as StatusColor,
        parseHTML: (element) => readStatusColor(element.getAttribute('data-color')),
        renderHTML: (attributes) => ({ 'data-color': readStatusColor(attributes['color']) }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span.editor-status' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const text: unknown = node.attrs['text'];
    return [
      'span',
      mergeAttributes(HTMLAttributes, { class: 'editor-status' }),
      typeof text === 'string' ? text : '',
    ];
  },
});
