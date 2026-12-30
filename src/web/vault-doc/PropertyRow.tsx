/**
 * The properties row of the vault document (card V8b, VaultDoc.dc.html):
 * every simple frontmatter value — text, number, date, list — becomes a
 * chip that shows `key: value` with the key spelled exactly as in the file.
 * Clicking a chip edits its value inline (lists as comma separated text,
 * ISO dates get a date input); `+` adds a property; the chip menu removes
 * one. Complex YAML (anything the row cannot represent) is shown as a chip
 * too and edited as plain text. A change reaches the file through
 * `serializeVaultMarkdown`, which rewrites only the lines of the touched
 * property. Without frontmatter the row is hidden — the slash menu entry
 * "Properties" creates the block first.
 */

import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { useTranslation } from 'react-i18next';

import { frontmatterRegions, parseVaultMarkdown } from '../../shared/vault-markdown';
import type { VaultPropertyList, VaultPropertyValue } from '../../shared/vault-markdown';

export interface FrontmatterDraft {
  props: { key: string; value: VaultPropertyValue }[];
  complex: { id: number; text: string }[];
}

export interface PropertyRowProps {
  /** current file text (base or unsaved draft) */
  text: string;
  editable: boolean;
  /** applied through the editor's external-save pipeline */
  onChange: (next: FrontmatterDraft) => void;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isList(value: VaultPropertyValue): value is VaultPropertyList {
  return typeof value === 'object';
}

/** Textual rendering of a value inside its chip. */
function valueLabel(value: VaultPropertyValue): string {
  if (isList(value)) {
    return value.items.map((item) => (item === null ? '—' : String(item))).join(', ');
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  return String(value);
}

/** A committed edit string becomes the closest YAML type. */
export function inferValue(raw: string): VaultPropertyValue {
  const text = raw.trim();
  if (text === 'true') {
    return true;
  }
  if (text === 'false') {
    return false;
  }
  if (/^-?\d+(\.\d+)?$/.test(text)) {
    return Number(text);
  }
  return text;
}

/** Comma separated text back to list items (empty parts dropped). */
export function parseListInput(raw: string): string[] {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

export function PropertyRow({ text, editable, onChange }: PropertyRowProps): ReactElement | null {
  const { t } = useTranslation();
  const doc = parseVaultMarkdown(text);
  const lines = doc.frontmatter?.lines ?? [];
  const props = lines
    .filter(
      (line) =>
        line.key !== undefined && line.listContinuation !== true && line.value !== undefined,
    )
    .map((line) => ({ key: line.key!, value: line.value! }));
  const regions = frontmatterRegions(doc);
  // no frontmatter -> the row is hidden (the slash menu offers "Properties")
  const hidden = props.length === 0 && regions.length === 0;

  const [editing, setEditing] = useState<{ kind: 'prop'; key: string } | { kind: 'add' } | null>(
    null,
  );
  const [editText, setEditText] = useState('');
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [regionFor, setRegionFor] = useState<{ id: number; text: string } | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (menuFor === null) {
      return;
    }
    const close = (): void => setMenuFor(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [menuFor]);

  const commitProp = (key: string | null, raw: string): void => {
    let value: VaultPropertyValue;
    const existing = props.find((prop) => prop.key === key);
    if (existing !== undefined && isList(existing.value)) {
      value = { items: parseListInput(raw), style: existing.value.style, span: 1 };
    } else {
      value = inferValue(raw);
    }
    const next = props.map((prop) => (prop.key === key ? { ...prop, value } : prop));
    if (key !== null && !props.some((prop) => prop.key === key)) {
      next.push({ key: key!, value });
    }
    onChange({ props: next, complex: regions });
    setEditing(null);
  };

  const removeProp = (key: string): void => {
    onChange({
      props: props.filter((prop) => prop.key !== key),
      complex: regions,
    });
    setMenuFor(null);
  };

  const startEdit = (key: string, value: VaultPropertyValue): void => {
    if (!editable) {
      return;
    }
    setEditing({ kind: 'prop', key });
    setEditText(isList(value) ? value.items.join(', ') : valueLabel(value));
  };

  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, [editing]);

  if (hidden) {
    return null;
  }

  const editChip = (
    <span className="vault-prop-chip vault-prop-chip--editing">
      <input
        ref={inputRef}
        className="vault-prop-chip__input"
        data-testid="vault-prop-input"
        type={
          editing?.kind === 'prop' && typeof editText === 'string' && DATE_RE.test(editText)
            ? 'date'
            : 'text'
        }
        value={editText}
        placeholder={editing?.kind === 'add' ? t('vaults:propsAddPlaceholder') : undefined}
        onChange={(event) => setEditText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            if (editing?.kind === 'add') {
              const parts = editText.split(':');
              const key = (parts[0] ?? '').trim();
              const rest = parts.slice(1).join(':').trim();
              if (key !== '') {
                commitProp(key, rest);
              }
            } else if (editing !== null) {
              commitProp(editing.key, editText);
            }
          } else if (event.key === 'Escape') {
            setEditing(null);
          }
        }}
        onBlur={() => setEditing(null)}
      />
    </span>
  );

