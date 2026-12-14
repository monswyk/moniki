import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Link, useLocation, useParams } from 'react-router';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { api } from '../api/client';
import {
  nodeKey,
  rootChildren,
  treeKey,
  treeUrl,
  useOrganizations,
  usePage,
  useProjects,
  useTreeRoot,
  type MoveVariables,
  type TreeRootType,
} from '../api/queries';
import type {
  Book,
  BookWithRole,
  Chapter,
  NodeType,
  ObjectRole,
  OrganizationWithRole,
  Page,
  PageWithContent,
  Project,
  ProjectWithRole,
  TreeNode,
  TreeResponse,
} from '../api/types';
import type { MovePosition, NodeRef } from '../../shared/hierarchy/moveRules';
import {
  dropZoneAt,
  keyboardMove,
  planDrop,
  rowRatio,
  type DropRow,
  type KeyboardMove,
} from './tree-drop';
import { nodeHref, parsePageParam, resolveSegment } from '../routes';
import { readItem, STORAGE_KEYS, writeItem } from '../storage';
import { IconChevron, IconMore, IconPlus, TypeIcon, typeLabel } from './icons';
import { useAuthMe } from '../auth';
import {
  childCreateRequests,
  menuAvailable,
  RenameField,
  useNodeActions,
  type DialogRequest,
  type NodeCtx,
} from './node-actions';

/**
 * Navigation tree in the left sidebar. It follows the current section like a
 * wiki sidebar: the tree is rooted at the object the route points at and
 * loads via `tree.get` (depth 2 from the server, one lazy `tree.get` per
 * expanded node). The root's own level is represented by the section label
 * above the tree. A non-tenant `tree.get` response wraps the root itself in
 * `nodes` and nests its children in `nodes[0].children`; `rootChildren`
 * unwraps both shapes everywhere this component consumes the API.
 *
 * Expand/collapse states are remembered per node id in localStorage
 * (try/catch via storage.ts); an explicit user choice always wins over the
 * automatic expansion of the ancestors of the current node. Keyboard:
 * ArrowUp/ArrowDown and Home/End move through visible rows, ArrowRight/
 * ArrowLeft expand/collapse (ArrowRight steps into the first child when the
 * node is already open), Enter opens the node. ARIA tree roles are used.
 *
 * Drag & drop (card 18, docs/spec/04): rows are dnd-kit sortables. The
 * pointer band inside the hovered row picks the position (top 25 % before /
 * middle inside / bottom 25 % after); `planDrop` applies the shared spec-03
 * rules, so invalid targets never show an indicator and never reach the API.
 * A drop sends `nodes.move`/`nodes.reorder` optimistically (rollback + error
 * toast on failure) and every accepted move fires the "Undo" toast. A
 * collapsed container auto-expands after 700 ms of valid hover; dragging
 * near the sidebar edges scrolls it via dnd-kit's built-in auto-scroller
 * (enabled on `DndContext` by default); the drag overlay shows the node
 * title. The context menu and keyboard moves follow in card 18b.
 */

/** Card 18: hovering a collapsed valid `inside` target for this long expands
 * it mid-drag. */
const HOVER_EXPAND_MS = 700;

interface Trail {
  orgKey?: string;
  projectKey?: string;
  bookId?: string;
}

interface TreeActions {
  requestDialog: (dialog: DialogRequest) => void;
  isExpanded: (node: TreeNode) => boolean;
  toggle: (id: string) => void;
  currentId: string | undefined;
  /** Roving focus: the row holding tabIndex 0 (first row when untouched). */
  focusId: string | undefined;
  firstRowId: string | undefined;
  orgKeyFor: (orgId: string) => string;
  bookRole: (bookId: string | undefined) => ObjectRole | undefined;
  orgRole: (orgId: string) => ObjectRole | undefined;
  projectRole: (projectId: string) => ObjectRole | undefined;
  /** FK lookup for chapter/page rows outside a book trail (root routes). */
  bookIdFor: (node: Pick<TreeNode, 'type' | 'id'>) => string | undefined;
  tenantAdmin: boolean;
  /** Drag & drop: structural context of every rendered row, refreshed on
   * each render (tree.get payloads carry no parent fields, card 18). */
  registerRow: (key: string, row: DropRow) => void;
  /** Node-action context of every rendered row, keyed by node id (card 18b:
   * the container-level keydown handler needs to recover a row's ctx). */
  registerCtx: (id: string, ctx: NodeCtx) => void;
  /** The row currently showing a drop indicator, if any. */
  hint: { key: string; zone: MovePosition } | null;
}

