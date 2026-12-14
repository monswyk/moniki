import { Outlet, useLocation, useParams } from 'react-router';
import { useAuthMe } from '../auth';
import { AppLayout } from '../components/AppLayout';
import { NavTree } from '../components/NavTree';
import { NodeActionsProvider } from '../components/node-actions';
import { PageInfoPanel, usePageToc } from '../components/page-info-panel';

/**
 * Shell for every tenant route: application layout with the navigation tree
 * in the left sidebar and the page info panel (TOC) in the right column when
 * the current page has sections; the routed page renders in the center
 * column (its breadcrumb and header are part of the page, its data hooks
 * share the react-query cache with the tree). The node-actions provider wraps
 * both columns so the context menu, rename, move and delete work from tree
 * rows and overview tiles alike (card 18b).
 */
export function TenantPage() {
  const { tenantKey } = useParams<{ tenantKey: string }>();
  const location = useLocation();
  const me = useAuthMe();
  const tenantName = me.data?.tenant?.name ?? tenantKey ?? '';
  const userName = me.data?.user.name ?? '';
  const toc = usePageToc();
  const activeId = location.hash.replace('#', '');
  const rightPanel =
    toc.length > 0 ? (
      <PageInfoPanel items={toc} activeId={activeId !== '' ? activeId : undefined} />
    ) : undefined;
  return (
    <NodeActionsProvider>
      <AppLayout
        tenantKey={tenantKey ?? ''}
        tenantName={tenantName}
        userName={userName}
        sidebar={<NavTree />}
        rightSidebar={rightPanel}
      >
        <Outlet />
      </AppLayout>
    </NodeActionsProvider>
  );
}
