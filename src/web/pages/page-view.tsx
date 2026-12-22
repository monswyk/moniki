import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useParams } from 'react-router';
import {
  rootChildren,
  usePage,
  usePagePublish,
  usePageUnpublish,
  useTreeRoot,
  useVersion,
  useVersionsPage,
} from '../api/queries';
import { api, ApiError } from '../api/client';
import { isPageContentEmpty } from '../api/types';
import { PAGE_META_MAP } from '../../shared/page-meta';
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
import { useToast } from '../components/toast';
import { BreadcrumbTrail, ErrorNote, LoadingNote, useTenantCrumb } from './shared';

/**
 * `/page/:pageId-:slug?` — the page view: title, breadcrumb, status.
 *
 * Spec 10 §4: pages are always editable in place for editor/admin roles —
 * the TipTap editor with live collaboration is mounted as soon as the page
 * opens; there is no Edit/Done mode switch and no `E` shortcut. The title is
 * an inline field saved through `nodes.rename` on blur. The content lives in
 * the shared Yjs document that the collaboration server persists live, and
 * the Publish/Unpublish toggle (card U1) snapshots that live state into a
 * new version — or, when live and published content are equal, sets the
 * page back to draft.
 *
 * Viewers keep the read-only rendering: an empty document shows the i18n
 * hint "No content yet", real documents render through `PageContent`.
 * Sub-pages are listed under the content for every role. The version and
 * diff views stay read-only renderings for every role (card 29).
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

  const tenantCrumb = useTenantCrumb(tenantKey);
  const page = usePage(pageId);
  const tree = useTreeRoot('page', pageId);
  const contentJson = page.data?.contentJson ?? null;

  // --- always-on editing (spec 10 §4; collaboration from card 24) ---------
  // Failed file uploads surface as a toast (card 22b); the placeholder in
  // the editor is already gone when this fires.
  const pushToast = useToast();
  const queryClient = useQueryClient();
  const me = useAuthMe();
  const publish = usePagePublish();
  const unpublish = usePageUnpublish();

  const canEdit = page.data?.role === 'editor' || page.data?.role === 'admin';
  // The version and diff views are read-only renderings — the live editor
  // never mounts there, and the history panel (`?history=1`) keeps the
  // editor mounted next to it.
  const editorOpen = canEdit && view.kind !== 'version' && view.kind !== 'diff';

  // Title editing stays a plain field: saved via `nodes.rename` on blur
  // (card 24). An empty field reverts to the stored title. While untouched
  // (null) the input follows the stored title, so tree renames keep showing.
  const [draftTitle, setDraftTitle] = useState<string | null>(null);
  const titleValue = draftTitle ?? page.data?.title ?? '';

  // One Yjs session while the live page is open for a user who can edit
  // (spec 04): the document is `page:<pageId>` on /collab, the server seeds
  // it from the last publish and persists every live change — there is no
  // local draft, so dirty tracking and the discard dialog are gone.
  const collab = useCollab({
    enabled: editorOpen,
    pageId,
    userId: me.data?.user.id,
    userName: me.data?.user.name,
  });

  // Card B3: never mount the editor against an unsynced Yjs doc. The fresh
  // editor's local empty placeholder paragraph merges additively into the
  // shared fragment when the server document differs structurally and stays
  // there as a ghost block — the same collision card 24 avoided for
  // explicit dispatches (see PageEditor onCreate). provider.synced ('connected')
  // means the server fragment is fully local; the 'offline' fallback keeps
  // the editor usable when the collab server is unreachable (same behaviour
  // as before this fix). Reconnects do not remount: boot latches per page.
  const [editorBooted, setEditorBooted] = useState(false);
  useEffect(() => {
    setEditorBooted(false);
  }, [pageId]);
  useEffect(() => {
    if (collab.status === 'connected') {
      setEditorBooted(true);
    }
  }, [collab.status]);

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
    const next = (draftTitle ?? current).trim();
    if (next === '') {
      setDraftTitle(null);
      return;
    }
    if (next !== current) {
      renamePage.mutate(next);
    }
  };

  // Publish keeps the card-24 mechanism: without contentJson (spec 04
  // "Publish and versions") the server snapshots the live collaboration
  // state itself. Afterwards the status badge, the meta line (and the tree
  // label after a rename) must refetch.
  const onPublish = (): void => {
    publish.mutate(
      { pageId },
      {
        onSuccess: () => {
          void queryClient.invalidateQueries({ queryKey: ['page', pageId] });
          void queryClient.invalidateQueries({ queryKey: ['tree'] });
        },
      },
    );
  };
  // Card U1: the header carries ONE toggle. It offers "Unpublish" exactly
  // when the page is published AND the live state equals the published
  // content — a published page with pending changes must be published
  // first, then it can be unpublished (decided by Torsten for card U1).
  // The equality verdict comes from the server (hasUnpublishedChanges: the
  // timestamp pre-filter refined by a content comparison, see pages.get).
  const canUnpublish =
    page.data !== undefined &&
    page.data.status === 'published' &&
    !hasUnpublishedChanges(page.data);
  const onToggle = (): void => {
    if (canUnpublish) {
      unpublish.mutate({ pageId });
    } else {
      onPublish();
    }
  };

  // Card U1: keep the header honest while the page is live. The badge and
  // the toggle follow every change in the collaboration document: content
  // changes make the server see unpublished changes (debounced refetch —
  // the verdict is the server's, the client only asks again), and the
  // status stamp that publish/unpublish leave on the document makes ALL
  // connected clients refetch immediately, so the badge and the toggle
  // flip for other editors within one round trip.
  useEffect(() => {
    const ydoc = collab.session?.ydoc;
    if (ydoc === undefined || ydoc === null) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let storeTimer: ReturnType<typeof setTimeout> | null = null;
    const refetchPage = (delay: number): void => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        void queryClient.invalidateQueries({ queryKey: ['page', pageId] });
      }, delay);
    };
    // Typing (local or remote): let the burst settle, then ask the server.
    // A SECOND ask lands after the server's debounced collab store (~2 s,
    // docs/spec/04) has moved the persisted state — only then can the
    // server's comparison see the new content, so this is what flips the
    // toggle to "Publish" while the user keeps typing.
    const onContent = (): void => {
      refetchPage(800);
      if (storeTimer !== null) {
        clearTimeout(storeTimer);
      }
      storeTimer = setTimeout(() => {
        storeTimer = null;
        void queryClient.invalidateQueries({ queryKey: ['page', pageId] });
      }, 3200);
    };
    // A publish/unpublish stamp: refetch at once.
    const onMeta = (): void => refetchPage(0);
    const content = ydoc.getXmlFragment('default');
    const meta = ydoc.getMap(PAGE_META_MAP);
    content.observe(onContent);
    meta.observe(onMeta);
    return () => {
      content.unobserve(onContent);
      meta.unobserve(onMeta);
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (storeTimer !== null) {
        clearTimeout(storeTimer);
      }
    };
  }, [collab.session, pageId, queryClient]);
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

  // Navigation to direct sub-pages below the content (for every role);
  // creating happens in the tree only (spec 10 §2/§4).
  const subpagesSection =
    subpages.length > 0 ? (
      <section className="subpages">
        <div className="subpages__head">
          <h2 className="subpages__label">{t('tree:subpages')}</h2>
        </div>
        <OverviewList
          items={subpages}
          scope={{
            parent: page.data !== undefined ? { type: 'page', id: page.data.id } : null,
            bookId: page.data?.bookId,
          }}
        />
      </section>
    ) : null;

  return (
    <>
      <BreadcrumbTrail crumbs={displayCrumbs} />
      {view.kind === 'diff' ? null : editorOpen ? (
        <>
          <div className="page-edit-header">
            <input
              className="page-title-input"
              value={titleValue}
              aria-label={t('editor:titleLabel')}
              onChange={(event) => setDraftTitle(event.target.value)}
              onBlur={commitTitle}
            />
            <div className="page-editor-actions">
              {/* Spec 10 §4 removed the mode switch, so the read-header
                chips and the history entry point live in this row now;
                the connection dot line and the avatar row of the other
                editors keep their place (card 24). */}
              {badge}
              {unpublishedChip}
              <ConnectionIndicator status={collab.status} />
              <PresenceAvatars peers={collab.peers} />
              <button
                type="button"
                className="btn"
                onClick={() => navigate(`${location.pathname}?history=1`)}
              >
                {t('tree:versions')}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                data-testid="publish-toggle"
                // Publishing before the document synced would snapshot an
                // empty state — the button waits for the connection. The
                // toggle keeps that gate for both directions: flipping the
                // status from a view that is offline and possibly stale
                // would undo (or repeat) an action the user cannot see
                // anymore (card U1).
                disabled={publish.isPending || unpublish.isPending || collab.status !== 'connected'}
                onClick={onToggle}
              >
                {publish.isPending
                  ? t('editor:publishing')
                  : unpublish.isPending
                    ? t('editor:unpublishing')
                    : canUnpublish
                      ? t('editor:unpublish')
                      : t('editor:publish')}
              </button>
            </div>
          </div>
          {metaText === '' ? null : <p className="page-read__meta">{metaText}</p>}
        </>
      ) : (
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
      ) : editorOpen ? (
        collab.session === null || !(editorBooted || collab.status === 'offline') ? (
          // The session appears on the commit where auth and page data
          // resolved; one frame of loading beats mounting an editor that
          // would then be torn down and rebuilt with the Yjs bindings.
          // The second condition is the card-B3 ghost-block gate: the
          // editor only boots on the first synced doc (or when collab is
          // definitively offline).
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
            {subpagesSection}
          </>
        )
      ) : (
        <>
          {contentJson !== null && !isPageContentEmpty(contentJson) ? (
            <PageContent contentJson={contentJson} />
          ) : (
            <p data-testid="no-content-yet">{t('tree:noContentYet')}</p>
          )}
          {subpagesSection}
        </>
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
