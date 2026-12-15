import { createContext, useContext, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { nodeKey } from '../api/queries';
import type { NodeType } from '../api/types';
import { readItem, STORAGE_KEYS, writeItem } from '../storage';
import { useAuthMe } from '../auth';
import { IconMore, TypeIcon } from './icons';
import {
  menuAvailable,
  RenameField,
  tileCtx,
  useNodeActions,
  type TileScope,
} from './node-actions';

/**
 * Overview of the children of an organization/project/book: tiles or list,
 * the user's choice remembered in localStorage (docs/spec/09 "Overview
 * pages", Overview.dc.html). Each entry shows title, description (clamped
 * to two lines) and a meta line with the counts the services expose plus
 * the last change when the API carries one. With a `scope` every entry
 * also carries the node context menu (card 18b): right-click or the "…"
 * button open the same menu the tree rows use.
 */

export interface OverviewItem {
  kind: NodeType;
  id: string;
  title: string;
  description: string | null;
  to: string;
  status?: 'draft' | 'published';
  counts?: Partial<Record<'projects' | 'books' | 'chapters' | 'pages', number>>;
  /** Epoch ms of the last change; the meta line omits it when absent. */
  updatedAt?: number | null;
}

export type ViewMode = 'tiles' | 'list';

function initialViewMode(): ViewMode {
  return readItem(STORAGE_KEYS.viewMode) === 'list' ? 'list' : 'tiles';
}

interface ViewModeState {
  mode: ViewMode;
  setMode: (mode: ViewMode) => void;
}

const ViewModeContext = createContext<ViewModeState | null>(null);

/**
 * Tiles/list choice shared between the header toggle (Overview.dc.html
 * places it in the page header row) and the list body. Pages wrap header
 * and list in one provider so both read the same state.
 */
export function ViewModeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ViewMode>(initialViewMode);
  const setMode = (next: ViewMode) => {
    setModeState(next);
    writeItem(STORAGE_KEYS.viewMode, next);
  };
  return <ViewModeContext.Provider value={{ mode, setMode }}>{children}</ViewModeContext.Provider>;
}

/** Reads the page-level state; falls back to private remembered state when
 * no provider wraps the page. */
function useOverviewMode(): ViewModeState {
  const context = useContext(ViewModeContext);
  const [localMode, setLocalMode] = useState<ViewMode>(initialViewMode);
  if (context !== null) {
    return context;
  }
  return {
    mode: localMode,
    setMode: (next) => {
      setLocalMode(next);
      writeItem(STORAGE_KEYS.viewMode, next);
    },
  };
}

/** Segmented "Tiles / List" control from the page header row. */
export function ViewToggle() {
  const { t } = useTranslation();
  const { mode, setMode } = useOverviewMode();
  return (
    <div className="view-toggle" role="group" aria-label={t('common:view')}>
      <button type="button" aria-pressed={mode === 'tiles'} onClick={() => setMode('tiles')}>
        {t('common:viewTiles')}
      </button>
      <button type="button" aria-pressed={mode === 'list'} onClick={() => setMode('list')}>
        {t('common:viewList')}
      </button>
    </div>
  );
}

const TINT_COUNT = 6;

/**
 * FNV-1a over the item id mapped onto the six tint pairs (1..6). The
 * result is stable across sessions and renders, so the same tile keeps
 * its colour (Overview.dc.html shows a per-book tint).
 */
export function tintIndexFor(id: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (Math.abs(hash) % TINT_COUNT) + 1;
}

/** Relative day label for the overview meta line: "today", "yesterday",
 * otherwise the short date (Overview.dc.html meta "... · heute"). */
export function lastChangeLabel(timestamp: number, t: TFunction): string {
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (timestamp >= dayStart) {
    return t('common:updatedToday');
  }
  if (timestamp >= dayStart - 86_400_000) {
    return t('common:updatedYesterday');
  }
  return new Intl.DateTimeFormat(undefined, { day: '2-digit', month: '2-digit' }).format(
    new Date(timestamp),
  );
}

