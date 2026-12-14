import { Outlet, useParams } from 'react-router';
import { useAuthMe } from '../auth';
import { AppLayout } from '../components/AppLayout';
import { NavTree } from '../components/NavTree';
import { NodeActionsProvider } from '../components/node-actions';

/**
 * Shell for every tenant route: application layout with the navigation tree
 * in the left sidebar; the routed page renders in the center column (its
 * breadcrumb and header are part of the page, its data hooks share the
 * react-query cache with the tree). The node-actions provider wraps both
 * columns so the context menu, rename, move and delete work from tree rows
 * and overview tiles alike (card 18b).
 */
export function TenantPage() {
  const { tenantKey } = useParams<{ tenantKey: string }>();
  const me = useAuthMe();
  const tenantName = me.data?.tenant?.name ?? tenantKey ?? '';
  const userName = me.data?.user.name ?? '';
  return (
    <NodeActionsProvider>
      <AppLayout tenantName={tenantName} userName={userName} sidebar={<NavTree />}>
        <Outlet />
      </AppLayout>
    </NodeActionsProvider>
  );
}
