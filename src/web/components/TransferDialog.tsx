import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { TransferCheck, TransferNoteCode } from '../api/transfers.js';

/**
 * Card V10: the drop dialog of VaultDrop.dc.html. It opens at the row the
 * pointer released on and asks the one question the transfer cannot answer
 * itself — copy or move. Copy is preselected (Enter accepts it, Esc
 * cancels); Move only appears when the server says the source may be
 * trashed (task 4). The check run's notes render as the short loss list
 * below the direction hint.
 */

// i18n-keys: tree:transferAddTitle tree:transferVaultToWikiHint tree:transferPageToVaultHint
// i18n-keys: tree:transferCopy tree:transferCopyHintVault tree:transferCopyHintPage
// i18n-keys: tree:transferMove tree:transferMoveHintVault tree:transferMoveHintPage
// i18n-keys: tree:transferCancel tree:transferSubPages tree:transferWorking
const NOTE_KEYS: Record<TransferNoteCode, string> = {
  comments: 'tree:noteComments',
  inlineComments: 'tree:noteInlineComments',
  versionsKept: 'tree:noteVersionsKept',
  permissionsKept: 'tree:notePermissionsKept',
  columnsStacked: 'tree:noteColumnsStacked',
  mergedCells: 'tree:noteMergedCells',
  imagesCopied: 'tree:noteImagesCopied',
  attachmentsCopied: 'tree:noteAttachmentsCopied',
  pageLinksKept: 'tree:notePageLinksKept',
  frontmatterDropped: 'tree:noteFrontmatterDropped',
  rawAsCode: 'tree:noteRawAsCode',
  vaultLinksKept: 'tree:noteVaultLinksKept',
  historyLeftBehind: 'tree:noteHistoryLeftBehind',
  linksUnresolved: 'tree:noteLinksUnresolved',
};

// Dynamic keys: the check run reports loss notes by code, so the mapping
// below is the only place they appear — declared for the i18n gate:
// i18n-keys: tree:noteComments tree:noteInlineComments tree:noteVersionsKept
// i18n-keys: tree:notePermissionsKept tree:noteColumnsStacked tree:noteMergedCells
// i18n-keys: tree:noteImagesCopied tree:noteAttachmentsCopied tree:notePageLinksKept
// i18n-keys: tree:noteFrontmatterDropped tree:noteRawAsCode tree:noteVaultLinksKept
// i18n-keys: tree:noteHistoryLeftBehind tree:noteLinksUnresolved
const DIALOG_WIDTH = 340;

export interface TransferDialogProps {
  check: TransferCheck;
  /** Viewport coordinates of the row the drop happened on. */
  anchor: { left: number; top: number };
  pending: boolean;
  includeSubPages: boolean;
  onToggleSubPages: (value: boolean) => void;
  onCopy: () => void;
  onMove: () => void;
  onCancel: () => void;
}

export function TransferDialog(props: TransferDialogProps): React.ReactElement {
  const { check, anchor, pending, includeSubPages, onToggleSubPages, onCopy, onMove, onCancel } =
    props;
  const { t } = useTranslation();
  const primaryRef = useRef<HTMLButtonElement>(null);
  const moveRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    primaryRef.current?.focus();
  }, []);

  const toVault = check.direction === 'pageToVault';
  // The screen anchors the dialog slightly over the tree's right edge; the
  // runtime keeps it fully inside the viewport.
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - DIALOG_WIDTH - 12));
  const top = Math.max(8, Math.min(anchor.top, window.innerHeight - 320));

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onCancel();
    } else if (event.key === 'Enter' && event.target === primaryRef.current && !pending) {
      // Enter accepts the preselected Copy. The keydown is handled (and
      // defaulted) here so the activation happens exactly once — in
      // keyboards-only environments native button activation is not
      // guaranteed to follow the key press.
      event.preventDefault();
      onCopy();
    } else if (event.key === 'ArrowDown' && check.canMove) {
      event.preventDefault();
      moveRef.current?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      primaryRef.current?.focus();
    }
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="false"
      aria-labelledby="transfer-dialog-title"
      className="transfer-dialog"
      data-testid="transfer-dialog"
      style={{ position: 'fixed', left, top, width: DIALOG_WIDTH }}
      onKeyDown={onKeyDown}
    >
      <h2 id="transfer-dialog-title" className="transfer-dialog__title">
        {t('tree:transferAddTitle', { source: check.sourceTitle, target: check.targetTitle })}
      </h2>
      <p className="transfer-dialog__hint">
        {toVault ? t('tree:transferPageToVaultHint') : t('tree:transferVaultToWikiHint')}
      </p>
      {check.notes.length > 0 && (
        <ul className="transfer-dialog__notes">
          {check.notes.map((note) => (
            <li key={note.code}>{t(NOTE_KEYS[note.code], { count: note.count })}</li>
          ))}
        </ul>
      )}
      {check.hasSubPages && (
        <label className="transfer-dialog__subpages">
          <input
            type="checkbox"
            checked={includeSubPages}
            onChange={(event) => onToggleSubPages(event.currentTarget.checked)}
          />
          {t('tree:transferSubPages')}
        </label>
      )}
      <button
        type="button"
        ref={primaryRef}
        className="transfer-dialog__option transfer-dialog__option--primary"
        disabled={pending}
        onClick={onCopy}
      >
        <span className="transfer-dialog__option-title">{t('tree:transferCopy')}</span>
        <span className="transfer-dialog__option-hint">
          {toVault ? t('tree:transferCopyHintPage') : t('tree:transferCopyHintVault')}
        </span>
      </button>
      {check.canMove && (
        <button
          type="button"
          ref={moveRef}
          className="transfer-dialog__option"
          disabled={pending}
          onClick={onMove}
        >
          <span className="transfer-dialog__option-title">{t('tree:transferMove')}</span>
          <span className="transfer-dialog__option-hint">
            {toVault ? t('tree:transferMoveHintPage') : t('tree:transferMoveHintVault')}
          </span>
        </button>
      )}
      <button
        type="button"
        className="transfer-dialog__cancel"
        disabled={pending}
        onClick={onCancel}
      >
        {pending ? t('tree:transferWorking') : t('tree:transferCancel')}
      </button>
    </div>,
    document.body,
  );
}
