import { z } from 'zod';
import type { Kysely } from 'kysely';
import { listPageDescendantIds } from '../../db/repositories/descendants.js';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database, ObjectRole } from '../../db/schema.js';
import { effectiveRole, type RoleObjectType } from '../../permissions/engine.js';
import { canMove } from '../../../shared/hierarchy/moveRules.js';
import { titleSchema } from '../../../shared/hierarchy/createFields.js';
import { slugify } from '../content/pages.js';
import { defineService, type ServiceContext } from '../define.js';
import {
  ForbiddenError,
  InvalidMoveTargetError,
  NotFoundError,
  ValidationError,
  type FieldIssue,
} from '../errors.js';
import { nextPosition, positionBetween, renumber } from './position.js';
import { requireTenantContext } from './organizations.js';

/**
 * Generic node operations over the whole hierarchy (docs/spec/03 Hierarchy,
 * docs/spec/02 Placement rules + Deletion; card 14b). `type` selects the
 * table: organization | project | book | chapter | page.
 *
 * - `rename` — edit for chapters/pages, manage for organizations/projects/
 *   books; a renamed page gets a fresh slug (redirects from old slugs are a
 *   later card).
 * - `move` — valid targets exactly per spec 03 (organization: none, reorder
 *   only; project → organization; book → project; chapter → book; page →
 *   book top level, chapter, or page as sub-page); anything else is 400
 *   `invalid_move_target`, as is a page cycle. Cross-container moves
 *   (between books, projects or organizations) additionally require `manage`
 *   on the source parent container. Page and chapter moves make descendants
 *   follow with new `book_id`/`chapter_id` in the same transaction.
 * - `reorder` — new position among the current siblings, same parent, so the
 *   `edit` floor suffices (spec 03 reserves `manage` for moving *across*
 *   books).
 * - `delete` — soft delete of the node and all live descendants with one
 *   shared `deleted_at` so a later restore can identify the batch; manage
 *   (edit for chapters/pages), organizations only for tenant admins.
 *
 * Positioning uses the card 12 helpers: `positionBetween` over the new
 * siblings, defaulting to the end; when no integer gap is left, the sibling
 * list is renumbered inside the same transaction and the midpoint recomputed
 * (spec 02: gaps with step 1024). Book-level siblings are the chapter ∪
 * book-top-page union — one shared grid (card 14 fix), so before/after ids
 * at that level may name either kind.
 */

const nodeTypeSchema = z.enum(['organization', 'project', 'book', 'chapter', 'page']);
type NodeType = z.infer<typeof nodeTypeSchema>;

const ID_MAX = 64;

const idSchema = z.string().min(1).max(ID_MAX);
// titleSchema (rename input) comes from the shared module the web create
// dialogs validate with (card F1).

/** Immediate structural parent; organizations sit directly under the tenant
 * and therefore have none. */
const parentSchema = z.object({ type: nodeTypeSchema, id: z.string() });

/** The updated node every operation returns (card: type, id, parent, position). */
const nodeResultSchema = z.object({
  type: nodeTypeSchema,
  id: z.string(),
  parent: parentSchema.nullable(),
  position: z.number().int(),
});

/** Valid `move` targets per source type (docs/spec/03: Hierarchy) live in
 * the shared rules — `canMove`/`MOVE_CONTAINERS` — so the web tree offers
 * exactly what the server accepts (card 18). */

/** Role order for action thresholds (mirrors the engine's ROLE_RANK). */
const ROLE_RANK: Record<ObjectRole, number> = { none: 0, reader: 1, editor: 2, admin: 3 };

/** Tables a sibling list can be drawn from; the renumber write-back needs the
 * table because the book level mixes chapters and pages. */
type SiblingTable = 'organizations' | 'projects' | 'books' | 'chapters' | 'pages';

interface SiblingRow {
  id: string;
  position: number;
  table: SiblingTable;
}

/** A live node plus everything the operations need to place it, permission-
 * check it, and report it. `container` is the grantable object the node
 * inherits from (book for chapters/pages, project for books, organization for
 * projects, none for organizations); `bookId`/`chapterId` are filled for
 * chapters and pages so moves can compute cross-book transitions. */
