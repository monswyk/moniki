import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { api } from './client';
import type {
  Book,
  BookWithRole,
  Chapter,
  Organization,
  OrganizationWithRole,
  PageWithContent,
  Project,
  ProjectWithRole,
  TreeNode,
  TreeResponse,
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

export function treeUrl(rootType: TreeRootType, rootId?: string): string {
  const params =
    rootId === undefined
      ? `rootType=${rootType}&depth=${TREE_DEPTH}`
      : `rootType=${rootType}&rootId=${rootId}&depth=${TREE_DEPTH}`;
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
