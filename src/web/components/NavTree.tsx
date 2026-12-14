import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Link, useLocation, useParams } from 'react-router';
import { api } from '../api/client';
import {
  rootChildren,
  treeKey,
  treeUrl,
  useOrganizations,
  useProjects,
  useTreeRoot,
  type TreeRootType,
} from '../api/queries';
import type {
  BookWithRole,
  OrganizationWithRole,
  ProjectWithRole,
  TreeNode,
  TreeResponse,
} from '../api/types';
import { nodeHref, parsePageParam, resolveSegment } from '../routes';
import { readItem, STORAGE_KEYS, writeItem } from '../storage';
import { IconChevron, IconPlus, TypeIcon, typeLabel } from './icons';
import type { PagePlacement } from './create-dialogs';
import {
  BookDialog,
  ChapterDialog,
  OrganizationDialog,
  PageDialog,
  ProjectDialog,
} from './create-dialogs';

/**
 * Read-only navigation tree in the left sidebar (card 17; drag & drop comes
 * in card 18). It follows the current section like a wiki sidebar: the tree
 * is rooted at the object the route points at and loads via `tree.get`
 * (depth 2 from the server, one lazy `tree.get` per expanded node). The
 * root's own level is represented by the section label above the tree.
 * A non-tenant `tree.get` response wraps the root itself in `nodes` and
 * nests its children in `nodes[0].children`; `rootChildren` unwraps both
 * shapes everywhere this component consumes the API.
 *
 * Expand/collapse states are remembered per node id in localStorage
 * (try/catch via storage.ts); an explicit user choice always wins over the
 * automatic expansion of the ancestors of the current node. Keyboard:
 * ArrowUp/ArrowDown and Home/End move through visible rows, ArrowRight/
 * ArrowLeft expand/collapse (ArrowRight steps into the first child when the
 * node is already open), Enter opens the node. ARIA tree roles are used.
 */

interface Trail {
  orgKey?: string;
  projectKey?: string;
  bookId?: string;
}

type DialogRequest =
  | { kind: 'organization' }
  | { kind: 'project'; orgId: string; orgKey: string }
  | { kind: 'book'; projectId: string }
  | { kind: 'chapter'; bookId: string }
  | { kind: 'page'; placement: PagePlacement };

interface TreeActions {
  requestDialog: (dialog: DialogRequest) => void;
  isExpanded: (node: TreeNode) => boolean;
  toggle: (id: string) => void;
  currentId: string | undefined;
  /** Roving focus: the row holding tabIndex 0 (first row when untouched). */
  focusId: string | undefined;
  firstRowId: string | undefined;
  orgKeyFor: (orgId: string) => string;
  bookRole: (bookId: string | undefined) => string | undefined;
  orgRole: (orgId: string) => string | undefined;
  projectRole: (projectId: string) => string | undefined;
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
      rootType = 'page';
      rootId = match.id;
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

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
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
  const [dialogs, setDialogs] = useState<DialogRequest | null>(null);
  const actions: TreeActions = {
    requestDialog: setDialogs,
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

  return (
    <div className="nav-tree" ref={treeRef} onKeyDown={onKeyDown}>
      <TreeSectionLabel />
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
        <ul className="tree" role="tree" aria-label={t('tree:title')}>
          {rootKids.map((node) => (
            <TreeRow key={node.id} node={node} depth={1} trail={initialTrail} actions={actions} />
          ))}
        </ul>
      )}
      {dialogs !== null && <TreeDialog request={dialogs} onClose={() => setDialogs(null)} />}
    </div>
  );

  /** Header row naming the section the tree is rooted at. */
  function TreeSectionLabel() {
    if (match === null) {
      return null;
    }
    return (
      <SectionLabel
        match={match}
        orgName={orgRow?.name}
        projectName={projects.data?.find((row) => row.id === currentProjectId)?.name}
        queryClient={queryClient}
      />
    );
  }
}

type SectionMatch = NonNullable<ReturnType<typeof pathMatch>>;

/** Best-effort section title; the names come from the queries the pages
 * already run (shared react-query cache). */
