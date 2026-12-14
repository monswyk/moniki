import { useEffect, useRef, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * Minimal modal form dialog (card 17): a scrim plus a centered panel with
 * role="dialog". A hand-rolled overlay keeps the behaviour identical in the
 * browser and in jsdom (the native `dialog` element would need focus and
 * method shims in tests). Escape and a scrim click close it; focus lands on
 * the panel so keyboard users can Tab into the fields immediately.
 */
export interface FormDialogProps {
  title: string;
  submitLabel: string;
  canSubmit: boolean;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
}

export function FormDialog({
  title,
  submitLabel,
  canSubmit,
  pending,
  error,
  onClose,
  onSubmit,
  children,
}: FormDialogProps) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (canSubmit && !pending) {
      onSubmit();
    }
  };

  return (
    <div
      className="dialog-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        ref={panelRef}
      >
        <h2 className="dialog__title">{title}</h2>
        <form onSubmit={submit} noValidate>
          {children}
          {error !== null && (
            <p className="dialog__error" role="alert">
              {error}
            </p>
          )}
          <div className="dialog__actions">
            <button type="button" className="btn" onClick={onClose} disabled={pending}>
              {t('common:cancel')}
            </button>
            <button type="submit" className="btn btn--primary" disabled={!canSubmit || pending}>
              {submitLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Labelled single-line field used by every create dialog. */
export function TextField({
  id,
  label,
  value,
  onChange,
  hint,
  autoComplete = 'off',
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  autoComplete?: string;
}) {
  return (
    <label className="field" htmlFor={id}>
      <span className="field__label">{label}</span>
      <input
        id={id}
        type="text"
        value={value}
        autoComplete={autoComplete}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint !== undefined && <span className="field__hint">{hint}</span>}
    </label>
  );
}

/** Labelled multi-line field for descriptions. */
export function TextAreaField({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="field" htmlFor={id}>
      <span className="field__label">{label}</span>
      <textarea id={id} rows={3} value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}
