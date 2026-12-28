/**
 * Permission engine (card 11). Resolves the effective role for an object in
 * the hierarchy space > project > book > (chapter >) page from the
 * `permissions` grants of the user and their groups, per
 * docs/spec/03-hierarchy-permissions.md:
 *
 * - the most specific level with any grant wins (book > project > space);
 * - among grants on the same level the highest role wins;
 * - `none` on a more specific level restricts;
 * - no grant anywhere → `none`;
 * - tenant admins have `admin` on everything in their tenant, an instance
 *   admin has no content rights by itself;
 * - a public book is at least `reader` for anyone, chapters and pages inside
 *   it included;
 * - soft-deleted objects are not found — except for `manage`, which the
 *   restore services will need later.
 *
 * Vaults (card V3, docs/spec/13 §6) are a parallel top-level area: the only
 * grantable object of a vault is the vault itself — its nodes inherit the
 * vault role, and the protected-folder rule is enforced by the vault
 * services on top of the role resolved here.
 */
import type { ExpressionBuilder } from 'kysely';
import { scoped } from '../db/repositories/scoped.js';
import type { Database, ObjectRole, PermissionObjectType } from '../db/schema.js';
import type { PermissionAction, PermissionObjectRef, ServiceContext } from '../services/define.js';
import { NotFoundError } from '../services/errors.js';
import type { PermissionChecker } from '../services/invoke.js';

/** Object types `effectiveRole` can resolve (spec 03 hierarchy). An
 * attachment resolves through the page it belongs to (card 21) — attachments
 * have no grants of their own, exactly like chapters and pages. */
export type RoleObjectType =
  'space' | 'project' | 'book' | 'chapter' | 'page' | 'attachment' | 'vault';

/** Object a role is asked for. */
export interface RoleTarget {
  type: RoleObjectType;
  id: string;
}

export interface EffectiveRoleOptions {
  /** Skip the deleted-object 404 (used for `manage` so soft-deleted rows can
   * still be restored later). */
  allowDeleted?: boolean;
}

/** Rank for "which role is higher"; `none` is the bottom. */
const ROLE_RANK: Record<ObjectRole, number> = { none: 0, reader: 1, editor: 2, admin: 3 };

/** Specificity of a grant level; higher wins. Chapters and pages have no own
 * grants (spec 03) and never appear here. `vault` is the root of its own
 * area (spec 13 §6: only the vault carries grants), so it never competes
 * with the space levels on one path. */
const LEVEL: Record<PermissionObjectType, number> = { space: 0, project: 1, book: 2, vault: 3 };

/** Minimum effective role required per object-scoped action (spec 03). */
const MIN_ROLE: Partial<Record<PermissionAction, ObjectRole>> = {
  read: 'reader',
  comment: 'reader',
  edit: 'editor',
  manage: 'admin',
};

function higher(a: ObjectRole, b: ObjectRole): ObjectRole {
  return ROLE_RANK[a] >= ROLE_RANK[b] ? a : b;
}

function isRoleObjectType(type: string): type is RoleObjectType {
  return (
    type === 'space' ||
    type === 'project' ||
    type === 'book' ||
    type === 'chapter' ||
    type === 'page' ||
    type === 'attachment' ||
    type === 'vault'
  );
}

/** Ancestry chain of a target up to its space, plus the book's public
 * flag and whether the target or any ancestor is soft-deleted. A vault
 * target fills only `vaultId`; the hierarchy levels are then null. */
interface ObjectPath {
  spaceId: string | null;
  projectId: string | null;
  bookId: string | null;
  vaultId: string | null;
  publicBook: boolean;
  /** True when the target itself or any ancestor row carries `deleted_at`;
   * content under a soft-deleted parent is as gone as the parent. */
  deleted: boolean;
}

/** Chain from a book upwards, including the delete state of every level. */
interface BookChain {
  spaceId: string;
  projectId: string;
  bookId: string;
  publicBook: boolean;
  chainDeleted: boolean;
}

type ScopedDb = ReturnType<typeof scoped>;

/** One query per level (target → book → project → space),
 * tenant-filtered through `scoped`. Anything the tenant cannot see — unknown
 * id, foreign tenant, missing tenant context — is `NotFoundError`, never a
 * quieter "none". */