  return (
    <div
      className="vault-props"
      data-testid="vault-props-row"
      ref={rowRef}
      aria-label={t('vaults:propsLabel')}
    >
      {props.map((prop) =>
        editing !== null && editing.kind === 'prop' && editing.key === prop.key ? (
          <span key={prop.key} className="vault-prop-wrap">
            <span className="vault-prop-chip__key">{prop.key}</span>
            {editChip}
          </span>
        ) : (
          <span key={prop.key} className="vault-prop-wrap">
            <span className="vault-prop-chip__key">{prop.key}</span>
            <button
              type="button"
              className="vault-prop-chip"
              data-testid={`vault-prop-${prop.key}`}
              onClick={() => startEdit(prop.key, prop.value)}
            >
              <span className="vault-prop-chip__value">
                {valueLabel(prop.value) === '' ? '—' : valueLabel(prop.value)}
              </span>
            </button>
            {editable && (
              <button
                type="button"
                className="vault-prop-chip__menu-btn"
                aria-label={t('vaults:propsMenu')}
                data-testid={`vault-prop-menu-${prop.key}`}
                onClick={(event) => {
                  event.stopPropagation();
                  setMenuFor(menuFor === prop.key ? null : prop.key);
                }}
              >
                {'⋮'}
              </button>
            )}
            {menuFor === prop.key && (
              <div className="vault-prop-menu" data-testid={`vault-prop-menu-open-${prop.key}`}>
                <button type="button" onClick={() => removeProp(prop.key)}>
                  {t('vaults:propsRemove')}
                </button>
              </div>
            )}
          </span>
        ),
      )}
      {regions.map((region) => {
        const label = region.text.split('\n')[0]?.split(':')[0]?.trim() ?? 'YAML';
        return (
          <span key={region.id} className="vault-prop-wrap">
            <span className="vault-prop-chip__key">{label}</span>
            <button
              type="button"
              className="vault-prop-chip vault-prop-chip--complex"
              data-testid={`vault-prop-complex-${region.id}`}
              onClick={() => setRegionFor({ id: region.id, text: region.text })}
            >
              <span className="vault-prop-chip__value">YAML</span>
            </button>
          </span>
        );
      })}
      {editing?.kind === 'add' ? (
        editChip
      ) : editable ? (
        <button
          type="button"
          className="vault-props__add"
          data-testid="vault-props-add"
          aria-label={t('vaults:propsAdd')}
          onClick={() => {
            setEditText('');
            setEditing({ kind: 'add' });
          }}
        >
          {'+'}
        </button>
      ) : null}
      {regionFor !== null && (
        <div className="vault-prop-region-editor" data-testid="vault-prop-region-editor">
          <textarea
            className="vault-prop-region-editor__text"
            defaultValue={regionFor.text}
            rows={Math.min(16, regionFor.text.split('\n').length + 1)}
            onChange={(event) => setRegionFor({ id: regionFor.id, text: event.target.value })}
          />
          <div className="vault-prop-region-editor__actions">
            <button
              type="button"
              className="btn btn--primary"
              data-testid="vault-prop-region-save"
              onClick={() => {
                onChange({
                  props,
                  complex: regions.map((region) =>
                    region.id === regionFor.id ? { id: region.id, text: regionFor.text } : region,
                  ),
                });
                setRegionFor(null);
              }}
            >
              {t('vaults:propsApply')}
            </button>
            <button type="button" className="btn" onClick={() => setRegionFor(null)}>
              {t('common:cancel')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
