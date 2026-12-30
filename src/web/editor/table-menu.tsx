import { useEffect, useState } from 'react';
import type { ChainedCommands, Editor } from '@tiptap/core';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

/**
 * Table menu (docs/spec/04, card 22): the floating BubbleMenu shown while the
 * cursor lives in a table. Row/column/header/merge commands are the TipTap
 * table commands of the shared schema — the menu adds no editing capability
 * the schema would not validate. `tableMenuItems` is exported as plain data
 * (like `slashItems`) so the tests exercise every command without React.
 *
 * Keyboard navigation (Tab/Shift+Tab between cells, Tab in the last cell
 * appending a row) is already part of the Table extension in `coreExtensions`
 * and needs no UI here.
 */

/** One menu command: label for display, run/enabled against the editor. */
export interface TableMenuItem {
  id: string;
  label: string;
  enabled: (editor: Editor) => boolean;
  run: (editor: Editor) => void;
}

/** The command set of card 22. `enabled` mirrors `editor.can()` so a button
 * that cannot apply at the current position (merge without a multi-cell
 * selection, split on a plain cell) is visibly disabled. */
export function tableMenuItems(
  t: TFunction,
  /** Card V8: Markdown tables have no cell spans — the vault editor drops
   * merge/split from the menu instead of silently losing them on save. */
  options?: { mergeSplit?: boolean },
): TableMenuItem[] {
  // The command chain is assembled per click so the current selection is
  // the one the command sees; `focus()` first keeps the visible caret with
  // the editor after the button took mousedown focus. `enabled` runs the
  // same chain in can-mode (editor.can().chain()) — nothing is dispatched.
  const command = (
    id: string,
    label: string,
    apply: (chain: ChainedCommands) => ChainedCommands,
  ): TableMenuItem => ({
    id,
    label,
    enabled: (editor) => apply(editor.can().chain().focus()).run(),
    run: (editor) => {
      apply(editor.chain().focus()).run();
    },
  });
  const items = [
    command('addRowAbove', t('editor:addRowAbove'), (chain) => chain.addRowBefore()),
    command('addRowBelow', t('editor:addRowBelow'), (chain) => chain.addRowAfter()),
    command('deleteRow', t('editor:deleteRow'), (chain) => chain.deleteRow()),
    command('addColumnLeft', t('editor:addColumnLeft'), (chain) => chain.addColumnBefore()),
    command('addColumnRight', t('editor:addColumnRight'), (chain) => chain.addColumnAfter()),
    command('deleteColumn', t('editor:deleteColumn'), (chain) => chain.deleteColumn()),
    command('toggleHeaderRow', t('editor:toggleHeaderRow'), (chain) => chain.toggleHeaderRow()),
    command('mergeCells', t('editor:mergeCells'), (chain) => chain.mergeCells()),
    command('splitCell', t('editor:splitCell'), (chain) => chain.splitCell()),
    command('deleteTable', t('editor:deleteTable'), (chain) => chain.deleteTable()),
  ];
  return options?.mergeSplit === false
    ? items.filter((item) => item.id !== 'mergeCells' && item.id !== 'splitCell')
    : items;
}

/** The floating menu replaces the bubble toolbar while the cursor is in a
 * table, so one anchor never carries two popups at once. */
export function shouldShowTableMenu({ editor }: { editor: Editor }): boolean {
  return editor.isEditable && editor.isActive('table');
}

export function TableMenu({ editor, mergeSplit }: { editor: Editor; mergeSplit?: boolean }) {
  const { t } = useTranslation();
  // Enabled/disabled state follows the selection, so the menu re-renders on
  // every transaction while the BubbleMenu is open (same pattern as the
  // bubble toolbar).
  const [, bump] = useState(0);
  useEffect(() => {
    const onTouch = () => bump((n) => n + 1);
    editor.on('transaction', onTouch);
    return () => {
      editor.off('transaction', onTouch);
    };
  }, [editor]);

  return (
    <div className="table-menu" role="toolbar" aria-label={t('editor:tableMenuLabel')}>
      {tableMenuItems(t, { mergeSplit }).map((item) => (
        <button
          key={item.id}
          type="button"
          className="table-menu__button"
          aria-label={item.label}
          disabled={!item.enabled(editor)}
          onMouseDown={(event) => event.preventDefault() /* keep the selection */}
          onClick={() => item.run(editor)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