interface NodeRecord {
  type: NodeType;
  id: string;
  position: number;
  parent: { type: NodeType; id: string } | null;
  container: { type: RoleObjectType; id: string } | null;
  bookId?: string;
  chapterId?: string | null;
}

type ScopedDb = ReturnType<typeof scoped>;

/** The live (not soft-deleted) node row, or undefined for foreign/unknown/
 * deleted ids — one answer so responses never probe other tenants. */
async function loadNode(
  db: Kysely<Database>,
  tenantId: string,
  type: NodeType,
  id: string,
): Promise<NodeRecord | undefined> {
  const scopedDb = scoped(db, tenantId);
  switch (type) {
    case 'organization': {
      const row = await scopedDb
        .selectFrom('organizations')
        .select(['id', 'position'])
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      return row === undefined
        ? undefined
        : { type, id: row.id, position: Number(row.position), parent: null, container: null };
    }
    case 'project': {
      const row = await scopedDb
        .selectFrom('projects')
        .select(['id', 'organization_id', 'position'])
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      return row === undefined
        ? undefined
        : {
            type,
            id: row.id,
            position: Number(row.position),
            parent: { type: 'organization', id: row.organization_id },
            container: { type: 'organization', id: row.organization_id },
          };
    }
    case 'book': {
      const row = await scopedDb
        .selectFrom('books')
        .select(['id', 'project_id', 'position'])
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      return row === undefined
        ? undefined
        : {
            type,
            id: row.id,
            position: Number(row.position),
            parent: { type: 'project', id: row.project_id },
            container: { type: 'project', id: row.project_id },
          };
    }
    case 'chapter': {
      const row = await scopedDb
        .selectFrom('chapters')
        .select(['id', 'book_id', 'position'])
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      return row === undefined
        ? undefined
        : {
            type,
            id: row.id,
            position: Number(row.position),
            parent: { type: 'book', id: row.book_id },
            container: { type: 'book', id: row.book_id },
            bookId: row.book_id,
          };
    }
    case 'page': {
      const row = await scopedDb
        .selectFrom('pages')
        .select(['id', 'book_id', 'chapter_id', 'parent_page_id', 'position'])
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (row === undefined) {
        return undefined;
      }
      const parent =
        row.parent_page_id !== null
          ? { type: 'page' as const, id: row.parent_page_id }
          : row.chapter_id !== null
            ? { type: 'chapter' as const, id: row.chapter_id }
            : { type: 'book' as const, id: row.book_id };
      return {
        type,
        id: row.id,
        position: Number(row.position),
        parent,
        container: { type: 'book', id: row.book_id },
        bookId: row.book_id,
        chapterId: row.chapter_id,
      };
    }
  }
}

/** The live child list of `parent` (null = the tenant's organization list),
 * ascending, excluding `excludeId` (the node being placed). The book level
 * answers with the shared chapter ∪ book-top-page grid (docs/spec/02, card
 * 14 fix); chapter and sub-page levels are page-only lists. */