function SectionLabel({
  match,
  orgName,
  projectName,
  queryClient,
}: {
  match: SectionMatch;
  orgName: string | undefined;
  projectName: string | undefined;
  queryClient: QueryClient;
}) {
  const { t } = useTranslation();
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
    case 'page':
      label =
        queryClient.getQueryData<{ title: string }>(['page', match.id])?.title ?? t('tree:loading');
      break;
  }
  return <p className="nav-tree__section">{label}</p>;
}

function TreeDialog({ request, onClose }: { request: DialogRequest; onClose: () => void }) {
  switch (request.kind) {
    case 'organization':
      return <OrganizationDialog onClose={onClose} />;
    case 'project':
      return <ProjectDialog orgId={request.orgId} orgKey={request.orgKey} onClose={onClose} />;
    case 'book':
      return <BookDialog projectId={request.projectId} onClose={onClose} />;
    case 'chapter':
      return <ChapterDialog bookId={request.bookId} onClose={onClose} />;
    case 'page':
      return <PageDialog placement={request.placement} onClose={onClose} />;
  }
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
}: {
  node: TreeNode;
  depth: number;
  trail: Trail;
  actions: TreeActions;
}) {
  const { t } = useTranslation();
  const inline = node.children;
  const query = useQuery({
    queryKey: treeKey(node.type, node.id),
    queryFn: () => api<TreeResponse>(treeUrl(node.type, node.id)),
    enabled: node.hasChildren && inline === undefined,
  });
  const children = inline ?? rootChildren(query.data, node.type);
  if (children === undefined) {
    if (query.isError) {
      return (
        <li className="tree-status" role="none">
          {t('tree:error')}{' '}
          <button type="button" className="btn btn--icon" onClick={() => void query.refetch()}>
            {t('tree:retry')}
          </button>
        </li>
      );
    }
    return (
      <li className="tree-status" role="none">
        {t('tree:loading')}
      </li>
    );
  }
  if (children.length === 0) {
    return (
      <li className="tree-status" role="none">
        {t('tree:empty')}
      </li>
    );
  }
  return (
    <ul className="tree-group" role="group">
      {children.map((child) => (
        <TreeRow
          key={child.id}
          node={child}
          depth={depth}
          trail={childTrail(trail, node)}
          actions={actions}
        />
      ))}
    </ul>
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
}: {
  node: TreeNode;
  depth: number;
  trail: Trail;
  actions: TreeActions;
}) {
  const { t } = useTranslation();
  const { tenantKey = '' } = useParams<{ tenantKey: string }>();
  const expanded = actions.isExpanded(node);
  const isCurrent = actions.currentId === node.id;
  const canOpenChildren = node.hasChildren;

  const trailForChildren: Trail =
    node.type === 'organization'
      ? { orgKey: actions.orgKeyFor(node.id) }
      : node.type === 'project'
        ? { orgKey: trail.orgKey, projectKey: node.id }
        : node.type === 'book'
          ? { ...trail, bookId: node.id }
          : trail;

  return (
    <li className="tree-node" role="none">
      <div
        className={`tree-row${isCurrent ? ' is-current' : ''}`}
        data-tree-row="1"
        data-node-id={node.id}
        data-depth={depth}
        data-has-children={node.hasChildren ? '1' : '0'}
        style={{ paddingLeft: `${(depth - 1) * 14}px` }}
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
        <Link
          to={nodeHref(tenantKey, node, trail)}
          className="tree-link"
          role="treeitem"
          aria-level={depth}
          aria-expanded={canOpenChildren ? expanded : undefined}
          aria-selected={isCurrent}
          tabIndex={
            actions.focusId === node.id ||
            (actions.focusId === undefined && actions.firstRowId === node.id)
              ? 0
              : -1
          }
        >
          <span className="tree-icon">
            <TypeIcon type={node.type} />
          </span>
          <span className="tree-title">{node.title}</span>
          {node.status === 'draft' && <span className="tree-draft">{t('tree:draft')}</span>}
        </Link>
        <CreateButton node={node} trail={trailForChildren} actions={actions} />
      </div>
      {canOpenChildren && expanded && (
        <TreeChildren node={node} depth={depth + 1} trail={trailForChildren} actions={actions} />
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