/** Matches the route sections below `/t/:tenantKey`. */
function pathMatch(pathname: string, tenantKey: string) {
  const prefix = `/t/${tenantKey}`;
  if (!pathname.startsWith(prefix)) {
    return null;
  }
  const rest = pathname.slice(prefix.length).replace(/\/+$/, '');
  const page = /^\/page\/(.+)$/.exec(rest);
  if (page !== null && page[1] !== undefined) {
    return { section: 'page' as const, id: parsePageParam(page[1]).pageId };
  }
  const chapter = /^\/c\/([^/]+)$/.exec(rest);
  if (chapter !== null && chapter[1] !== undefined) {
    return { section: 'chapter' as const, id: chapter[1] };
  }
  const book = /^\/b\/([^/]+)$/.exec(rest);
  if (book !== null && book[1] !== undefined) {
    return { section: 'book' as const, id: book[1] };
  }
  const project = /^\/o\/([^/]+)\/p\/([^/]+)$/.exec(rest);
  if (project !== null && project[1] !== undefined && project[2] !== undefined) {
    return { section: 'project' as const, orgSeg: project[1], projectSeg: project[2] };
  }
  const org = /^\/o\/([^/]+)$/.exec(rest);
  if (org !== null && org[1] !== undefined) {
    return { section: 'organization' as const, orgSeg: org[1] };
  }
  if (rest === '') {
    return { section: 'tenant' as const };
  }
  return null;
}

/** Ids of ancestors (within the already-loaded data) whose subtree contains
 * `currentId` — they get expanded automatically. */
function collectAncestors(
  nodes: TreeNode[],
  currentId: string,
  loaded: (n: TreeNode) => TreeNode[] | undefined,
  acc: Set<string>,
): boolean {
  let contains = false;
  for (const node of nodes) {
    const childContains =
      node.hasChildren && loaded(node) !== undefined
        ? collectAncestors(loaded(node) ?? [], currentId, loaded, acc)
        : false;
    if (node.id === currentId || childContains) {
      acc.add(node.id);
      contains = true;
    }
  }
  return contains;
}

