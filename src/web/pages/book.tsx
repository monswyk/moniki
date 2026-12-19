import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import {
  rootChildren,
  useBook,
  useChapter,
  useChapters,
  useOrganization,
  useProject,
  useTreeRoot,
} from '../api/queries';
import { nodeHref, pageHref } from '../routes';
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

function useBookChain(bookId: string | undefined) {
  const book = useBook(bookId);
  const project = useProject(book.data?.projectId);
  const organization = useOrganization(project.data?.organizationId);
  return { book, project, organization };
}

function chainCrumbs(
  tenantCrumb: { label: string; to?: string },
  tenantKey: string,
  chain: ReturnType<typeof useBookChain>,
  bookLabel: string,
  trailing: { label: string }[],
) {
  const { t } = useTranslation();
  return [
    tenantCrumb,
    {
      label: chain.organization.data?.name ?? t('common:loading'),
      to:
        chain.organization.data !== undefined
          ? `/t/${tenantKey}/o/${chain.organization.data.key}`
          : undefined,
    },
    {
      label: chain.project.data?.name ?? t('common:loading'),
      to:
        chain.project.data !== undefined && chain.organization.data !== undefined
          ? `/t/${tenantKey}/o/${chain.organization.data.key}/p/${chain.project.data.key}`
          : undefined,
    },
    { label: bookLabel, to: `/t/${tenantKey}/b/${chain.book.data?.id ?? ''}` },
    ...trailing,
  ];
}

/** `/b/:bookId` — chapters and book-top pages as tiles or list, navigation
 * only (spec 10 §4): no create buttons, no create dialogs (card L5). */
export function BookPage() {
  const { t } = useTranslation();
  const { tenantKey = '', bookId = '' } = useParams<{ tenantKey: string; bookId: string }>();
  const tenantCrumb = useTenantCrumb(tenantKey);
  const chain = useBookChain(bookId);
  const chapters = useChapters(bookId);
  const tree = useTreeRoot('book', bookId);

  const items: OverviewItem[] =
    tree.data !== undefined
      ? treeItems(
          rootChildren(tree.data, 'book') ?? [],
          tenantKey,
          (node) =>
            node.type === 'page' ? pageHref(tenantKey, node.id) : nodeHref(tenantKey, node),
          descriptionMap(chapters.data),
        )
      : [];

  return (
    <ViewModeProvider>
      <BreadcrumbTrail
        crumbs={chainCrumbs(
          tenantCrumb,
          tenantKey,
          chain,
          chain.book.data?.name ?? t('common:loading'),
          [],
        )}
      />
      <SectionHeader
        className="app-page-header app-page-header--overview"
        title={chain.book.data?.name ?? t('common:loading')}
        description={chain.book.data?.description}
        actions={<ViewToggle />}
      />
      {chain.book.isPending ? (
        <LoadingNote />
      ) : chain.book.isError ? (
        <ErrorNote error={chain.book.error} />
      ) : tree.isPending ? (
        <LoadingNote />
      ) : tree.isError ? (
        <ErrorNote error={tree.error} />
      ) : (
        <OverviewList items={items} scope={{ parent: { type: 'book', id: bookId }, bookId }} />
      )}
    </ViewModeProvider>
  );
}

/** `/c/:chapterId` — the pages of a chapter, navigation only (spec 10 §4);
 * pages are created with "+" in the tree (card L5). */
export function ChapterPage() {
  const { t } = useTranslation();
  const { tenantKey = '', chapterId = '' } = useParams<{ tenantKey: string; chapterId: string }>();
  const tenantCrumb = useTenantCrumb(tenantKey);
  const chapter = useChapter(chapterId);
  const chain = useBookChain(chapter.data?.bookId);
  const tree = useTreeRoot('chapter', chapterId);

  const items: OverviewItem[] =
    tree.data !== undefined
      ? treeItems(
          rootChildren(tree.data, 'chapter') ?? [],
          tenantKey,
          (node) => pageHref(tenantKey, node.id),
          new Map(),
        )
      : [];

  return (
    <ViewModeProvider>
      <BreadcrumbTrail
        crumbs={chainCrumbs(
          tenantCrumb,
          tenantKey,
          chain,
          chain.book.data?.name ?? t('common:loading'),
          [{ label: chapter.data?.title ?? t('common:loading') }],
        )}
      />
      <SectionHeader
        className="app-page-header app-page-header--overview"
        title={chapter.data?.title ?? t('common:loading')}
        description={chapter.data?.description}
        actions={<ViewToggle />}
      />
      {chapter.isPending ? (
        <LoadingNote />
      ) : chapter.isError ? (
        <ErrorNote error={chapter.error} />
      ) : tree.isPending ? (
        <LoadingNote />
      ) : tree.isError ? (
        <ErrorNote error={tree.error} />
      ) : (
        <OverviewList
          items={items}
          scope={{ parent: { type: 'chapter', id: chapterId }, bookId: chapter.data?.bookId }}
        />
      )}
    </ViewModeProvider>
  );
}