async function loadSiblings(
  db: ScopedDb,
  parent: { type: NodeType; id: string } | null,
  excludeId?: string,
): Promise<SiblingRow[]> {
  const rows: SiblingRow[] = [];
  if (parent === null) {
    // Organizations are the tenant-level list.
    const found = await db
      .selectFrom('organizations')
      .select(['id', 'position'])
      .where('deleted_at', 'is', null)
      .execute();
    rows.push(
      ...found.map((r) => ({
        id: r.id,
        position: Number(r.position),
        table: 'organizations' as const,
      })),
    );
  } else if (parent.type === 'organization') {
    const found = await db
      .selectFrom('projects')
      .select(['id', 'position'])
      .where('organization_id', '=', parent.id)
      .where('deleted_at', 'is', null)
      .execute();
    rows.push(
      ...found.map((r) => ({ id: r.id, position: Number(r.position), table: 'projects' as const })),
    );
  } else if (parent.type === 'project') {
    const found = await db
      .selectFrom('books')
      .select(['id', 'position'])
      .where('project_id', '=', parent.id)
      .where('deleted_at', 'is', null)
      .execute();
    rows.push(
      ...found.map((r) => ({ id: r.id, position: Number(r.position), table: 'books' as const })),
    );
  } else if (parent.type === 'book') {
    // One grid for both kinds at this level, regardless of which is placed.
    const [chapters, topPages] = await Promise.all([
      db
        .selectFrom('chapters')
        .select(['id', 'position'])
        .where('book_id', '=', parent.id)
        .where('deleted_at', 'is', null)
        .execute(),
      db
        .selectFrom('pages')
        .select(['id', 'position'])
        .where('book_id', '=', parent.id)
        .where('chapter_id', 'is', null)
        .where('parent_page_id', 'is', null)
        .where('deleted_at', 'is', null)
        .execute(),
    ]);
    rows.push(
      ...chapters.map((r) => ({
        id: r.id,
        position: Number(r.position),
        table: 'chapters' as const,
      })),
      ...topPages.map((r) => ({ id: r.id, position: Number(r.position), table: 'pages' as const })),
    );
  } else if (parent.type === 'chapter') {
    const found = await db
      .selectFrom('pages')
      .select(['id', 'position'])
      .where('chapter_id', '=', parent.id)
      .where('parent_page_id', 'is', null)
      .where('deleted_at', 'is', null)
      .execute();
    rows.push(
      ...found.map((r) => ({ id: r.id, position: Number(r.position), table: 'pages' as const })),
    );
  } else {
    const found = await db
      .selectFrom('pages')
      .select(['id', 'position'])
      .where('parent_page_id', '=', parent.id)
      .where('deleted_at', 'is', null)
      .execute();
    rows.push(
      ...found.map((r) => ({ id: r.id, position: Number(r.position), table: 'pages' as const })),
    );
  }
  return sortSiblings(rows.filter((row) => row.id !== excludeId));
}

