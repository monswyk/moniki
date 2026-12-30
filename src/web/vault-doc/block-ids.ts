import { Extension } from '@tiptap/core';

/**
 * Block identity for the node types the shared `BlockId` extension (shared/
 * editor/blockId.ts) does not cover. The vault editor maps every top-level
 * Markdown block to a node that must keep its `blockId` through
 * `setContent`, because serialization splices edited blocks by that id —
 * a table whose id was dropped would re-render and could change bytes the
 * user never touched. Space pages keep the shared list untouched; this
 * extension only runs inside the vault document editor.
 */
export const VaultBlockIds = Extension.create({
  name: 'vaultBlockIds',

  addGlobalAttributes() {
    return [
      {
        types: ['table', 'attachment', 'bulletList', 'orderedList', 'taskList'],
        attributes: {
          blockId: {
            default: null,
            parseHTML: (element) => element.getAttribute('data-block-id') ?? null,
            renderHTML: (attributes) =>
              typeof attributes['blockId'] === 'string' && attributes['blockId'] !== ''
                ? { 'data-block-id': attributes['blockId'] }
                : {},
          },
        },
      },
    ];
  },
});
