import { Node, mergeAttributes } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

/**
 * Collapsible section (docs/spec/04 "Editor schema", card 25): a `details`
 * block holding a `detailsSummary` (inline content, the clicked title) and a
 * `detailsContent` (block content, hidden when closed). Own implementation —
 * the TipTap details package is a Pro product and must not be used (rule h).
 *
 * The DOM is a native `<details>` element, so the read view collapses and
 * expands without any JavaScript: `details.editor-details > summary` plus
 * `div.editor-details__body`. ProseMirror renders only ONE content hole per
 * node, which is why summary and body are their own child node types with
 * `details` content `detailsSummary detailsContent`.
 *
 * `open` is a plain boolean attr (serialisable for y-prosemirror): stored
 * documents keep exactly what they carry; freshly inserted sections start
 * open (the slash entry passes `open: true`). While the editor is editable a
 * plugin listens for the native `toggle` event, so clicking the summary
 * writes the new state into the model instead of letting the DOM drift.
 */

/** The collapsed/expanded flag is serialised as the native `open` attribute. */
function readOpenAttr(attributes: Record<string, unknown>): Record<string, string> {
  return attributes['open'] === true ? { open: 'true' } : {};
}

export const DetailsSummary = Node.create({
  name: 'detailsSummary',
  // No group: only the `details` content expression may hold this node.
  content: 'inline*',

  parseHTML() {
    return [{ tag: 'summary' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['summary', mergeAttributes(HTMLAttributes), 0];
  },
});

export const DetailsContent = Node.create({
  name: 'detailsContent',
  // No group: only the `details` content expression may hold this node.
  content: 'block+',

  parseHTML() {
    return [{ tag: 'div.editor-details__body' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { class: 'editor-details__body' }), 0];
  },
});

export const MonikiDetails = Node.create({
  name: 'details',
  group: 'block',
  content: 'detailsSummary detailsContent',

  addAttributes() {
    return {
      open: {
        // "default true in the editor, stored as given": the fallback for
        // docs without the attribute is open, and every stored true/false
        // round-trips unchanged through attr, DOM and JSON.
        default: true,
        parseHTML: (element) => element.hasAttribute('open'),
        renderHTML: readOpenAttr,
      },
    };
  },

  parseHTML() {
    return [{ tag: 'details.editor-details' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['details', mergeAttributes(HTMLAttributes, { class: 'editor-details' }), 0];
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey('monikiDetails'),
        view: () => {
          // The native activation of <summary> toggles `open` in the DOM
          // without a ProseMirror transaction; mirror it into the model so
          // attr, DOM and every synced peer stay equal. Setting the attr
          // later fires `toggle` again, but the equality guard ends the
          // loop on the first pass. The read view (editable false) is left
          // alone: there the browser's native collapse IS the feature.
          const onToggle = (event: Event): void => {
            if (!editor.isEditable) {
              return;
            }
            const element = event.target;
            if (
              !(element instanceof HTMLDetailsElement) ||
              !element.classList.contains('editor-details')
            ) {
              return;
            }
            // posAtDOM(el, 0) resolves INSIDE the details node (before its
            // first child); the node itself starts one position earlier.
            const pos = editor.view.posAtDOM(element, 0) - 1;
            const node = editor.state.doc.nodeAt(pos);
            if (node === null || node.type.name !== 'details') {
              return;
            }
            if (node.attrs['open'] === element.open) {
              return;
            }
            editor.view.dispatch(
              editor.state.tr.setNodeMarkup(pos, undefined, {
                ...node.attrs,
                open: element.open,
              }),
            );
          };
          // The `toggle` event bubbles, so one listener on the editor root
          // covers every section, also ones created later.
          editor.view.dom.addEventListener('toggle', onToggle);
          return {
            destroy: () => {
              editor.view.dom.removeEventListener('toggle', onToggle);
            },
          };
        },
      }),
    ];
  },
});
