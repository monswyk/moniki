import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { nodeKey } from '../api/queries';
import type { NodeType } from '../api/types';
import { readItem, STORAGE_KEYS, writeItem } from '../storage';
import { useAuthMe } from '../auth';
import { IconList, IconMore, IconTiles, TypeIcon } from './icons';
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
 * pages"). Each entry shows title, description (clamped to two lines) and
 * the counts the services expose; pages carry no description by design.
 * With a `scope` every entry also carries the node context menu (card 18b):
 * right-click or the "…" button open the same menu the tree rows use.
 */

export interface OverviewItem {
  kind: NodeType;
  id: string;
  title: string;
  description: string | null;
  to: string;
  status?: 'draft' | 'published';
  counts?: Partial<Record<'projects' | 'books' | 'chapters' | 'pages', number>>;
}

function initialViewMode(): 'tiles' | 'list' {
  return readItem(STORAGE_KEYS.viewMode) === 'list' ? 'list' : 'tiles';
}

export function OverviewList({ items, scope }: { items: OverviewItem[]; scope?: TileScope }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'tiles' | 'list'>(initialViewMode);
  const queryClient = useQueryClient();
  const me = useAuthMe();
  const tenantAdmin = me.data?.tenant?.role === 'admin';
  const nodeActions = useNodeActions();

  const switchTo = (next: 'tiles' | 'list') => {
    setMode(next);
    writeItem(STORAGE_KEYS.viewMode, next);
  };

  return (
    <div className="overview" data-mode={mode}>
      <div className="overview__toolbar">
        <button
          type="button"
          className="btn btn--icon"
          aria-pressed={mode === 'tiles'}
          aria-label={t('common:viewTiles')}
          onClick={() => switchTo('tiles')}
        >
          <IconTiles />
        </button>
        <button
          type="button"
          className="btn btn--icon"
          aria-pressed={mode === 'list'}
          aria-label={t('common:viewList')}
          onClick={() => switchTo('list')}
        >
          <IconList />
        </button>
      </div>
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
            return (
              <li
                key={`${item.kind}:${item.id}`}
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
                  <TileBody item={item} editing>
                    <RenameField
                      initial={item.title}
                      pending={nodeActions.renamePending}
                      onCommit={(title) => nodeActions.commitRename(ctx, title)}
                      onCancel={nodeActions.cancelRename}
                    />
                  </TileBody>
                ) : (
                  <Link to={item.to} className="item-link">
                    <TileBody item={item} editing={false}>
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
 * inline editor. */
function TileBody({
  item,
  editing,
  children,
}: {
  item: OverviewItem;
  editing: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <>
      <span className={`item-icon item-icon--${item.kind}`}>
        <TypeIcon type={item.kind} />
      </span>
      <span className="item-main">
        <span className="item-title">
          {children}
          {!editing && item.status === 'draft' && (
            <span className="tree-draft">{t('tree:draft')}</span>
          )}
        </span>
        {item.description !== null && item.description.length > 0 && (
          <span className="item-desc">{item.description}</span>
        )}
        <ItemCountCounts item={item} />
      </span>
    </>
  );
}

function ItemCountCounts({ item }: { item: OverviewItem }) {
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
  if (parts.length === 0) {
    return null;
  }
  return <span className="item-counts">{parts.join(' · ')}</span>;
}