export function NavTree() {
  const { t } = useTranslation();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { tenantKey = '' } = useParams<{ tenantKey: string }>();
  const match = pathMatch(location.pathname, tenantKey);

  const organizations = useOrganizations();
  const orgSeg = match !== null && 'orgSeg' in match ? match.orgSeg : undefined;
  const orgId = orgSeg !== undefined ? resolveSegment(orgSeg, organizations.data) : undefined;
  const orgRow = organizations.data?.find((row) => row.id === orgId);
  const orgKey = orgRow?.key ?? orgSeg;

  const projects = useProjects(orgId);
  const projectSeg = match !== null && 'projectSeg' in match ? match.projectSeg : undefined;
  const currentProjectId =
    projectSeg !== undefined ? resolveSegment(projectSeg, projects.data) : undefined;

  // Reactive access to the current page row (shared query with the page
  // view) — the page root below derives from its parent references.
  const pageRow = usePage(match !== null && match.section === 'page' ? match.id : undefined);

  // Which object the tree is rooted at.
  let rootType: TreeRootType = 'tenant';
  let rootId: string | undefined;
  let rootPending = false;
  if (match !== null) {
    if (match.section === 'organization') {
      rootType = 'organization';
      rootId = orgId;
      rootPending = orgId === undefined && organizations.isPending;
    } else if (match.section === 'project') {
      rootType = 'project';
      rootId = currentProjectId;
      rootPending =
        currentProjectId === undefined && (organizations.isPending || projects.isPending);
    } else if (match.section === 'page') {
      // Card U4 (Page.dc.html): the sidebar shows the CONTAINING tree with
      // the current page as active row, so the root is the page's
      // structural parent (parent page, else chapter, else book) instead of
      // the page itself — subpages stay listed by the page view. Fetching
      // stays disabled until the page row resolves.
      const row = pageRow.data;
      rootPending = row === undefined;
      if (row !== undefined) {
        if (row.parentPageId !== null) {
          rootType = 'page';
          rootId = row.parentPageId;
        } else if (row.chapterId !== null) {
          rootType = 'chapter';
          rootId = row.chapterId;
        } else {
          rootType = 'book';
          rootId = row.bookId;
        }
      }
    } else {
      rootType = match.section;
      rootId = match.id;
    }
  }

  const root = useTreeRoot(rootType, rootId, rootId !== undefined || rootType === 'tenant');

  // Rows directly under the section root: for a tenant root that is the
  // organization list itself, for every other root the children nested
  // inside the wrapped root node (`rootChildren` knows both shapes).
  const rootKids = useMemo(() => rootChildren(root.data, rootType) ?? [], [root.data, rootType]);

  // Drag & drop (card 18): structural context per rendered row, live drag
  // state, and the optimistic move mutation with its result toasts.
  const rowMap = useRef(new Map<string, DropRow>());
  const ctxById = useRef(new Map<string, NodeCtx>());
  const hoverExpand = useRef<{ key: string; timer: number } | null>(null);
  const [dragRow, setDragRow] = useState<DropRow | null>(null);
  const [dropHint, setDropHint] = useState<{ key: string; zone: MovePosition } | null>(null);
  const nodeActions = useNodeActions();
  const me = useAuthMe();
  const tenantAdmin = me.data?.tenant?.role === 'admin';
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const rootParent: NodeRef | null =
    rootType === 'tenant' || rootId === undefined ? null : { type: rootType, id: rootId };
  const rootAncestors: readonly string[] =
    rootType === 'tenant' || rootId === undefined ? [] : [rootId];

  // Parent of the root node for the keyboard outdent and the delete
  // navigation: FK lookup in the entity cache the pages already fill;
  // `undefined` while the row is not cached yet (move stays withheld).
  const rootAnchor: NodeRef | null | undefined = useMemo(() => {
    if (rootType === 'tenant' || rootType === 'organization' || rootId === undefined) {
      return null;
    }
    if (rootType === 'project') {
      const row = queryClient.getQueryData<Project>(['project', rootId]);
      return row === undefined ? undefined : { type: 'organization', id: row.organizationId };
    }
    if (rootType === 'book') {
      const row = queryClient.getQueryData<Book>(['book', rootId]);
      return row === undefined ? undefined : { type: 'project', id: row.projectId };
    }
    if (rootType === 'chapter') {
      const row = queryClient.getQueryData<Chapter>(['chapter', rootId]);
      return row === undefined ? undefined : { type: 'book', id: row.bookId };
    }
    const row = queryClient.getQueryData<PageWithContent>(['page', rootId]);
    if (row === undefined) {
      return undefined;
    }
    return row.parentPageId !== null
      ? { type: 'page', id: row.parentPageId }
      : row.chapterId !== null
        ? { type: 'chapter', id: row.chapterId }
        : { type: 'book', id: row.bookId };
    // `root.data` re-runs the lookup after every tree refresh, by which time
    // the page fetches have typically landed in the cache.
  }, [rootType, rootId, queryClient, root.data]);

  useEffect(
    () => () => {
      if (hoverExpand.current !== null) {
        window.clearTimeout(hoverExpand.current.timer);
      }
    },
    [],
  );

  const currentId =
    match === null
      ? undefined
      : match.section === 'organization'
        ? orgId
        : match.section === 'project'
          ? currentProjectId
          : 'id' in match
            ? match.id
            : undefined;

  // Persisted per-node expand states: `id -> "1"|"0"`.
  const [expandedState, setExpandedState] = useState<Record<string, boolean>>(() => {
    const raw = readItem(STORAGE_KEYS.treeExpanded);
    if (raw === null) {
      return {};
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null) {
        const out: Record<string, boolean> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'boolean') {
            out[key] = value;
          }
        }
        return out;
      }
    } catch {
      // Corrupt state simply starts fresh.
    }
    return {};
  });

  const loadedChildren = useMemo(
    () =>
      (node: TreeNode): TreeNode[] | undefined => {
        if (!node.hasChildren) {
          return undefined;
        }
        if (node.children !== undefined) {
          return node.children;
        }
        return rootChildren(
          queryClient.getQueryData<TreeResponse>(treeKey(node.type, node.id)),
          node.type,
        );
      },
    [queryClient],
  );

  const autoExpanded = useMemo(() => {
    const acc = new Set<string>();
    if (rootId !== undefined) {
      acc.add(rootId);
    }
    if (currentId !== undefined && root.data !== undefined) {
      collectAncestors(rootKids, currentId, loadedChildren, acc);
    }
    return acc;
  }, [rootKids, root.data, rootId, currentId, loadedChildren]);

  const isExpanded = (node: TreeNode): boolean =>
    expandedState[node.id] ?? autoExpanded.has(node.id);

  const toggle = (id: string) => {
    setExpandedState((prev) => {
      const next = { ...prev, [id]: !(prev[id] ?? autoExpanded.has(id)) };
      writeItem(STORAGE_KEYS.treeExpanded, JSON.stringify(next));
      return next;
    });
  };

  // Keyboard navigation works directly on the rendered rows: document order
  // of the row elements IS the visible row order, so nothing can drift.
  const treeRef = useRef<HTMLDivElement>(null);
  const [activeId, setActiveId] = useState<string | undefined>(undefined);

  interface RowInfo {
    el: HTMLElement;
    id: string;
    depth: number;
    hasChildren: boolean;
    expanded: boolean;
  }

  const readItem2 = (el: HTMLElement, roleItem: HTMLElement | null): RowInfo => ({
    el,
    id: el.dataset.nodeId ?? '',
    depth: Number(el.dataset.depth ?? '1'),
    hasChildren: el.dataset.hasChildren === '1',
    expanded: roleItem?.getAttribute('aria-expanded') === 'true',
  });

  const visibleRows = (): RowInfo[] => {
    const elements = treeRef.current?.querySelectorAll<HTMLElement>('[data-tree-row]');
    return Array.from(elements ?? [], (el) =>
      readItem2(el, el.querySelector<HTMLElement>('[role="treeitem"]')),
    );
  };

  const focusRow = (row: RowInfo) => {
    setActiveId(row.id);
    row.el.querySelector<HTMLElement>('[role="treeitem"]')?.focus();
  };

  /** Opens the context menu for a rendered row at (x, y) (card 18b). */
  const openMenuFor = (row: RowInfo, x: number, y: number) => {
    const ctx = ctxById.current.get(row.id);
    if (ctx === undefined) {
      return;
    }
    const anchor = row.el.querySelector<HTMLElement>('[role="treeitem"]');
    nodeActions.openMenu(x, y, ctx, anchor ?? row.el);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Card 18b: the context menu keyboard triggers and the Alt+arrow moves
    // run before the plain arrow navigation.
    if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
      const rows = visibleRows();
      const targetRow = rows.find((row) => row.el.contains(document.activeElement));
      if (targetRow !== undefined) {
        event.preventDefault();
        const rect = targetRow.el.getBoundingClientRect();
        openMenuFor(targetRow, rect.left + 16, rect.bottom);
      }
      return;
    }
    if (event.altKey && ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(event.key)) {
      event.preventDefault();
      const rows = visibleRows();
      const targetRow = rows.find((row) => row.el.contains(document.activeElement));
      if (targetRow === undefined) {
        return;
      }
      const ctx = ctxById.current.get(targetRow.id);
      if (ctx === undefined) {
        return;
      }
      const action: KeyboardMove =
        event.key === 'ArrowUp'
          ? 'up'
          : event.key === 'ArrowDown'
            ? 'down'
            : event.key === 'ArrowRight'
              ? 'indent'
              : 'outdent';
      const source: DropRow = {
        node: ctx.node,
        parent: ctx.parent,
        ancestorIds: ctx.ancestorIds,
        siblings: ctx.siblings,
      };
      const plan = keyboardMove(source, ctx.grandparent, action);
      if (plan !== null) {
        setActiveId(targetRow.id);
        nodeActions.runMove(plan);
      }
      return;
    }
    const keys = ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Home', 'End'];
    if (!keys.includes(event.key)) {
      return;
    }
    const rows = visibleRows();
    if (rows.length === 0) {
      return;
    }
    event.preventDefault();
    const targetRow = rows.find((row) => row.el.contains(document.activeElement));
    const at = targetRow === undefined ? -1 : rows.indexOf(targetRow);
    const moveTo = (index: number) => {
      const row = rows[Math.max(0, Math.min(index, rows.length - 1))];
      if (row !== undefined) {
        focusRow(row);
      }
    };
    switch (event.key) {
      case 'ArrowDown':
        moveTo(at + 1);
        break;
      case 'ArrowUp':
        moveTo(at === -1 ? 0 : at - 1);
        break;
      case 'Home':
        moveTo(0);
        break;
      case 'End':
        moveTo(rows.length - 1);
        break;
      case 'ArrowRight': {
        if (targetRow === undefined) {
          moveTo(0);
          break;
        }
        if (!targetRow.hasChildren) {
          break;
        }
        if (!targetRow.expanded) {
          toggle(targetRow.id);
          break;
        }
        // Already open: step into the first child when it is rendered.
        const next = rows[at + 1];
        if (next !== undefined && next.depth > targetRow.depth) {
          focusRow(next);
        }
        break;
      }
      case 'ArrowLeft': {
        if (targetRow === undefined) {
          moveTo(0);
          break;
        }
        if (targetRow.hasChildren && targetRow.expanded) {
          toggle(targetRow.id);
          break;
        }
        for (let i = at - 1; i >= 0; i -= 1) {
          const candidate = rows[i];
          if (candidate !== undefined && candidate.depth < targetRow.depth) {
            focusRow(candidate);
            break;
          }
        }
        break;
      }
    }
  };

  // Shared role probes (all served from the cache the pages already fill).
  const actions: TreeActions = {
    requestDialog: nodeActions.requestDialog,
    isExpanded,
    toggle,
    currentId,
    focusId: activeId,
    firstRowId: rootKids[0]?.id,
    orgKeyFor: (id) => organizations.data?.find((row) => row.id === id)?.key ?? id,
    bookRole: (bookId) =>
      bookId === undefined
        ? undefined
        : queryClient.getQueryData<BookWithRole>(['book', bookId])?.role,
    orgRole: (id) => queryClient.getQueryData<OrganizationWithRole>(['organization', id])?.role,
    projectRole: (id) => queryClient.getQueryData<ProjectWithRole>(['project', id])?.role,
    bookIdFor: (row) =>
      row.type === 'chapter'
        ? queryClient.getQueryData<Chapter>(['chapter', row.id])?.bookId
        : row.type === 'page'
          ? queryClient.getQueryData<PageWithContent>(['page', row.id])?.bookId
          : undefined,
    tenantAdmin,
    registerRow: (key, row) => {
      rowMap.current.set(key, row);
    },
    registerCtx: (id, ctx) => {
      ctxById.current.set(id, ctx);
    },
    hint: dropHint,
  };

  // --- Drag & drop handlers (card 18). Drops are planned with the shared
  // spec-03 rules (`planDrop`), so an invalid target neither shows an
  // indicator nor reaches the API (docs/spec/04: invalid targets are not
  // offered).

  const rowById = (id: UniqueIdentifier): DropRow | null => rowMap.current.get(String(id)) ?? null;

  interface DropResolution {
    plan: MoveVariables;
    key: string;
    zone: MovePosition;
  }

  const resolveDrop = (
    event: DragMoveEvent | DragOverEvent | DragEndEvent,
  ): DropResolution | null => {
    const over = event.over;
    if (over === null) {
      return null;
    }
    const activator: unknown = event.activatorEvent;
    if (activator === null || typeof activator !== 'object' || !('clientY' in activator)) {
      return null;
    }
    const rawY: unknown = (activator as { clientY: unknown }).clientY;
    if (typeof rawY !== 'number') {
      return null;
    }
    const activeRow = rowById(event.active.id);
    const overRow = rowById(over.id);
    if (activeRow === null || overRow === null) {
      return null;
    }
    // dnd-kit rects are document-relative; the live pointer is client + scroll.
    const pointerY = rawY + window.scrollY + event.delta.y;
    const zone = dropZoneAt(rowRatio(pointerY, over.rect.top, over.rect.height));
    const plan = planDrop(activeRow, overRow, zone);
    return plan === null ? null : { plan, key: String(over.id), zone };
  };

  const clearHoverExpand = () => {
    if (hoverExpand.current !== null) {
      window.clearTimeout(hoverExpand.current.timer);
      hoverExpand.current = null;
    }
  };

  const handleDragStart = (event: DragStartEvent) => {
    setDragRow(rowById(event.active.id));
  };

  const handleDragMove = (event: DragMoveEvent | DragOverEvent) => {
    const resolved = resolveDrop(event);
    setDropHint(resolved === null ? null : { key: resolved.key, zone: resolved.zone });
    // A collapsed container expands after 700 ms of hovering it as a valid
    // `inside` target (card 18); leaving the row cancels the pending timer.
    const overId = event.over !== null ? String(event.over.id) : '';
    if (hoverExpand.current !== null && hoverExpand.current.key !== overId) {
      clearHoverExpand();
    }
    const overRow = overId !== '' ? rowById(overId) : null;
    const expandable =
      resolved !== null &&
      resolved.zone === 'inside' &&
      overRow !== null &&
      overRow.node.hasChildren &&
      !isExpanded(overRow.node);
    if (expandable && overRow !== null && hoverExpand.current === null) {
      const key = overId;
      const expandId = overRow.node.id; // expansion state keys on the plain node id
      hoverExpand.current = {
        key,
        timer: window.setTimeout(() => {
          hoverExpand.current = null;
          toggle(expandId);
        }, HOVER_EXPAND_MS),
      };
    }
  };

  const endDrag = (event: DragEndEvent) => {
    clearHoverExpand();
    const resolved = resolveDrop(event);
    setDropHint(null);
    setDragRow(null);
    if (resolved === null) {
      return; // invalid or cancelled drop: no request goes out
    }
    // The optimistic patch rolls back itself on error; the provider fires the
    // same "Undo" toast the keyboard moves get (server messages arrive
    // translated, docs/spec/07).
    nodeActions.runMove(resolved.plan);
  };

  const initialTrail: Trail =
    match === null
      ? {}
      : match.section === 'organization'
        ? { orgKey: orgKey ?? '' }
        : match.section === 'project'
          ? { orgKey: orgKey ?? '', projectKey: currentProjectId ?? projectSeg }
          : match.section === 'book'
            ? { bookId: match.id }
            : {};

  // Menu context for the root node itself — the section label is its only
  // menu host, and deleting the node currently on screen navigates to its
  // parent afterwards. FK and role probes hit the caches the pages fill.
  const labelBookId =
    rootType === 'chapter'
      ? queryClient.getQueryData<Chapter>(['chapter', rootId ?? ''])?.bookId
      : rootType === 'page'
        ? queryClient.getQueryData<PageWithContent>(['page', rootId ?? ''])?.bookId
        : undefined;
  const labelTitle =
    rootType === 'organization'
      ? (orgRow?.name ?? '')
      : rootType === 'project'
        ? (projects.data?.find((row) => row.id === rootId)?.name ?? '')
        : rootType === 'book'
          ? (queryClient.getQueryData<BookWithRole>(['book', rootId ?? ''])?.name ?? '')
          : rootType === 'chapter'
            ? (queryClient.getQueryData<Chapter>(['chapter', rootId ?? ''])?.title ?? '')
            : rootType === 'page'
              ? (queryClient.getQueryData<PageWithContent>(['page', rootId ?? ''])?.title ?? '')
              : '';
  const labelRole: ObjectRole | undefined =
    rootType === 'organization'
      ? rootId !== undefined
        ? actions.orgRole(rootId)
        : undefined
      : rootType === 'project'
        ? rootId !== undefined
          ? actions.projectRole(rootId)
          : undefined
        : rootType === 'book'
          ? actions.bookRole(rootId)
          : rootType === 'chapter'
            ? actions.bookRole(labelBookId)
            : rootType === 'page'
              ? queryClient.getQueryData<PageWithContent>(['page', rootId ?? ''])?.role
              : undefined;
  const labelCtx: NodeCtx | null =
    rootId === undefined || rootType === 'tenant'
      ? null
      : {
          node: { type: rootType, id: rootId, title: labelTitle, position: 0, hasChildren: true },
          parent: rootAnchor ?? null,
          ancestorIds: [],
          siblings: [],
          role: labelRole,
          tenantAdmin,
          create: childCreateRequests(
            { type: rootType, id: rootId },
            {
              orgKeyFor: actions.orgKeyFor,
              orgRole: actions.orgRole,
              projectRole: actions.projectRole,
              bookRole: actions.bookRole,
              bookIdFor: () => labelBookId,
            },
          ),
          isCurrent: true,
          host: 'label',
          orgKey: initialTrail.orgKey,
          projectKey: initialTrail.projectKey,
        };

  return (
    <div className="nav-tree" ref={treeRef} onKeyDown={onKeyDown}>
      {/* `match` narrows here; SectionLabel is module-scope on purpose — an
       * inline component would get a fresh identity per render and remount
       * the label (killing the open rename editor). */}
      {match === null ? null : (
        <SectionLabel
          match={match}
          orgName={orgRow?.name}
          projectName={projects.data?.find((row) => row.id === currentProjectId)?.name}
          queryClient={queryClient}
          ctx={labelCtx}
        />
      )}
      {root.isPending && (rootId !== undefined || rootType === 'tenant') ? (
        <p className="tree-status" data-testid="tree-status">
          {t('tree:loading')}
        </p>
      ) : root.isError ? (
        <p className="tree-status" data-testid="tree-status">
          {t('tree:error')}{' '}
          <button type="button" className="btn btn--icon" onClick={() => void root.refetch()}>
            {t('tree:retry')}
          </button>
        </p>
      ) : root.data !== undefined && rootKids.length === 0 ? (
        <p className="tree-status" data-testid="tree-status">
          {t('tree:empty')}
        </p>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={pointerWithin}
          onDragStart={handleDragStart}
          onDragMove={handleDragMove}
          // `over` resolves one render after the move event that caused it;
          // onDragOver carries the final row/zone so the indicator and the
          // hover-expand timer react to every combination, not just moves.
          onDragOver={handleDragMove}
          onDragEnd={endDrag}
          onDragCancel={() => {
            clearHoverExpand();
            setDropHint(null);
            setDragRow(null);
          }}
        >
          <SortableContext
            items={rootKids.map((node) => nodeKey(node))}
            strategy={verticalListSortingStrategy}
          >
            <ul className="tree" role="tree" aria-label={t('tree:title')}>
              {rootKids.map((node) => (
                <TreeRow
                  key={node.id}
                  node={node}
                  depth={1}
                  trail={initialTrail}
                  actions={actions}
                  parent={rootParent}
                  grandparent={rootAnchor}
                  ancestorIds={rootAncestors}
                  siblings={rootKids}
                />
              ))}
            </ul>
          </SortableContext>
          <DragOverlay dropAnimation={null}>
            {dragRow === null ? null : (
              <div className="tree-row drag-overlay">
                <span className="tree-title">{dragRow.node.title}</span>
              </div>
            )}
          </DragOverlay>
        </DndContext>
      )}
    </div>
  );
}