async function resolvePath(ctx: ServiceContext, target: RoleTarget): Promise<ObjectPath> {
  const notFound = () =>
    new NotFoundError(`Permission target "${target.type}" "${target.id}" not found`);
  if (ctx.tenantId === null) {
    throw notFound();
  }
  const db: ScopedDb = scoped(ctx.db, ctx.tenantId);

  /** Book → project → space, one query per level. */
  async function fromBook(bookId: string): Promise<BookChain> {
    const book = await db
      .selectFrom('books')
      .select(['id', 'project_id', 'is_public', 'deleted_at'])
      .where('id', '=', bookId)
      .executeTakeFirst();
    if (book === undefined) {
      throw notFound();
    }
    const project = await db
      .selectFrom('projects')
      .select(['id', 'space_id', 'deleted_at'])
      .where('id', '=', book.project_id)
      .executeTakeFirst();
    if (project === undefined) {
      throw notFound();
    }
    const space = await db
      .selectFrom('spaces')
      .select(['id', 'deleted_at'])
      .where('id', '=', project.space_id)
      .executeTakeFirst();
    if (space === undefined) {
      throw notFound();
    }
    return {
      spaceId: space.id,
      projectId: project.id,
      bookId: book.id,
      publicBook: Boolean(book.is_public),
      chainDeleted:
        book.deleted_at !== null || project.deleted_at !== null || space.deleted_at !== null,
    };
  }

  switch (target.type) {
    case 'space': {
      const row = await db
        .selectFrom('spaces')
        .select(['id', 'deleted_at'])
        .where('id', '=', target.id)
        .executeTakeFirst();
      if (row === undefined) {
        throw notFound();
      }
      return {
        spaceId: row.id,
        projectId: null,
        bookId: null,
        vaultId: null,
        publicBook: false,
        deleted: row.deleted_at !== null,
      };
    }
    case 'project': {
      const row = await db
        .selectFrom('projects')
        .select(['id', 'space_id', 'deleted_at'])
        .where('id', '=', target.id)
        .executeTakeFirst();
      if (row === undefined) {
        throw notFound();
      }
      const space = await db
        .selectFrom('spaces')
        .select(['id', 'deleted_at'])
        .where('id', '=', row.space_id)
        .executeTakeFirst();
      if (space === undefined) {
        throw notFound();
      }
      return {
        spaceId: space.id,
        projectId: row.id,
        bookId: null,
        vaultId: null,
        publicBook: false,
        deleted: row.deleted_at !== null || space.deleted_at !== null,
      };
    }
    case 'book': {
      const chain = await fromBook(target.id);
      return {
        spaceId: chain.spaceId,
        projectId: chain.projectId,
        bookId: chain.bookId,
        vaultId: null,
        publicBook: chain.publicBook,
        deleted: chain.chainDeleted,
      };
    }
    case 'chapter': {
      const row = await db
        .selectFrom('chapters')
        .select(['id', 'book_id', 'deleted_at'])
        .where('id', '=', target.id)
        .executeTakeFirst();
      if (row === undefined) {
        throw notFound();
      }
      const chain = await fromBook(row.book_id);
      return {
        spaceId: chain.spaceId,
        projectId: chain.projectId,
        bookId: chain.bookId,
        vaultId: null,
        publicBook: chain.publicBook,
        deleted: row.deleted_at !== null || chain.chainDeleted,
      };
    }
    case 'page': {
      // Pages inherit directly from their book; the chapter (if any) is not
      // part of the permission chain (spec 03: no own grants).
      const row = await db
        .selectFrom('pages')
        .select(['id', 'book_id', 'deleted_at'])
        .where('id', '=', target.id)
        .executeTakeFirst();
      if (row === undefined) {
        throw notFound();
      }
      const chain = await fromBook(row.book_id);
      return {
        spaceId: chain.spaceId,
        projectId: chain.projectId,
        bookId: chain.bookId,
        vaultId: null,
        publicBook: chain.publicBook,
        deleted: row.deleted_at !== null || chain.chainDeleted,
      };
    }
    case 'attachment': {
      // An attachment inherits its page's book (card 21); attachments have
      // no soft delete, so a deleted page hides them with it.
      const row = await db
        .selectFrom('attachments')
        .select(['id', 'page_id'])
        .where('id', '=', target.id)
        .executeTakeFirst();
      if (row === undefined) {
        throw notFound();
      }
      const page = await db
        .selectFrom('pages')
        .select(['id', 'book_id', 'deleted_at'])
        .where('id', '=', row.page_id)
        .executeTakeFirst();
      if (page === undefined) {
        throw notFound();
      }
      const chain = await fromBook(page.book_id);
      return {
        spaceId: chain.spaceId,
        projectId: chain.projectId,
        bookId: chain.bookId,
        vaultId: null,
        publicBook: chain.publicBook,
        deleted: page.deleted_at !== null || chain.chainDeleted,
      };
    }
    case 'vault': {
      // Vaults are a parallel top-level area (spec 13 §1): no space above,
      // no public fallback, only the vault itself carries grants.
      const row = await db
        .selectFrom('vaults')
        .select(['id', 'deleted_at'])
        .where('id', '=', target.id)
        .executeTakeFirst();
      if (row === undefined) {
        throw notFound();
      }
      return {
        spaceId: null,
        projectId: null,
        bookId: null,
        vaultId: row.id,
        publicBook: false,
        deleted: row.deleted_at !== null,
      };
    }
  }
}

