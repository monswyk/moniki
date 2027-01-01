import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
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
  useBook,
  useChapter,
  useSpaces,
  usePage,
  useProject,
  useProjects,
  useTreeRoot,
  type MoveVariables,
} from '../api/queries';
import type {
  BookWithRole,
  Chapter,
  ObjectRole,
  SpaceWithRole,
  PageWithContent,
  ProjectWithRole,
  TreeNode,
  TreeResponse,
} from '../api/types';
import type { MovePosition, NodeRef } from '../../shared/hierarchy/moveRules';
import {
  canDropSomewhere,
  dropZoneAt,
  keyboardMove,
  planDrop,
  rowRatio,
  type DropRow,
  type KeyboardMove,
} from './tree-drop';
import { nodeHref, pageHref, parsePageParam, resolveSegment, vaultFileHref } from '../routes';
import { readItem, STORAGE_KEYS, writeItem } from '../storage';
import {
  IconChevron,
  IconMore,
  IconPanelCollapse,
  IconPlus,
  IconVaultFolder,
  TypeIcon,
  VaultNodeIcon,
  typeLabel,
} from './icons';
import { useSidebarToggle } from './AppLayout';
import { useAuthMe } from '../auth';
import { useVaults, useVaultsEnabled, vaultTreeQueryKey } from '../api/vaults';
import { VaultTree } from './VaultTree';
import type { VaultCrossApi } from './cross-drag';
import { pageDragIsValidVaultTarget } from './cross-drag';
import {
  transfersCheck,
  transfersTransfer,
  transfersUndo,
  type TransferCheck,
  type TransferSource,
  type TransferTarget,
} from '../api/transfers';
import { TransferDialog } from './TransferDialog';
import { TransferPicker, type PickerTarget } from './TransferPicker';
import { ContextMenu } from './context-menu';
import {
  canRenameNode,
  childCreateRequests,
  createRequestLabel,
  CreateField,
  menuAvailable,
  RenameField,
  useNodeActions,
  type CreateDraft,
  type CreateRequest,
  type NodeCtx,
} from './node-actions';
import { useToast } from './toast';

/**
 * Navigation tree in the left sidebar (spec 10 §1). It shows the whole
 * structure on every tenant route: always rooted at the tenant root
 * (spaces) and nesting project, book, chapter, page and sub-page —
 * it never re-roots to the current section. The root payload comes from
 * `tree.get` (depth 2 from the server); every deeper level lazy-loads one
 * `tree.get` per expanded node. A non-tenant `tree.get` response wraps the
 * root itself in `nodes` and nests its children in `nodes[0].children`;
 * `rootChildren` unwraps both shapes everywhere this component consumes the
 * API.
 *
 * Expand/collapse states are remembered per node id in localStorage
 * (try/catch via storage.ts). Arriving on a route expands its ancestor
 * chain — including the current node itself, so its children stay visible —
 * and the current row is highlighted and scrolled into view; a later manual
 * collapse wins until the next route change re-applies the chain. Keyboard:
 * ArrowUp/ArrowDown and Home/End move through visible rows, ArrowRight/
 * ArrowLeft expand/collapse (ArrowRight steps into the first child when the
 * node is already open), Enter opens the node. ARIA tree roles are used.
 *
 * Drag & drop (card 18, visual language per spec 10 §3): rows are dnd-kit
 * sortables. On drag start every rendered row is classified with the shared
 * `canMove` rules (`canDropSomewhere`): possible targets get a 1 px dashed
 * accent frame (`drop-valid`), impossible rows fade (`drop-invalid`). The
 * pointer band inside the hovered row picks the position (top 25 % before /
 * middle inside / bottom 25 % after); `planDrop` applies the shared spec-03
 * rules, so invalid targets never show an indicator and never reach the API.
 * A drop sends `nodes.move`/`nodes.reorder` optimistically (rollback + error
 * toast on failure) and every accepted move fires the "Undo" toast. A
 * collapsed container auto-expands after 600 ms of valid hover; dragging
 * near the tree's top/bottom edge scrolls it via dnd-kit's built-in
 * pointer-based auto-scroller (enabled on `DndContext` by default, `.tree`
 * is the scrollable ancestor); the drag overlay shows the node's type icon
 * and label. The context menu and keyboard moves follow in card 18b; every
 * rendered row carries its full rendered ancestor chain, so the move rules
 * work identically at every nesting depth.
 */

/** Spec 10 §3: hovering a collapsed valid `inside` target for this long
 * expands it mid-drag. */
const HOVER_EXPAND_MS = 600;

interface Trail {
  spaceKey?: string;
  projectKey?: string;
  bookId?: string;
}

/** Root rows hang directly under the tenant root (spec 10 §1): no trail
 * above them, no rendered ancestors, `null` parent meaning the tenant's
 * space list. */
const EMPTY_TRAIL: Trail = {};
const EMPTY_ANCESTORS: readonly string[] = [];

/** Spec 10 §3 drag-start picture: the row being dragged and every rendered
 * row it could still land on (recomputed whenever the rendered row count
 * changes mid-drag, i.e. after an auto-expand). `rowCount` is the size of
 * the row registry when `valid` was computed. */
interface DragView {
  /** The dragged spaces row; null while a VAULT row is being dragged. */
  active: DropRow | null;
  valid: ReadonlySet<string>;
  rowCount: number;
  /** Card V10: ghost + wiki-side framing while a vault row crosses over. */
  cross: {
    kind: 'folder' | 'file' | 'attachment';
    title: string;
    vaultId: string;
    valid: ReadonlySet<string>;
  } | null;
}

const EMPTY_VALID: ReadonlySet<string> = new Set<string>();

