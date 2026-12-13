import { z } from 'zod';
import { scoped } from '../../db/repositories/scoped.js';
import { loadBookPageTree, type PageTreeRow } from '../../db/repositories/page-tree.js';
import type { PageStatus } from '../../db/schema.js';
import { effectiveRole, listReadableBookIds } from '../../permissions/engine.js';
import { defineService, type ServiceContext } from '../define.js';
import { ForbiddenError, NotFoundError } from '../errors.js';
import {
  computeVisibility,
  requireTenantContext,
  type HierarchyVisibility,
} from '../hierarchy/organizations.js';

/**
 * `tree.get` (card 14): the nested navigation tree rooted at one object —
 * tenant (all organizations), organization, project, book, chapter or page.
 * Nodes carry `{ type, id, title, hasChildren, children?, position, status? }`
 * (`status` only on pages, the tree shape of spec 02's `pages.status`).
 *
 * Readability (docs/spec/03): books appear only when the engine's
 * `listReadableBookIds` says so, projects and organizations only when the
 * shared `computeVisibility` model sees the caller reading somewhere inside
 * (containers of readable content are navigable, spec 03 inheritance);
 * drafts appear only for callers with `edit` on the book (spec 04), and a
 * pruned page takes its subtree with it, exactly like `pages.get` hides it.
 * The pipeline therefore gates merely `authenticated` — visibility is a
 * per-node property; the root itself is additionally gated like the `get`
 * services of the same object (engine `read`: 404 unknown/foreign/deleted,
 * 403 without any role), tenant root excepted.
 *
 * Query shape: one round of queries per response level — organizations,
 * projects and books arrive as one `IN` query each, chapters as one `IN`
 * query per book-level round, and pages as exactly one recursive CTE per
 * book (cached across rounds, card 14: no N+1). The loop loads the children
 * one level past the requested depth so `hasChildren` stays truthful at the
 * bottom row; `children` itself only appears on expanded levels (an empty
 * array there means "expanded, nothing visible").
 *
 * Ordering: every sibling list by `position` then `id`; a book's children
 * interleave chapters and book-top-level pages on the same grid, sub-pages
 * hang under their parent (spec 02).
 */

const ID_MAX = 64;

/** One node of the navigation tree; `children` is absent on cut-off levels. */
export interface TreeNode {
  type: 'organization' | 'project' | 'book' | 'chapter' | 'page';
  id: string;
  title: string;
  position: number;
  hasChildren: boolean;
  /** Pages only: draft or published. */
  status?: PageStatus;
  children?: TreeNode[];
}

const treeNodeSchema: z.ZodType<TreeNode> = z.lazy(() =>
  z.object({
    type: z.enum(['organization', 'project', 'book', 'chapter', 'page']),
    id: z.string(),
    title: z.string(),
    position: z.number().int(),
    hasChildren: z.boolean(),
    status: z.enum(['draft', 'published']).optional(),
    children: z.array(z.lazy(() => treeNodeSchema)).optional(),
  }),
);

const rootNodeTypes = ['organization', 'project', 'book', 'chapter', 'page'] as const;
type RootNodeType = (typeof rootNodeTypes)[number];

function isRootNodeRole(role: string): boolean {
  return role === 'editor' || role === 'admin';
}

/** Per-book index over the live, draft-filtered pages of one book. The CTE
 * returns rows in (depth, position, id) order, so every per-parent list is
 * already ordered by position. */
interface BookPageData {
  /** Book top level: no parent, no chapter. */
  bookTopPages: PageTreeRow[];
  /** Chapter top level: no parent, `chapter_id` set. */
  chapterTopPages: Map<string, PageTreeRow[]>;
  /** Sub-pages per parent id. */
  childrenByParent: Map<string, PageTreeRow[]>;
}

interface TreeState {
  ctx: ServiceContext;
  tenantId: string;
  readableBookIds: Set<string>;
  visibility: HierarchyVisibility;
  canEditByBook: Map<string, boolean>;
  pageDataByBook: Map<string, BookPageData>;
  /** Chapter/page node id to its book id — the CTE rows and tree nodes do
   * not carry the book, the index does. */
  bookIdByNode: Map<string, string>;
}

