import { NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { useState } from 'react';
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import {
  STATUS_COLORS,
  STATUS_TEXT_MAX,
  clampStatusText,
  readStatusColor,
  type StatusColor,
} from '../../shared/editor/status.js';

/**
 * Status badge editing (card 25, task 2): clicking the pill opens a small
 * popover with the text field (30 characters, card rule) and the five
 * colour choices; every change writes straight into the node attrs, so the
 * change goes through the Yjs sync like any other edit. The pill itself is
 * the plain `.editor-status` span of the shared renderHTML — the NodeView
 * only adds the popover and the pointer affordance, so editor and read view
 * show the identical pill.
 */

/** The five colour swatch labels. The keys reach `t()` through the switch,
 * hence the declaration line (gate spec 07 dynamic-key convention). */
// i18n-keys: editor:colorGrey editor:colorBlue editor:colorGreen editor:colorYellow editor:colorRed
function colorButtonKey(color: StatusColor): string {
  switch (color) {
    case 'grey':
      return 'editor:colorGrey';
    case 'blue':
      return 'editor:colorBlue';
    case 'green':
      return 'editor:colorGreen';
    case 'yellow':
      return 'editor:colorYellow';
    case 'red':
      return 'editor:colorRed';
  }
}

export function StatusNodeView({
  node,
  editor,
  updateAttributes,
}: ReactNodeViewProps): JSX.Element {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const text: unknown = node.attrs['text'];
  const value = typeof text === 'string' ? text : '';
  const color = readStatusColor(node.attrs['color']);

  return (
    <NodeViewWrapper as="span" className="editor-status-view">
      <span
        className="editor-status"
        data-color={color}
        onClick={() => {
          // The pill is an editing affordance only while the editor is
          // editable; the read view renders this node without a NodeView.
          if (editor.isEditable) {
            setOpen((current) => !current);
          }
        }}
      >
        {value}
      </span>
      {open && editor.isEditable ? (
        <span
          className="editor-status__popover"
          role="dialog"
          aria-label={t('editor:status')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setOpen(false);
            }
          }}
        >
          <label className="editor-status__field">
            <span className="editor-status__legend">{t('editor:statusText')}</span>
            <input
              className="editor-status__input"
              value={value}
              maxLength={STATUS_TEXT_MAX}
              onChange={(event) => updateAttributes({ text: clampStatusText(event.target.value) })}
            />
          </label>
          <span className="editor-status__colors" role="group" aria-label={t('editor:statusColor')}>
            {STATUS_COLORS.map((option) => {
              const label = t(colorButtonKey(option));
              return (
                <button
                  key={option}
                  type="button"
                  className="editor-status__color"
                  data-color={option}
                  aria-label={label}
                  aria-pressed={option === color}
                  onClick={() => updateAttributes({ color: option })}
                />
              );
            })}
          </span>
          <button
            type="button"
            className="editor-status__done"
            aria-label={t('editor:done')}
            onClick={() => setOpen(false)}
          >
            {t('editor:done')}
          </button>
        </span>
      ) : null}
    </NodeViewWrapper>
  );
}