/** One grant row reduced to its level; object ids are only needed for listReadableBookIds. */
interface Grant {
  level: number;
  role: ObjectRole;
}

type PermissionsEB = ExpressionBuilder<Database, 'permissions'>;

/** `(principal_type='user' AND principal_id=?) OR (principal_type='group' AND principal_id IN …)` */
function principalFilter(eb: PermissionsEB, userId: string, groupIds: readonly string[]) {
  const userClause = eb.and([eb('principal_type', '=', 'user'), eb('principal_id', '=', userId)]);
  if (groupIds.length === 0) {
    return userClause;
  }
  const groupClause = eb.and([
    eb('principal_type', '=', 'group'),
    eb('principal_id', 'in', [...groupIds]),
  ]);
  return eb.or([userClause, groupClause]);
}

/** OR over the concrete `(object_type, object_id)` pairs on the path. */
function objectFilter(
  eb: PermissionsEB,
  targets: readonly { type: PermissionObjectType; id: string }[],
) {
  return eb.or(
    targets.map((t) => eb.and([eb('object_type', '=', t.type), eb('object_id', '=', t.id)])),
  );
}

/** Ids of all groups the user is a member of (tenant-filtered). */
async function groupIdsOf(ctx: ServiceContext, userId: string): Promise<string[]> {
  if (ctx.tenantId === null || ctx.user === null) {
    return [];
  }
  const rows = await scoped(ctx.db, ctx.tenantId)
    .selectFrom('group_members')
    .select('group_id')
    .where('user_id', '=', userId)
    .execute();
  return rows.map((r) => r.group_id);
}

/** Grants of user and groups on the levels present on this path; two queries. */
async function collectGrants(ctx: ServiceContext, path: ObjectPath): Promise<Grant[]> {
  if (ctx.user === null || ctx.tenantId === null) {
    return [];
  }
  const groupIds = await groupIdsOf(ctx, ctx.user.id);
  const targets: { type: PermissionObjectType; id: string }[] = [];
  if (path.vaultId !== null) {
    targets.push({ type: 'vault', id: path.vaultId });
  }
  if (path.spaceId !== null) {
    targets.push({ type: 'space', id: path.spaceId });
  }
  if (path.projectId !== null) {
    targets.push({ type: 'project', id: path.projectId });
  }
  if (path.bookId !== null) {
    targets.push({ type: 'book', id: path.bookId });
  }
  const rows = await scoped(ctx.db, ctx.tenantId)
    .selectFrom('permissions')
    .select(['object_type', 'role'])
    .where((eb) => eb.and([principalFilter(eb, ctx.user!.id, groupIds), objectFilter(eb, targets)]))
    .execute();
  return rows.map((r) => ({ level: LEVEL[r.object_type], role: r.role }));
}

/**
 * Most specific level with any grant wins; within that level the highest role
 * wins; `none` on a more specific level restricts; no grant → `none`.
 */
function scoreGrants(grants: readonly Grant[]): ObjectRole {
  let level = -1;
  let role: ObjectRole = 'none';
  for (const grant of grants) {
    if (grant.level > level) {
      level = grant.level;
      role = grant.role;
    } else if (grant.level === level && ROLE_RANK[grant.role] > ROLE_RANK[role]) {
      role = grant.role;
    }
  }
  return role;
}

/**
 * Effective role of the caller on one content object. Deleted targets are
 * `NotFoundError` unless `allowDeleted` (the `manage` path for restore).
 * Results are memoised per request on `ctx.roleCache`; the cache key carries
 * `allowDeleted` so a manage-lookup of a deleted object never short-circuits
 * the stricter read path, and nothing survives the request itself.
 */
export async function effectiveRole(
  ctx: ServiceContext,
  object: RoleTarget,
  options: EffectiveRoleOptions = {},
): Promise<ObjectRole> {
  const cacheKey = `${object.type}:${object.id}${options.allowDeleted ? ':m' : ''}`;
  const cached = ctx.roleCache?.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const path = await resolvePath(ctx, object);
  if (path.deleted && options.allowDeleted !== true) {
    throw new NotFoundError(`Permission target "${object.type}" "${object.id}" not found`);
  }
  let role: ObjectRole;
  if (ctx.user !== null && ctx.user.tenantRole === 'admin') {
    role = 'admin';
  } else {
    role = scoreGrants(await collectGrants(ctx, path));
    // A public book is readable by anyone, even against a `none` grant, and
    // also without a user; chapters and pages inside inherit that floor.
    if (path.publicBook) {
      role = higher(role, 'reader');
    }
  }
  (ctx.roleCache ??= new Map()).set(cacheKey, role);
  return role;
}