function sortSiblings(rows: SiblingRow[]): SiblingRow[] {
  return rows.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Fresh position of one sibling after a renumber (used to recompute the
 * midpoint once the gap has been re-opened). */
async function reloadPosition(db: ScopedDb, table: SiblingTable, id: string): Promise<number> {
  const row = await db
    .selectFrom(table)
    .select('position')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return Number(row.position);
}

/**
 * New position among `siblings` (already sorted, self excluded) from the
 * optional `beforeId`/`afterId` anchors, defaulting to the end. Anchors must
 * be live siblings — an anchor naming anything else is a 400. When the two
 * neighbours leave no integer gap, the list is renumbered through
 * `renumber()` inside the caller's transaction and the anchors re-read
 * (contract of `position.ts`, card 12).
 */
async function computePosition(
  db: ScopedDb,
  siblings: SiblingRow[],
  placement: { beforeId?: string; afterId?: string },
): Promise<number> {
  const { beforeId, afterId } = placement;
  if (beforeId === undefined && afterId === undefined) {
    return nextPosition(siblings.map((row) => row.position));
  }
  const byId = new Map(siblings.map((row) => [row.id, row]));
  const issues: FieldIssue[] = [];
  if (beforeId !== undefined && beforeId === afterId) {
    issues.push({ path: 'beforeId', message: 'beforeId and afterId must differ' });
  }
  const beforeNode = beforeId !== undefined ? byId.get(beforeId) : undefined;
  const afterNode = afterId !== undefined ? byId.get(afterId) : undefined;
  if (beforeId !== undefined && beforeNode === undefined) {
    issues.push({
      path: 'beforeId',
      message: 'beforeId must name a live sibling of the new parent',
    });
  }
  if (afterId !== undefined && afterNode === undefined) {
    issues.push({ path: 'afterId', message: 'afterId must name a live sibling of the new parent' });
  }
  if (issues.length > 0) {
    throw new ValidationError(issues);
  }
  let lower: SiblingRow | undefined;
  let upper: SiblingRow | undefined;
  if (beforeNode !== undefined && afterNode !== undefined) {
    // The node lands between the anchors: `afterId` names the predecessor
    // (lower anchor), `beforeId` the successor (upper anchor) — same reading
    // as the single-anchor branches below.
    if (!(afterNode.position < beforeNode.position)) {
      throw new ValidationError([
        { path: 'beforeId', message: 'beforeId must sit after afterId in the sibling order' },
      ]);
    }
    lower = afterNode;
    upper = beforeNode;
  } else if (beforeNode !== undefined) {
    upper = beforeNode;
    lower = siblings.findLast((row) => row.position < beforeNode.position);
  } else if (afterNode !== undefined) {
    lower = afterNode;
    upper = siblings.find((row) => row.position > afterNode.position);
  }
  let position = positionBetween(lower?.position, upper?.position);
  if (position === null) {
    for (const update of renumber(siblings)) {
      const row = byId.get(update.id)!;
      await db
        .updateTable(row.table)
        .set({ position: update.position })
        .where('id', '=', update.id)
        .execute();
    }
    const lowerPos =
      lower === undefined ? undefined : await reloadPosition(db, lower.table, lower.id);
    const upperPos =
      upper === undefined ? undefined : await reloadPosition(db, upper.table, upper.id);
    position = positionBetween(lowerPos, upperPos);
    if (position === null) {
      // Unreachable: a renumbered list has step-1024 gaps between neighbours.
      throw new Error('computePosition: gap still missing after renumber');
    }
  }
  return position;
}

/** Effective-role threshold; the engine 404s invisible targets before this
 * ever sees a role (`allowDeleted` is not set, so deleted rows stay invisible). */
async function requireRole(
  ctx: ServiceContext,
  object: { type: RoleObjectType; id: string },
  minimum: 'edit' | 'manage',
): Promise<void> {
  const role = await effectiveRole(ctx, object);
  if (ROLE_RANK[role] < ROLE_RANK[minimum === 'manage' ? 'admin' : 'editor']) {
    throw new ForbiddenError();
  }
}

/** The renamed/updated bookkeeping columns every write stamps. */
function writeStamp(ctx: ServiceContext, now: number) {
  return { updated_at: now, updated_by: ctx.user!.id };
}

export const nodesRenameService = defineService({
  name: 'nodes.rename',
  description:
    'Renames a node (organization, project, book, chapter or page). Chapters and pages need edit, the other levels need manage. A renamed page gets a new URL slug.',
  input: z.object({ type: nodeTypeSchema, id: idSchema, title: titleSchema }),
  output: nodeResultSchema,
  // The exact threshold depends on `type`, which one static action cannot
  // express; the pipeline gate is `read` on the node and the handler enforces
  // edit/manage per spec 03 (card 14b rule 1).
  permission: {
    action: 'read',
    object: (input) => ({ type: input.type, id: input.id }),
  },
  http: { method: 'PATCH', path: '/api/nodes/:type/:id/title' },
  mcp: { tool: 'rename' },
  handler: async (ctx, { type, id, title }) => {
    const { tenantId } = requireTenantContext(ctx, 'Renaming nodes');
    // Lookups and role checks run before the transaction opens: on SQLite it
    // owns the only connection, so a permission read through `ctx.db` inside
    // it would wait for that connection forever.
    const node = await loadNode(ctx.db, tenantId, type, id);
    if (node === undefined) {
      throw new NotFoundError();
    }
    await requireRole(ctx, { type, id }, type === 'chapter' || type === 'page' ? 'edit' : 'manage');
    const now = ctx.now().getTime();
    const stamp = writeStamp(ctx, now);
    return ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      switch (type) {
        case 'organization':
          await db
            .updateTable('organizations')
            .set({ name: title, ...stamp })
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          break;
        case 'project':
          await db
            .updateTable('projects')
            .set({ name: title, ...stamp })
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          break;
        case 'book':
          await db
            .updateTable('books')
            .set({ name: title, ...stamp })
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          break;
        case 'chapter':
          await db
            .updateTable('chapters')
            .set({ title, ...stamp })
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          break;
        case 'page':
          // Slugs are derived from the title and carry no uniqueness
          // constraint (card 14); redirects from old slugs are a later card.
          await db
            .updateTable('pages')
            .set({ title, slug: slugify(title), ...stamp })
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          break;
      }
      return { type, id, parent: node.parent, position: node.position };
    });
  },
});

