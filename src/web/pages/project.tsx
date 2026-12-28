import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import {
  rootChildren,
  useBooks,
  useSpace,
  useSpaces,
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
import {
  BreadcrumbTrail,
  ErrorNote,
  LoadingNote,
  SectionHeader,
  descriptionMap,
  treeItems,
  useTenantCrumb,
} from './shared';

/** `/s/:spaceKey/p/:projectKey` — the books (and book-top pages) of a project
 * as tiles or list, navigation only (spec 10 §4): no create button, no
 * create dialog (card L5); books are created with "+" in the tree. */
export function ProjectPage() {
  const { t } = useTranslation();
  const {
    tenantKey = '',
    spaceKey = '',
    projectKey = '',
  } = useParams<{
    tenantKey: string;
    spaceKey: string;
    projectKey: string;
  }>();
  const tenantCrumb = useTenantCrumb(tenantKey);

  const spaces = useSpaces();
  const spaceId = resolveSegment(spaceKey, spaces.data);
  const space = useSpace(spaceId);
  const projects = useProjects(spaceId);
  const projectId = resolveSegment(projectKey, projects.data);
  const project = useProject(projectId);
  const books = useBooks(projectId);
  const tree = useTreeRoot('project', projectId);

  const resolvedSpaceKey = space.data?.key ?? spaceKey;
  const resolvedProjectKey = project.data?.key ?? projectKey;
  const items: OverviewItem[] =
    tree.data !== undefined
      ? treeItems(
          rootChildren(tree.data, 'project') ?? [],
          tenantKey,
          (node) =>
            nodeHref(tenantKey, node, {
              spaceKey: resolvedSpaceKey,
              projectKey: resolvedProjectKey,
            }),
          descriptionMap(books.data),
        )
      : [];

  return (
    <ViewModeProvider>
      <BreadcrumbTrail
        crumbs={[
          tenantCrumb,
          {
            label: space.data?.name ?? t('common:loading'),
            to: `/t/${tenantKey}/s/${resolvedSpaceKey}`,
          },
          { label: project.data?.name ?? t('common:loading') },
        ]}
      />
      <SectionHeader
        className="app-page-header app-page-header--overview"
        title={project.data?.name ?? t('common:loading')}
        description={project.data?.description}
        actions={<ViewToggle />}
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
            spaceKey: resolvedSpaceKey,
            projectKey: resolvedProjectKey,
          }}
        />
      )}
    </ViewModeProvider>
  );
}
