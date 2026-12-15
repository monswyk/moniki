import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import {
  rootChildren,
  useBooks,
  useOrganization,
  useOrganizations,
  useProject,
  useProjects,
  useTreeRoot,
} from '../api/queries';
import { nodeHref, resolveSegment } from '../routes';
import {
  OverviewList,
  ViewModeProvider,
  ViewToggle,
  type OverviewItem,
} from '../components/OverviewList';
import { BookDialog } from '../components/create-dialogs';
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

/** `/o/:orgKey/p/:projectKey` — the books (and book-top pages) of a project
 * as tiles or list; "New" opens the book dialog when the project role
 * permits it (`books.create` needs `manage` on the project). */
export function ProjectPage() {
  const { t } = useTranslation();
  const {
    tenantKey = '',
    orgKey = '',
    projectKey = '',
  } = useParams<{
    tenantKey: string;
    orgKey: string;
    projectKey: string;
  }>();
  const [showNew, setShowNew] = useState(false);
  const tenantCrumb = useTenantCrumb(tenantKey);

  const orgs = useOrganizations();
  const orgId = resolveSegment(orgKey, orgs.data);
  const org = useOrganization(orgId);
  const projects = useProjects(orgId);
  const projectId = resolveSegment(projectKey, projects.data);
  const project = useProject(projectId);
  const books = useBooks(projectId);
  const tree = useTreeRoot('project', projectId);

  const resolvedOrgKey = org.data?.key ?? orgKey;
  const resolvedProjectKey = project.data?.key ?? projectKey;
  const items: OverviewItem[] =
    tree.data !== undefined
      ? treeItems(
          rootChildren(tree.data, 'project') ?? [],
          tenantKey,
          (node) =>
            nodeHref(tenantKey, node, { orgKey: resolvedOrgKey, projectKey: resolvedProjectKey }),
          descriptionMap(books.data),
        )
      : [];

  return (
    <ViewModeProvider>
      <BreadcrumbTrail
        crumbs={[
          tenantCrumb,
          {
            label: org.data?.name ?? t('common:loading'),
            to: `/t/${tenantKey}/o/${resolvedOrgKey}`,
          },
          { label: project.data?.name ?? t('common:loading') },
        ]}
      />
      <SectionHeader
        className="app-page-header app-page-header--overview"
        title={project.data?.name ?? t('common:loading')}
        description={project.data?.description}
        actions={
          <>
            {project.data?.role === 'admin' && (
              <NewButton onClick={() => setShowNew(true)} label={t('tree:newBook')} />
            )}
            <ViewToggle />
          </>
        }
      />
      {project.isPending ? (
        <LoadingNote />
      ) : project.isError ? (
        <ErrorNote error={project.error} />
      ) : tree.isPending ? (
        <LoadingNote />
      ) : tree.isError ? (
        <ErrorNote error={tree.error} />
      ) : (
        <OverviewList
          items={items}
          scope={{
            parent: projectId !== undefined ? { type: 'project', id: projectId } : null,
            orgKey: resolvedOrgKey,
            projectKey: resolvedProjectKey,
          }}
        />
      )}
      {showNew && projectId !== undefined && (
        <BookDialog projectId={projectId} onClose={() => setShowNew(false)} />
      )}
    </ViewModeProvider>
  );
}