export function OverviewList({ items, scope }: { items: OverviewItem[]; scope?: TileScope }) {
  const { t } = useTranslation();
  const { mode } = useOverviewMode();
  const queryClient = useQueryClient();
  const me = useAuthMe();
  const tenantAdmin = me.data?.tenant?.role === 'admin';
  const nodeActions = useNodeActions();

  return (
    <div className="overview" data-mode={mode}>
      {items.length === 0 ? (
        <p className="overview__empty">{t('common:emptyOverview')}</p>
      ) : (
        <ul className={mode === 'tiles' ? 'tiles' : 'rows'}>
          {items.map((item) => {
            const ctx = scope === undefined ? null : tileCtx(queryClient, item, scope, tenantAdmin);
            // While this tile's node is being renamed the link wrapper gives
            // way to a plain element — an editor inside the link would
            // navigate on the first click, same as in a tree row.
            const renaming = ctx !== null && nodeActions.renameId === `tile:${nodeKey(ctx.node)}`;
            const tintClass = `item-tile item-tile--tint-${tintIndexFor(item.id)}`;
            return (
              <li
                key={`${item.kind}:${item.id}`}
                className={tintClass}
                onContextMenu={(event) => {
                  if (ctx === null) {
                    return;
                  }
                  event.preventDefault();
                  const anchor = event.currentTarget.querySelector<HTMLElement>('.item-link');
                  nodeActions.openMenu(
                    event.clientX,
                    event.clientY,
                    ctx,
                    anchor ?? event.currentTarget,
                  );
                }}
              >
                {renaming && ctx !== null ? (
                  <TileBody item={item} editing variant={mode}>
                    <RenameField
                      initial={item.title}
                      pending={nodeActions.renamePending}
                      onCommit={(title) => nodeActions.commitRename(ctx, title)}
                      onCancel={nodeActions.cancelRename}
                    />
                  </TileBody>
                ) : (
                  <Link to={item.to} className="item-link">
                    <TileBody item={item} editing={false} variant={mode}>
                      {item.title}
                    </TileBody>
                  </Link>
                )}
                {ctx !== null && menuAvailable(ctx) && (
                  <button
                    type="button"
                    className="tree-more"
                    aria-label={t('tree:actionsFor', { title: item.title })}
                    aria-haspopup="menu"
                    onClick={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      nodeActions.openMenu(rect.left, rect.bottom + 2, ctx, event.currentTarget);
                    }}
                  >
                    <IconMore />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Tile contents shared by the link and the rename-editor variant; the
 * title slot carries either the plain title (plus draft badge) or the
 * inline editor. Tiles lead with the tinted band and white icon badge
 * (Overview.dc.html), rows keep the compact inline icon. */
function TileBody({
  item,
  editing,
  variant,
  children,
}: {
  item: OverviewItem;
  editing: boolean;
  variant: ViewMode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <>
      {variant === 'tiles' && (
        <span className="item-tile__top">
          <span className="item-tile__badge">
            <TypeIcon type={item.kind} />
          </span>
        </span>
      )}
      {variant === 'list' && (
        <span className={`item-icon item-icon--${item.kind}`}>
          <TypeIcon type={item.kind} />
        </span>
      )}
      <span className={variant === 'tiles' ? 'item-main item-tile__body' : 'item-main'}>
        <span className="item-title">
          {children}
          {!editing && item.status === 'draft' && (
            <span className="tree-draft">{t('tree:draft')}</span>
          )}
        </span>
        {item.description !== null && item.description.length > 0 && (
          <span className="item-desc">{item.description}</span>
        )}
        <ItemMeta item={item} />
      </span>
    </>
  );
}

/** Meta line: child counts plus last change, joined with " · "
 * (Overview.dc.html "4 Kapitel · 23 Seiten · heute"). */
function ItemMeta({ item }: { item: OverviewItem }) {
  const { t } = useTranslation();
  const counts = item.counts ?? {};
  const parts: string[] = [];
  if (counts.projects !== undefined) {
    parts.push(t('tree:countProjects', { count: counts.projects }));
  }
  if (counts.books !== undefined) {
    parts.push(t('tree:countBooks', { count: counts.books }));
  }
  if (counts.chapters !== undefined) {
    parts.push(t('tree:countChapters', { count: counts.chapters }));
  }
  if (counts.pages !== undefined) {
    parts.push(t('tree:countPages', { count: counts.pages }));
  }
  if (item.updatedAt !== undefined && item.updatedAt !== null) {
    parts.push(lastChangeLabel(item.updatedAt, t));
  }
  if (parts.length === 0) {
    return null;
  }
  return <span className="item-meta">{parts.join(' · ')}</span>;
}
