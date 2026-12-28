import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import { rootChildren, useSpace, useSpaces, useProjects, useTreeRoot } from '../api/queries';
import type { Space } from '../api/types';
import { nodeHref, resolveSegment } from '../routes';
import {
  OverviewList,
  ViewModeProvider,
  ViewToggle,
  type OverviewItem,
} from '../components/OverviewList';
import {
  BreadcrumbTrail,
  ErrorNote,
  LoadingNote,
  SectionHeader,
  descriptionMap,
  treeItems,
  useTenantCrumb,
} from './shared';

/**
 * Space level of the tenant routes (card 17, spec 10 §4): the tenant
 * root is the space overview, `/s/:spaceKey` shows the projects of one
 * space as tiles or list — navigation only. There are no create
 * buttons and no create dialogs here (card L5); structure is created in the
 * tree, so an empty tenant points at its "+" instead.
 */

export function TenantRootPage() {
  const { t } = useTranslation();
  const { tenantKey = '' } = useParams<{ tenantKey: string }>();
  const spaces = useSpaces();
  const tenantCrumb = useTenantCrumb(tenantKey);

  const items: OverviewItem[] = (spaces.data ?? []).map((space: Space) => ({
    kind: 'space',
    id: space.id,
    title: space.name,
    description: space.description,
    to: `/t/${tenantKey}/s/${space.key}`,
  }));

  return (
    <ViewModeProvider>
      <BreadcrumbTrail crumbs={[{ label: tenantCrumb.label }]} />
      <SectionHeader
        className="app-page-header app-page-header--overview"
        title={t('common:appName')}
        description={t('common:welcome')}
        actions={<ViewToggle />}
      />
      {spaces.isPending ? (
        <LoadingNote />
      ) : spaces.isError ? (
        <ErrorNote error={spaces.error} />
      ) : items.length === 0 ? (
        <p className="overview__empty">{t('common:emptyTenantHint')}</p>
      ) : (
        <OverviewList items={items} scope={{ parent: null }} />
      )}
    </ViewModeProvider>
  );
}

export function SpacePage() {
  const { t } = useTranslation();
  const { tenantKey = '', spaceKey = '' } = useParams<{ tenantKey: string; spaceKey: string }>();
  const tenantCrumb = useTenantCrumb(tenantKey);

  const spaces = useSpaces();
  const spaceId = resolveSegment(spaceKey, spaces.data);
  const space = useSpace(spaceId);
  const projects = useProjects(spaceId);
  const tree = useTreeRoot('space', spaceId);

  const resolvedKey = space.data?.key ?? spaceKey;
  const items =
    tree.data !== undefined
      ? treeItems(
          rootChildren(tree.data, 'space') ?? [],
          tenantKey,
          (node) => nodeHref(tenantKey, node, { spaceKey: resolvedKey }),
          descriptionMap(projects.data),
        )
      : [];

  return (
    <ViewModeProvider>
      <BreadcrumbTrail crumbs={[tenantCrumb, { label: space.data?.name ?? t('common:loading') }]} />
      <SectionHeader
        className="app-page-header app-page-header--overview"
        title={space.data?.name ?? t('common:loading')}
        description={space.data?.description}
        actions={<ViewToggle />}
      />
      {space.isPending ? (
        <LoadingNote />
      ) : space.isError ? (
        <ErrorNote error={space.error} />
      ) : tree.isPending ? (
        <LoadingNote />
      ) : tree.isError ? (
        <ErrorNote error={tree.error} />
      ) : (
        <OverviewList
          items={items}
          scope={{
            parent: spaceId !== undefined ? { type: 'space', id: spaceId } : null,
            spaceKey: resolvedKey,
          }}
        />
      )}
    </ViewModeProvider>
  );
}
