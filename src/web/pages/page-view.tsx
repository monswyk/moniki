import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useParams } from 'react-router';
import {
  rootChildren,
  usePage,
  usePagePublish,
  useTreeRoot,
  useVersion,
  useVersionsPage,
} from '../api/queries';
import { api, ApiError } from '../api/client';
import { isPageContentEmpty } from '../api/types';
import { useAuthMe } from '../auth';
import { pageHref, parsePageParam } from '../routes';
import { PageContent } from '../components/PageContent';
import { DiffView } from '../components/DiffView';
import { RestoreVersionDialog } from '../components/HistoryPanel';
import {
  hasUnpublishedChanges,
  parseVersionsView,
  versionTimeTitle,
} from '../components/versions-state';
import { PageEditor } from '../editor/PageEditor';
import { ConnectionIndicator, PresenceAvatars } from '../editor/presence';
import { useCollab } from '../editor/use-collab';
import { lastChangeLabel, OverviewList, type OverviewItem } from '../components/OverviewList';
import { PageDialog } from '../components/create-dialogs';
import { useToast } from '../components/toast';
import { BreadcrumbTrail, ErrorNote, LoadingNote, NewButton, useTenantCrumb } from './shared';

/** Keystrokes inside text inputs (or the editor itself) never trigger the
 * global `E` shortcut (card 20). */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  );
}

/**
 * `/page/:pageId-:slug?` — the page view: title, breadcrumb, status. An
 * empty document shows the i18n hint "No content yet"; real published
 * documents render through `PageContent` read-only (card 19). Existing
 * sub-pages are listed under the content; "New" adds a sub-page for editors.
 *
 * Editing (cards 20 and 24, docs/spec/04): "Edit" or the `E` key switches
 * this same view into the TipTap editor without navigation; the title
 * becomes an inline field saved through `nodes.rename` on blur. The content
 * lives in the shared Yjs document that the collaboration server persists
 * live, and "Publish" snapshots that live state into a new version — so
 * leaving edit mode never needs a confirmation.
 */
