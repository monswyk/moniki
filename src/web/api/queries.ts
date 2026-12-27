import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type QueryKey,
  type UseInfiniteQueryResult,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import type { NodeRef } from '../../shared/hierarchy/moveRules';
import { api } from './client';
import type {
  BackupAccessResponse,
  Book,
  BookWithRole,
  Chapter,
  NodeMoveResult,
  NodeType,
  Organization,
  OrganizationWithRole,
  PageWithContent,
  Project,
  ProjectWithRole,
  SpeechStatus,
  TreeNode,
  TreeResponse,
  VersionDetail,
  VersionDiffResponse,
  VersionsListResponse,
} from './types';

/**
 * Typed @tanstack/react-query hooks over the REST bindings of the services
 * this app uses (card 17). Query keys are shared by the tree and the overview
 * pages, so one page load warms the cache for the sidebar and vice versa;
 * create dialogs invalidate the affected prefixes after a successful write.
 */

/** Children expansion depth used by the tree and the overview pages. */
const TREE_DEPTH = 2;

export type TreeRootType = 'tenant' | 'organization' | 'project' | 'book' | 'chapter' | 'page';

/**
 * Unwraps a `tree.get` response into the children of the requested root —
 * the single place that knows the server's root-wrapping shape. For every
 * `rootType` other than tenant the server answers with the root object
 * itself as the only entry of `nodes`, nesting its children one level
 * deeper in `nodes[0].children` (`src/server/services/content/tree.ts`
 * `buildRoots`; pinned by `tests/server/services/content/tree.test.ts` —
 * `children: []` means expanded-and-empty, an absent `children` means the
 * payload was cut off below that level). Only the tenant root lists the
 * top-level organizations directly in `nodes`. A return of `undefined`
 * signals "not in this payload": callers then load the children through
 * the node's own query (lazy expansion).
 */
export function rootChildren(
  resp: TreeResponse | undefined,
  rootType: TreeRootType,
): TreeNode[] | undefined {
  if (resp === undefined) {
    return undefined;
  }
  return rootType === 'tenant' ? resp.nodes : resp.nodes[0]?.children;
}

export function treeUrl(rootType: TreeRootType, rootId?: string, depth = TREE_DEPTH): string {
  const params =
    rootId === undefined
      ? `rootType=${rootType}&depth=${depth}`
      : `rootType=${rootType}&rootId=${rootId}&depth=${depth}`;
  return `/api/tree?${params}`;
}

export const treeKey = (rootType: TreeRootType, rootId: string | null) =>
  ['tree', rootType, rootId] as const;

export function useTreeRoot(
  rootType: TreeRootType,
  rootId?: string,
  enabled = true,
): UseQueryResult<TreeResponse> {
  return useQuery({
    queryKey: treeKey(rootType, rootId ?? null),
    queryFn: () => api<TreeResponse>(treeUrl(rootType, rootId)),
    enabled,
  });
}

export const organizationsKey = ['organizations'] as const;

export function useOrganizations(): UseQueryResult<Organization[]> {
  return useQuery({
    queryKey: organizationsKey,
    queryFn: async () =>
      (await api<{ organizations: Organization[] }>('/api/organizations')).organizations,
  });
}

export function useOrganization(id: string | undefined): UseQueryResult<OrganizationWithRole> {
  return useQuery({
    queryKey: ['organization', id ?? null],
    queryFn: () => api<OrganizationWithRole>(`/api/organizations/${id}`),
    enabled: id !== undefined,
  });
}

export function useProjects(orgId: string | undefined): UseQueryResult<Project[]> {
  return useQuery({
    queryKey: ['organizations', orgId ?? null, 'projects'],
    queryFn: async () =>
      (await api<{ projects: Project[] }>(`/api/organizations/${orgId}/projects`)).projects,
    enabled: orgId !== undefined,
  });
}

export function useProject(id: string | undefined): UseQueryResult<ProjectWithRole> {
  return useQuery({
    queryKey: ['project', id ?? null],
    queryFn: () => api<ProjectWithRole>(`/api/projects/${id}`),
    enabled: id !== undefined,
  });
}

export function useBooks(projectId: string | undefined): UseQueryResult<Book[]> {
  return useQuery({
    queryKey: ['projects', projectId ?? null, 'books'],
    queryFn: async () => (await api<{ books: Book[] }>(`/api/projects/${projectId}/books`)).books,
    enabled: projectId !== undefined,
  });
}