type SectionMatch = NonNullable<ReturnType<typeof pathMatch>>;

/**
 * Icon tile of the section header row above the tree (Page.dc.html: 28 px
 * rounded chip with the book glyph). The tenant root has no node type and
 * therefore no icon.
 */
function SectionIcon({ type }: { type: 'tenant' | NodeType }) {
  if (type === 'tenant') {
    return null;
  }
  return (
    <span className="nav-tree__section-icon" aria-hidden="true">
      <TypeIcon type={type} />
    </span>
  );
}

/** Best-effort section title; the names come from the queries the pages
 * already run (shared react-query cache). The label doubles as the only
 * reachable menu host for the root node itself — deleting the page
 * currently on screen starts here (card 18b). */
function SectionLabel({
  match,
  orgName,
  projectName,
  queryClient,
  ctx,
}: {
  match: SectionMatch;
  orgName: string | undefined;
  projectName: string | undefined;
  queryClient: QueryClient;
  ctx: NodeCtx | null;
}) {
  const { t } = useTranslation();
  const nodeActions = useNodeActions();
  let label = t('tree:loading');
  switch (match.section) {
    case 'tenant':
      label = t('tree:rootTenant');
      break;
    case 'organization':
      label = orgName ?? t('tree:loading');
      break;
    case 'project':
      label = projectName ?? t('tree:loading');
      break;
    case 'book':
      label = queryClient.getQueryData<BookWithRole>(['book', match.id])?.name ?? t('tree:loading');
      break;
    case 'chapter':
      label =
        queryClient.getQueryData<{ title: string }>(['chapter', match.id])?.title ??
        t('tree:loading');
      break;
    case 'page': {
      // Design (Page.dc.html): the label above the tree names the book,
      // not the page — the page itself is the active row inside the tree.
      const row = queryClient.getQueryData<PageWithContent>(['page', match.id]);
      label = row?.breadcrumb.book?.title ?? row?.title ?? t('tree:loading');
      break;
    }
  }
  if (ctx === null) {
    return (
      <p className="nav-tree__section">
        <SectionIcon type={match.section} />
        {label}
      </p>
    );
  }
  // The root node has no tree row, so the label is where its inline rename
  // editor lives — without it the menu's Rename entry would do nothing here.
  const renaming = nodeActions.renameId === `label:${nodeKey(ctx.node)}`;
  return (
    <div
      className="nav-tree__section-host"
      onContextMenu={(event) => {
        event.preventDefault();
        nodeActions.openMenu(event.clientX, event.clientY, ctx, null);
      }}
    >
      {renaming ? (
        <RenameField
          initial={ctx.node.title}
          pending={nodeActions.renamePending}
          onCommit={(title) => nodeActions.commitRename(ctx, title)}
          onCancel={nodeActions.cancelRename}
        />
      ) : (
        <p className="nav-tree__section">
          <SectionIcon type={ctx.node.type} />
          {label}
        </p>
      )}
      {menuAvailable(ctx) && (
        <button
          type="button"
          className="tree-more"
          aria-label={t('tree:actionsFor', { title: ctx.node.title })}
          aria-haspopup="menu"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            nodeActions.openMenu(rect.left, rect.bottom + 2, ctx, event.currentTarget);
          }}
        >
          <IconMore />
        </button>
      )}
    </div>
  );
}

