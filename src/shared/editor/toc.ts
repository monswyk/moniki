import { Node, mergeAttributes } from '@tiptap/core';

/**
 * Table of contents block (spec 04 line 6, card 26): an empty atom that
 * carries no content of its own. What it shows is derived, never stored: the
 * renderer collects the headings of the enclosing document live and links
 * them to their `blockId` anchors, so a rename or a moved heading updates
 * every table of contents on the page without a migration. Because the
 * headings it points at all live in the same page document, the block is
 * allowed anywhere a block is allowed — including inside panels, matching
 * the read view where a panel's headings also appear in the document flow.
 */
export const MonikiToc = Node.create({
  name: 'toc',
  group: 'block',
  atom: true,

  parseHTML() {
    return [{ tag: 'div.editor-toc' }];
  },

  renderHTML({ HTMLAttributes }) {
    // The list itself is produced by the node view in the web client (the
    // document structure is not known to the schema alone). Without a node
    // view the markup stays an empty marked container.
    return ['div', mergeAttributes(HTMLAttributes, { class: 'editor-toc' })];
  },
});