/** Does this caller see drafts of the book (edit or admin, engine-cached
 * per request)? */
async function canEditBook(state: TreeState, bookId: string): Promise<boolean> {
  const cached = state.canEditByBook.get(bookId);
  if (cached !== undefined) {
    return cached;
  }
  const role = await effectiveRole(state.ctx, { type: 'book', id: bookId });
  const allowed = isRootNodeRole(role);
  state.canEditByBook.set(bookId, allowed);
  return allowed;
}

async function bookPageData(state: TreeState, bookId: string): Promise<BookPageData> {
  const cached = state.pageDataByBook.get(bookId);
  if (cached !== undefined) {
    return cached;
  }
  // Exactly one recursive CTE per book for the whole tree (card 14).
  const rows = await loadBookPageTree(state.ctx.db, state.tenantId, bookId);
  const canEdit = await canEditBook(state, bookId);
  const visible = canEdit ? rows : rows.filter((row) => row.status === 'published');
  const bookTopPages: BookPageData['bookTopPages'] = [];
  const chapterTopPages = new Map<string, PageTreeRow[]>();
  const childrenByParent = new Map<string, PageTreeRow[]>();
  for (const row of visible) {
    if (row.parent_page_id !== null) {
      const list = childrenByParent.get(row.parent_page_id);
      if (list === undefined) {
        childrenByParent.set(row.parent_page_id, [row]);
      } else {
        list.push(row);
      }
    } else if (row.chapter_id !== null) {
      const list = chapterTopPages.get(row.chapter_id);
      if (list === undefined) {
        chapterTopPages.set(row.chapter_id, [row]);
      } else {
        list.push(row);
      }
    } else {
      bookTopPages.push(row);
    }
  }
  const data: BookPageData = { bookTopPages, chapterTopPages, childrenByParent };
  state.pageDataByBook.set(bookId, data);
  return data;
}

function pageNode(state: TreeState, row: PageTreeRow, bookId: string): TreeNode {
  state.bookIdByNode.set(row.id, bookId);
  return {
    type: 'page',
    id: row.id,
    title: row.title,
    position: row.position,
    hasChildren: false,
    status: row.status,
  };
}

function pushChild(map: Map<string, TreeNode[]>, parentId: string, node: TreeNode): void {
  const list = map.get(parentId);
  if (list === undefined) {
    map.set(parentId, [node]);
  } else {
    list.push(node);
  }
}

