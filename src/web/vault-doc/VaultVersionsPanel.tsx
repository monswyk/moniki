/**
 * The versions panel of a vault document (card V8b, spec 13 §4): the list
 * with version number, author name and source next to the page bar's
 * "Versions" button, a line diff of the stored Markdown text between any two
 * selected versions, and the restore action — restoring writes a NEW version
 * holding the old text (via the editor's external-save path, so autosave
 * does not fight it). The selection interaction follows the space history
 * panel (card 29): one row selects, a second row diffs against it.
 */

import { useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { diffLines } from 'diff';

import type { VaultVersionMeta } from '../api/vaults';
import { fetchVaultVersion, restoreVaultVersion } from '../api/vaults';
import { ApiError } from '../api/client';
import { FormDialog } from '../components/Dialog';
import { useToast } from '../components/toast';
import { lastChangeLabel } from '../components/OverviewList';

const SOURCE_KEYS: Record<VaultVersionMeta['source'], string> = {
  ui: 'history:sourceUi',
  mcp: 'history:sourceMcp',
  import: 'history:sourceImport',
};

interface DiffLine {
  kind: 'same' | 'add' | 'del';
  text: string;
}

/** Line diff of two Markdown texts (card V8b: diff on the raw text). */
export function lineDiff(from: string, to: string): DiffLine[] {
  const out: DiffLine[] = [];
  for (const part of diffLines(from, to)) {
    const kind: DiffLine['kind'] = part.added ? 'add' : part.removed ? 'del' : 'same';
    const lines = part.value.split('\n');
    if (lines[lines.length - 1] === '') {
      lines.pop();
    }
    for (const text of lines) {
      out.push({ kind, text });
    }
  }
  return out;
}

/** Long unchanged runs collapse to a marker to keep the diff readable. */
function collapse(lines: DiffLine[]): (DiffLine | { kind: 'gap'; count: number })[] {
  const CONTEXT = 3;
  const out: (DiffLine | { kind: 'gap'; count: number })[] = [];
  let sameRun: DiffLine[] = [];
  const flush = (keep: number): void => {
    if (sameRun.length > CONTEXT * 2 + keep) {
      out.push(...sameRun.slice(0, keep === 0 ? CONTEXT : keep));
      out.push({ kind: 'gap', count: sameRun.length - (keep === 0 ? CONTEXT * 2 : keep) });
      if (keep === 0) {
        out.push(...sameRun.slice(-CONTEXT));
      }
    } else {
      out.push(...sameRun);
    }
    sameRun = [];
  };
  for (const line of lines) {
    if (line.kind === 'same') {
      sameRun.push(line);
    } else {
      flush(CONTEXT);
      out.push(line);
    }
  }
  flush(0);
  return out;
}

export interface VaultVersionsPanelProps {
  vaultId: string;
  nodeId: string;
  versions: VaultVersionMeta[];
  editable: boolean;
  onClose: () => void;
  /** the panel restored a version; the page adopts `text` as new content */
  onRestored: (
    text: string,
    meta: { contentHash: string; version: number; updatedAt: number },
  ) => void;
}

export function VaultVersionsPanel({
  vaultId,
  nodeId,
  versions,
  editable,
  onClose,
  onRestored,
}: VaultVersionsPanelProps): ReactElement {
  const { t } = useTranslation();
  const pushToast = useToast();
  const [selected, setSelected] = useState<number[]>([]);
  const [texts, setTexts] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState<number | null>(null);
  const [restoreFor, setRestoreFor] = useState<number | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const toggle = async (version: number): Promise<void> => {
    if (selected.includes(version)) {
      setSelected(selected.filter((v) => v !== version));
      return;
    }
    const next = [...selected, version].slice(-2);
    setSelected(next);
    if (texts[version] === undefined) {
      setLoading(version);
      try {
        const detail = await fetchVaultVersion(vaultId, nodeId, version);
        setTexts((prev) => ({ ...prev, [version]: detail.content }));
      } catch {
        pushToast({ text: t('vaults:versionsLoadFailed') });
      } finally {
        setLoading(null);
      }
    }
  };

  const diffPair = useMemo(() => {
    if (selected.length !== 2) {
      return null;
    }
    const first = selected[0]!;
    const second = selected[1]!;
    const older = first < second ? first : second;
    const newer = first < second ? second : first;
    const from = texts[older] ?? null;
    const to = texts[newer] ?? null;
    if (from === null || to === null) {
      return null;
    }
    return { older, newer, lines: collapse(lineDiff(from, to)) };
  }, [selected, texts]);

  const runRestore = async (): Promise<void> => {
    if (restoreFor === null) {
      return;
    }
    setRestoring(true);
    setRestoreError(null);
    try {
      let text = texts[restoreFor];
      if (text === undefined) {
        text = (await fetchVaultVersion(vaultId, nodeId, restoreFor)).content;
      }
      const result = await restoreVaultVersion(vaultId, nodeId, restoreFor);
      onRestored(text, {
        contentHash: result.contentHash,
        version: result.version,
        updatedAt: result.updatedAt,
      });
      setRestoreFor(null);
      pushToast({ text: t('vaults:versionRestored', { version: restoreFor }) });
    } catch (error) {
      setRestoreError(
        error instanceof ApiError && error.code === 'version_conflict'
          ? t('vaults:versionsConflict')
          : t('vaults:error'),
      );
    } finally {
      setRestoring(false);
    }
  };

  return (
    <aside className="vault-versions" data-testid="vault-versions-panel">
      <header className="vault-versions__header">
        <h2>{t('vaults:versionsTitle')}</h2>
        <button
          type="button"
          className="btn btn--icon"
          onClick={onClose}
          data-testid="vault-versions-close"
          aria-label={t('common:closePanel')}
        >
          {'×'}
        </button>
      </header>
      <div className="vault-versions__list">
        {versions.length === 0 && (
          <p className="vault-versions__empty">{t('vaults:versionsEmpty')}</p>
        )}
        {versions.map((meta) => (
          <div
            key={meta.version}
            className={`vault-versions__row${selected.includes(meta.version) ? ' is-selected' : ''}`}
            data-testid={`vault-version-${meta.version}`}
          >
            <button
              type="button"
              className="vault-versions__pick"
              onClick={() => void toggle(meta.version)}
            >
              <span className="vault-versions__number">
                {t('vaults:versionNumber', { version: meta.version })}
              </span>
              <span className="vault-versions__author">
                {meta.authorName ?? t('vaults:versionAnonymous')}
              </span>
              <span className="vault-versions__source">
                {t(SOURCE_KEYS[meta.source])}
                {meta.source === 'mcp' && meta.tokenName !== null ? ` · ${meta.tokenName}` : ''}
              </span>
              <span className="vault-versions__time">{lastChangeLabel(meta.createdAt, t)}</span>
            </button>
            {editable && (
              <button
                type="button"
                className="btn btn--icon vault-versions__restore"
                data-testid={`vault-version-restore-${meta.version}`}
                onClick={() => setRestoreFor(meta.version)}
              >
                {t('history:restoreButton')}
              </button>
            )}
          </div>
        ))}
      </div>
      {diffPair !== null && (
        <div className="vault-versions__diff" data-testid="vault-versions-diff">
          <div className="vault-versions__diff-head">
            {t('vaults:versionsDiffTitle', { from: diffPair.older, to: diffPair.newer })}
          </div>
          <pre className="vault-versions__diff-body">
            {diffPair.lines.map((line, index) =>
              line.kind === 'gap' ? (
                <span key={index} className="vault-diff__gap">
                  {'⋯'} {line.count}
                </span>
              ) : (
                <span key={index} className={`vault-diff__line vault-diff__line--${line.kind}`}>
                  {`${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '} ${line.text}`}
                </span>
              ),
            )}
          </pre>
        </div>
      )}
      {restoreFor !== null && (
        <FormDialog
          title={t('history:restoreTitle', { version: restoreFor })}
          submitLabel={t('history:restoreConfirm')}
          busyLabel={t('history:restoring')}
          canSubmit
          pending={restoring}
          error={restoreError}
          onClose={() => setRestoreFor(null)}
          onSubmit={() => void runRestore()}
        >
          <p>{t('vaults:restoreVaultHint', { version: restoreFor })}</p>
        </FormDialog>
      )}
    </aside>
  );
}
