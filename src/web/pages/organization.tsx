import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import {
  rootChildren,
  useOrganization,
  useOrganizations,
  useProjects,
  useTreeRoot,
} from '../api/queries';
import type { Organization } from '../api/types';
import { nodeHref, resolveSegment } from '../routes';
import {
  OverviewList,
  ViewModeProvider,
  ViewToggle,
  type OverviewItem,
} from '../components/OverviewList';
import { IconPlus } from '../components/icons';
import {
  OrganizationDialog,
  ProjectDialog,
  useCanCreateOrganization,
} from '../components/create-dialogs';
import {
  BreadcrumbTrail,
  ErrorNote,
  LoadingNote,
  NewButton,
  SectionHeader,
  descriptionMap,
  treeItems,
  useTenantCrumb,
} from './shared';

/**
 * Organization level of the tenant routes (card 17): the tenant root is the
 * organization overview, `/o/:orgKey` shows the projects of one organization
 * as tiles or list. Organizations are created on their own page (`/new-org`)
 * via the same dialog the header button uses.
 */

export function TenantRootPage() {
  const { t } = useTranslation();
  const { tenantKey = '' } = useParams<{ tenantKey: string }>();
  const orgs = useOrganizations();
  const canCreate = useCanCreateOrganization();
  const tenantCrumb = useTenantCrumb(tenantKey);

  const items: OverviewItem[] = (orgs.data ?? []).map((org: Organization) => ({
    kind: 'organization',
    id: org.id,
    title: org.name,
    description: org.description,
    to: `/t/${tenantKey}/o/${org.key}`,
  }));

  return (
    <ViewModeProvider>
      <BreadcrumbTrail crumbs={[{ label: tenantCrumb.label }]} />
      <SectionHeader
        className="app-page-header app-page-header--overview"
        title={t('common:appName')}
        description={t('common:welcome')}
        actions={
          <>
            {canCreate && (
              <Link className="btn btn--primary" to={`/t/${tenantKey}/new-org`}>
                <IconPlus />
                {t('tree:newOrganization')}
              </Link>
            )}
            <ViewToggle />
          </>
        }
      />
      {orgs.isPending ? (
        <LoadingNote />
      ) : orgs.isError ? (
        <ErrorNote error={orgs.error} />
      ) : (
        <OverviewList items={items} scope={{ parent: null }} />
      )}
    </ViewModeProvider>
  );
}

export function NewOrganizationPage() {
  const { t } = useTranslation();
  const { tenantKey = '' } = useParams<{ tenantKey: string }>();
  const navigate = useNavigate();
  return (
    <>
      <SectionHeader title={t('tree:newOrganization')} />
      <OrganizationDialog onClose={() => navigate(`/t/${tenantKey}`)} />
    </>
  );
}

export function OrganizationPage() {
  const { t } = useTranslation();
  const { tenantKey = '', orgKey = '' } = useParams<{ tenantKey: string; orgKey: string }>();
  const [showNew, setShowNew] = useState(false);
  const tenantCrumb = useTenantCrumb(tenantKey);

  const orgs = useOrganizations();
  const orgId = resolveSegment(orgKey, orgs.data);
  const org = useOrganization(orgId);
  const projects = useProjects(orgId);
  const tree = useTreeRoot('organization', orgId);

  const resolvedKey = org.data?.key ?? orgKey;
  const items =
    tree.data !== undefined
      ? treeItems(
          rootChildren(tree.data, 'organization') ?? [],
          tenantKey,
          (node) => nodeHref(tenantKey, node, { orgKey: resolvedKey }),
          descriptionMap(projects.data),
        )
      : [];

  return (
    <ViewModeProvider>
      <BreadcrumbTrail crumbs={[tenantCrumb, { label: org.data?.name ?? t('common:loading') }]} />
      <SectionHeader
        className="app-page-header app-page-header--overview"
        title={org.data?.name ?? t('common:loading')}
        description={org.data?.description}
        actions={
          <>
            {org.data?.role === 'admin' && (
              <NewButton onClick={() => setShowNew(true)} label={t('tree:newProject')} />
            )}
            <ViewToggle />
          </>
        }
      />
      {org.isPending ? (
        <LoadingNote />
      ) : org.isError ? (
        <ErrorNote error={org.error} />
      ) : tree.isPending ? (
        <LoadingNote />
      ) : tree.isError ? (
        <ErrorNote error={tree.error} />
      ) : (
        <OverviewList
          items={items}
          scope={{
            parent: orgId !== undefined ? { type: 'organization', id: orgId } : null,
            orgKey: resolvedKey,
          }}
        />
      )}
      {showNew && orgId !== undefined && (
        <ProjectDialog orgId={orgId} orgKey={resolvedKey} onClose={() => setShowNew(false)} />
      )}
    </ViewModeProvider>
  );
}