/** Compare two tree nodes by the sibling grid (position, then id). */
function byPosition(a: TreeNode, b: TreeNode): number {
  return a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * One batched round of children for every node of the frontier (all
 * queried by node type, one `IN` query per level; pages arrive from the
 * per-book CTE cache). The returned nodes still carry `hasChildren: false`
 * — the caller sets it when they enter the next frontier round.
 */
async function computeChildren(
  state: TreeState,
  frontier: readonly TreeNode[],
): Promise<Map<string, TreeNode[]>> {
  const db = scoped(state.ctx.db, state.tenantId);
  const children = new Map<string, TreeNode[]>();

  const orgParents = frontier.filter((n) => n.type === 'organization');
  if (orgParents.length > 0) {
    const rows = await db
      .selectFrom('projects')
      .select(['id', 'organization_id', 'name', 'position'])
      .where('deleted_at', 'is', null)
      .where(
        'organization_id',
        'in',
        orgParents.map((n) => n.id),
      )
      .orderBy('position')
      .orderBy('id')
      .execute();
    for (const row of rows) {
      if (!state.visibility.readableProjectIds.has(row.id)) {
        continue;
      }
      pushChild(children, row.organization_id, {
        type: 'project',
        id: row.id,
        title: row.name,
        position: row.position,
        hasChildren: false,
      });
    }
  }

  const projectParents = frontier.filter((n) => n.type === 'project');
  if (projectParents.length > 0) {
    const rows = await db
      .selectFrom('books')
      .select(['id', 'project_id', 'name', 'position'])
      .where('deleted_at', 'is', null)
      .where(
        'project_id',
        'in',
        projectParents.map((n) => n.id),
      )
      .orderBy('position')
      .orderBy('id')
      .execute();
    for (const row of rows) {
      if (!state.readableBookIds.has(row.id)) {
        continue;
      }
      pushChild(children, row.project_id, {
        type: 'book',
        id: row.id,
        title: row.name,
        position: row.position,
        hasChildren: false,
      });
    }
  }

  const bookParents = frontier.filter((n) => n.type === 'book');
  if (bookParents.length > 0) {
    const bookIds = bookParents.map((n) => n.id);
    const chapters = await db
      .selectFrom('chapters')
      .select(['id', 'book_id', 'title', 'position'])
      .where('deleted_at', 'is', null)
      .where('book_id', 'in', bookIds)
      .orderBy('position')
      .orderBy('id')
      .execute();
    const kidsByBook = new Map<string, TreeNode[]>();
    for (const row of chapters) {
      state.bookIdByNode.set(row.id, row.book_id);
      pushChild(kidsByBook, row.book_id, {
        type: 'chapter',
        id: row.id,
        title: row.title,
        position: row.position,
        hasChildren: false,
      });
    }
    // Book children: chapters and book-top-level pages interleaved by the
    // shared position grid (card 14). The per-book CTE doubles as the
    // existence answer for `hasChildren`, so it runs even at a cut-off level.
    for (const bookId of bookIds) {
      const data = await bookPageData(state, bookId);
      for (const row of data.bookTopPages) {
        pushChild(kidsByBook, bookId, pageNode(state, row, bookId));
      }
    }
    for (const [bookId, kids] of kidsByBook) {
      children.set(bookId, kids.sort(byPosition));
    }
  }

  for (const node of frontier.filter((n) => n.type === 'chapter')) {
    const bookId = state.bookIdByNode.get(node.id);
    if (bookId === undefined) {
      continue;
    }
    const data = await bookPageData(state, bookId);
    const kids = (data.chapterTopPages.get(node.id) ?? []).map((row) =>
      pageNode(state, row, bookId),
    );
    if (kids.length > 0) {
      children.set(node.id, kids);
    }
  }

  for (const node of frontier.filter((n) => n.type === 'page')) {
    const bookId = state.bookIdByNode.get(node.id);
    if (bookId === undefined) {
      continue;
    }
    const data = await bookPageData(state, bookId);
    const kids = (data.childrenByParent.get(node.id) ?? []).map((row) =>
      pageNode(state, row, bookId),
    );
    if (kids.length > 0) {
      children.set(node.id, kids);
    }
  }

  return children;
}

/** The single root node for a non-tenant root, gated like the `get`
 * services of the same object: the engine 404s unknown/foreign/deleted
 * targets and a missing role answers 403. */
async function buildRootNode(state: TreeState, rootType: RootNodeType, id: string) {
  const role = await effectiveRole(state.ctx, { type: rootType, id });
  if (role === 'none') {
    throw new ForbiddenError();
  }
  const db = scoped(state.ctx.db, state.tenantId);
  if (rootType === 'organization') {
    const row = await db
      .selectFrom('organizations')
      .select(['id', 'name', 'position'])
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined) {
      throw new NotFoundError();
    }
    return { type: 'organization' as const, id: row.id, title: row.name, position: row.position };
  }
  if (rootType === 'project') {
    const row = await db
      .selectFrom('projects')
      .select(['id', 'name', 'position'])
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined) {
      throw new NotFoundError();
    }
    return { type: 'project' as const, id: row.id, title: row.name, position: row.position };
  }
  if (rootType === 'book') {
    const row = await db
      .selectFrom('books')
      .select(['id', 'name', 'position'])
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined) {
      throw new NotFoundError();
    }
    state.bookIdByNode.set(row.id, row.id);
    return { type: 'book' as const, id: row.id, title: row.name, position: row.position };
  }
  if (rootType === 'chapter') {
    const row = await db
      .selectFrom('chapters')
      .select(['id', 'book_id', 'title', 'position'])
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined) {
      throw new NotFoundError();
    }
    state.bookIdByNode.set(row.id, row.book_id);
    return { type: 'chapter' as const, id: row.id, title: row.title, position: row.position };
  }
  const row = await db
    .selectFrom('pages')
    .select(['id', 'book_id', 'title', 'status', 'position'])
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (row === undefined) {
    throw new NotFoundError();
  }
  // Spec 04: drafts are visible to editors only — a reader's tree must not
  // even show a draft root.
  if (row.status === 'draft' && !isRootNodeRole(role)) {
    throw new NotFoundError();
  }
  state.bookIdByNode.set(row.id, row.book_id);
  return {
    type: 'page' as const,
    id: row.id,
    title: row.title,
    position: row.position,
    status: row.status,
  };
}

