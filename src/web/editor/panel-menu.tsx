import type { Editor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { PanelKind } from '../../shared/editor/panel.js';
import { setPanelKind, unwrapPanel } from '../../shared/editor/panel.js';

/**
 * Panel toolbar (card 25, task 2): while the caret sits in a panel, a small
 * bubble toolbar offers the kind switch (info/note/warning/success) and
 * "remove panel", which unwraps the container and keeps its content. Built
 * like `TableMenu` — same re-render-on-transaction, same mousedown
 * discipline, so the selection survives every click.
 */

export interface PanelMenuItem {
  id: string;
  label: string;
  /** Rendered pressed while this kind is the panel's current one. */
  active: (editor: Editor) => boolean;
  run: (editor: Editor) => void;
}

export function panelMenuItems(t: TFunction): PanelMenuItem[] {
  const kind = (value: PanelKind, label: string): PanelMenuItem => ({
    id: `kind${value[0]?.toUpperCase()}${value.slice(1)}`,
    label,
    active: (editor) => editor.isActive('panel', { kind: value }),
    run: (editor) => setPanelKind(editor, value),
  });
  return [
    kind('info', t('editor:kindInfo')),
    kind('note', t('editor:kindNote')),
    kind('warning', t('editor:kindWarning')),
    kind('success', t('editor:kindSuccess')),
    {
      id: 'removePanel',
      label: t('editor:removePanel'),
      active: () => false,
      run: (editor) => unwrapPanel(editor),
    },
  ];
}

/** Show while the caret rests inside a panel; a table inside the panel keeps
 * its own menu (one anchor never carries two popups). */
export function shouldShowPanelMenu({ editor }: { editor: Editor }): boolean {
  return (
    editor.isEditable &&
    editor.isActive('panel') &&
    !editor.isActive('table') &&
    editor.state.selection.empty
  );
}

export function PanelMenu({ editor }: { editor: Editor }): JSX.Element {
  const { t } = useTranslation();
  // The kind highlight must follow every transaction.
  const [, bump] = useState(0);
  useEffect(() => {
    const handler = (): void => bump((n) => n + 1);
    editor.on('transaction', handler);
    return () => {
      editor.off('transaction', handler);
    };
  }, [editor]);

  return (
    <div className="panel-menu" role="toolbar" aria-label={t('editor:panelMenuLabel')}>
      {panelMenuItems(t).map((item) => (
        <button
          key={item.id}
          type="button"
          className="panel-menu__button"
          aria-label={item.label}
          aria-pressed={item.active(editor)}
          // mousedown with preventDefault keeps the editor selection alive.
          onMouseDown={(event) => {
            event.preventDefault();
            item.run(editor);
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
