import { z } from 'zod';
import type { Kysely } from 'kysely';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database, ObjectRole } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import { effectiveRole } from '../../permissions/engine.js';
import { defineService, type ServiceContext } from '../define.js';
import { ForbiddenError, KeyTakenError, NotFoundError, UnauthorizedError } from '../errors.js';
import {
  keySchema,
  nameSchema,
  descriptionSchema,
} from '../../../shared/hierarchy/createFields.js';
import { firstFreeKey } from './generateKey.js';
import { nextPosition } from './position.js';

/**
 * Space services (docs/spec/03, Hierarchy; card 12). Spaces are
 * the top tenant-level container: Tenant > Space > Project > Book.
 *
 * - `create` is tenant administration (`tenantAdmin`), appends at the end of
 *   the sibling order (`nextPosition`, step 1024) and enforces the key rules
 *   of the card: `a-z0-9-`, 2–32 characters, unique per tenant. The unique
 *   database constraint on (tenant_id, key) covers soft-deleted rows too, so
 *   the application check deliberately ignores `deleted_at` — one answer
 *   (409 `key_taken`) instead of a constraint error surfacing as a 500.
 * - `list` answers exactly the spaces where the caller has ≥ reader
 *   somewhere inside: an space grant, any project or book grant below,
 *   a public book below, or tenant admin (docs/spec/03: roles inherit
 *   downwards only, so visibility never flows upwards from a grant).
 * - `get` and `update` are gated by the engine on the space itself
 *   (`read` / `manage`). A caller who only sees the space in `list`
 *   (grant strictly below) therefore gets 403 on `get` — role resolution
 *   follows spec 03 literally; navigation for such users is the list.
 * - `update` never touches `key` (immutable by schema).
 * - Soft-deleted rows are invisible everywhere; every write stamps
 *   created_by/updated_by/updated_at.
 *
 * Rename/move/reorder/delete arrive generically in card 14b.
 */

const ID_MAX = 64;

/** Role order for "highest grant on one level wins"; `none` is the bottom
 * (mirrors the engine's ROLE_RANK, which is module-private there). */
const ROLE_RANK: Record<ObjectRole, number> = { none: 0, reader: 1, editor: 2, admin: 3 };

// keySchema/nameSchema/descriptionSchema come from the shared module the
// web create dialogs validate with (card F1).
const idSchema = z.string().min(1).max(ID_MAX);

/** An space as the API and the MCP tools see it. */
const spaceSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  position: z.number().int(),
});

/** Grantable object roles, as `get` reports the caller's role. */
const objectRoleSchema = z.enum(['admin', 'editor', 'reader', 'none']);

type SpaceRow = z.infer<typeof spaceSchema>;

/** Requires an identified caller with a selected tenant; same contract as
 * the card 11b/11c services. */
export function requireTenantContext(ctx: ServiceContext, feature: string): { tenantId: string } {
  if (ctx.user === null) {
    // The pipeline pre-check already rejects; this keeps the type honest.
    throw new UnauthorizedError();
  }
  if (ctx.tenantId === null) {
    throw new ForbiddenError(`${feature} requires a selected tenant.`);
  }
  return { tenantId: ctx.tenantId };
}

/** The live (not soft-deleted) space row, or undefined for
 * foreign/unknown/deleted ids — one answer so the response never probes
 * other tenants (card 11b pattern). */
async function liveSpaceRow(
  db: Kysely<Database>,
  tenantId: string,
  id: string,
): Promise<SpaceRow | undefined> {
  const row = await scoped(db, tenantId)
    .selectFrom('spaces')
    .select(['id', 'key', 'name', 'description', 'position'])
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined ? undefined : toSpace(row);
}

function toSpace(row: {
  id: string;
  key: string;
  name: string;
  description: string | null;
  position: number;
}): SpaceRow {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    position: row.position,
  };
}

/**
 * Visibility of the whole hierarchy for one caller (card 12, `list` rules),
 * shared by the space and project services. A fixed set of five
 * queries regardless of row counts — same shape as the engine's
 * `listReadableBookIds`, kept here because the engine only exposes books.
 */
export interface HierarchyVisibility {
  /** Live spaces with ≥ reader somewhere inside (or all, for tenant
   * admins). Includes spaces that are only containers of readable
   * projects/books — the caller can navigate down to the grant. */
  readableSpaceIds: Set<string>;
  /** Live projects readable through a grant on the project itself, on the
   * space above, on a book below, or through a public book. */
  readableProjectIds: Set<string>;
  tenantAdmin: boolean;
}

/** Highest role among the grants of one level; `none` when no grant. */
function highest(roles: readonly ObjectRole[]): ObjectRole {
  let best: ObjectRole = 'none';
  for (const role of roles) {
    if (ROLE_RANK[role] > ROLE_RANK[best]) {
      best = role;
    }
  }
  return best;
}

/**
 * Engine scoring over the levels present on a path, least specific first:
 * the most specific level with any grant wins, and a `none` there restricts
 * (docs/spec/03). Levels without grants are skipped.
 */
