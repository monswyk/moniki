import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Breadcrumbs, type Crumb } from './Breadcrumbs';

/**
 * Page bar of the page screen (docs/spec/design README §Page screen,
 * Editor.dc.html 27.12.2026): one row directly below the app header —
 * breadcrumb on the left; on the right the presence avatars, the
 * connection dot with state, "Last changed …", the Versions button with
 * the version number and the publish switch. `flex-wrap` moves the right
 * group to a second row when the space runs out.
 */
export function PageBar({ crumbs, children }: { crumbs: Crumb[]; children?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="page-bar" data-testid="page-bar">
      <nav className="page-bar__crumbs" aria-label={t('common:breadcrumbs')}>
        <Breadcrumbs crumbs={crumbs} />
      </nav>
      <div className="page-bar__right" data-testid="page-bar-right">
        {children}
      </div>
    </div>
  );
}

/** Clock glyph of the Versions button (Editor.dc.html line 87). */
function VersionsIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
      className="page-bar__versions-icon"
    >
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5M12 7v5l3 2" />
    </svg>
  );
}

/** Button that opens the history panel (unchanged entry point of card 29)
 * with the current version number as the screen shows it ("Versions v3"). */
export function VersionsButton({
  version,
  onClick,
}: {
  version: number | null;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="page-bar__versions"
      data-testid="versions-button"
      onClick={onClick}
    >
      <VersionsIcon />
      {t('tree:versions')}
      {version !== null && (
        <span className="page-bar__version-num" data-testid="version-num">
          {`v${String(version)}`}
        </span>
      )}
    </button>
  );
}

/**
 * Publish role switch (card U1 behaviour, page screen of 27.12.2026):
 * draft → off with the label "Draft", click publishes; published and
 * unchanged → on with "Published", click unpublishes; published with
 * unpublished changes → a primary "Publish changes" button instead of the
 * switch. Disabled while a request is pending or the live document is not
 * connected (snapshotting a stale or unsynced state would undo actions
 * the user cannot see — the card-24 gate). `data-testid="publish-toggle"`
 * is kept from card U1.
 */
export function PublishToggle({
  published,
  hasUnpublished,
  pending,
  disabled,
  onPublish,
  onUnpublish,
}: {
  published: boolean;
  hasUnpublished: boolean;
  pending: 'publish' | 'unpublish' | null;
  disabled: boolean;
  onPublish: () => void;
  onUnpublish: () => void;
}) {
  const { t } = useTranslation();
  const busy = disabled || pending !== null;
  // Card U1 decision: a published page with pending changes must be
  // published first — the screen shows a primary button instead of the
  // switch there, so unpublishing is never one accidental click away.
  if (published && hasUnpublished) {
    return (
      <button
        type="button"
        className="page-bar__publish-btn"
        data-testid="publish-toggle"
        disabled={busy}
        onClick={onPublish}
      >
        {pending === 'publish' ? t('editor:publishing') : t('editor:publishChanges')}
      </button>
    );
  }
  return (
    <button
      type="button"
      role="switch"
      aria-checked={published}
      className="publish-switch"
      data-testid="publish-toggle"
      disabled={busy}
      onClick={() => (published ? onUnpublish() : onPublish())}
    >
      <span className="publish-switch__track" aria-hidden="true">
        <span className="publish-switch__knob" />
      </span>
      {pending === 'unpublish'
        ? t('editor:unpublishing')
        : published
          ? t('tree:statusPublished')
          : t('tree:draft')}
    </button>
  );
}
