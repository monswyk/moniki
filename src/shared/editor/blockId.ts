import { Extension } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { Transaction } from '@tiptap/pm/state';
import { v7 as uuidv7 } from 'uuid';

/**
 * Stable block identity (docs/spec/04 "Editor schema", card 19). Every block
 * node carries a `blockId` attribute (UUIDv7) created once and never reused.
 * This is the in-house replacement for the paid TipTap Pro UniqueID
 * extension: the attribute renders as `data-block-id`, and `appendTransaction`
 * fills gaps and replaces duplicates so pasted or copied content can never
 * introduce a second owner of an existing id.
 */

/** Block node types that carry a `blockId` (card 19 scope; the image joined
 * with card 22b, the panel and the collapsible section with card 25, the
 * table of contents and the mermaid diagram with card 26). The inline status
 * badge is not a block node, so it carries no id (docs/spec/04: "each block
 * node has a stable blockId"). */
export const BLOCK_ID_TYPES = [
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'horizontalRule',
  'listItem',
  'taskItem',
  'image',
  'panel',
  'details',
  'toc',
  'mermaid',
  // Card D5 (docs/spec/12): the BPMN diagram block.
  'bpmn',
  // Card U3: the two columns block. The inner `column` nodes are structural
  // (like detailsContent) and carry no own id — the block around them is.
  'columns',
] as const;

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isBlockId(value: unknown): value is string {
  return typeof value === 'string' && UUID_V7_PATTERN.test(value);
}

/**
 * JSON twin of {@link ensureBlockIds} for documents that never pass through
 * an editor transaction (server-side writes: MCP content tools, import).
 * Every block-type node without a usable id gets a fresh UUIDv7; a second
 * node claiming an id already seen in document order is treated as pasted
 * content and gets a new one.
 */
export function ensureBlockIdsJson(node: JSONContent): JSONContent {
  const seen = new Set<string>();
  const walk = (current: JSONContent): JSONContent => {
    const copy: JSONContent = { ...current };
    if (Array.isArray(current.content)) {
      copy.content = current.content.map(walk);
    }
    if (!(BLOCK_ID_TYPES as readonly string[]).includes(current.type ?? '')) {
      return copy;
    }
    const attrs = copy.attrs ?? {};
    const id = attrs['blockId'];
    if (isBlockId(id) && !seen.has(id)) {
      seen.add(id);
    } else {
      copy.attrs = { ...attrs, blockId: uuidv7() };
    }
    return copy;
  };
  return walk(node);
}

/**
 * Walks the document of `tr` and gives every block node without a usable
 * `blockId` a fresh UUIDv7. A node whose id is already held by an earlier
 * node (copy/paste of live content) counts as "without" and gets a new id —
 * the first occurrence in document order keeps the original. `setNodeMarkup`
 * only swaps attributes, so node sizes and every later position stay valid
 * while the walk continues. Returns whether the transaction was changed.
 */
export function ensureBlockIds(tr: Transaction): boolean {
  const seen = new Set<string>();
  let changed = false;
  tr.doc.descendants((node, pos) => {
    const current: unknown = node.attrs['blockId'];
    if (current === undefined) {
      return; // node type without the attribute
    }
    if (isBlockId(current) && !seen.has(current)) {
      seen.add(current);
      return;
    }
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, blockId: uuidv7() });
    changed = true;
  });
  return changed;
}

/** The schema extension: global `blockId` attribute plus the repair
 * transaction. TipTap v3 dropped the extension-level `appendTransaction`
 * hook, so the repair runs as a ProseMirror plugin — on every
 * document-changing transaction, which covers typing, paste, import and
 * programmatic edits alike. */
export const BlockId = Extension.create({
  name: 'blockId',

  addGlobalAttributes() {
    return [
      {
        types: [...BLOCK_ID_TYPES],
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

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('blockId'),
        appendTransaction: (transactions, _oldState, newState) => {
          if (!transactions.some((transaction) => transaction.docChanged)) {
            return undefined;
          }
          const tr = newState.tr;
          return ensureBlockIds(tr) ? tr : undefined;
        },
      }),
    ];
  },
});
