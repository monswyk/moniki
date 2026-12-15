import { useEffect, useMemo, useState } from 'react';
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

/**
 * Scroll spy (card 26): index of the section the reader is at — the last
 * heading whose top has passed the reading line, the first section before
 * the reader reaches any line.
 */
export function spyActiveIndex(tops: number[], linePx: number): number {
  let index = 0;
  for (let i = 0; i < tops.length; i++) {
    const top = tops[i];
    if (top !== undefined && top <= linePx) {
      index = i;
    } else {
      break;
    }
  }
  return index;
}

/** Distance from the viewport top that marks a section as current. */
const SPY_LINE_PX = 96;

/**
 * The TOC's current section: the scroll spy tracks the content while the
 * reader scrolls; a `#<blockId>` hash (direct link or sidebar click) wins
 * until the next scroll movement takes over again.
 */
export function useTocScrollSpy(items: TocItem[], hashId: string): string | undefined {
  const [hashActive, setHashActive] = useState(hashId);
  const [spyId, setSpyId] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (hashId !== '') {
      setHashActive(hashId);
    }
  }, [hashId]);
  useEffect(() => {
    if (items.length === 0) {
      setSpyId(undefined);
      return;
    }
    const update = (): void => {
      const tops: number[] = [];
      const ids: string[] = [];
      for (const item of items) {
        const element = document.getElementById(item.id);
        if (element !== null) {
          tops.push(element.getBoundingClientRect().top);
          ids.push(item.id);
        }
      }
      setSpyId(ids.length === 0 ? undefined : ids[spyActiveIndex(tops, SPY_LINE_PX)]);
    };
    update();
    const onScroll = (): void => {
      // Reading beats linking: any scroll hands the highlight to the spy.
      setHashActive('');
      update();
    };
    // Capture: the scroll container is the main column, not the window.
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, [items]);
  return hashActive !== '' ? hashActive : spyId;
}