async function buildRoots(
  state: TreeState,
  rootType: string,
  rootId?: string,
): Promise<TreeNode[]> {
  if (rootType === 'tenant') {
    const orgIds = [...state.visibility.readableOrgIds];
    if (orgIds.length === 0) {
      return [];
    }
    const rows = await scoped(state.ctx.db, state.tenantId)
      .selectFrom('organizations')
      .select(['id', 'name', 'position'])
      .where('deleted_at', 'is', null)
      .where('id', 'in', orgIds)
      .orderBy('position')
      .orderBy('id')
      .execute();
    return rows.map((row) => ({
      type: 'organization' as const,
      id: row.id,
      title: row.name,
      position: row.position,
      hasChildren: false,
    }));
  }
  // The input refine guarantees `rootId` for every non-tenant rootType.
  const node = await buildRootNode(state, rootType as RootNodeType, rootId!);
  return [{ ...node, hasChildren: false }];
}

export const treeGetService = defineService({
  name: 'tree.get',
  description:
    'Nested navigation tree rooted at one object (rootType tenant, organization, project, book, chapter or page plus rootId). depth is 1-10, default 2. Only readable books, chapters and published pages appear for readers; drafts only for editors.',
  input: z
    .object({
      rootType: z.enum(['tenant', ...rootNodeTypes]),
      rootId: z.string().min(1).max(ID_MAX).optional(),
      // Query parameters arrive as strings; coercion turns "3" into 3 and
      // anything else into a validation error (400).
      depth: z.coerce.number().int().min(1).max(10).default(2),
    })
    .refine(
      (input) =>
        input.rootType === 'tenant' ? input.rootId === undefined : input.rootId !== undefined,
      {
        message:
          'rootId is required for every rootType except tenant and must be absent for tenant',
      },
    ),
  output: z.object({ nodes: z.array(treeNodeSchema) }),
  // Per-node visibility filtering (books via `listReadableBookIds`,
  // containers via `computeVisibility`, drafts via role) — the pattern of
  // `books.list`; the single root is gated inside the handler like the
  // `get` services of the same object.
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/tree' },
  mcp: { tool: 'get_tree' },
  handler: async (ctx, { rootType, rootId, depth }) => {
    const { tenantId } = requireTenantContext(ctx, 'The content tree');
    const state: TreeState = {
      ctx,
      tenantId,
      readableBookIds: new Set(await listReadableBookIds(ctx)),
      visibility: await computeVisibility(ctx, tenantId),
      canEditByBook: new Map(),
      pageDataByBook: new Map(),
      bookIdByNode: new Map(),
    };
    const roots = await buildRoots(state, rootType, rootId);
    // Level-synchronous expansion: every frontier gets its children once
    // (`hasChildren` is their visible child count), children are attached
    // while depth remains, and one final round past the cut-off answers
    // `hasChildren` for the bottom level without attaching.
    let frontier = roots;
    let budget = depth - 1;
    for (;;) {
      const childrenOf = await computeChildren(state, frontier);
      const next: TreeNode[] = [];
      for (const node of frontier) {
        const kids = childrenOf.get(node.id) ?? [];
        node.hasChildren = kids.length > 0;
        if (budget > 0) {
          node.children = kids;
        }
        next.push(...kids);
      }
      if (budget === 0) {
        break;
      }
      frontier = next;
      budget -= 1;
      if (frontier.length === 0) {
        break;
      }
    }
    return { nodes: roots };
  },
});

/** Tree services registered with every instance. */
export const treeServices = [treeGetService];
