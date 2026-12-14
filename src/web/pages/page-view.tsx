import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import { rootChildren, usePage, useTreeRoot } from '../api/queries';
import { isPageContentEmpty } from '../api/types';
import { pageHref, parsePageParam } from '../routes';
import { PageContent } from '../components/PageContent';
import { OverviewList, type OverviewItem } from '../components/OverviewList';
import { PageDialog } from '../components/create-dialogs';
import {
  BreadcrumbTrail,
  ErrorNote,
  LoadingNote,
  NewButton,
  SectionHeader,
  useTenantCrumb,
} from './shared';

/**
 * `/page/:pageId-:slug?` — the page view: title, breadcrumb, status. An
 * empty document shows the i18n hint "No content yet"; real published
 * documents render through `PageContent` read-only (card 19). Existing
 * sub-pages are listed under the content; "New" adds a sub-page for editors.
 */
export function PageView() {
  const { t } = useTranslation();
  const { tenantKey = '', pageParam = '' } = useParams<{ tenantKey: string; pageParam: string }>();
  const { pageId } = parsePageParam(pageParam);
  const [showNew, setShowNew] = useState(false);
  const tenantCrumb = useTenantCrumb(tenantKey);
  const page = usePage(pageId);
  const tree = useTreeRoot('page', pageId);
  const contentJson = page.data?.contentJson ?? null;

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

  const badge =
    page.data === undefined ? undefined : (
      <span className={`page-status page-status--${page.data.status}`}>
        {page.data.status === 'draft' ? t('tree:draft') : t('tree:statusPublished')}
      </span>
    );

  return (
    <>
      <BreadcrumbTrail crumbs={crumbs} />
      <SectionHeader
        title={page.data?.title ?? t('common:loading')}
        badge={badge}
        actions={
          page.data !== undefined && (page.data.role === 'editor' || page.data.role === 'admin') ? (
            <NewButton onClick={() => setShowNew(true)} label={t('tree:newSubpage')} />
          ) : undefined
        }
      />
      {page.isPending ? (
        <LoadingNote />
      ) : page.isError ? (
        <ErrorNote error={page.error} />
      ) : (
        <>
          {contentJson !== null && !isPageContentEmpty(contentJson) ? (
            <PageContent contentJson={contentJson} />
          ) : (
            <p data-testid="no-content-yet">{t('tree:noContentYet')}</p>
          )}
          {subpages.length > 0 && (
            <OverviewList
              items={subpages}
              scope={{
                parent: page.data !== undefined ? { type: 'page', id: page.data.id } : null,
                bookId: page.data?.bookId,
              }}
            />
          )}
        </>
      )}
      {showNew && (
        <PageDialog placement={{ parentPageId: pageId }} onClose={() => setShowNew(false)} />
      )}
    </>
  );
}