/** Lazy children loader for one expanded node. Children that the parent's
 * payload already delivered inline render without a second fetch; otherwise
 * exactly one `tree.get` rooted at this node answers, root-wrapped (see
 * `rootChildren`). */
function TreeChildren({
  node,
  depth,
  trail,
  actions,
  ancestorIds,
  grandparentOfChildren,
}: {
  node: TreeNode;
  depth: number;
  trail: Trail;
  actions: TreeActions;
  ancestorIds: readonly string[];
  /** Parent of the children rendered here (the owning row's parent). */
  grandparentOfChildren: NodeRef | null;
}) {
  const { t } = useTranslation();
  const inline = node.children;
  const query = useQuery({
    queryKey: treeKey(node.type, node.id),
    queryFn: () => api<TreeResponse>(treeUrl(node.type, node.id)),
    enabled: node.hasChildren && inline === undefined,
  });
  const children = inline ?? rootChildren(query.data, node.type);
  // Status rows are list items too — they stay inside a `role=group` list so
  // the DOM nesting (`li` only inside `ul`) stays valid.
  if (children === undefined) {
    if (query.isError) {
      return (
        <ul className="tree-group" role="group">
          <li className="tree-status" role="none">
            {t('tree:error')}{' '}
            <button type="button" className="btn btn--icon" onClick={() => void query.refetch()}>
              {t('tree:retry')}
            </button>
          </li>
        </ul>
      );
    }
    return (
      <ul className="tree-group" role="group">
        <li className="tree-status" role="none">
          {t('tree:loading')}
        </li>
      </ul>
    );
  }
  if (children.length === 0) {
    return (
      <ul className="tree-group" role="group">
        <li className="tree-status" role="none">
          {t('tree:empty')}
        </li>
      </ul>
    );
  }
  return (
    <SortableContext
      items={children.map((child) => nodeKey(child))}
      strategy={verticalListSortingStrategy}
    >
      <ul className="tree-group" role="group">
        {children.map((child) => (
          <TreeRow
            key={child.id}
            node={child}
            depth={depth}
            trail={childTrail(trail, node)}
            actions={actions}
            parent={{ type: node.type, id: node.id }}
            grandparent={grandparentOfChildren}
            ancestorIds={[...ancestorIds, node.id]}
            siblings={children}
          />
        ))}
      </ul>
    </SortableContext>
  );
}