export function PageView() {
  const { t } = useTranslation();
  const { tenantKey = '', pageParam = '' } = useParams<{ tenantKey: string; pageParam: string }>();
  const { pageId } = parsePageParam(pageParam);
  const navigate = useNavigate();
  const location = useLocation();
  // Versions UI (card 29): the whole history state lives in the search
  // params (`?history=1`, `?version=n`, `?diff=a..b`), so every view is a
  // deep link and Back/Forward work without extra state.
  const view = parseVersionsView(location.search);
  const viewingVersion = view.kind === 'version' ? view.version : null;
  const [restoreTarget, setRestoreTarget] = useState<number | null>(null);
  const versionList = useVersionsPage(
    viewingVersion !== null && typeof viewingVersion === 'number' ? pageId : undefined,
  );
  const versionDetail = useVersion(
    pageId,
    viewingVersion !== null && typeof viewingVersion === 'number' ? viewingVersion : undefined,
  );
  const [showNew, setShowNew] = useState(false);
  const tenantCrumb = useTenantCrumb(tenantKey);
  const page = usePage(pageId);
  const tree = useTreeRoot('page', pageId);
  const contentJson = page.data?.contentJson ?? null;

  // --- edit mode (card 20; collaboration in card 24) -----------------------
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  // Failed file uploads surface as a toast (card 22b); the placeholder in
  // the editor is already gone when this fires.
  const pushToast = useToast();
  const queryClient = useQueryClient();
  const me = useAuthMe();
  const publish = usePagePublish();

  const canEdit = page.data?.role === 'editor' || page.data?.role === 'admin';

  // One Yjs session while the editor is open (spec 04): the document is
  // `page:<pageId>` on /collab, the server seeds it from the last publish
  // and persists every live change — there is no local draft, so dirty
  // tracking and the discard dialog are gone.
  const collab = useCollab({
    enabled: editing && canEdit,
    pageId,
    userId: me.data?.user.id,
    userName: me.data?.user.name,
  });

  const enterEdit = useCallback(() => {
    if (page.data === undefined) {
      return;
    }
    setDraftTitle(page.data.title);
    publish.reset();
    setEditing(true);
  }, [page.data, publish]);

  const exitEdit = (): void => {
    setEditing(false);
    // Live edits are persisted server-side already: status badge and meta
    // line (and the tree label after a rename) must refetch.
    void queryClient.invalidateQueries({ queryKey: ['page', pageId] });
    void queryClient.invalidateQueries({ queryKey: ['tree'] });
  };

  // `E` enters edit mode (read mode only, never inside inputs). The version
  // and diff views are read-only renderings — editing there would hide the
  // selected state behind the editor, so the shortcut is off there.
  useEffect(() => {
    if (!canEdit || editing || showNew || view.kind === 'version' || view.kind === 'diff') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) {
        return;
      }
      if (isTypingTarget(event.target)) {
        return;
      }
      if (event.key.toLowerCase() !== 'e') {
        return;
      }
      event.preventDefault();
      enterEdit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [canEdit, editing, showNew, enterEdit, view.kind]);

  // Title editing stays a plain field: saved via `nodes.rename` on blur
  // (card 24). An empty field reverts to the stored title.
  const renamePage = useMutation<void, Error, string>({
    mutationFn: async (title) => {
      await api<Record<string, unknown>>(`/api/nodes/page/${pageId}/title`, {
        method: 'PATCH',
        body: { title },
      });
    },
    onSuccess: () => {
      // The server re-derives the slug on a rename; the URL keeps resolving
      // by id, so refetching page and tree is enough.
      void queryClient.invalidateQueries({ queryKey: ['page', pageId] });
      void queryClient.invalidateQueries({ queryKey: ['tree'] });
    },
    onError: (error) => {
      pushToast({
        text:
          error instanceof ApiError && error.message !== ''
            ? error.message
            : t('tree:renameFailed'),
      });
    },
  });

  const commitTitle = (): void => {
    const current = page.data?.title ?? '';
    const next = draftTitle.trim();
    if (next === '') {
      setDraftTitle(current);
      return;
    }
    if (next !== current) {
      renamePage.mutate(next);
    }
  };

  // Publish without contentJson (spec 04 "Publish and versions"): the
  // server snapshots the live collaboration state itself.
  const onPublish = (): void => {
    publish.mutate({ pageId }, { onSuccess: () => exitEdit() });
  };
  // --------------------------------------------------------------------------

  const crumbs = (() => {
    if (page.data === undefined) {
      return [tenantCrumb, { label: t('common:loading') }];
    }
    const b = page.data.breadcrumb;
    return [
      tenantCrumb,
      { label: b.organization.title, to: `/t/${tenantKey}/o/${b.organization.id}` },
      {
        label: b.project.title,
        to: `/t/${tenantKey}/o/${b.organization.id}/p/${b.project.id}`,
      },
      { label: b.book.title, to: `/t/${tenantKey}/b/${b.book.id}` },
      ...(b.chapter !== null
        ? [{ label: b.chapter.title, to: `/t/${tenantKey}/c/${b.chapter.id}` }]
        : []),
      ...b.parents.map((parent) => ({ label: parent.title, to: pageHref(tenantKey, parent.id) })),
      { label: page.data.title },
    ];
  })();

  // In the version/diff views the page crumb is replaced by "Versions"
  // (the breadcrumb of Versions.dc.html).
  const displayCrumbs =
    view.kind === 'version' || view.kind === 'diff'
      ? [...crumbs.slice(0, -1), { label: t('history:crumb') }]
      : crumbs;

  const subpages: OverviewItem[] =
    tree.data !== undefined
      ? (rootChildren(tree.data, 'page') ?? []).map((node) => ({
          kind: 'page',
          id: node.id,
          title: node.title,
          description: null,
          to: pageHref(tenantKey, node.id),
          status: node.status,
        }))
      : [];

  const badge =
    page.data === undefined ? undefined : (
      <span className={`page-status page-status--${page.data.status}`}>
        {page.data.status === 'draft' ? t('tree:draft') : t('tree:statusPublished')}
      </span>
    );

  // Card 24 (spec 04 "Publish and versions"): a published page whose live
  // collaboration state is newer than the last publish. Drafts have no
  // published version to differ from, so the chip only applies to those.
  const unpublishedChip =
    page.data !== undefined &&
    page.data.status === 'published' &&
    hasUnpublishedChanges(page.data) ? (
      <span className="page-status page-status--unpublished" data-testid="unpublished-chip">
        {t('editor:unpublishedChanges')}
      </span>
    ) : null;

  // Meta line of Page.dc.html: "Version n · last changed <relative> by
  // <name>". It degrades to the bare version line when the updater is
  // unknown (departed account) or an older response lacks the meta fields.
  const metaText = (() => {
    const data = page.data;
    if (data === undefined) {
      return '';
    }
    const versionOnly = t('tree:versionLine', { version: data.version });
    if (
      typeof data.updatedAt !== 'number' ||
      data.updatedByName === null ||
      data.updatedByName === ''
    ) {
      return versionOnly;
    }
    return t('tree:metaLine', {
      version: data.version,
      when: lastChangeLabel(data.updatedAt, t),
      by: t('tree:byUser', { name: data.updatedByName }),
    });
  })();

  // Banner line of the version view: "Viewing version n of <date>" — the
  // absolute timestamp comes from the (shared, cached) version list; a deep
  // link beyond the loaded pages degrades to the bare version line.
  const viewingItem =
    typeof viewingVersion === 'number'
      ? (versionList.data?.pages.flatMap((list) => list.items) ?? []).find(
          (item) => item.version === viewingVersion,
        )
      : undefined;
  const versionBannerText =
    viewingVersion === 'live'
      ? t('history:viewingLive')
      : typeof viewingVersion === 'number'
        ? viewingItem !== undefined
          ? t('history:viewingVersion', {
              version: viewingVersion,
              when: versionTimeTitle(viewingItem.createdAt),
            })
          : t('history:viewingVersionShort', { version: viewingVersion })
        : '';

  return (
    <>
      <BreadcrumbTrail crumbs={displayCrumbs} />
      {editing ? (
        <div className="page-edit-header">
          <input
            className="page-title-input"
            value={draftTitle}
            aria-label={t('editor:titleLabel')}
            onChange={(event) => setDraftTitle(event.target.value)}
            onBlur={commitTitle}
          />
          <div className="page-editor-actions">
            {/* Editor.dc.html edit header left group: connection dot line
              and the avatar row of the other editors (card 24). */}
            <ConnectionIndicator status={collab.status} />
            <PresenceAvatars peers={collab.peers} />
            <button type="button" className="btn" onClick={exitEdit}>
              {t('editor:done')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              // Publishing before the document synced would snapshot an
              // empty state — the button waits for the connection.
              disabled={publish.isPending || collab.status !== 'connected'}
              onClick={onPublish}
            >
              {publish.isPending ? t('editor:publishing') : t('editor:publish')}
            </button>
          </div>
        </div>
      ) : view.kind === 'diff' ? null : (
        <header className="page-read">
          <div className="page-read__top">
            {badge}
            {unpublishedChip}
            <div className="page-actions">
              {/* Page.dc.html header actions: opens the history panel in the
                  right column (card 29). */}
              <button
                type="button"
                className="btn"
                onClick={() => navigate(`${location.pathname}?history=1`)}
              >
                {t('tree:versions')}
              </button>
              {canEdit ? (
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => {
                    // Editing from a version view returns to the live page.
                    if (view.kind === 'version') {
                      navigate(location.pathname);
                    }
                    enterEdit();
                  }}
                >
                  {t('editor:edit')}
                </button>
              ) : null}
            </div>
          </div>
          <h1 className="page-read__title">{page.data?.title ?? t('common:loading')}</h1>
          {metaText === '' ? null : <p className="page-read__meta">{metaText}</p>}
        </header>
      )}
      {view.kind === 'diff' ? (
        <DiffView pageId={pageId} from={view.from} to={view.to} />
      ) : page.isPending ? (
        <LoadingNote />
      ) : page.isError ? (
        <ErrorNote error={page.error} />
      ) : view.kind === 'version' ? (
        <>
          <div className="version-banner" data-testid="version-banner">
            <p className="version-banner__text">{versionBannerText}</p>
            <div className="version-banner__actions">
              <button type="button" className="btn" onClick={() => navigate(location.pathname)}>
                {t('history:back')}
              </button>
              {canEdit && typeof viewingVersion === 'number' ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setRestoreTarget(viewingVersion)}
                >
                  {t('history:bannerRestore')}
                </button>
              ) : null}
              {typeof viewingVersion === 'number' ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => navigate(`${location.pathname}?diff=${viewingVersion}..live`)}
                >
                  {t('history:compareWithCurrent')}
                </button>
              ) : null}
            </div>
          </div>
          {viewingVersion === 'live' ? (
            contentJson !== null && !isPageContentEmpty(contentJson) ? (
              <PageContent contentJson={contentJson} />
            ) : (
              <p data-testid="no-content-yet">{t('tree:noContentYet')}</p>
            )
          ) : versionDetail.isPending ? (
            <LoadingNote />
          ) : versionDetail.isError ? (
            <ErrorNote error={versionDetail.error} />
          ) : isPageContentEmpty(versionDetail.data.contentJson) ? (
            <p data-testid="no-content-yet">{t('tree:noContentYet')}</p>
          ) : (
            <PageContent contentJson={versionDetail.data.contentJson} />
          )}
        </>
      ) : editing ? (
        collab.session === null ? (
          // The session appears in the same commit that flips editing on;
          // one frame of loading beats mounting an editor that would then
          // be torn down and rebuilt with the Yjs bindings.
          <LoadingNote />
        ) : (
          <>
            {publish.isError && (
              <p className="dialog__error" role="alert">
                {publish.error instanceof Error ? publish.error.message : String(publish.error)}
              </p>
            )}
            <PageEditor
              key={pageId}
              collab
              pageId={pageId}
              extensions={collab.session.extensions}
              onUploadError={(filename) =>
                pushToast({ text: t('editor:uploadFailed', { filename }) })
              }
            />
          </>
        )
      ) : (
        <>
          {contentJson !== null && !isPageContentEmpty(contentJson) ? (
            <PageContent contentJson={contentJson} />
          ) : (
            <p data-testid="no-content-yet">{t('tree:noContentYet')}</p>
          )}
          {subpages.length > 0 || canEdit ? (
            <section className="subpages">
              <div className="subpages__head">
                <h2 className="subpages__label">{t('tree:subpages')}</h2>
                {canEdit ? (
                  <NewButton onClick={() => setShowNew(true)} label={t('tree:newSubpage')} />
                ) : null}
              </div>
              {subpages.length > 0 ? (
                <OverviewList
                  items={subpages}
                  scope={{
                    parent: page.data !== undefined ? { type: 'page', id: page.data.id } : null,
                    bookId: page.data?.bookId,
                  }}
                />
              ) : null}
            </section>
          ) : null}
        </>
      )}
      {showNew && !editing && (
        <PageDialog placement={{ parentPageId: pageId }} onClose={() => setShowNew(false)} />
      )}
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
    </>
  );
}