export function useBook(id: string | undefined): UseQueryResult<BookWithRole> {
  return useQuery({
    queryKey: ['book', id ?? null],
    queryFn: () => api<BookWithRole>(`/api/books/${id}`),
    enabled: id !== undefined,
  });
}

export function useChapter(id: string | undefined): UseQueryResult<Chapter> {
  return useQuery({
    queryKey: ['chapter', id ?? null],
    queryFn: () => api<Chapter>(`/api/chapters/${id}`),
    enabled: id !== undefined,
  });
}

export function useChapters(bookId: string | undefined): UseQueryResult<Chapter[]> {
  return useQuery({
    queryKey: ['books', bookId ?? null, 'chapters'],
    queryFn: async () =>
      (await api<{ chapters: Chapter[] }>(`/api/books/${bookId}/chapters`)).chapters,
    enabled: bookId !== undefined,
  });
}

export function usePage(id: string | undefined): UseQueryResult<PageWithContent> {
  return useQuery({
    queryKey: ['page', id ?? null],
    queryFn: () => api<PageWithContent>(`/api/pages/${id}`),
    enabled: id !== undefined,
  });
}

export interface PublishPageVariables {
  pageId: string;
  /** Omitted since card 24: without it the server snapshots the live
   * collaboration state (`pages.publish`, spec 04). */
  contentJson?: unknown;
  title?: string;
}

/** `pages.publish` (card 20): stores the editor JSON as the published
 * content and bumps the version. A title change re-derives the slug and
 * the tree shows titles, so both caches are invalidated. */
export function usePagePublish(): UseMutationResult<
  { version: number },
  Error,
  PublishPageVariables
> {
  const queryClient = useQueryClient();
  return useMutation<{ version: number }, Error, PublishPageVariables>({
    mutationFn: (vars) =>
      api<{ version: number }>(`/api/pages/${vars.pageId}/publish`, {
        method: 'POST',
        body: {
          ...(vars.contentJson === undefined ? {} : { contentJson: vars.contentJson }),
          ...(vars.title === undefined ? {} : { title: vars.title }),
        },
      }),
    onSuccess: (_result, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['page', vars.pageId] });
      void queryClient.invalidateQueries({ queryKey: ['tree'] });
    },
  });
}

/** `pages.unpublish` (card U1): flips the page back to draft — content,
 * version and history stay as they are, readers lose visibility (spec 04).
 * The badge and the tree both follow the status, so both caches go stale. */
export function usePageUnpublish(): UseMutationResult<
  { status: 'draft' },
  Error,
  { pageId: string }
> {
  const queryClient = useQueryClient();
  return useMutation<{ status: 'draft' }, Error, { pageId: string }>({
    mutationFn: (vars) =>
      api<{ status: 'draft' }>(`/api/pages/${vars.pageId}/unpublish`, {
        method: 'POST',
        body: {},
      }),
    onSuccess: (_result, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['page', vars.pageId] });
      void queryClient.invalidateQueries({ queryKey: ['tree'] });
    },
  });
}

/**
 * Versions UI (card 29, docs/spec/04 "History"). `versions.list` pages
 * newest-first; the infinite query keeps a stable ['page', id, 'versions']
 * prefix so a restore invalidates exactly the list, and the page's own
 * `['page', id]` entry covers the detail and diff caches below.
 */
const VERSIONS_PAGE_SIZE = 20;

export const versionsKey = (pageId: string) => ['page', pageId, 'versions'] as const;

export function useVersionsPage(
  pageId: string | undefined,
): UseInfiniteQueryResult<InfiniteData<VersionsListResponse, unknown>, Error> {
  return useInfiniteQuery<VersionsListResponse, Error>({
    queryKey: versionsKey(pageId ?? ''),
    queryFn: ({ pageParam }) =>
      api<VersionsListResponse>(
        `/api/pages/${pageId}/versions?limit=${VERSIONS_PAGE_SIZE}&offset=${pageParam}`,
      ),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      const seen = allPages.reduce((count, page) => count + page.items.length, 0);
      return seen < lastPage.total ? seen : undefined;
    },
    enabled: pageId !== undefined,
  });
}

export function useVersion(
  pageId: string | undefined,
  version: number | undefined,
): UseQueryResult<VersionDetail> {
  return useQuery({
    queryKey: ['page', pageId ?? null, 'version', version ?? null],
    queryFn: () => api<VersionDetail>(`/api/pages/${pageId}/versions/${version}`),
    enabled: pageId !== undefined && version !== undefined,
  });
}