function childTrail(trail: Trail, parent: TreeNode): Trail {
  switch (parent.type) {
    case 'organization':
      return trail;
    case 'project':
      return trail;
    case 'book':
      return { ...trail, bookId: parent.id };
    default:
      return trail;
  }
}

function TreeRow({
  node,
  depth,
  trail,
  actions,
  parent,
  grandparent,
  ancestorIds,
  siblings,
}: {
  node: TreeNode;
  depth: number;
  trail: Trail;
  actions: TreeActions;
  parent: NodeRef | null;
  grandparent: NodeRef | null | undefined;
  ancestorIds: readonly string[];
  siblings: readonly TreeNode[];
}) {
  const { t } = useTranslation();
  const { tenantKey = '' } = useParams<{ tenantKey: string }>();
  const nodeActions = useNodeActions();
  const expanded = actions.isExpanded(node);
  const isCurrent = actions.currentId === node.id;
  const canOpenChildren = node.hasChildren;

  // Drag & drop (card 18): one dnd-kit sortable per row (both draggable and
  // droppable). The sortable `transform` is deliberately never applied —
  // position comes from the pointer band, and the clone on the DragOverlay
  // is the only thing that moves during the drag.
  const rowKey = nodeKey(node);
  const { setNodeRef, listeners, isDragging } = useSortable({ id: rowKey });
  useEffect(() => {
    actions.registerRow(rowKey, { node, parent, ancestorIds, siblings });
  });
  const hint = actions.hint;
  const hintZone = hint !== null && hint.key === rowKey ? hint.zone : null;
  const dropClass =
    hintZone === 'before'
      ? ' drop-before'
      : hintZone === 'after'
        ? ' drop-after'
        : hintZone === 'inside'
          ? ' drop-inside'
          : '';

  const trailForChildren: Trail =
    node.type === 'organization'
      ? { orgKey: actions.orgKeyFor(node.id) }
      : node.type === 'project'
        ? { orgKey: trail.orgKey, projectKey: node.id }
        : node.type === 'book'
          ? { ...trail, bookId: node.id }
          : trail;

  // Node-action context (card 18b): role probe mirrors CreateButton —
  // organizations/projects read their own `get`-role, book/chapter/page
  // rows inherit the book role through the trail.
  const role: ObjectRole | undefined =
    node.type === 'organization'
      ? actions.orgRole(node.id)
      : node.type === 'project'
        ? actions.projectRole(node.id)
        : actions.bookRole(trail.bookId);
  const ctx: NodeCtx = {
    node,
    parent,
    grandparent,
    ancestorIds,
    siblings,
    role,
    tenantAdmin: actions.tenantAdmin,
    create: childCreateRequests(node, {
      orgKeyFor: actions.orgKeyFor,
      orgRole: actions.orgRole,
      projectRole: actions.projectRole,
      bookRole: actions.bookRole,
      bookIdFor: (row) => trail.bookId ?? actions.bookIdFor(row),
    }),
    isCurrent,
    host: 'row',
    orgKey: trail.orgKey,
    projectKey: trail.projectKey,
  };
  useEffect(() => {
    actions.registerCtx(node.id, ctx);
  });
  const renaming = nodeActions.renameId === `row:${rowKey}`;

  return (
    <li className="tree-node" role="none">
      <div
        ref={setNodeRef}
        {...listeners}
        className={`tree-row${isCurrent ? ' is-current' : ''}${isDragging ? ' is-dragging' : ''}${dropClass}`}
        data-tree-row="1"
        data-node-id={node.id}
        data-depth={depth}
        data-type={node.type}
        data-has-children={node.hasChildren ? '1' : '0'}
        style={{
          // Indents from Page.dc.html: chapters 8 px, top-level pages 10 px,
          // nested pages 30 px (deeper levels keep the same 22 px rhythm).
          paddingLeft:
            node.type === 'chapter' ? '8px' : depth === 1 ? '10px' : `${8 + (depth - 1) * 22}px`,
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          const anchor = event.currentTarget.querySelector<HTMLElement>('[role="treeitem"]');
          nodeActions.openMenu(event.clientX, event.clientY, ctx, anchor ?? event.currentTarget);
        }}
      >
        {canOpenChildren ? (
          <button
            type="button"
            className={`tree-twirl${expanded ? ' is-expanded' : ''}`}
            aria-expanded={expanded}
            aria-label={expanded ? t('tree:collapseNode') : t('tree:expandNode')}
            onClick={() => actions.toggle(node.id)}
          >
            <IconChevron />
          </button>
        ) : (
          <span className="tree-twirl tree-twirl--leaf" aria-hidden="true" />
        )}
        {renaming ? (
          <RenameField
            initial={node.title}
            pending={nodeActions.renamePending}
            onCommit={(title) => nodeActions.commitRename(ctx, title)}
            onCancel={nodeActions.cancelRename}
          />
        ) : (
          <Link
            to={nodeHref(tenantKey, node, trail)}
            className="tree-link"
            role="treeitem"
            aria-level={depth}
            aria-expanded={canOpenChildren ? expanded : undefined}
            aria-selected={isCurrent}
            aria-current={isCurrent ? 'page' : undefined}
            tabIndex={
              actions.focusId === node.id ||
              (actions.focusId === undefined && actions.firstRowId === node.id)
                ? 0
                : -1
            }
          >
            <span className="tree-title">{node.title}</span>
            {node.status === 'draft' && <span className="tree-draft">{t('tree:draft')}</span>}
          </Link>
        )}
        <CreateButton node={node} trail={trailForChildren} actions={actions} />
        {menuAvailable(ctx) && (
          <button
            type="button"
            className="tree-more"
            aria-label={t('tree:actionsFor', { title: node.title })}
            aria-haspopup="menu"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              nodeActions.openMenu(rect.left, rect.bottom + 2, ctx, event.currentTarget);
            }}
          >
            <IconMore />
          </button>
        )}
      </div>
      {canOpenChildren && expanded && (
        <TreeChildren
          node={node}
          depth={depth + 1}
          trail={trailForChildren}
          actions={actions}
          ancestorIds={[...ancestorIds, node.id]}
          grandparentOfChildren={parent}
        />
      )}
    </li>
  );
}

