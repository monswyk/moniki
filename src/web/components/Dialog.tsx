import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ZodType } from 'zod';

/**
 * Minimal modal form dialog (card 17): a scrim plus a centered panel with
 * role="dialog". A hand-rolled overlay keeps the behaviour identical in the
 * browser and in jsdom (the native `dialog` element would need focus and
 * method shims in tests). Escape and a scrim click close it; focus lands on
 * the panel so keyboard users can Tab into the fields immediately.
 *
 * Card F1 added the feedback layer the create dialogs were missing: server
 * errors render above the buttons, fields carry their own error line
 * (`useFormValidation` below), and the submit button shows a busy label
 * while the request runs.
 */
export interface FormDialogProps {
  title: string;
  submitLabel: string;
  /** Alternative submit label while `pending` is true. */
  busyLabel?: string;
  canSubmit: boolean;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
  /** Optional extra class on the scrim for area-scoped dialog styling —
   * card U12 passes dialog-scrim--users so only its dialogs follow the
   * Tenants.dc.html dialog recipe, the shared centered look elsewhere
   * stays untouched. */
  scrimClassName?: string;
}

export function FormDialog({
  title,
  submitLabel,
  busyLabel,
  canSubmit,
  pending,
  error,
  onClose,
  onSubmit,
  children,
  scrimClassName,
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
      className={scrimClassName === undefined ? 'dialog-scrim' : `dialog-scrim ${scrimClassName}`}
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
            <button
              type="submit"
              className="btn btn--primary"
              disabled={!canSubmit || pending}
              aria-busy={pending}
            >
              {pending && busyLabel !== undefined ? busyLabel : submitLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/**
 * One shared form helper for every create/rename dialog (card F1). A field
 * is validated with the very schema the server service uses (they all live
 * in `src/shared/hierarchy/createFields.ts`), so client and server can never
 * disagree about what is acceptable; the zod message is never shown raw —
 * issues map onto i18n texts.
 */
export interface ValidationField {
  /** property name in the schema/values record */
  name: string;
  /** DOM id of the input, used to focus the first invalid field */
  inputId: string;
  /** the exact schema the server applies to this field */
  schema: ZodType<string>;
  /** validate only non-blank input (optional fields, e.g. description) */
  optional?: boolean;
}

export type FieldErrors = Record<string, string>;

export function useFormValidation(
  fields: readonly ValidationField[],
  values: () => Record<string, string>,
) {
  const { t } = useTranslation();
  const [errors, setErrors] = useState<FieldErrors>({});

  /** Validate every field in display order; show the messages, focus the
   * first invalid input and report whether the form may be submitted. */
  const validate = (): boolean => {
    const current = values();
    const next: FieldErrors = {};
    let firstInvalidInputId: string | null = null;
    for (const field of fields) {
      const raw = current[field.name] ?? '';
      if (field.optional === true && raw.trim() === '') {
        continue;
      }
      const result = field.schema.safeParse(raw);
      if (!result.success) {
        const issue = result.error.issues[0];
        next[field.name] =
          field.name === 'key'
            ? t('common:keyInvalid')
            : issue !== undefined && issue.code === 'too_big'
              ? t('common:fieldTooLong', { max: issue.maximum ?? 0 })
              : t('common:fieldRequired');
        firstInvalidInputId ??= field.inputId;
      }
    }
    setErrors(next);
    if (firstInvalidInputId !== null) {
      document.getElementById(firstInvalidInputId)?.focus();
    }
    return Object.keys(next).length === 0;
  };

  /** Forget one field's error (the value changed; the message is stale). */
  const clearError = (name: string): void =>
    setErrors((prev) => {
      if (!(name in prev)) {
        return prev;
      }
      const rest: FieldErrors = {};
      for (const [errorName, message] of Object.entries(prev)) {
        if (errorName !== name) {
          rest[errorName] = message;
        }
      }
      return rest;
    });

  /** Show a server-side verdict on one field (e.g. 409 on the key). */
  const setFieldError = (name: string, message: string): void =>
    setErrors((prev) => ({ ...prev, [name]: message }));

  return { errors, validate, clearError, setFieldError };
}

/** Described-by chain for a control: its hint and its error, if present. */
function describedBy(id: string, hint: boolean, error: boolean): string | undefined {
  const ids = [hint ? `${id}-hint` : null, error ? `${id}-error` : null];
  const described = ids.filter((entry): entry is string => entry !== null).join(' ');
  return described === '' ? undefined : described;
}

/** Labelled single-line field used by every create dialog; shows a field
 * error under the input (card F1) with the same alert semantics screens and
 * assistive technology expect. */
export function TextField({
  id,
  label,
  value,
  onChange,
  hint,
  autoComplete = 'off',
  error,
  type = 'text',
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  autoComplete?: string;
  error?: string;
  /** Card E2: the account page needs password inputs in its dialog. */
  type?: string;
}) {
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        type={type}
        value={value}
        autoComplete={autoComplete}
        aria-invalid={error !== undefined}
        aria-describedby={describedBy(id, hint !== undefined, error !== undefined)}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint !== undefined && (
        <span id={`${id}-hint`} className="field__hint">
          {hint}
        </span>
      )}
      {error !== undefined && (
        <span id={`${id}-error`} className="field__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/** Labelled multi-line field for descriptions (see TextField for the error
 * semantics). */
export function TextAreaField({
  id,
  label,
  value,
  onChange,
  error,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
}) {
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <textarea
        id={id}
        rows={3}
        value={value}
        aria-invalid={error !== undefined}
        aria-describedby={describedBy(id, false, error !== undefined)}
        onChange={(event) => onChange(event.target.value)}
      />
      {error !== undefined && (
        <span id={`${id}-error`} className="field__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