export const nodesMoveService = defineService({
  name: 'nodes.move',
  description:
    'Moves a node to a new parent (project into an organization, book into a project, chapter into a book, page into a book top level, a chapter or another page). Optional beforeId/afterId place it among the new siblings. Pages and chapters bring their descendants along.',
  input: z.object({
    type: nodeTypeSchema,
    id: idSchema,
    targetType: nodeTypeSchema,
    targetId: idSchema,
    beforeId: idSchema.optional(),
    afterId: idSchema.optional(),
  }),
  output: nodeResultSchema,
  permission: {
    action: 'read',
    object: (input) => ({ type: input.type, id: input.id }),
  },
  http: { method: 'POST', path: '/api/nodes/:type/:id/move' },
  mcp: { tool: 'move' },
  handler: async (ctx, { type, id, targetType, targetId, beforeId, afterId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Moving nodes');
    // All lookups and role checks run before the transaction opens: on
    // SQLite the transaction owns the only connection, so a permission read
    // through `ctx.db` inside it would wait for that connection forever.
    const source = await loadNode(ctx.db, tenantId, type, id);
    if (source === undefined) {
      throw new NotFoundError();
    }
    // Shared spec-03 container probe (ids omitted on purpose: the cycle
    // check runs below with the loaded descendant list, keeping the
    // established NotFound → Forbidden → InvalidMoveTarget order).
    if (!canMove({ type }, { type: targetType }, 'inside')) {
      throw new InvalidMoveTargetError();
    }
    const target = await loadNode(ctx.db, tenantId, targetType, targetId);
    if (target === undefined) {
      throw new NotFoundError();
    }
    // edit on source and target; cross-container moves also manage on the
    // source parent container (docs/spec/03: manage covers moving across
    // books, and the card extends that to projects/organizations).
    await requireRole(ctx, { type, id }, 'edit');
    await requireRole(ctx, { type: targetType, id: targetId }, 'edit');
    let pageDescendantIds: string[] = [];
    if (type !== 'page') {
      const currentParentId = type === 'chapter' ? source.bookId : (source.parent?.id ?? undefined);
      if (targetId !== currentParentId) {
        await requireRole(
          ctx,
          {
            type: type === 'chapter' ? 'book' : type === 'book' ? 'project' : 'organization',
            id: currentParentId!,
          },
          'manage',
        );
      }
    } else {
      // Page move: target is the new container (book top level, chapter, or
      // page as sub-page). Cycles (target itself or a descendant) are
      // invalid — the shared predicate reads them from the descendant list.
      pageDescendantIds = await listPageDescendantIds(ctx.db, tenantId, id);
      if (
        !canMove(
          { type, id, descendantIds: pageDescendantIds },
          { type: targetType, id: targetId },
          'inside',
        )
      ) {
        throw new InvalidMoveTargetError();
      }
      // The target's book: a `book` target has no `bookId` field, it is one.
      const targetBookId = targetType === 'book' ? targetId : target.bookId!;
      if (targetBookId !== source.bookId) {
        await requireRole(ctx, { type: 'book', id: source.bookId! }, 'manage');
      }
    }
    return ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      const placement = { beforeId, afterId };
      const now = ctx.now().getTime();
      const stamp = writeStamp(ctx, now);
      if (type === 'project') {
        const siblings = await loadSiblings(db, { type: 'organization', id: targetId }, id);
        const position = await computePosition(db, siblings, placement);
        const updated = await db
          .updateTable('projects')
          .set({ organization_id: targetId, position, ...stamp })
          .where('id', '=', id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst();
        if (updated.numUpdatedRows === 0n) {
          throw new NotFoundError();
        }
        return { type, id, parent: { type: 'organization' as const, id: targetId }, position };
      }
      if (type === 'book') {
        const siblings = await loadSiblings(db, { type: 'project', id: targetId }, id);
        const position = await computePosition(db, siblings, placement);
        const updated = await db
          .updateTable('books')
          .set({ project_id: targetId, position, ...stamp })
          .where('id', '=', id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst();
        if (updated.numUpdatedRows === 0n) {
          throw new NotFoundError();
        }
        return { type, id, parent: { type: 'project' as const, id: targetId }, position };
      }
      if (type === 'chapter') {
        const siblings = await loadSiblings(db, { type: 'book', id: targetId }, id);
        const position = await computePosition(db, siblings, placement);
        const updated = await db
          .updateTable('chapters')
          .set({ book_id: targetId, position, ...stamp })
          .where('id', '=', id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst();
        if (updated.numUpdatedRows === 0n) {
          throw new NotFoundError();
        }
        // Pages belong to exactly one book (docs/spec/02), so the chapter's
        // pages — live or trashed, their placement must stay correct for a
        // later restore — follow into the target book.
        await db
          .updateTable('pages')
          .set({ book_id: targetId, ...stamp })
          .where('chapter_id', '=', id)
          .execute();
        return { type, id, parent: { type: 'book' as const, id: targetId }, position };
      }
      // Page: descendants followed the source out of its old containers; the
      // id set comes from the pre-transaction cycle check.
      const descendantIds = pageDescendantIds;
      const newBookId = targetType === 'book' ? targetId : target.bookId!;
      const newChapterId = targetType === 'chapter' ? targetId : (target.chapterId ?? null);
      const newParentPageId = targetType === 'page' ? targetId : null;
      const siblings = await loadSiblings(db, { type: targetType, id: targetId }, id);
      const position = await computePosition(db, siblings, placement);
      const subtreeIds = [id, ...descendantIds];
      // Whole subtree follows into the new book/chapter placement (spec 02:
      // moving a page moves its sub-pages); soft-deleted members follow too
      // so a restore later finds them in the right container.
      await db
        .updateTable('pages')
        .set({ book_id: newBookId, chapter_id: newChapterId, ...stamp })
        .where('id', 'in', subtreeIds)
        .execute();
      const updated = await db
        .updateTable('pages')
        .set({ parent_page_id: newParentPageId, position, ...stamp })
        .where('id', '=', id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (updated.numUpdatedRows === 0n) {
        throw new NotFoundError();
      }
      const parent =
        newParentPageId !== null
          ? { type: 'page' as const, id: newParentPageId }
          : newChapterId !== null
            ? { type: 'chapter' as const, id: newChapterId }
            : { type: 'book' as const, id: newBookId };
      return { type, id, parent, position };
    });
  },
});

export const nodesReorderService = defineService({
  name: 'nodes.reorder',
  description:
    'Changes the position of a node among its current siblings (same parent). Optional beforeId/afterId name the target neighbours; without either the node moves to the end.',
  input: z.object({
    type: nodeTypeSchema,
    id: idSchema,
    beforeId: idSchema.optional(),
    afterId: idSchema.optional(),
  }),
  output: nodeResultSchema,
  permission: {
    action: 'read',
    object: (input) => ({ type: input.type, id: input.id }),
  },
  http: { method: 'POST', path: '/api/nodes/:type/:id/reorder' },
  mcp: { tool: 'reorder' },
  handler: async (ctx, { type, id, beforeId, afterId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Reordering nodes');
    const node = await loadNode(ctx.db, tenantId, type, id);
    if (node === undefined) {
      throw new NotFoundError();
    }
    // Same parent, so no container is crossed: the `edit` floor suffices
    // (docs/spec/03 reserves `manage` for moves across books). Checked before
    // the transaction opens — see the note in nodes.rename.
    await requireRole(ctx, { type, id }, 'edit');
    return ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      const siblings = await loadSiblings(db, node.parent, id);
      const position = await computePosition(db, siblings, { beforeId, afterId });
      const now = ctx.now().getTime();
      const stamp = writeStamp(ctx, now);
      switch (type) {
        case 'organization':
          await db
            .updateTable('organizations')
            .set({ position, ...stamp })
            .where('id', '=', id)
            .execute();
          break;
        case 'project':
          await db
            .updateTable('projects')
            .set({ position, ...stamp })
            .where('id', '=', id)
            .execute();
          break;
        case 'book':
          await db
            .updateTable('books')
            .set({ position, ...stamp })
            .where('id', '=', id)
            .execute();
          break;
        case 'chapter':
          await db
            .updateTable('chapters')
            .set({ position, ...stamp })
            .where('id', '=', id)
            .execute();
          break;
        case 'page':
          await db
            .updateTable('pages')
            .set({ position, ...stamp })
            .where('id', '=', id)
            .execute();
          break;
      }
      return { type, id, parent: node.parent, position };
    });
  },
});

export const nodesDeleteService = defineService({
  name: 'nodes.delete',
  description:
    'Soft-deletes a node and all its descendants into the trash with one shared timestamp, so a later restore can identify the batch. Chapters and pages need edit, the other levels manage; organizations only a tenant admin.',
  input: z.object({ type: nodeTypeSchema, id: idSchema }),
  output: nodeResultSchema,
  permission: {
    action: 'read',
    object: (input) => ({ type: input.type, id: input.id }),
  },
  http: { method: 'DELETE', path: '/api/nodes/:type/:id' },
  mcp: { tool: 'delete' },
  handler: async (ctx, { type, id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Deleting nodes');
    const node = await loadNode(ctx.db, tenantId, type, id);
    if (node === undefined) {
      throw new NotFoundError();
    }
    if (type === 'organization') {
      // Card 14b overrides the plain role math: organizations only go away
      // through tenant administration.
      if (ctx.user!.tenantRole !== 'admin') {
        throw new ForbiddenError('Only a tenant admin can delete an organization.');
      }
    } else {
      // Checked before the transaction opens — see the note in nodes.rename.
      await requireRole(
        ctx,
        { type, id },
        type === 'chapter' || type === 'page' ? 'edit' : 'manage',
      );
    }
    return ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      const now = ctx.now().getTime();
      const trash = { deleted_at: now, ...writeStamp(ctx, now) };
      // Rows already in the trash keep their original `deleted_at` — restore
      // batches must not merge across delete events.
      switch (type) {
        case 'organization': {
          await db
            .updateTable('organizations')
            .set(trash)
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          const projectIds = db
            .selectFrom('projects')
            .select('id')
            .where('organization_id', '=', id);
          await db
            .updateTable('projects')
            .set(trash)
            .where('organization_id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          const bookIds = db.selectFrom('books').select('id').where('project_id', 'in', projectIds);
          await db
            .updateTable('books')
            .set(trash)
            .where('project_id', 'in', projectIds)
            .where('deleted_at', 'is', null)
            .execute();
          await db
            .updateTable('chapters')
            .set(trash)
            .where('book_id', 'in', bookIds)
            .where('deleted_at', 'is', null)
            .execute();
          await db
            .updateTable('pages')
            .set(trash)
            .where('book_id', 'in', bookIds)
            .where('deleted_at', 'is', null)
            .execute();
          break;
        }
        case 'project': {
          await db
            .updateTable('projects')
            .set(trash)
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          const bookIds = db.selectFrom('books').select('id').where('project_id', '=', id);
          await db
            .updateTable('books')
            .set(trash)
            .where('project_id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          await db
            .updateTable('chapters')
            .set(trash)
            .where('book_id', 'in', bookIds)
            .where('deleted_at', 'is', null)
            .execute();
          await db
            .updateTable('pages')
            .set(trash)
            .where('book_id', 'in', bookIds)
            .where('deleted_at', 'is', null)
            .execute();
          break;
        }
        case 'book': {
          await db
            .updateTable('books')
            .set(trash)
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          await db
            .updateTable('chapters')
            .set(trash)
            .where('book_id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          await db
            .updateTable('pages')
            .set(trash)
            .where('book_id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          break;
        }
        case 'chapter': {
          await db
            .updateTable('chapters')
            .set(trash)
            .where('id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          await db
            .updateTable('pages')
            .set(trash)
            .where('chapter_id', '=', id)
            .where('deleted_at', 'is', null)
            .execute();
          break;
        }
        case 'page': {
          const subtreeIds = [id, ...(await listPageDescendantIds(trx, tenantId, id))];
          await db
            .updateTable('pages')
            .set(trash)
            .where('id', 'in', subtreeIds)
            .where('deleted_at', 'is', null)
            .execute();
          break;
        }
      }
      return { type, id, parent: node.parent, position: node.position };
    });
  },
});

/** Node services registered with every instance. */
export const nodeServices = [
  nodesRenameService,
  nodesMoveService,
  nodesReorderService,
  nodesDeleteService,
];
