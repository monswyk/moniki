import { Outlet, useLocation, useParams } from 'react-router';
import { useAuthMe } from '../auth';
import { AppLayout } from '../components/AppLayout';
import { HistoryPanel } from '../components/HistoryPanel';
import { NavTree } from '../components/NavTree';
import { NodeActionsProvider } from '../components/node-actions';
import { PageInfoPanel, usePageToc, useTocScrollSpy } from '../components/page-info-panel';
import { isVersionsView, pageIdFromPath, parseVersionsView } from '../components/versions-state';
import { VaultLiveBridge } from '../vault-doc/live';

/**
 * Shell for every tenant route: application layout with the navigation tree
 * in the left sidebar and the page info panel (TOC) in the right column when
 * the current page has sections; the routed page renders in the center
 * column (its breadcrumb and header are part of the page, its data hooks
 * share the react-query cache with the tree). The node-actions provider wraps
 * both columns so the context menu, rename, move and delete work from tree
 * rows and overview tiles alike (card 18b).
 *
 * While a versions search-param is set (card 29), the right column shows the
 * history panel instead of the TOC — the panel and the content area both
 * read the same URL, so the selection stays in sync.
 */
export function TenantPage() {
  const { tenantKey } = useParams<{ tenantKey: string }>();
  const location = useLocation();
  const me = useAuthMe();
  const tenantName = me.data?.tenant?.name ?? tenantKey ?? '';
  const userName = me.data?.user.name ?? '';
  const toc = usePageToc();
  // Scroll spy with hash override (card 26): while reading, the section at
  // the reading line is highlighted; a `#<blockId>` deep link or sidebar
  // click wins until the next scroll.
  const activeId = useTocScrollSpy(toc, location.hash.replace('#', ''));
  const pageId = pageIdFromPath(location.pathname);
  const versionsView =
    pageId !== null ? parseVersionsView(location.search) : ({ kind: 'page' } as const);
  const showHistory = pageId !== null && isVersionsView(versionsView);
  const rightPanel = showHistory ? (
    <HistoryPanel pageId={pageId} view={versionsView} />
  ) : toc.length > 0 ? (
    <PageInfoPanel items={toc} activeId={activeId} />
  ) : undefined;
  return (
    <NodeActionsProvider>
      <VaultLiveBridge />
      <AppLayout
        tenantKey={tenantKey ?? ''}
        tenantName={tenantName}
        tenants={me.data?.tenants ?? []}
        userName={userName}
        sidebar={<NavTree />}
        rightSidebar={rightPanel}
        rightSidebarClassName={showHistory ? 'app-rightbar--versions' : undefined}
      >
        <Outlet />
      </AppLayout>
    </NodeActionsProvider>
  );
}
