import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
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
import { PageBar, PublishToggle, VersionsButton } from '../components/page-bar';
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
import { ErrorNote, LoadingNote, useTenantCrumb } from './shared';

/**
 * `/t/:tenantKey/p/:pageParam` — the page screen of the 27.12.2026 design
 * (docs/spec/design README §Page screen, Editor.dc.html): a page bar
 * directly below the app header (breadcrumb left; presence, connection
 * state, "Last changed …", Versions and the publish switch right), the
 * editor toolbar docked below it, and the document as one rounded panel
 * surface on `bg`.
 *
 * Spec 10 §4: pages are always editable in place for editor/admin roles —
 * the TipTap editor with live collaboration is mounted as soon as the page
 * opens; there is no Edit/Done mode switch. The title is a borderless
 * field on the surface saved through `nodes.rename` on blur. The content
 * lives in the shared Yjs document that the collaboration server persists
 * live, and the publish switch (card U1, now a role switch in the page
 * bar) snapshots that live state into a new version — or, when live and
 * published content are equal, sets the page back to draft.
 *
 * Viewers keep the read-only rendering on the same page bar and surface —
 * without toolbar, switch and hover controls; an empty document shows the
 * i18n hint "No content yet". Sub-pages stay in the content area below the
 * document. The version and diff views reuse bar and surface with the
 * banner above the surface (card 29).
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
  // (null) the field follows the stored title, so tree renames keep
  // showing. The field is a textarea (F3): long titles wrap instead of
  // being cut off, so it grows with its content.
  const [draftTitle, setDraftTitle] = useState<string | null>(null);
  const titleValue = draftTitle ?? page.data?.title ?? '';
  const titleRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = titleRef.current;
    // jsdom reports no layout (scrollHeight 0) — there the fixed height of
    // the CSS remains, real browsers grow row by row with the wrapped text.
    if (el !== null && el.scrollHeight > 0) {
      el.style.height = 'auto';
      el.style.height = `${String(el.scrollHeight)}px`;
    }
  }, [titleValue]);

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

  // F3: the toolbar of PageEditor docks into the bar below the page bar
  // (portal host), so it stays on screen while the document scrolls.
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);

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
  // state itself. Afterwards the publish switch (and the tree label after
  // a rename) must refetch.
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
  // Card U1: a published page with pending changes must be published
  // first, then it can be unpublished (decided by Torsten for card U1) —
  // the page bar shows the primary "Publish changes" button there. The
  // equality verdict comes from the server (hasUnpublishedChanges: the
  // timestamp pre-filter refined by a content comparison, see pages.get).
  const published = page.data?.status === 'published';
  const hasUnpublished =
    page.data !== undefined && page.data.status === 'published' && hasUnpublishedChanges(page.data);

  // Card U1: keep the page bar honest while the page is live. The switch
  // follows every change in the collaboration document: content changes
  // make the server see unpublished changes (debounced refetch — the
  // verdict is the server's, the client only asks again), and the
  // status stamp that publish/unpublish leave on the document makes ALL
  // connected clients refetch immediately, so the switch flips for other
  // editors within one round trip.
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
    // switch to "Publish changes" while the user keeps typing.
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

  // Page bar meta: "Last changed <when> by <name>" — without a known
  // author (departed account or an older response lacking the fields) the
  // bar shows only the time.
  const lastChangedText = (() => {
    const data = page.data;
    if (data === undefined || typeof data.updatedAt !== 'number') {
      return null;
    }
    const when = lastChangeLabel(data.updatedAt, t);
    const by = data.updatedByName;
    return by === null || by === ''
      ? t('tree:lastChanged', { when })
      : t('tree:lastChangedBy', { when, name: by });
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

  // Navigation to direct sub-pages below the document (for every role);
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

  const openHistory = (): void => {
    navigate(`${location.pathname}?history=1`);
  };

  // The borderless title field of the surface (editors get the input,
  // every read-only view the matching heading).
  const titleInput = (
    <textarea
      ref={titleRef}
      className="page-title-input"
      data-testid="page-title"
      rows={1}
      value={titleValue}
      aria-label={t('editor:titleLabel')}
      onChange={(event) => setDraftTitle(event.target.value)}
      onBlur={commitTitle}
    />
  );

  return (
    <div className="page-screen" data-testid="page-screen">
      <PageBar crumbs={displayCrumbs}>
        {editorOpen && <PresenceAvatars peers={collab.peers} />}
        {editorOpen ? (
          <span className="page-bar__meta" data-testid="page-bar-meta">
            <ConnectionIndicator status={collab.status} />
            {lastChangedText !== null && (
              <>
                <span aria-hidden="true">·</span>
                {lastChangedText}
              </>
            )}
          </span>
        ) : (
          lastChangedText !== null && (
            <span className="page-bar__meta" data-testid="page-bar-meta">
              {lastChangedText}
            </span>
          )
        )}
        <span className="page-bar__divider" aria-hidden="true" />
        <VersionsButton version={page.data?.version ?? null} onClick={openHistory} />
        {editorOpen && page.data !== undefined && (
          <PublishToggle
            published={published}
            hasUnpublished={hasUnpublished}
            pending={publish.isPending ? 'publish' : unpublish.isPending ? 'unpublish' : null}
            // Publishing before the document synced would snapshot an
            // empty state — the switch waits for the connection. The gate
            // covers both directions: flipping the status from a view that
            // is offline and possibly stale would undo (or repeat) an
            // action the user cannot see anymore (card U1).
            disabled={collab.status !== 'connected'}
            onPublish={onPublish}
            // Card U1: the switch offers "unpublish" exactly when the page
            // is published AND the live state equals the published
            // content; with pending changes the button above publishes.
            onUnpublish={() => unpublish.mutate({ pageId })}
          />
        )}
      </PageBar>
      {view.kind === 'diff' ? (
        <div className="page-body">
          <div className="page-surface" data-testid="page-surface">
            <DiffView pageId={pageId} from={view.from} to={view.to} />
          </div>
        </div>
      ) : page.isPending ? (
        <div className="page-body">
          <div className="page-surface" data-testid="page-surface">
            <LoadingNote />
          </div>
        </div>
      ) : page.isError ? (
        <div className="page-body">
          <div className="page-surface" data-testid="page-surface">
            <ErrorNote error={page.error} />
          </div>
        </div>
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
          <div className="page-body">
            <article className="page-surface" data-testid="page-surface">
              <h1 className="page-title">{page.data?.title ?? t('common:loading')}</h1>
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
            </article>
          </div>
        </>
      ) : editorOpen ? (
        collab.session === null || !(editorBooted || collab.status === 'offline') ? (
          // The session appears on the commit where auth and page data
          // resolved; one frame of loading beats mounting an editor that
          // would then be torn down and rebuilt with the Yjs bindings.
          // The second condition is the card-B3 ghost-block gate: the
          // editor only boots on the first synced doc (or when collab is
          // definitively offline). The toolbar host is only rendered once
          // the editor itself mounts — an empty docked bar for one frame
          // would flash a chrome the page never has.
          <div className="page-body">
            <div className="page-surface" data-testid="page-surface">
              {titleInput}
            </div>
          </div>
        ) : (
          <>
            <div className="page-toolbar" data-testid="page-toolbar" ref={setToolbarHost} />
            <div className="page-body">
              <article className="page-surface" data-testid="page-surface">
                {titleInput}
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
                  toolbarHost={toolbarHost}
                  onUploadError={(filename) =>
                    pushToast({ text: t('editor:uploadFailed', { filename }) })
                  }
                />
              </article>
              {subpagesSection}
            </div>
          </>
        )
      ) : (
        <div className="page-body">
          <article className="page-surface" data-testid="page-surface">
            <h1 className="page-title">{page.data?.title ?? t('common:loading')}</h1>
            {contentJson !== null && !isPageContentEmpty(contentJson) ? (
              <PageContent contentJson={contentJson} />
            ) : (
              <p data-testid="no-content-yet">{t('tree:noContentYet')}</p>
            )}
          </article>
          {subpagesSection}
        </div>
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
    </div>
  );
}