/** `versions.diff` — `to` may be the string 'live' (published page state). */
export function useVersionDiff(
  pageId: string | undefined,
  from: number | undefined,
  to: number | 'live' | undefined,
): UseQueryResult<VersionDiffResponse> {
  return useQuery({
    queryKey: ['page', pageId ?? null, 'diff', from ?? null, to ?? null],
    queryFn: () => api<VersionDiffResponse>(`/api/pages/${pageId}/diff?from=${from}&to=${to}`),
    enabled: pageId !== undefined && from !== undefined && to !== undefined,
  });
}

/** `versions.restore`: publishes the stored content as a NEW version; the
 * page cache and the version list are both stale afterwards. */
export interface RestoreVersionVariables {
  pageId: string;
  version: number;
}

export function useVersionRestore(): UseMutationResult<
  { version: number },
  Error,
  RestoreVersionVariables
> {
  const queryClient = useQueryClient();
  return useMutation<{ version: number }, Error, RestoreVersionVariables>({
    mutationFn: (vars) =>
      api<{ version: number }>(`/api/pages/${vars.pageId}/versions/${vars.version}/restore`, {
        method: 'POST',
      }),
    onSuccess: (_result, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['page', vars.pageId] });
      void queryClient.invalidateQueries({ queryKey: versionsKey(vars.pageId) });
    },
  });
}

/** Invalidates everything this card renders after a create mutation: the
 * whole tree cache plus the list/get caches of every object kind. */
export function useInvalidateContent() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ['tree'] });
    void queryClient.invalidateQueries({ queryKey: ['organizations'] });
    void queryClient.invalidateQueries({ queryKey: ['organization'] });
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    void queryClient.invalidateQueries({ queryKey: ['project'] });
    void queryClient.invalidateQueries({ queryKey: ['book'] });
    void queryClient.invalidateQueries({ queryKey: ['chapter'] });
    void queryClient.invalidateQueries({ queryKey: ['page'] });
  };
}

/**
 * Move/reorder writes (card 18). The REST bodies mirror `nodes.move` and
 * `nodes.reorder` (card 14b): a reorder only names the sibling anchor, a move
 * additionally names the new parent or the anchor row it lands beside. The
 * structural facts (`parent`, neighbours) come from the render context — the
 * `tree.get` rows themselves carry no parent field. `planDrop` in
 * `components/tree-drop.ts` turns a drop position into these variables; the
 * mutation applies an optimistic tree patch and rolls it back on failure, so
 * the sidebar reacts instantly while the server keeps authority (the caches
 * are invalidated again after every successful write).
 */

export type MoveEndpoint = 'move' | 'reorder';

export interface NodeActionBody {
  targetType?: NodeType;
  targetId?: string;
  beforeId?: string;
  afterId?: string;
}

/** Where the optimistic cache patch inserts the moved row. */
export type InsertTarget =
  /** Root level of a tenant-rooted tree payload (the organization list). */
  | { kind: 'root' }
  /** Append as last child of the given container row. */
  | { kind: 'inside'; containerType: NodeType; containerId: string }
  /** Insert beside an anchor row within its container. */
  | { kind: 'sibling'; anchorType: NodeType; anchorId: string; position: 'before' | 'after' };

/** The facts of one write; shared by a move and its inverse. */
export interface MoveVariablesBase {
  endpoint: MoveEndpoint;
  type: NodeType;
  id: string;
  /** Identity of the moved row for the optimistic cache patch. */
  rowKey: string;
  row: TreeNode;
  target: InsertTarget;
  body: NodeActionBody;
}

/** The inverse of a move; it carries no further inverse (no undo of undo). */
export interface UndoVariables extends MoveVariablesBase {}

export interface MoveVariables extends MoveVariablesBase {
  /** The inverse move executed by the "Undo" action of the success toast
   * (docs/spec/04 Drag & drop). */
  undo?: UndoVariables;
}

/** Request shape of one write plus where its row belongs in the caches. */
export interface MovePlan {
  endpoint: MoveEndpoint;
  body: NodeActionBody;
  target: InsertTarget;
}

/** Cache identity of a tree row (type disambiguates across kinds). */
export function nodeKey(node: Pick<TreeNode, 'type' | 'id'>): string {
  return `${node.type}/${node.id}`;
}

function sameContainer(a: NodeRef | null | undefined, b: NodeRef | null | undefined): boolean {
  if (a === null || b === null) {
    return a === b; // both exactly `null`: the tenant root container
  }
  return a !== undefined && b !== undefined && a.type === b.type && a.id === b.id;
}

/**
 * Drop beside `anchor`. `nodes.move` addresses the new PARENT and places
 * among ITS siblings via beforeId/afterId (card 14b contract), so a
 * cross-container drop names the anchor's parent as the target; within a
 * shared container the plain `nodes.reorder` with the anchor suffices.
 */
