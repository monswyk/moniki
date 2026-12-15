import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';
import { usePage, useVersionRestore, useVersionsPage } from '../api/queries';
import type { VersionSource } from '../api/types';
import { FormDialog } from './Dialog';
import { useToast } from './toast';
import {
  hasUnpublishedChanges,
  versionTimeLabel,
  versionTimeTitle,
  type VersionsView,
} from './versions-state';

/**
 * History panel of the versions UI (card 29, Versions.dc.html aside): the
 * version list with number, author, relative time (absolute in the tooltip)
 * and the source badge, the "Unpublished changes" entry on top for pages
 * that hold content but were never published, and the restore action for
 * editors. The whole selection state lives in the URL (versions-state.ts),
 * so the panel and the content area stay in sync through navigation alone.
 * Paging uses the server's limit/offset; the sentinel at the list end loads
 * the next page as it scrolls into view.
 */

/** i18n label keys for the source badge (Versions.dc.html "Web"/"MCP"/"Import"). */
// i18n-keys: history:sourceUi history:sourceMcp history:sourceImport
const SOURCE_KEYS: Record<VersionSource, string> = {
  ui: 'history:sourceUi',
  mcp: 'history:sourceMcp',
  import: 'history:sourceImport',
};

/** Confirmation dialog shared by the panel card and the version banner.
 * After a successful restore the caller leaves the history view, so the
 * reader sees the reloaded page content (the caches are invalidated by the
 * mutation itself). */
export function RestoreVersionDialog({
  pageId,
  version,
  onClose,
  onDone,
}: {
  pageId: string;
  version: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const restore = useVersionRestore();
  const pushToast = useToast();
  return (
    <FormDialog
      title={t('history:restoreTitle', { version })}
      submitLabel={t('history:restoreConfirm')}
      busyLabel={t('history:restoring')}
      canSubmit
      pending={restore.isPending}
      error={restore.isError ? restore.error.message : null}
      onClose={onClose}
      scrimClassName="dialog-scrim--versions"
      onSubmit={() =>
        restore.mutate(
          { pageId, version },
          {
            onSuccess: (result) => {
              pushToast({
                text: t('history:restoredToast', { from: version, to: result.version }),
              });
              onDone();
            },
          },
        )
      }
    >
      <p>{t('history:restoreBody')}</p>
    </FormDialog>
  );
}

export function HistoryPanel({ pageId, view }: { pageId: string; view: VersionsView }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const page = usePage(pageId);
  const versions = useVersionsPage(pageId);

  const items = useMemo(
    () => versions.data?.pages.flatMap((list) => list.items) ?? [],
    [versions.data],
  );
  const latestVersion = items[0]?.version;
  const unpublished = page.data !== undefined && hasUnpublishedChanges(page.data);
  const canEdit = page.data?.role === 'editor' || page.data?.role === 'admin';

  const [restoreTarget, setRestoreTarget] = useState<number | null>(null);

  const selectVersion = (version: number | 'live'): void => {
    navigate(`${location.pathname}?version=${version}`);
  };

  // --- infinite scroll (paging) ---------------------------------------------
  const sentinelRef = useRef<HTMLDivElement>(null);
  const hasNext = versions.hasNextPage === true && !versions.isFetchingNextPage;
  useEffect(() => {
    if (!hasNext) {
      return;
    }
    const node = sentinelRef.current;
    if (node === null) {
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      // jsdom has no observer; pages then load eagerly, which is exactly
      // what the paging test asserts against the mocked offset requests.
      void versions.fetchNextPage();
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        void versions.fetchNextPage();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasNext, versions]);

  // --- selection marks (Versions.dc.html frames) -----------------------------
  const selectedVersion = view.kind === 'version' ? view.version : undefined;
  const diffFrom = view.kind === 'diff' ? view.from : undefined;
  const diffTo = view.kind === 'diff' ? view.to : undefined;

  const frameClass = (version: number | 'live'): string => {
    if (diffFrom !== undefined && version === diffFrom) {
      return ' is-from';
    }
    if (diffTo !== undefined && version === diffTo) {
      return ' is-to';
    }
    if (selectedVersion !== undefined && version === selectedVersion) {
      return ' is-from';
    }
    return '';
  };

  /** The card carrying the restore button: the viewed version, or — as in
   * the screen — the left side of an open comparison. */
  const restoreVersion = (() => {
    if (!canEdit) {
      return null;
    }
    if (view.kind === 'version' && typeof view.version === 'number') {
      return view.version;
    }
    if (view.kind === 'diff') {
      return view.from;
    }
    return null;
  })();

  const body = (() => {
    if (versions.isPending) {
      return <p className="history-panel__note">{t('tree:loading')}</p>;
    }
    if (versions.isError) {
      return <p className="history-panel__note">{t('tree:error')}</p>;
    }
    const rows = items.map((item) => {
      const selected = restoreVersion !== null && item.version === restoreVersion;
      return (
        <div key={item.version} className={`history-card${frameClass(item.version)}`}>
          <button
            type="button"
            className="history-card__select"
            aria-pressed={frameClass(item.version) !== ''}
            onClick={() => selectVersion(item.version)}
          >
            <span className="history-card__top">
              <span className="history-card__title">
                {item.version === latestVersion
                  ? t('history:versionCurrent', { version: item.version })
                  : t('history:versionTitle', { version: item.version })}
              </span>
              <span className="history-card__source">{t(SOURCE_KEYS[item.source])}</span>
            </span>
            <span className="history-card__meta" title={versionTimeTitle(item.createdAt)}>
              {item.author === null
                ? versionTimeLabel(item.createdAt, t)
                : `${item.author.name} · ${versionTimeLabel(item.createdAt, t)}`}
            </span>
          </button>
          {selected && (
            <button
              type="button"
              className="history-card__restore"
              onClick={() => setRestoreTarget(item.version)}
            >
              {t('history:restoreButton')}
            </button>
          )}
        </div>
      );
    });
    return (
      <>
        {unpublished && (
          <div className={`history-card${frameClass('live')}`}>
            <button
              type="button"
              className="history-card__select"
              aria-pressed={frameClass('live') !== ''}
              onClick={() => selectVersion('live')}
            >
              <span className="history-card__top">
                <span className="history-card__title">{t('history:unpublishedEntry')}</span>
              </span>
              {page.data !== undefined && (
                <span className="history-card__meta" title={versionTimeTitle(page.data.updatedAt)}>
                  {page.data.updatedByName === null || page.data.updatedByName === ''
                    ? versionTimeLabel(page.data.updatedAt, t)
                    : `${page.data.updatedByName} · ${versionTimeLabel(page.data.updatedAt, t)}`}
                </span>
              )}
            </button>
          </div>
        )}
        {rows}
        {items.length === 0 && <p className="history-panel__note">{t('history:empty')}</p>}
        {/* Paging sentinel: observed by the IntersectionObserver above. */}
        <div ref={sentinelRef} aria-hidden="true" />
        {versions.isFetchingNextPage && <p className="history-panel__note">{t('tree:loading')}</p>}
      </>
    );
  })();

  return (
    <div className="history-panel">
      <h2 className="history-panel__heading">{t('history:heading')}</h2>
      {body}
      {restoreTarget !== null && (
        <RestoreVersionDialog
          pageId={pageId}
          version={restoreTarget}
          onClose={() => setRestoreTarget(null)}
          onDone={() => {
            setRestoreTarget(null);
            navigate(location.pathname);
          }}
        />
      )}
    </div>
  );
}
