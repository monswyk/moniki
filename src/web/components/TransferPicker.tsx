import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

/**
 * Card V10 task 6: the mouse-free path. The context menu entry "Copy or
 * move to …" opens this picker; the list holds exactly the targets the
 * drag would have dashed. Arrow keys move the highlight, Enter picks, Esc
 * cancels — the whole flow works without touching the pointer.
 */

// i18n-keys: tree:transferPickerTitle tree:transferPickerEmpty
export interface PickerTarget {
  key: string;
  label: string;
  depth: number;
  icon: React.ReactNode;
}

export interface TransferPickerProps {
  /** Viewport position to anchor the menu at (the row's bottom-left). */
  anchor: { left: number; top: number };
  targets: PickerTarget[];
  onPick: (key: string) => void;
  onCancel: () => void;
}

export function TransferPicker(props: TransferPickerProps): React.ReactElement | null {
  const { anchor, targets, onPick, onCancel } = props;
  const { t } = useTranslation();
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const clamped = useMemo(() => Math.min(index, Math.max(targets.length - 1, 0)), [index, targets]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        setIndex((i) => Math.min(i + 1, targets.length - 1));
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setIndex((i) => Math.max(i - 1, 0));
      } else if (event.key === 'Home') {
        event.preventDefault();
        setIndex(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        setIndex(Math.max(targets.length - 1, 0));
      } else if (event.key === 'Enter') {
        event.preventDefault();
        const target = targets[clamped];
        if (target !== undefined) {
          onPick(target.key);
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [clamped, onCancel, onPick, targets]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${clamped}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [clamped]);

  return createPortal(
    <div
      ref={listRef}
      role="menu"
      aria-label={t('tree:transferPickerTitle')}
      className="transfer-picker"
      data-testid="transfer-picker"
      style={{ position: 'fixed', left: anchor.left, top: anchor.top }}
    >
      <div className="transfer-picker__heading">{t('tree:transferPickerTitle')}</div>
      {targets.length === 0 && (
        <div className="transfer-picker__empty">{t('tree:transferPickerEmpty')}</div>
      )}
      {targets.map((target, i) => (
        <button
          key={target.key}
          type="button"
          role="menuitem"
          data-index={i}
          data-picked={i === clamped ? 'true' : 'false'}
          aria-selected={i === clamped}
          className="transfer-picker__row"
          style={{ paddingLeft: 8 + target.depth * 16 }}
          onMouseEnter={() => setIndex(i)}
          onClick={() => onPick(target.key)}
        >
          <span className="transfer-picker__icon">{target.icon}</span>
          <span className="transfer-picker__label">{target.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
