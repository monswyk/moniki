import type { Editor } from '@tiptap/core';
import { useTranslation } from 'react-i18next';
import type { JSX } from 'react';
import { deleteColumns, unwrapColumns } from '../../shared/editor/columns.js';

/**
 * Context actions of the two columns block (card U3): the bubble toolbar
 * shown while the caret rests inside the block (mounted through BubbleMenu
 * in PageEditor, same frame as panelMenu/tableMenu). Two actions:
 *
 * - Unwrap (card: "unwrapping — convert back to a single column, contents
 *   left column then right column"): `unwrapColumns` in `columns.ts` lifts
 *   every block verbatim out of the block, left column first.
 * - Delete: `deleteColumns` removes the whole block with both columns as
 *   one object.
 *
 * A caret inside a panel, table or code block inside a column belongs to
 * the more specific menu of that block — one anchor never carries two
 * popups, so this menu steps back for them.
 */
export function shouldShowColumnsMenu({ editor }: { editor: Editor }): boolean {
  return (
    editor.isEditable &&
    editor.isActive('columns') &&
    !editor.isActive('table') &&
    !editor.isActive('panel') &&
    !editor.isActive('codeBlock') &&
    editor.state.selection.empty
  );
}

export function ColumnsMenu({ editor }: { editor: Editor }): JSX.Element {
  const { t } = useTranslation();

  return (
    <div className="panel-menu" role="toolbar" aria-label={t('editor:columnsMenuLabel')}>
      <button
        type="button"
        className="panel-menu__button"
        aria-label={t('editor:columnsUnwrap')}
        onMouseDown={(event) => {
          // mousedown with preventDefault keeps the editor selection alive.
          event.preventDefault();
          unwrapColumns(editor);
        }}
      >
        {t('editor:columnsUnwrap')}
      </button>
      <button
        type="button"
        className="panel-menu__button"
        aria-label={t('editor:columnsDelete')}
        onMouseDown={(event) => {
          event.preventDefault();
          deleteColumns(editor);
        }}
      >
        {t('editor:columnsDelete')}
      </button>
    </div>
  );
}
