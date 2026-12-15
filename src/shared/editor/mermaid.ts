import { Node, mergeAttributes } from '@tiptap/core';

/**
 * Mermaid diagram block (spec 04 line 6: "mermaid (code rendered as
 * diagram)", card 26). The node stores the diagram source as plain text in
 * `code` — the rendering is a view concern and the mermaid library itself
 * is only ever loaded lazily by the web client. The source also lives in a
 * `data-code` attribute so a copy-paste of the rendered markup round-trips
 * the node losslessly.
 */
export const MonikiMermaid = Node.create({
  name: 'mermaid',
  group: 'block',
  atom: true,

  addAttributes() {
    return {
      code: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-code') ?? '',
        renderHTML: (attributes) => ({ 'data-code': String(attributes['code'] ?? '') }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div.editor-mermaid' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { class: 'editor-mermaid' }),
      ['pre', ['code', { class: 'language-mermaid' }, String(node.attrs['code'] ?? '')]],
    ];
  },
});