/** Card V10: an open drop dialog awaiting Copy/Move for this pair. */
interface PendingTransfer {
  source: TransferSource;
  target: TransferTarget;
  anchor: { left: number; top: number };
  includeSubPages: boolean;
}

/** Card V10 task 6: the open keyboard picker; `resolve` maps a picked row
 * key back to the transfer target plus the row's dialog anchor. */
interface PickerState {
  source: TransferSource;
  targets: PickerTarget[];
  anchor: { left: number; top: number };
  resolve: (
    key: string,
  ) => { target: TransferTarget; anchor: { left: number; top: number } } | null;
}

interface TreeActions {
  isExpanded: (node: TreeNode) => boolean;
  toggle: (id: string) => void;
  currentId: string | undefined;
  /** Roving focus: the row holding tabIndex 0 (first row when untouched). */
  focusId: string | undefined;
  firstRowId: string | undefined;
  spaceKeyFor: (spaceId: string) => string;
  bookRole: (bookId: string | undefined) => ObjectRole | undefined;
  spaceRole: (spaceId: string) => ObjectRole | undefined;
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
  /** Inline create (spec 10 §2): start a draft row under `parent` (null =
   * the tenant root list); the parent is expanded so the row appears. */
  startCreate: (request: CreateRequest, parent: TreeNode | null) => void;
  draft: CreateDraft | null;
  draftPending: boolean;
  draftError: string | null;
  commitCreate: (title: string) => void;
  cancelCreate: () => void;
  /** Spec 10 §3: the live drag-start picture (null while not dragging). */
  drag: DragView | null;
  /** Card V10: page rows offer "Copy or move to …" while a vault area is
   * open; the picker and dialog are rendered by NavTree itself. */
  openTransferPicker?: (node: TreeNode, opener: HTMLElement | null) => void;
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
  const project = /^\/s\/([^/]+)\/p\/([^/]+)$/.exec(rest);
  if (project !== null && project[1] !== undefined && project[2] !== undefined) {
    return { section: 'project' as const, spaceSeg: project[1], projectSeg: project[2] };
  }
  const space = /^\/s\/([^/]+)$/.exec(rest);
  if (space !== null && space[1] !== undefined) {
    return { section: 'space' as const, spaceSeg: space[1] };
  }
  // Card V7: `/v/<vault id>/<node id>` is built from ids alone, so the
  // segments ARE the vault tree keys — no key resolution step.
  const vaultNode = /^\/v\/([^/]+)\/([^/]+)$/.exec(rest);
  if (vaultNode !== null && vaultNode[1] !== undefined && vaultNode[2] !== undefined) {
    return { section: 'vault' as const, vaultSeg: vaultNode[1], id: vaultNode[2] };
  }
  if (rest === '') {
    return { section: 'tenant' as const };
  }
  return null;
}

