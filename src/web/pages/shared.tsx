import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../api/client';
import { useAuthMe } from '../auth';
import { Breadcrumbs, type Crumb } from '../components/Breadcrumbs';
import { IconPlus } from '../components/icons';
import type { OverviewItem } from '../components/OverviewList';
import type { TreeNode } from '../api/types';

/** Shared building blocks for the tenant pages (card 17). */

/** The tenant itself is the first breadcrumb step on every tenant page. */
export function useTenantCrumb(tenantKey: string): Crumb {
  const me = useAuthMe();
  return { label: me.data?.tenant?.name ?? tenantKey, to: `/t/${tenantKey}` };
}

export function BreadcrumbTrail({ crumbs }: { crumbs: Crumb[] }) {
  const { t } = useTranslation();
  return (
    <nav className="app-breadcrumbs" aria-label={t('common:breadcrumbs')}>
      <Breadcrumbs crumbs={crumbs} />
    </nav>
  );
}

/** Page title row with the create buttons on the right (card 17: "New" in
 * the overview header). Overview.dc.html adds the entity description under
 * the title and sizes the overview header via `className`; the page view
 * keeps the default header. */
export function SectionHeader({
  title,
  badge,
  description,
  actions,
  className,
}: {
  title: string;
  badge?: ReactNode;
  description?: string | null;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={className === undefined ? 'app-page-header' : className}>
      <div className="app-page-header__main">
        <h1>
          {title}
          {badge}
        </h1>
        {description !== undefined && description !== null && description.length > 0 && (
          <p>{description}</p>
        )}
      </div>
      {actions !== undefined && <div className="page-actions">{actions}</div>}
    </header>
  );
}

export function LoadingNote() {
  const { t } = useTranslation();
  return <p>{t('common:loading')}</p>;
}

/** Failure note: the server already translated its error envelope, so the
 * `ApiError` message can be shown directly. */
export function ErrorNote({ error }: { error: unknown }) {
  return (
    <p className="error-text" role="alert">
      {error instanceof ApiError ? error.message : String(error)}
    </p>
  );
}

export function NewButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button type="button" className="btn btn--primary" onClick={onClick}>
      <IconPlus />
      {label}
    </button>
  );
}

/** Maps loaded `tree.get` nodes to overview entries; descriptions are not
 * part of the tree payload and are supplied by the caller from the `list`
 * services (pages have no description field by design). */
export function treeItems(
  nodes: TreeNode[],
  tenantKey: string,
  hrefFor: (node: TreeNode) => string,
  descriptions: Map<string, string | null>,
): OverviewItem[] {
  return nodes.map((node) => ({
    kind: node.type,
    id: node.id,
    title: node.title,
    description: descriptions.get(node.id) ?? null,
    to: hrefFor(node),
    status: node.status,
  }));
}

export function descriptionMap(
  rows: { id: string; description?: string | null }[] | undefined,
): Map<string, string | null> {
  const map = new Map<string, string | null>();
  if (rows !== undefined) {
    for (const row of rows) {
      map.set(row.id, row.description ?? null);
    }
  }
  return map;
}