function scoreLevels(levels: readonly (readonly ObjectRole[])[]): ObjectRole {
  for (let i = levels.length - 1; i >= 0; i--) {
    if (levels[i]!.length > 0) {
      return highest(levels[i]!);
    }
  }
  return 'none';
}

/** Computes readable space and project ids for the caller of `ctx`. */
export async function computeVisibility(
  ctx: ServiceContext,
  tenantId: string,
): Promise<HierarchyVisibility> {
  const db = scoped(ctx.db, tenantId);
  const [spaceRows, projects, books] = await Promise.all([
    db.selectFrom('spaces').select('id').where('deleted_at', 'is', null).execute(),
    db.selectFrom('projects').select(['id', 'space_id']).where('deleted_at', 'is', null).execute(),
    db
      .selectFrom('books')
      .select(['id', 'project_id', 'is_public'])
      .where('deleted_at', 'is', null)
      .execute(),
  ]);
  const tenantAdmin = ctx.user !== null && ctx.user.tenantRole === 'admin';
  if (tenantAdmin) {
    // Tenant admins have admin on everything in their tenant (spec 03).
    return {
      readableSpaceIds: new Set(spaceRows.map((o) => o.id)),
      readableProjectIds: new Set(projects.map((p) => p.id)),
      tenantAdmin: true,
    };
  }

  // Grants of the caller (user rows plus their group memberships), keyed
  // `${object_type}:${object_id}` like the engine's role cache.
  const grants = new Map<string, ObjectRole[]>();
  if (ctx.user !== null) {
    const groupRows = await db
      .selectFrom('group_members')
      .select('group_id')
      .where('user_id', '=', ctx.user.id)
      .execute();
    const groupIds = groupRows.map((row) => row.group_id);
    const grantRows = await db
      .selectFrom('permissions')
      .select(['object_type', 'object_id', 'role'])
      .where((eb) =>
        eb.or([
          eb.and([eb('principal_type', '=', 'user'), eb('principal_id', '=', ctx.user!.id)]),
          ...(groupIds.length > 0
            ? [eb.and([eb('principal_type', '=', 'group'), eb('principal_id', 'in', groupIds)])]
            : []),
        ]),
      )
      .execute();
    for (const row of grantRows) {
      const key = `${row.object_type}:${row.object_id}`;
      const list = grants.get(key);
      if (list === undefined) {
        grants.set(key, [row.role]);
      } else {
        list.push(row.role);
      }
    }
  }
  const rolesFor = (type: string, id: string): readonly ObjectRole[] =>
    grants.get(`${type}:${id}`) ?? [];

  const booksByProject = new Map<string, { id: string; isPublic: boolean }[]>();
  for (const book of books) {
    const list = booksByProject.get(book.project_id);
    const entry = { id: book.id, isPublic: Boolean(book.is_public) };
    if (list === undefined) {
      booksByProject.set(book.project_id, [entry]);
    } else {
      list.push(entry);
    }
  }

  const readableProjectIds = new Set<string>();
  const readableSpaceIds = new Set<string>();
  for (const project of projects) {
    const orgRoles = rolesFor('space', project.space_id);
    const projectRoles = rolesFor('project', project.id);
    let readable = scoreLevels([orgRoles, projectRoles]) !== 'none';
    if (!readable) {
      // A grant on a book below, or a public book, makes the project visible
      // too (it is the container the caller navigates through).
      for (const book of booksByProject.get(project.id) ?? []) {
        if (
          book.isPublic ||
          scoreLevels([orgRoles, projectRoles, rolesFor('book', book.id)]) !== 'none'
        ) {
          readable = true;
          break;
        }
      }
    }
    if (readable) {
      readableProjectIds.add(project.id);
      readableSpaceIds.add(project.space_id);
    }
  }
  for (const spaceRow of spaceRows) {
    if (scoreLevels([rolesFor('space', spaceRow.id)]) !== 'none') {
      readableSpaceIds.add(spaceRow.id);
    }
  }
  return { readableSpaceIds, readableProjectIds, tenantAdmin };
}