export function NavTree() {
  const { t } = useTranslation();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { tenantKey = '' } = useParams<{ tenantKey: string }>();
  const match = pathMatch(location.pathname, tenantKey);
  const routeSection = match !== null ? match.section : undefined;
  const routeId = match !== null && 'id' in match ? match.id : undefined;

  // Ancestor resolution (spec 10 §1): the id-length URL segment is the
  // entity id; short keys resolve through the list queries. The entity row
  // of the route shares the react-query cache with the routed page — its FK
  // fields (page breadcrumb, chapter -> book, book -> project,
  // project -> space) expose the id chain from the tenant root down
  // to the current row.
  const spaces = useSpaces();
  const spaceSeg = match !== null && 'spaceSeg' in match ? match.spaceSeg : undefined;
  const spaceId = spaceSeg !== undefined ? resolveSegment(spaceSeg, spaces.data) : undefined;

  const projects = useProjects(spaceId);
  const projectSeg = match !== null && 'projectSeg' in match ? match.projectSeg : undefined;
  const currentProjectId =
    projectSeg !== undefined ? resolveSegment(projectSeg, projects.data) : undefined;

  const pageRow = usePage(routeSection === 'page' ? routeId : undefined);
  const chapterRow = useChapter(routeSection === 'chapter' ? routeId : undefined);
  const routeBookId = routeSection === 'book' ? routeId : chapterRow.data?.bookId;
  const bookRow = useBook(routeBookId);
  const projectRow = useProject(bookRow.data?.projectId);

  // The id chain from the tenant root down to the current node (inclusive),
  // as far as the resolved references reach; it is expanded automatically.
  const pathIds = useMemo((): string[] => {
    const ids: string[] = [];
    if (routeSection === 'space' && spaceId !== undefined) {
      ids.push(spaceId);
    } else if (routeSection === 'project') {
      if (spaceId !== undefined) {
        ids.push(spaceId);
      }
      if (currentProjectId !== undefined) {
        ids.push(currentProjectId);
      }
    } else if (routeSection === 'book' || routeSection === 'chapter') {
      if (projectRow.data !== undefined) {
        ids.push(projectRow.data.spaceId);
      }
      if (bookRow.data !== undefined) {
        ids.push(bookRow.data.projectId);
      }
      if (routeBookId !== undefined) {
        ids.push(routeBookId);
      }
      if (routeSection === 'chapter' && routeId !== undefined) {
        ids.push(routeId);
      }
    } else if (routeSection === 'page') {
      const crumb = pageRow.data?.breadcrumb;
      if (crumb !== undefined) {
        ids.push(crumb.space.id, crumb.project.id, crumb.book.id);
        if (crumb.chapter !== null) {
          ids.push(crumb.chapter.id);
        }
        for (const parent of crumb.parents) {
          ids.push(parent.id);
        }
      }
      if (routeId !== undefined) {
        ids.push(routeId);
      }
    }
    return ids;
  }, [
    routeSection,
    routeId,
    spaceId,
    currentProjectId,
    routeBookId,
    pageRow.data,
    chapterRow.data,
    bookRow.data,
    projectRow.data,
  ]);

  // The tree never re-roots (spec 10 §1): it always starts at the tenant
  // root and every deeper level lazy-loads its own `tree.get` on expand.
  const root = useTreeRoot('tenant');
  const rootKids = useMemo(() => rootChildren(root.data, 'tenant') ?? [], [root.data]);

  // Drag & drop (card 18): structural context per rendered row, live drag
  // state, and the optimistic move mutation with its result toasts.
  const rowMap = useRef(new Map<string, DropRow>());
  const ctxById = useRef(new Map<string, NodeCtx>());
  const hoverExpand = useRef<{ key: string; timer: number } | null>(null);
  const [dragView, setDragView] = useState<DragView | null>(null);
  const [dropHint, setDropHint] = useState<{ key: string; zone: MovePosition } | null>(null);
  const nodeActions = useNodeActions();
  const toast = useToast();
  const me = useAuthMe();
  const tenantAdmin = me.data?.tenant?.role === 'admin';
  // Card H1 (spec 10 §11): the collapse icon in the tree header row folds
  // the whole left panel away; outside AppLayout (no provider) it is absent.
  const sidebarToggle = useSidebarToggle();

  // Card V7: the vaults area appears only when the tenant actually has
  // vaults to show. The switch itself is read from `tenantSettings.get`
  // (every member may read it, it never 403s): while it is off the tree
  // makes no `/api/vaults` request at all and looks exactly like before —
  // "NAVIGATION" header, no divider. A tenant admin sees the area even while
  // the list is empty, because their "+" inside it creates the first vault.
  const vaultsEnabled = useVaultsEnabled().data?.settings.vaultsEnabled === true;
  const vaultsQuery = useVaults(vaultsEnabled);
  const showVaultArea =
    vaultsEnabled &&
    vaultsQuery.data !== undefined &&
    (vaultsQuery.data.vaults.length > 0 || tenantAdmin);
  const vaultMatch = match !== null && match.section === 'vault' ? match : null;

  // Both areas collapse per user in the browser (spec 10 §1, card V7); the
  // spaces flag lives here, the vaults flag inside VaultTree.
  const [spacesCollapsed, setSpacesCollapsed] = useState<boolean>(
    () => readItem(STORAGE_KEYS.treeAreaSpaces) === '1',
  );
  useEffect(() => {
    // A route pointing into the spaces re-opens their area (the current
    // path opens automatically, and the area is part of that path).
    if (match !== null && match.section !== 'vault') {
      setSpacesCollapsed(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the effect
    // fires on navigation; `match` re-derives from the same pathname.
  }, [location.pathname]);
  const toggleAreaSpaces = () => {
    setSpacesCollapsed((prev) => {
      const next = !prev;
      try {
        writeItem(STORAGE_KEYS.treeAreaSpaces, next ? '1' : '0');
      } catch {
        // Private-mode storage failures are never worth crashing the tree.
      }
      return next;
    });
  };
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  // Card V10: cross-divider transfer state. The vault side registers its
  // cross API into this ref; drop and menu open the check dialog / picker.
  const navigate = useNavigate();
  const crossApiRef = useRef<VaultCrossApi | null>(null);
  const [pendingTransfer, setPendingTransfer] = useState<PendingTransfer | null>(null);
  const [transferCheck, setTransferCheck] = useState<TransferCheck | null>(null);
  const [transferPending, setTransferPending] = useState(false);
  const [picker, setPicker] = useState<PickerState | null>(null);

  /** Dialog anchor per the screen: the dialog overlaps the row's right end
   * (VaultDrop.dc.html positions it 22 px before the tree's right edge). */
  const rowAnchorRect = (nodeId: string): { left: number; top: number } => {
    const el = treeRef.current?.querySelector<HTMLElement>(`[data-node-id="${nodeId}"]`);
    if (el === null || el === undefined) {
      return { left: 240, top: 120 };
    }
    const rect = el.getBoundingClientRect();
    return { left: rect.right - 22, top: rect.top };
  };

  /** The wiki rows a vault FILE may transfer to: books, chapters and pages
   * the actor may write (mirrors the server's resolveWikiTarget + role gate;
   * spaces/projects are containers only, folders never cross at all). */
  const computeWikiTargets = (): { valid: Set<string>; picker: PickerTarget[] } => {
    const valid = new Set<string>();
    const list: PickerTarget[] = [];
    for (const [key, row] of rowMap.current) {
      const type = row.node.type;
      if (type !== 'book' && type !== 'chapter' && type !== 'page') {
        continue;
      }
      const role = ctxById.current.get(row.node.id)?.role;
      if (role !== 'editor' && role !== 'admin') {
        continue;
      }
      valid.add(key);
      list.push({
        key,
        label: row.node.title,
        depth: row.ancestorIds.length,
        icon: <TypeIcon type={type} />,
      });
    }
    return { valid, picker: list };
  };

  const wikiTargetOf = (node: TreeNode): TransferTarget | null =>
    node.type === 'book'
      ? { kind: 'wiki', bookId: node.id }
      : node.type === 'chapter'
        ? { kind: 'wiki', chapterId: node.id }
        : node.type === 'page'
          ? { kind: 'wiki', pageId: node.id }
          : null;

  const refreshTransfer = (
    resultVaultId: string | null,
    source: TransferSource,
    removedId: string | null = null,
  ): void => {
    // An Undo just deleted `removedId`: its own subtree observer may still be
    // mounted for a moment (the opened row is expanded), so its subtree query
    // is marked stale but must not refetch — a request rooted at the removed
    // object would answer 404 while the parent refresh removes the row
    // (review round 2, card V10).
    void queryClient.invalidateQueries({
      queryKey: ['tree'],
      predicate: (query) => removedId === null || query.queryKey[2] !== removedId,
    });
    const vaultIds = new Set<string>();
    if (resultVaultId !== null) {
      vaultIds.add(resultVaultId);
    }
    if (source.kind === 'vaultFile') {
      vaultIds.add(source.vaultId);
    }
    for (const vaultId of vaultIds) {
      void queryClient.invalidateQueries({ queryKey: vaultTreeQueryKey(vaultId) });
    }
  };

  const beginTransferCheck = (
    source: TransferSource,
    target: TransferTarget,
    anchor: { left: number; top: number },
  ): void => {
    setPicker(null);
    setTransferCheck(null);
    setPendingTransfer({ source, target, anchor, includeSubPages: false });
    void transfersCheck({ source, target })
      .then(setTransferCheck)
      .catch(() => {
        setPendingTransfer(null);
        toast({ text: t('tree:transferCheckFailed') });
      });
  };

  /** Card V10 tasks 2+4: run the transfer, open the new object (the route
   * re-expands and re-highlights the trees), and offer the 10 s Undo. */
  const runTransfer = (mode: 'copy' | 'move'): void => {
    if (pendingTransfer === null) {
      return;
    }
    const { source, target, includeSubPages } = pendingTransfer;
    setTransferPending(true);
    void transfersTransfer({ source, target, mode, includeSubPages })
      .then((result) => {
        setPendingTransfer(null);
        setTransferCheck(null);
        refreshTransfer(result.vaultId, source);
        navigate(result.route);
        toast({
          text: mode === 'move' ? t('tree:transferMoved') : t('tree:transferCopied'),
          durationMs: 10000,
          action: {
            label: t('common:undo'),
            onClick: () => {
              // Task 7: the Undo restores the source. First leave the doomed
              // route for the always-safe tenant root — the source itself may
              // still sit in the trash until the server restores it — so the
              // views of both doomed and trashed ids are unmounted while the
              // delete runs (review round 2: refetches rooted at either
              // answered 404 when React lagged under load). On the response
              // the restored source takes over; on failure undo back.
              navigate(`/t/${tenantKey}`);
              void transfersUndo(result.undo)
                .then(() => {
                  navigate(
                    source.kind === 'page'
                      ? pageHref(tenantKey, source.id)
                      : vaultFileHref(tenantKey, source.vaultId, source.nodeId),
                  );
                  refreshTransfer(result.vaultId, source, result.id);
                })
                .catch(() => {
                  navigate(result.route);
                  toast({ text: t('tree:transferUndoFailed') });
                });
            },
          },
        });
      })
      .catch(() => {
        toast({ text: t('tree:transferFailed') });
      })
      .finally(() => {
        setTransferPending(false);
      });
  };

  /** Task 6 (wiki side): the page menu's picker lists the writable vault
   * roots/folders — exactly the rows a drop would have dashed. */
  const openTransferPicker = (node: TreeNode, opener: HTMLElement | null): void => {
    const api = crossApiRef.current;
    if (api === null) {
      return;
    }
    const rect = opener?.getBoundingClientRect();
    setPicker({
      source: { kind: 'page', id: node.id },
      targets: api.listTargets().map((entry) => ({
        key: entry.key,
        label: entry.label,
        depth: entry.depth,
        icon: <IconVaultFolder />,
      })),
      anchor: { left: rect?.left ?? 16, top: rect?.bottom ?? 16 },
      resolve: (key) => {
        const info = crossApiRef.current?.targetInfo(key);
        if (info === null || info === undefined) {
          return null;
        }
        return {
          target: { kind: 'vault', vaultId: info.vaultId, folderId: info.parentId },
          anchor: rowAnchorRect(key),
        };
      },
    });
  };

  /** Task 6 (vault side): VaultTree reports the file-menu request; the
   * picker lists the legal wiki targets computed from the spaces registry. */
  const handleVaultTransferRequest = (src: {
    vaultId: string;
    nodeId: string;
    title: string;
  }): void => {
    const { picker: targets } = computeWikiTargets();
    const rect = treeRef.current
      ?.querySelector<HTMLElement>(`[data-node-id="${src.nodeId}"]`)
      ?.getBoundingClientRect();
    setPicker({
      source: { kind: 'vaultFile', vaultId: src.vaultId, nodeId: src.nodeId },
      targets,
      anchor: { left: rect?.left ?? 16, top: rect?.bottom ?? 16 },
      resolve: (key) => {
        const row = rowMap.current.get(key);
        if (row === undefined) {
          return null;
        }
        const target = wikiTargetOf(row.node);
        if (target === null) {
          return null;
        }
        return { target, anchor: rowAnchorRect(row.node.id) };
      },
    });
  };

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
      : match.section === 'space'
        ? spaceId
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

  // Spec 10 §1: the ancestor chain of the route (including the current node
  // itself, so its children stay visible) is expanded when it resolves and
  // merged into the persisted state — a later manual collapse wins until the
  // next route change re-applies it.
  useEffect(() => {
    if (pathIds.length === 0) {
      return;
    }
    setExpandedState((prev) => {
      const missing = pathIds.filter((id) => prev[id] !== true);
      if (missing.length === 0) {
        return prev;
      }
      const next = { ...prev };
      for (const id of missing) {
        next[id] = true;
      }
      writeItem(STORAGE_KEYS.treeExpanded, JSON.stringify(next));
      return next;
    });
  }, [pathIds]);

  const isExpanded = (node: TreeNode): boolean => expandedState[node.id] === true;

  const toggle = (id: string) => {
    setExpandedState((prev) => {
      const next = { ...prev, [id]: !(prev[id] ?? false) };
      writeItem(STORAGE_KEYS.treeExpanded, JSON.stringify(next));
      return next;
    });
  };

  /** Expand without flipping an existing state (spec 10 §2: the draft row
   * appears with its parent expanded). */
  const ensureExpanded = (id: string) => {
    setExpandedState((prev) => {
      if (prev[id] === true) {
        return prev;
      }
      const next = { ...prev, [id]: true };
      writeItem(STORAGE_KEYS.treeExpanded, JSON.stringify(next));
      return next;
    });
  };

  const startCreate = (request: CreateRequest, parent: TreeNode | null) => {
    if (parent !== null) {
      ensureExpanded(parent.id);
    }
    nodeActions.startCreate(request, parent !== null ? parent.id : null);
  };

  // A draft started from the shared context menu ("New" submenu) goes
  // through the provider directly — expand the target parent here too so
  // the draft row always lands in the visible tree.
  useEffect(() => {
    const draft = nodeActions.createDraft;
    if (draft !== null && draft.parentId !== null) {
      ensureExpanded(draft.parentId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a changed
    // draft (its seq changes with it) matters; ensureExpanded is a stable
    // state updater.
  }, [nodeActions.createDraft]);

  // Keyboard navigation works directly on the rendered rows: document order
  // of the row elements IS the visible row order, so nothing can drift.
  const treeRef = useRef<HTMLDivElement>(null);
  const [activeId, setActiveId] = useState<string | undefined>(undefined);

  // Spec 10 §1: reveal the current row once its ancestors have expanded and
  // it is rendered — deeper rows arrive with lazy payloads after the route
  // resolved, so a MutationObserver waits for the row instead of guessing
  // render timing. jsdom has no scrollIntoView; the typeof guard keeps the
  // effect inert wherever the DOM cannot scroll.
  useEffect(() => {
    const container = treeRef.current;
    if (currentId === undefined || container === null) {
      return;
    }
    const reveal = (): boolean => {
      const row = container.querySelector<HTMLElement>(`.tree-row[data-node-id="${currentId}"]`);
      if (row === null) {
        return false;
      }
      if (typeof row.scrollIntoView === 'function') {
        row.scrollIntoView({ block: 'nearest' });
      }
      return true;
    };
    if (reveal()) {
      return;
    }
    const observer = new MutationObserver(() => {
      if (reveal()) {
        observer.disconnect();
      }
    });
    observer.observe(container, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [currentId, pathIds]);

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
    if (event.key === 'F2') {
      // Spec 10 §2: F2 renames the row under focus, same gate as the menu.
      const targetRow = visibleRows().find((row) => row.el.contains(document.activeElement));
      if (targetRow === undefined) {
        return;
      }
      const ctx = ctxById.current.get(targetRow.id);
      if (ctx !== undefined && canRenameNode(ctx)) {
        event.preventDefault();
        nodeActions.startRename(ctx);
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
    isExpanded,
    toggle,
    currentId,
    focusId: activeId,
    firstRowId: rootKids[0]?.id,
    spaceKeyFor: (id) => spaces.data?.find((row) => row.id === id)?.key ?? id,
    bookRole: (bookId) =>
      bookId === undefined
        ? undefined
        : queryClient.getQueryData<BookWithRole>(['book', bookId])?.role,
    spaceRole: (id) => queryClient.getQueryData<SpaceWithRole>(['space', id])?.role,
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
    drag: dragView,
    openTransferPicker: showVaultArea ? openTransferPicker : undefined,
    startCreate,
    draft: nodeActions.createDraft,
    draftPending: nodeActions.createPending,
    draftError: nodeActions.createError,
    commitCreate: nodeActions.commitCreate,
    cancelCreate: nodeActions.cancelCreate,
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

  /** Spec 10 §3: classify every registered row against the dragged row —
   * a row is valid when the node could land on it at any position. */
  const computeValidTargets = (active: DropRow): ReadonlySet<string> => {
    const valid = new Set<string>();
    for (const [key, row] of rowMap.current) {
      if (canDropSomewhere(active, row)) {
        valid.add(key);
      }
    }
    return valid;
  };

  const handleDragStart = (event: DragStartEvent) => {
    const id = String(event.active.id);
    const api = crossApiRef.current;
    if (api !== null && api.ownsDraggable(id)) {
      // Card V10: a VAULT row is dragged — this side only owns the ghost
      // and the wiki-side framing; the vault side runs its own logic.
      const ghost = api.describe(id);
      if (ghost !== null) {
        const valid = ghost.kind === 'file' ? computeWikiTargets().valid : EMPTY_VALID;
        setDragView({
          active: null,
          valid: EMPTY_VALID,
          rowCount: -1,
          cross: { kind: ghost.kind, title: ghost.title, vaultId: ghost.vaultId, valid },
        });
      }
      api.onDragStart(event);
      return;
    }
    const active = rowById(event.active.id);
    setDragView(
      active === null
        ? null
        : {
            active,
            valid: computeValidTargets(active),
            rowCount: rowMap.current.size,
            cross: null,
          },
    );
    // Card V10: only pages become vault files — the vault side frames the
    // writable roots/folders dashed from exactly that report.
    if (active !== null && api !== null && pageDragIsValidVaultTarget(active.node.type)) {
      api.setForeignDrag(id, api.targetsForPage());
    }
  };

  const handleDragMove = (event: DragMoveEvent | DragOverEvent) => {
    // The vault side tracks its own hovered row through the shared context
    // (framing and `inside` highlight work identically in both directions).
    crossApiRef.current?.onDragOver(event);
    if (dragView !== null && dragView.cross !== null) {
      // Vault-owned drag: wiki rows only ever highlight as `inside`.
      const overKey = event.over === null ? '' : String(event.over.id);
      const overRow = overKey === '' ? null : rowById(overKey);
      setDropHint(
        overRow !== null && dragView.cross.valid.has(overKey)
          ? { key: overKey, zone: 'inside' }
          : null,
      );
      return;
    }
    const resolved = resolveDrop(event);
    setDropHint(resolved === null ? null : { key: resolved.key, zone: resolved.zone });
    // Rows appear/disappear mid-drag only through (auto-)expansion; when the
    // registry size moved, the drag-start classification gets recomputed so
    // freshly rendered rows join the valid/invalid framing (spec 10 §3).
    if (
      dragView !== null &&
      dragView.active !== null &&
      rowMap.current.size !== dragView.rowCount
    ) {
      setDragView({
        active: dragView.active,
        valid: computeValidTargets(dragView.active),
        rowCount: rowMap.current.size,
        cross: null,
      });
    }
    // A collapsed container expands after 600 ms of hovering it as a valid
    // `inside` target (spec 10 §3); leaving the row cancels the pending timer.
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
    const api = crossApiRef.current;
    const overKey = event.over === null ? '' : String(event.over.id);
    const cross = dragView?.cross ?? null;
    setDropHint(null);
    setDragView(null);
    api?.setForeignDrag(null);
    if (cross !== null) {
      // Card V10: a vault-owned drag. Landing on a legal wiki row starts the
      // transfer; everywhere else is the existing same-area logic or cancel.
      const overRow = overKey === '' ? null : rowById(overKey);
      if (overRow !== null && cross.valid.has(overKey)) {
        const target = wikiTargetOf(overRow.node);
        api?.cancel();
        if (target !== null) {
          beginTransferCheck(
            { kind: 'vaultFile', vaultId: cross.vaultId, nodeId: String(event.active.id) },
            target,
            rowAnchorRect(overRow.node.id),
          );
          return;
        }
      }
      api?.onDragEnd(event);
      return;
    }
    const resolved = resolveDrop(event);
    if (resolved !== null) {
      // The optimistic patch rolls back itself on error; the provider fires the
      // same "Undo" toast the keyboard moves get (server messages arrive
      // translated, docs/spec/07).
      nodeActions.runMove(resolved.plan);
      return;
    }
    if (event.over !== null) {
      // Card V10: a PAGE released on a legal vault row transfers instead of
      // being rejected; the check run decides copy/move in the dialog.
      const active = rowById(event.active.id);
      if (
        active !== null &&
        api !== null &&
        pageDragIsValidVaultTarget(active.node.type) &&
        api.targetsForPage().has(overKey)
      ) {
        const info = api.targetInfo(overKey);
        if (info !== null) {
          beginTransferCheck(
            { kind: 'page', id: active.node.id },
            { kind: 'vault', vaultId: info.vaultId, folderId: info.parentId },
            rowAnchorRect(overKey),
          );
          return;
        }
      }
      // Releasing ON a row that cannot take the node is a rejection, not a
      // silent cancel: the row already faded to 40 % while dragging (spec 10
      // §3) and the toast states the refusal out loud (card B1). Releasing
      // outside any row remains a plain cancel.
      toast({ text: t('tree:dropRejected') });
    }
  };

  // Card H1 (spec 10 §11): the fold-away control of the whole panel, pinned
  // to the right end of the tree's header row (tooltip + aria-label via
  // i18n, keyboard focusable through the native button).
  const collapseButton =
    sidebarToggle === null ? null : (
      <button
        type="button"
        className="tree-collapse"
        aria-label={t('common:collapseTree')}
        title={t('common:collapseTree')}
        onClick={sidebarToggle}
      >
        <IconPanelCollapse />
      </button>
    );

  return (
    <div className="nav-tree" ref={treeRef} onKeyDown={onKeyDown}>
      {/* Card V10: ONE context spans both areas so rows can cross the
        divider; the vault side answers it through the VaultCrossApi. */}
      <DndContext
        sensors={sensors}
        collisionDetection={pointerWithin}
        onDragStart={handleDragStart}
        onDragMove={handleDragMove}
        // `over` resolves one render after the move event that caused
        // it; onDragOver carries the final row/zone so the indicator
        // and the hover-expand timer react to every combination.
        onDragOver={handleDragMove}
        onDragEnd={endDrag}
        onDragCancel={() => {
          clearHoverExpand();
          setDropHint(null);
          setDragView(null);
          crossApiRef.current?.cancel();
        }}
      >
        {showVaultArea ? (
          <div className="tree-header tree-area-header">
            <button
              type="button"
              className="tree-area-toggle"
              aria-expanded={!spacesCollapsed}
              onClick={toggleAreaSpaces}
            >
              <IconChevron />
              <span className="tree-header__title">{t('tree:areaSpaces')}</span>
            </button>
            {tenantAdmin && (
              <button
                type="button"
                className="tree-add tree-add--visible"
                aria-label={t('tree:newSpace')}
                onClick={() => startCreate({ kind: 'space' }, null)}
              >
                <IconPlus />
              </button>
            )}
            {collapseButton}
          </div>
        ) : (
          <div className="tree-header">
            <span className="tree-header__title">{t('tree:title')}</span>
            {tenantAdmin && (
              <button
                type="button"
                className="tree-add tree-add--visible"
                aria-label={t('tree:newSpace')}
                onClick={() => startCreate({ kind: 'space' }, null)}
              >
                <IconPlus />
              </button>
            )}
            {collapseButton}
          </div>
        )}
        {(!showVaultArea || !spacesCollapsed) && (
          <>
            {root.isPending ? (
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
            ) : root.data !== undefined && rootKids.length === 0 && actions.draft === null ? (
              <p className="tree-status" data-testid="tree-status">
                {t('tree:empty')}
              </p>
            ) : (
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
                      trail={EMPTY_TRAIL}
                      actions={actions}
                      parent={null}
                      grandparent={null}
                      ancestorIds={EMPTY_ANCESTORS}
                      siblings={rootKids}
                    />
                  ))}
                  {actions.draft !== null && actions.draft.parentId === null && (
                    <DraftRow key={`draft-${actions.draft.seq}`} draft={actions.draft} depth={1} />
                  )}
                </ul>
              </SortableContext>
            )}
          </>
        )}
        {showVaultArea && vaultsQuery.data !== undefined && (
          <>
            <div className="tree-divider" role="separator" />
            <VaultTree
              tenantKey={tenantKey}
              tenantAdmin={tenantAdmin}
              vaults={vaultsQuery.data.vaults}
              isExpanded={(id) => expandedState[id] === true}
              toggle={toggle}
              ensureExpanded={ensureExpanded}
              currentVaultId={vaultMatch !== null ? vaultMatch.vaultSeg : undefined}
              currentNodeId={vaultMatch !== null ? vaultMatch.id : undefined}
              crossApiRef={crossApiRef}
              onTransferRequest={handleVaultTransferRequest}
            />
          </>
        )}
        <DragOverlay dropAnimation={null}>
          {dragView === null ? null : dragView.cross !== null ? (
            // Card V10: a vault row crossed over — the ghost shows its icon
            // and name exactly like the VaultDrag.dc.html ghost.
            <div className="tree-row drag-overlay">
              <VaultNodeIcon kind={dragView.cross.kind} />
              <span className="tree-title">{dragView.cross.title}</span>
            </div>
          ) : dragView.active === null ? null : (
            <div className="tree-row drag-overlay">
              {/* Spec 10 §3: the preview shows the node's type icon + label. */}
              <TypeIcon type={dragView.active.node.type} />
              <span className="tree-title">{dragView.active.node.title}</span>
            </div>
          )}
        </DragOverlay>
      </DndContext>
      {pendingTransfer !== null && transferCheck !== null && (
        <TransferDialog
          check={transferCheck}
          anchor={pendingTransfer.anchor}
          pending={transferPending}
          includeSubPages={pendingTransfer.includeSubPages}
          onToggleSubPages={(value) => {
            setPendingTransfer((prev) =>
              prev === null ? prev : { ...prev, includeSubPages: value },
            );
          }}
          onCopy={() => runTransfer('copy')}
          onMove={() => runTransfer('move')}
          onCancel={() => {
            setPendingTransfer(null);
            setTransferCheck(null);
          }}
        />
      )}
      {picker !== null && (
        <TransferPicker
          anchor={picker.anchor}
          targets={picker.targets}
          onPick={(key) => {
            const picked = picker.resolve(key);
            if (picked !== null) {
              beginTransferCheck(picker.source, picked.target, picked.anchor);
            }
          }}
          onCancel={() => setPicker(null)}
        />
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
  const draftHere = actions.draft !== null && actions.draft.parentId === node.id;
  const draftRow = draftHere && actions.draft !== null && (
    <DraftRow key={`draft-${actions.draft.seq}`} draft={actions.draft} depth={depth} />
  );
  const query = useQuery({
    queryKey: treeKey(node.type, node.id),
    queryFn: () => api<TreeResponse>(treeUrl(node.type, node.id)),
    enabled: node.hasChildren && inline === undefined,
  });
  const children = inline ?? rootChildren(query.data, node.type);
  // Status rows are list items too — they stay inside a `role=group` list so
  // the DOM nesting (`li` only inside `ul`) stays valid.
  if (children === undefined) {
    if (!node.hasChildren) {
      // A childless row that only holds the draft: nothing to load, and no
      // misleading "loading"/"empty" status next to the input.
      return draftHere ? (
        <ul className="tree-group" role="group">
          {draftRow}
        </ul>
      ) : null;
    }
    if (query.isError) {
      return (
        <ul className="tree-group" role="group">
          <li className="tree-status" role="none">
            {t('tree:error')}{' '}
            <button type="button" className="btn btn--icon" onClick={() => void query.refetch()}>
              {t('tree:retry')}
            </button>
          </li>
          {draftRow}
        </ul>
      );
    }
    return (
      <ul className="tree-group" role="group">
        <li className="tree-status" role="none">
          {t('tree:loading')}
        </li>
        {draftRow}
      </ul>
    );
  }
  if (children.length === 0) {
    return (
      <ul className="tree-group" role="group">
        {!draftHere && (
          <li className="tree-status" role="none">
            {t('tree:empty')}
          </li>
        )}
        {draftRow}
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
        {draftRow}
      </ul>
    </SortableContext>
  );
}

function childTrail(trail: Trail, parent: TreeNode): Trail {
  switch (parent.type) {
    case 'space':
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
  // Spec 10 §3: while a drag runs, every other row frames as a possible
  // target or fades; the dragged row itself keeps `is-dragging`.
  const dragClass =
    actions.drag === null || isDragging
      ? ''
      : actions.drag.cross !== null
        ? // Card V10: a vault row crosses over — only legal wiki targets
          // frame solid, everything else fades like any invalid target.
          actions.drag.cross.valid.has(rowKey)
          ? ' drop-valid'
          : ' drop-invalid'
        : actions.drag.valid.has(rowKey)
          ? ' drop-valid'
          : ' drop-invalid';

  const trailForChildren: Trail =
    node.type === 'space'
      ? { spaceKey: actions.spaceKeyFor(node.id) }
      : node.type === 'project'
        ? { spaceKey: trail.spaceKey, projectKey: node.id }
        : node.type === 'book'
          ? { ...trail, bookId: node.id }
          : trail;

  // Node-action context (card 18b): role probe mirrors CreateButton —
  // spaces/projects read their own `get`-role, the book row its own,
  // chapter/page rows inherit the book role through the trail.
  const role: ObjectRole | undefined =
    node.type === 'space'
      ? actions.spaceRole(node.id)
      : node.type === 'project'
        ? actions.projectRole(node.id)
        : node.type === 'book'
          ? actions.bookRole(node.id)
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
      spaceKeyFor: actions.spaceKeyFor,
      spaceRole: actions.spaceRole,
      projectRole: actions.projectRole,
      bookRole: actions.bookRole,
      bookIdFor: (row) => trail.bookId ?? actions.bookIdFor(row),
    }),
    isCurrent,
    host: 'row',
    spaceKey: trail.spaceKey,
    projectKey: trail.projectKey,
    // Card V10 task 6: pages may cross the divider; the menu entry opens
    // the vault target picker (only when the vault area exists).
    transfer:
      node.type === 'page' && actions.openTransferPicker !== undefined
        ? (opener: HTMLElement | null) => {
            actions.openTransferPicker?.(node, opener);
          }
        : undefined,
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
        className={`tree-row${isCurrent ? ' is-current' : ''}${isDragging ? ' is-dragging' : ''}${dragClass}${dropClass}`}
        // Row titles are anchors, and anchors are natively draggable: as soon
        // as the pointer travels, the browser starts its own HTML drag, the
        // dnd-kit sensor stops receiving pointer events and onDragEnd never
        // fires — the drop silently did nothing (card B1, e2e probe showed
        // dragstart on the A element). Blocking the native drag keeps the
        // pointer stream on the sensor.
        onDragStart={(event) => {
          event.preventDefault();
        }}
        data-tree-row="1"
        data-node-id={node.id}
        data-depth={depth}
        data-type={node.type}
        data-has-children={node.hasChildren ? '1' : '0'}
        style={{
          // Indent comes from the depth alone: level 1 sits at 10 px, every
          // deeper level adds the 22 px rhythm of Page.dc.html (30/52/74/96).
          // The screen's 8 px chapter value anchored the tree at the book;
          // in the tenant-rooted tree (spec 10 §1) it would render a chapter
          // left of its own book, so no type gets a special case.
          paddingLeft: depth === 1 ? '10px' : `${8 + (depth - 1) * 22}px`,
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
            onDoubleClick={(event) => {
              // Spec 10 §2: double-click on the label opens the inline
              // rename editor — only where the rename gate allows it.
              if (!canRenameNode(ctx)) {
                return;
              }
              event.preventDefault();
              nodeActions.startRename(ctx);
            }}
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
        <CreateButton ctx={ctx} actions={actions} />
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
      {(canOpenChildren || (actions.draft !== null && actions.draft.parentId === node.id)) &&
        expanded && (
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
 * creating below the node. One allowed child type starts the inline draft
 * directly; a book offers its two child types in a small popover with type
 * icons (spec 10 §2). */
function CreateButton({ ctx, actions }: { ctx: NodeCtx; actions: TreeActions }) {
  const { t } = useTranslation();
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const requests = ctx.create;
  if (requests.length === 0) {
    return null;
  }
  const label = t('tree:newIn', { type: typeLabel(t, ctx.node.type) });
  const multi = requests.length > 1;
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="tree-add"
        aria-label={label}
        aria-haspopup={multi ? 'menu' : undefined}
        aria-expanded={multi ? pos !== null : undefined}
        onClick={(event) => {
          if (!multi) {
            const first = requests[0];
            if (first !== undefined) {
              actions.startCreate(first, ctx.node);
            }
            return;
          }
          if (pos !== null) {
            setPos(null);
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          setPos({ x: rect.left, y: rect.bottom + 2 });
        }}
      >
        <IconPlus />
      </button>
      {pos !== null &&
        // Portal + fixed like the context menu: the sidebar clips, and the
        // popover is one of the shared menu primitives (type icons inside).
        createPortal(
          <ContextMenu
            entries={requests.map((request, index) => ({
              id: `create-${index}`,
              label: createRequestLabel(t, request),
              icon: <TypeIcon type={request.kind} />,
              onSelect: () => {
                setPos(null);
                actions.startCreate(request, ctx.node);
              },
            }))}
            x={pos.x}
            y={pos.y}
            label={label}
            opener={buttonRef.current}
            onClose={() => setPos(null)}
          />,
          document.body,
        )}
    </>
  );
}

/** Inline create draft row (spec 10 §2): the new row in place with the
 * focused prefilled input. No type icon — ordinary rows show none either,
 * the prefilled default name identifies the kind. */
function DraftRow({ draft, depth }: { draft: CreateDraft; depth: number }) {
  const { t } = useTranslation();
  const actions = useNodeActions();
  return (
    <li className="tree-node" role="none">
      <div
        className="tree-row tree-row--draft"
        data-draft="1"
        data-type={draft.request.kind}
        style={{
          paddingLeft: depth === 1 ? '10px' : `${8 + (depth - 1) * 22}px`,
        }}
      >
        <span className="tree-twirl tree-twirl--leaf" aria-hidden="true" />
        <CreateField
          initial={createRequestLabel(t, draft.request)}
          pending={actions.createPending}
          error={actions.createError}
          onCommit={actions.commitCreate}
          onCancel={actions.cancelCreate}
        />
      </div>
    </li>
  );
}