/**
 * The production `PermissionChecker`: object actions map to the minimum role
 * (read/comment → reader, edit → editor, manage → admin), the non-object
 * actions keep the semantics of the card 09 `basicChecker`. Object-scoped
 * actions without an object, or on an object type the engine cannot resolve,
 * deny rather than accidentally pass.
 */
export const engineChecker: PermissionChecker = {
  async can(ctx, action, object?: PermissionObjectRef): Promise<boolean> {
    const minimum = MIN_ROLE[action];
    if (minimum !== undefined) {
      if (object === undefined || !isRoleObjectType(object.type)) {
        return false;
      }
      const role = await effectiveRole(
        ctx,
        { type: object.type, id: object.id },
        { allowDeleted: action === 'manage' },
      );
      return ROLE_RANK[role] >= ROLE_RANK[minimum];
    }
    switch (action) {
      case 'public':
        return true;
      case 'authenticated':
        return ctx.user !== null;
      case 'tenantAdmin':
        return ctx.user?.tenantRole === 'admin';
      case 'instanceAdmin':
        return ctx.user?.isInstanceAdmin === true;
      default:
        return false;
    }
  },
};

/**
 * All book ids of the request's tenant the caller may read (`none` anywhere
 * on the path excludes, public books include). Mirrors `effectiveRole`'s
 * delete semantics: deleted books and books under a deleted project or
 * space never appear. For later search/tree filtering: a fixed set of
 * queries (books, projects, spaces, group ids, grants) regardless of
 * how many books exist — no N+1.
 */
export async function listReadableBookIds(ctx: ServiceContext): Promise<string[]> {
  if (ctx.tenantId === null) {
    return [];
  }
  const db = scoped(ctx.db, ctx.tenantId);
  const books = await db
    .selectFrom('books')
    .select(['id', 'project_id', 'is_public'])
    .where('deleted_at', 'is', null)
    .execute();
  if (books.length === 0) {
    return [];
  }

  // FK guarantees every project's space exists, so these two flat
  // reads complete every book's chain; soft-deleted ancestors make the book
  // invisible, same as in resolvePath.
  const [projects, spaces] = await Promise.all([
    db.selectFrom('projects').select(['id', 'space_id', 'deleted_at']).execute(),
    db.selectFrom('spaces').select(['id', 'deleted_at']).execute(),
  ]);
  const liveOrgs = new Set(spaces.filter((o) => o.deleted_at === null).map((o) => o.id));
  const liveProjectOrg = new Map(
    projects
      .filter((p) => p.deleted_at === null && liveOrgs.has(p.space_id))
      .map((p) => [p.id, p.space_id]),
  );

  // One grants query for all principals of this user; rows are keyed by
  // "type:id" so every book can look its three levels up in memory.
  const grantsByKey = new Map<string, Grant[]>();
  if (ctx.user !== null && ctx.user.tenantRole !== 'admin') {
    const groupIds = await groupIdsOf(ctx, ctx.user.id);
    const rows = await db
      .selectFrom('permissions')
      .select(['object_type', 'object_id', 'role'])
      .where((eb) => principalFilter(eb, ctx.user!.id, groupIds))
      .execute();
    for (const row of rows) {
      const key = `${row.object_type}:${row.object_id}`;
      const list = grantsByKey.get(key);
      const grant: Grant = { level: LEVEL[row.object_type], role: row.role };
      if (list === undefined) {
        grantsByKey.set(key, [grant]);
      } else {
        list.push(grant);
      }
    }
  }
  const tenantAdmin = ctx.user !== null && ctx.user.tenantRole === 'admin';

  const readable: string[] = [];
  for (const book of books) {
    const spaceId = liveProjectOrg.get(book.project_id);
    if (spaceId === undefined) {
      continue; // project or space soft-deleted
    }
    if (tenantAdmin || Boolean(book.is_public)) {
      readable.push(book.id);
      continue;
    }
    const grants: Grant[] = [
      ...(grantsByKey.get(`book:${book.id}`) ?? []),
      ...(grantsByKey.get(`project:${book.project_id}`) ?? []),
      ...(grantsByKey.get(`space:${spaceId}`) ?? []),
    ];
    if (scoreGrants(grants) !== 'none') {
      readable.push(book.id);
    }
  }
  return readable.sort();
}