/** The "+" on a tree row: shown only when the consulted `get`-role permits
 * creating below the node. Children of a book (chapters, pages) inherit the
 * book id through the trail; without a known role the button stays hidden
 * until the role probe lands. */
function CreateButton({
  node,
  trail,
  actions,
}: {
  node: TreeNode;
  trail: Trail;
  actions: TreeActions;
}) {
  const { t } = useTranslation();
  let allowed = false;
  let request: DialogRequest | null = null;
  switch (node.type) {
    case 'organization': {
      // Organization rows accept a new project (needs `manage` on it).
      const role = actions.orgRole(node.id);
      allowed = role === 'admin';
      request = { kind: 'project', orgId: node.id, orgKey: actions.orgKeyFor(node.id) };
      break;
    }
    case 'project': {
      const role = actions.projectRole(node.id);
      allowed = role === 'admin';
      request = { kind: 'book', projectId: node.id };
      break;
    }
    case 'book': {
      const role = actions.bookRole(node.id);
      allowed = role === 'admin' || role === 'editor';
      request = { kind: 'chapter', bookId: node.id };
      break;
    }
    case 'chapter': {
      const role = actions.bookRole(trail.bookId);
      allowed = role === 'admin' || role === 'editor';
      request = { kind: 'page', placement: { chapterId: node.id } };
      break;
    }
    case 'page': {
      const role = actions.bookRole(trail.bookId);
      allowed = role === 'admin' || role === 'editor';
      request = { kind: 'page', placement: { parentPageId: node.id } };
      break;
    }
  }
  if (!allowed || request === null) {
    return null;
  }
  return (
    <button
      type="button"
      className="tree-add"
      aria-label={t('tree:newIn', { type: typeLabel(t, node.type) })}
      onClick={() => actions.requestDialog(request)}
    >
      <IconPlus />
    </button>
  );
}
