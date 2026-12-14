import { useMemo } from 'react';
import type { JSONContent } from '@tiptap/core';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router';
import { usePage } from '../api/queries';
import { parsePageParam } from '../routes';

/**
 * Right info column of the page view (Page.dc.html `<aside
 * aria-label="Seiteninfo">`). The screen also shows "Verlinkt von" and
 * "Kommentare" cards; per card U4 only sections whose data already exists
 * are rendered — today that is the table of contents ("Auf dieser Seite"),
 * so the other cards are left out.
 */

export interface TocItem {
  /** Anchor id: headings render their blockId as id (card 19). */
  id: string;
  label: string;
}

const PAGE_ROUTE = /^\/t\/[^/]+\/page\/([^/?#]+)/;

function textOf(node: JSONContent): string {
  if (typeof node.text === 'string') {
    return node.text;
  }
  return (node.content ?? []).map(textOf).join('');
}

/** Level-2 headings in document order — the sections the screen lists. */
function collectHeadings(doc: JSONContent, items: TocItem[]): void {
  for (const node of doc.content ?? []) {
    if (node.type !== 'heading') {
      continue;
    }
    const level = node.attrs?.['level'];
    const blockId = node.attrs?.['blockId'];
    const label = textOf(node).trim();
    if (level === 2 && typeof blockId === 'string' && blockId !== '' && label !== '') {
      items.push({ id: blockId, label });
    }
  }
}

/**
 * TOC of the page addressed by the current route (empty array elsewhere).
 * Shares the `pages.get` query with the page view through the react-query
 * cache, so this never fetches twice.
 */
export function usePageToc(): TocItem[] {
  const location = useLocation();
  const match = PAGE_ROUTE.exec(location.pathname);
  const pageId =
    match !== null && match[1] !== undefined ? parsePageParam(match[1]).pageId : undefined;
  const page = usePage(pageId);
  return useMemo(() => {
    const items: TocItem[] = [];
    const contentJson = page.data?.contentJson;
    if (contentJson !== undefined && contentJson !== null) {
      try {
        const parsed: unknown = JSON.parse(contentJson);
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          (parsed as JSONContent).type === 'doc'
        ) {
          collectHeadings(parsed as JSONContent, items);
        }
      } catch {
        // Unparsable stored JSON renders no content either (page view);
        // without content there is no TOC section.
      }
    }
    return items;
  }, [page.data]);
}

export function PageInfoPanel({ items, activeId }: { items: TocItem[]; activeId?: string }) {
  const { t } = useTranslation();
  return (
    <div className="page-info">
      <section className="page-info__section">
        <h3 className="page-info__label">{t('common:onThisPage')}</h3>
        <ul className="page-info__list">
          {items.map((item) => (
            <li key={item.id}>
              <a href={`#${item.id}`} className={item.id === activeId ? 'is-active' : undefined}>
                {item.label}
              </a>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
