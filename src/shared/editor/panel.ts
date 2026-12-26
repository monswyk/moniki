import { Node, mergeAttributes } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';

/**
 * Shared panel node (docs/spec/04 "Editor schema": panel with
 * info/note/warning/success kinds). Card U6 carried the read view (the
 * `div.editor-panel` markup below, mirroring the doctrine of `image.ts`);
 * card 25 completed the node: blockId via `BLOCK_ID_TYPES`, the
 * no-nesting content expression, the kind/unwrap commands the panel
 * toolbar uses, and the Enter-exits-the-panel editing rule.
 *
 * The read view renders `div.editor-panel[data-kind] > span.editor-panel__icon
 * + div.editor-panel__body` (icon is a masked CSS shape like the attachment
 * chip, the kind color comes from tokens). The parse rule reads that same
 * markup back.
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

/**
 * Panel content (card 25): every block type EXCEPT `panel` — a panel never
 * contains another one. ProseMirror content expressions have no negation,
 * so the non-panel block set is spelled out here; a card that adds a new
 * block type must extend this list (card 26 added `toc` and `mermaid`,
 * card D5 added `bpmn`).
 * Containers like `details` stay allowed inside panels, only direct panel
 * nesting fails.
 */
const PANEL_CONTENT =
  '(paragraph | heading | blockquote | codeBlock | horizontalRule | bulletList | orderedList | taskList | table | image | details | toc | mermaid | bpmn)+';

/** The panel around the selection (deepest), with its document position. */
export function panelAround(editor: Editor): { pos: number; depth: number } | null {
  const { $from } = editor.state.selection;
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    if ($from.node(depth).type.name === 'panel') {
      return { pos: $from.before(depth), depth };
    }
  }
  return null;
}

/**
 * Repaints the panel around the selection with `kind` (card 25 toolbar).
 * Clicking the kind that is already active is a deliberate no-op, so the
 * transaction stream stays quiet.
 */
export function setPanelKind(editor: Editor, kind: PanelKind): boolean {
  const around = panelAround(editor);
  if (around === null) {
    return false;
  }
  const node = editor.state.doc.nodeAt(around.pos);
  if (node === null || readPanelKind(node.attrs['kind']) === kind) {
    return false;
  }
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(around.pos, undefined, { ...node.attrs, kind }),
  );
  return true;
}

/**
 * Removes the panel around the selection and lifts its content up
 * (card 25 "remove panel (unwrap)"). The content itself is moved
 * verbatim, so every block inside keeps its content and blockId; the
 * selection maps into the unwrapped content through the transaction.
 */
export function unwrapPanel(editor: Editor): boolean {
  const around = panelAround(editor);
  if (around === null) {
    return false;
  }
  const node = editor.state.doc.nodeAt(around.pos);
  if (node === null) {
    return false;
  }
  editor.view.dispatch(
    editor.state.tr.replaceWith(around.pos, around.pos + node.nodeSize, node.content),
  );
  return true;
}

export const MonikiPanel = Node.create({
  name: 'panel',
  group: 'block',
  content: PANEL_CONTENT,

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

  addKeyboardShortcuts() {
    return {
      // Card 25: Enter at the end of the empty last paragraph inside a
      // panel exits the panel (a Confluence callout behavior) instead of
      // splitting the paragraph and growing the panel forever.
      Enter: () => {
        const { selection } = this.editor.state;
        if (!selection.empty) {
          return false;
        }
        const { $from } = selection;
        let panelDepth = -1;
        for (let depth = $from.depth; depth >= 1; depth -= 1) {
          if ($from.node(depth).type.name === 'panel') {
            panelDepth = depth;
            break;
          }
        }
        // The rule applies to a DIRECT empty paragraph child of the panel
        // that is the panel's last block, with the caret at its end.
        if (
          panelDepth === -1 ||
          $from.depth !== panelDepth + 1 ||
          $from.parent.type.name !== 'paragraph' ||
          $from.parent.content.size !== 0 ||
          $from.parentOffset !== 0 ||
          $from.index(panelDepth) !== $from.node(panelDepth).childCount - 1
        ) {
          return false;
        }
        return this.editor
          .chain()
          .command(({ tr, state }) => {
            const paragraph = state.schema.nodes['paragraph'];
            if (paragraph === undefined) {
              return false;
            }
            // Positions of the CURRENT selection: the chain has not
            // changed the document yet.
            const $f = tr.selection.$from;
            const afterPanel = $f.after(panelDepth);
            tr.insert(afterPanel, paragraph.create());
            tr.setSelection(TextSelection.near(tr.doc.resolve(afterPanel + 1)));
            return true;
          })
          .run();
      },
    };
  },
});