export const spacesCreateService = defineService({
  name: 'spaces.create',
  description:
    'Creates an space in the current tenant. The key is optional: without it the ' +
    'server generates one from the name (slugified, `-2`, `-3` … on conflict within the ' +
    'tenant). An explicit key is lowercase a-z, 0-9 and hyphens, 2-32 characters, and ' +
    'unique per tenant.',
  input: z.object({
    key: keySchema.optional(),
    name: nameSchema,
    description: descriptionSchema.optional(),
  }),
  output: spaceSchema,
  permission: { action: 'tenantAdmin' },
  http: { method: 'POST', path: '/api/spaces' },
  mcp: { tool: 'create_space' },
  handler: async (ctx, { key: requestedKey, name, description }) => {
    const { tenantId } = requireTenantContext(ctx, 'Space administration');
    let key = requestedKey;
    if (key !== undefined) {
      // Duplicate check spans soft-deleted rows on purpose: the unique
      // constraint on (tenant_id, key) covers them too, so a key of a trashed
      // space stays taken (restore/rename arrive with card 14b).
      const duplicate = await scoped(ctx.db, tenantId)
        .selectFrom('spaces')
        .select('id')
        .where('key', '=', key)
        .executeTakeFirst();
      if (duplicate !== undefined) {
        throw new KeyTakenError();
      }
    } else {
      // No key in the input: the server generates one from the name
      // (spec 10 §2). The taken set covers soft-deleted rows for the same
      // reason the duplicate check above does.
      const takenRows = await scoped(ctx.db, tenantId).selectFrom('spaces').select('key').execute();
      key = firstFreeKey(name, 'space', new Set(takenRows.map((row) => row.key)));
    }
    const siblings = await scoped(ctx.db, tenantId)
      .selectFrom('spaces')
      .select('position')
      .where('deleted_at', 'is', null)
      .execute();
    const position = nextPosition(siblings.map((row) => row.position));
    const id = newId();
    const now = ctx.now().getTime();
    const createdBy = ctx.user!.id;
    await scoped(ctx.db, tenantId)
      .insertInto('spaces', {
        id,
        key,
        name,
        description: description ?? null,
        position,
        created_at: now,
        updated_at: now,
        created_by: createdBy,
        updated_by: createdBy,
      })
      .execute();
    return { id, key, name, description: description ?? null, position };
  },
});

export const spacesListService = defineService({
  name: 'spaces.list',
  description:
    'Lists the spaces of the current tenant the caller can see, ordered by their sibling position.',
  input: z.object({}),
  output: z.object({ spaces: z.array(spaceSchema) }),
  // Visibility is per row and cannot be expressed as one object permission;
  // the handler filters with the engine's scoring rules (card 12). Anonymous
  // callers cannot reach this route at all: without a session or token there
  // is no tenant context to list (docs/spec/03).
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/spaces' },
  mcp: { tool: 'list_spaces' },
  handler: async (ctx) => {
    const { tenantId } = requireTenantContext(ctx, 'Listing spaces');
    const { readableSpaceIds } = await computeVisibility(ctx, tenantId);
    if (readableSpaceIds.size === 0) {
      return { spaces: [] };
    }
    const rows = await scoped(ctx.db, tenantId)
      .selectFrom('spaces')
      .select(['id', 'key', 'name', 'description', 'position'])
      .where('deleted_at', 'is', null)
      .where('id', 'in', [...readableSpaceIds])
      .orderBy('position')
      .orderBy('id')
      .execute();
    return { spaces: rows.map(toSpace) };
  },
});

export const spacesGetService = defineService({
  name: 'spaces.get',
  description: "Reads one space of the current tenant, including the caller's effective role.",
  input: z.object({ id: idSchema }),
  output: spaceSchema.extend({ role: objectRoleSchema }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'space', id: input.id }),
  },
  http: { method: 'GET', path: '/api/spaces/:id' },
  mcp: { tool: 'get_space' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Reading spaces');
    const space = await liveSpaceRow(ctx.db, tenantId, id);
    if (space === undefined) {
      throw new NotFoundError();
    }
    // The checker already resolved and cached this key; no new queries.
    const role = await effectiveRole(ctx, { type: 'space', id });
    return { ...space, role };
  },
});

export const spacesUpdateService = defineService({
  name: 'spaces.update',
  description: 'Updates the name and/or description of an space. The key is immutable.',
  input: z
    .object({
      id: idSchema,
      name: nameSchema.optional(),
      // Explicit null clears the description.
      description: descriptionSchema.nullable().optional(),
    })
    .refine((input) => input.name !== undefined || input.description !== undefined, {
      message: 'Provide at least one of name or description',
    }),
  output: spaceSchema,
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'space', id: input.id }),
  },
  http: { method: 'PATCH', path: '/api/spaces/:id' },
  mcp: { tool: 'update_space' },
  handler: async (ctx, { id, name, description }) => {
    const { tenantId } = requireTenantContext(ctx, 'Updating spaces');
    // `manage` deliberately passes on soft-deleted rows (engine allowDeleted,
    // needed for the later restore services), so the row check here is what
    // keeps deleted spaces invisible to this service.
    const space = await liveSpaceRow(ctx.db, tenantId, id);
    if (space === undefined) {
      throw new NotFoundError();
    }
    const patch: {
      name?: string;
      description?: string | null;
      updated_at: number;
      updated_by: string;
    } = { updated_at: ctx.now().getTime(), updated_by: ctx.user!.id };
    if (name !== undefined) {
      patch.name = name;
    }
    if (description !== undefined) {
      patch.description = description;
    }
    await scoped(ctx.db, tenantId).updateTable('spaces').set(patch).where('id', '=', id).execute();
    return {
      ...space,
      name: name ?? space.name,
      description: description === undefined ? space.description : description,
    };
  },
});

/** Space services registered with every instance. */
export const spaceServices = [
  spacesCreateService,
  spacesListService,
  spacesGetService,
  spacesUpdateService,
];
