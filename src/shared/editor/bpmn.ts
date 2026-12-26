import { Node, mergeAttributes } from '@tiptap/core';

/**
 * BPMN diagram block (docs/spec/12 "Diagramms and voice-to-text", card D5).
 * The node stores the BPMN 2.0 XML source as text in `xml` — validation and
 * layout happen server-side (`normaliseBpmn`), rendering with bpmn-js is a
 * web view concern of card D7. Until that view exists the default
 * renderHTML is the fallback: the source shown as code, which must never
 * crash a page that contains the block. The source also lives in a
 * `data-xml` attribute so a copy-paste of the rendered markup round-trips
 * the node losslessly (same doctrine as the mermaid block).
 */
export const MonikiBpmn = Node.create({
  name: 'bpmn',
  group: 'block',
  atom: true,

  addAttributes() {
    return {
      xml: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-xml') ?? '',
        renderHTML: (attributes) => ({ 'data-xml': String(attributes['xml'] ?? '') }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div.editor-bpmn' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { class: 'editor-bpmn' }),
      ['pre', ['code', { class: 'language-xml' }, String(node.attrs['xml'] ?? '')]],
    ];
  },
});