export function anchorPlan(
  movedParent: NodeRef | null,
  anchor: TreeNode,
  anchorParent: NodeRef | null,
  position: 'before' | 'after',
): MovePlan {
  const target: InsertTarget = {
    kind: 'sibling',
    anchorType: anchor.type,
    anchorId: anchor.id,
    position,
  };
  const anchorId = position === 'before' ? { beforeId: anchor.id } : { afterId: anchor.id };
  if (sameContainer(movedParent, anchorParent) || anchorParent === null) {
    // Same container — or the tenant root, where only organizations exist and
    // every accepted drop among them is a reorder.
    return { endpoint: 'reorder', body: anchorId, target };
  }
  return {
    endpoint: 'move',
    body: {
      targetType: anchorParent.type,
      targetId: anchorParent.id,
      ...anchorId,
    },
    target,
  };
}

/** Drop inside `container`, appended as its last child. */
export function containerPlan(container: NodeRef): MovePlan {
  return {
    endpoint: 'move',
    body: { targetType: container.type, targetId: container.id },
    target: { kind: 'inside', containerType: container.type, containerId: container.id },
  };
}

/** The `move` body for a plan that was drafted as a pure reorder. */
function moveBodyOf(plan: MovePlan, oldParent: NodeRef | null): NodeActionBody {
  if (plan.body.targetType !== undefined && plan.body.targetId !== undefined) {
    return plan.body;
  }
  if (oldParent === null) {
    return {}; // unreachable for accepted drops (organizations only reorder)
  }
  const oldParentRef = { targetType: oldParent.type, targetId: oldParent.id };
  if (plan.target.kind === 'sibling') {
    const anchorId =
      plan.target.position === 'before'
        ? { beforeId: plan.target.anchorId }
        : { afterId: plan.target.anchorId };
    return { ...oldParentRef, ...anchorId };
  }
  return oldParentRef;
}

/**
 * The inverse of a successful drop: move the row back between the siblings it
 * had before the drag (`snapshot` is the container's child list as rendered
 * at drag start, still including the row itself). Anchoring between the
 * neighbours restores the exact slot; without neighbours the row returns to
 * the end of its old container. A cross-container forward move always
 * undoes through `nodes.move` (the container itself changed).
 */
export function buildUndo(
  moved: TreeNode,
  snapshot: readonly TreeNode[],
  oldParent: NodeRef | null,
  forwardEndpoint: MoveEndpoint,
): UndoVariables {
  const at = snapshot.findIndex((row) => nodeKey(row) === nodeKey(moved));
  const prev = at > 0 ? snapshot[at - 1] : undefined;
  const next = at >= 0 && at + 1 < snapshot.length ? snapshot[at + 1] : undefined;
  const plan: MovePlan =
    prev !== undefined
      ? anchorPlan(oldParent, prev, oldParent, 'after')
      : next !== undefined
        ? anchorPlan(oldParent, next, oldParent, 'before')
        : oldParent !== null
          ? containerPlan(oldParent)
          : { endpoint: 'reorder', body: {}, target: { kind: 'root' } };
  const endpoint: MoveEndpoint = forwardEndpoint === 'reorder' ? plan.endpoint : 'move';
  return {
    endpoint,
    type: moved.type,
    id: moved.id,
    rowKey: nodeKey(moved),
    row: moved,
    target: plan.target,
    body: endpoint === 'reorder' ? plan.body : moveBodyOf(plan, oldParent),
  };
}

/** Deep-snapshot of every cached tree payload (rollback input). */
type TreeSnapshot = [QueryKey, TreeResponse][];

function snapshotTrees(queryClient: QueryClient): TreeSnapshot {
  return queryClient
    .getQueriesData<TreeResponse>({ queryKey: ['tree'] })
    .filter((entry): entry is [QueryKey, TreeResponse] => entry[1] !== undefined)
    .map(([key, data]) => [key, structuredClone(data)]);
}

function restoreTrees(queryClient: QueryClient, snapshot: TreeSnapshot): void {
  for (const [key, data] of snapshot) {
    queryClient.setQueryData(key, data);
  }
}

