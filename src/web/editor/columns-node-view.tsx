import { NodeViewContent, NodeViewWrapper } from '@tiptap/react';
import type { NodeViewProps } from '@tiptap/react';
import { useTranslation } from 'react-i18next';
import { columnIsEmpty } from '../../shared/editor/columns.js';

/**
 * Node view of ONE column of the two columns block (card U3). The parent
 * `columns` node needs no view of its own: ProseMirror renders one content
 * hole per node, so the two `column` children carry the holes — and this
 * view only adds the editing affordance the card asks for: an empty column
 * shows a placeholder and is immediately ready for typing and `/` (the
 * column always keeps one empty paragraph, so a plain click places the caret
 * even where the placeholder shows).
 *
 * The read-only view renders the plain `div.editor-column` markup from the
 * schema instead (seam `columnsNodeView` in `extensions.ts`) — a placeholder
 * belongs to editing, not to reading.
 */
export function ColumnsNodeView({ node, editor }: NodeViewProps) {
  const { t } = useTranslation();
  const empty = columnIsEmpty(node);
  return (
    <NodeViewWrapper className="editor-column" data-empty={empty ? 'true' : undefined}>
      {empty && editor.isEditable ? (
        // Pure label: pointer events pass through to the empty paragraph
        // below, so a click here still places the caret inside the column.
        <div className="editor-column__placeholder" contentEditable={false}>
          {t('editor:columnsEmptyColumn')}
        </div>
      ) : null}
      <NodeViewContent className="editor-column__body" />
    </NodeViewWrapper>
  );
}
