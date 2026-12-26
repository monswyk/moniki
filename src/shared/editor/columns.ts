import { Node, mergeAttributes } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';

/**
 * Two columns block (docs/spec/04 "Editor schema", card U3): a fixed 50/50
 * layout block inserted from the slash menu. It holds EXACTLY two `column`
 * children of equal width (no resize per the card); each column accepts every
 * block type EXCEPT another `columns` block — a column never nests columns.
 * ProseMirror content expressions have no negation, so the non-columns block
 * set is spelled out (the doctrine of `panel.ts` PANEL_CONTENT: a card that
 * adds a new block type must extend this list).
 *
 * The DOM is `div.editor-columns > div.editor-column + div.editor-column`;
 * ProseMirror renders only ONE content hole per node, which is why each
 * column is its own child node type carrying the hole — the same split
 * `details.ts` uses for summary/body. The read view renders the identical
 * markup from the schema, so both views show the same layout; the narrow
 * stacking rule lives in CSS (container query on the content root, card U3).
 *
 * The `columns` node is a tile like every block (card B3): moving it moves
 * both columns as one object; the objects inside are movable into, out of
 * and between the columns (registration in `block-slots.ts`).
 */

/** Column content (card U3): every block type EXCEPT `columns`. The `+`
 * keeps at least one block in every column, so the caret can always be
 * placed and typing plus `/` work even in a "empty" column (which then holds
 * exactly one empty paragraph — see `columnIsEmpty`). */
export const COLUMN_CONTENT =
  '(paragraph | heading | blockquote | codeBlock | horizontalRule | bulletList | orderedList | taskList | table | image | panel | details | toc | mermaid | bpmn)+';

/** The freshly inserted block from the slash menu: two columns, each with
 * one empty paragraph (the content expression requires one block minimum). */
export function emptyColumnsContent(): {
  type: string;
  content: { type: string; content: { type: string }[] }[];
} {
  return {
    type: 'columns',
    content: [
      { type: 'column', content: [{ type: 'paragraph' }] },
      { type: 'column', content: [{ type: 'paragraph' }] },
    ],
  };
}

/** Whether a `column` node counts as empty for the placeholder: its only
 * block is one paragraph without content. */
export function columnIsEmpty(node: PMNode): boolean {
  return (
    node.childCount === 1 &&
    node.firstChild !== null &&
    node.firstChild.type.name === 'paragraph' &&
    node.firstChild.content.size === 0
  );
}

/** The columns block around the selection (deepest), with its position. */
export function columnsAround(editor: Editor): { pos: number; depth: number } | null {
  const { $from } = editor.state.selection;
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    if ($from.node(depth).type.name === 'columns') {
      return { pos: $from.before(depth), depth };
    }
  }
  return null;
}

/**
 * Unwrap (card U3): remove the `columns` block around the selection and lift
 * its content out as a single column — the left column's blocks first, then
 * the right column's. Every block is moved verbatim and keeps its content
 * and blockId; an empty column contributes its empty paragraph, so the
 * document always stays valid.
 */
export function unwrapColumns(editor: Editor): boolean {
  const around = columnsAround(editor);
  if (around === null) {
    return false;
  }
  const node = editor.state.doc.nodeAt(around.pos);
  if (node === null) {
    return false;
  }
  const lifted: PMNode[] = [];
  node.forEach((column) => {
    column.forEach((block) => {
      lifted.push(block);
    });
  });
  editor.view.dispatch(editor.state.tr.replaceWith(around.pos, around.pos + node.nodeSize, lifted));
  return true;
}

/**
 * Delete the whole block (card U3 "deleted as a whole"): the `columns` node
 * around the selection is removed with both columns and all their content.
 */
export function deleteColumns(editor: Editor): boolean {
  const around = columnsAround(editor);
  if (around === null) {
    return false;
  }
  const node = editor.state.doc.nodeAt(around.pos);
  if (node === null) {
    return false;
  }
  editor.view.dispatch(editor.state.tr.delete(around.pos, around.pos + node.nodeSize));
  return true;
}

/** One of the two equal columns (card U3). Structural node: like
 * `detailsContent` it carries no own blockId — the `columns` block around it
 * is the addressable object. */
export const MonikiColumn = Node.create({
  name: 'column',
  // No group: only the `columns` content expression may hold this node.
  content: COLUMN_CONTENT,

  parseHTML() {
    return [{ tag: 'div.editor-column' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { class: 'editor-column' }), 0];
  },
});

export const MonikiColumns = Node.create({
  name: 'columns',
  group: 'block',
  // Exactly two columns — no more, no fewer (card U3: "exactly two").
  content: 'column column',

  parseHTML() {
    return [{ tag: 'div.editor-columns' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { class: 'editor-columns' }), 0];
  },
});