/** Remove a row (its subtree included) from a tree array; returns the row. */
export function removeRow(
  rows: readonly TreeNode[],
  key: string,
): { rows: TreeNode[]; removed?: TreeNode } {
  for (let i = 0; i < rows.length; i += 1) {
    const candidate = rows[i];
    if (candidate === undefined) {
      continue;
    }
    if (nodeKey(candidate) === key) {
      const next = rows.slice();
      next.splice(i, 1);
      return { rows: next, removed: candidate };
    }
    if (candidate.children !== undefined) {
      const inner = removeRow(candidate.children, key);
      if (inner.removed !== undefined) {
        const next = rows.slice();
        next[i] = { ...candidate, children: inner.rows };
        return { rows: next, removed: inner.removed };
      }
    }
  }
  return { rows: [...rows] };
}

/** Insert `row` at the target position; `placed` reports whether the payload
 * contained the anchor/container (otherwise the refetch shows the move). */
export function insertRow(
  rows: readonly TreeNode[],
  row: TreeNode,
  target: InsertTarget,
): { rows: TreeNode[]; placed: boolean } {
  for (let i = 0; i < rows.length; i += 1) {
    const candidate = rows[i];
    if (candidate === undefined) {
      continue;
    }
    if (
      target.kind === 'sibling' &&
      candidate.type === target.anchorType &&
      candidate.id === target.anchorId
    ) {
      const next = rows.slice();
      next.splice(target.position === 'before' ? i : i + 1, 0, row);
      return { rows: next, placed: true };
    }
    if (
      target.kind === 'inside' &&
      candidate.type === target.containerType &&
      candidate.id === target.containerId
    ) {
      const next = rows.slice();
      next[i] = { ...candidate, children: [...(candidate.children ?? []), row] };
      return { rows: next, placed: true };
    }
    if (candidate.children !== undefined) {
      const inner = insertRow(candidate.children, row, target);
      if (inner.placed) {
        const next = rows.slice();
        next[i] = { ...candidate, children: inner.rows };
        return { rows: next, placed: true };
      }
    }
  }
  if (target.kind === 'root') {
    const next = rows.slice();
    next.push(row);
    return { rows: next, placed: true };
  }
  return { rows: [...rows], placed: false };
}

/** Optimistically move the row in every cached tree payload; the returned
 * closure rolls all payloads back to the pre-move snapshot. */
export function applyOptimisticMove(
  queryClient: QueryClient,
  variables: MoveVariables,
): () => void {
  const snapshot = snapshotTrees(queryClient);
  for (const [key, data] of snapshot) {
    const removed = removeRow(data.nodes, variables.rowKey);
    const inserted = insertRow(removed.rows, variables.row, variables.target);
    if (removed.removed === undefined && !inserted.placed) {
      continue; // the payload neither held the row nor its anchor: leave it
    }
    queryClient.setQueryData(key, { ...data, nodes: inserted.rows });
  }
  return () => restoreTrees(queryClient, snapshot);
}

export function useNodeMove(): UseMutationResult<NodeMoveResult, Error, MoveVariables> {
  const queryClient = useQueryClient();
  const invalidate = useInvalidateContent();
  return useMutation<NodeMoveResult, Error, MoveVariables, { rollback: () => void }>({
    mutationFn: (vars) =>
      api<NodeMoveResult>(`/api/nodes/${vars.type}/${vars.id}/${vars.endpoint}`, {
        method: 'POST',
        body: vars.body,
      }),
    onMutate: (vars) => ({ rollback: applyOptimisticMove(queryClient, vars) }),
    onError: (_error, _vars, context) => {
      context?.rollback();
    },
    onSuccess: () => {
      invalidate();
    },
  });
}

// --- Backup access (card BR3, spec 11 section 11) ----------------------------

export const backupAccessQueryKey = ['backup', 'access'] as const;

/**
 * Which backup scopes the caller may pick. Drives both the «Backup» menu
 * visibility (visible when at least one scope is allowed) and the
 * selectable rows of the scope picker; the probe only ever answers for the
 * authenticated caller, so caching it is safe.
 */
export function useBackupAccess(): UseQueryResult<BackupAccessResponse> {
  return useQuery({
    queryKey: backupAccessQueryKey,
    queryFn: () => api<BackupAccessResponse>('/api/backup/access'),
    staleTime: 30_000,
  });
}

export const speechStatusQueryKey = ['speech', 'status'] as const;

/** Voice-to-text availability of this instance (card D10, card D9 backend):
 * `enabled` follows `STT_URL` on the server, `maxSeconds` is the recording
 * cap. Instance-wide and stable, so it may stay cached for a long time. */
export function useSpeechStatus(): UseQueryResult<SpeechStatus> {
  return useQuery({
    queryKey: speechStatusQueryKey,
    queryFn: () => api<SpeechStatus>('/api/speech/status'),
    staleTime: 5 * 60_000,
  });
}
