import { z } from 'zod';
import type { Kysely } from 'kysely';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import { effectiveRole } from '../../permissions/engine.js';
import { defineService } from '../define.js';
import { KeyTakenError, NotFoundError } from '../errors.js';
import {
  keySchema,
  nameSchema,
  descriptionSchema,
} from '../../../shared/hierarchy/createFields.js';
import { firstFreeKey } from './generateKey.js';
import { nextPosition } from './position.js';
import { computeVisibility, requireTenantContext } from './organizations.js';

/**
 * Project services (docs/spec/03, Hierarchy; card 12). Projects live inside
 * an organization: Organization > Project > Book. The four services mirror
 * `organizations.*`: same key rules (unique per organization instead of per
 * tenant), same soft-delete invisibility, same audit stamps.
 *
 * - `create` is gated by `manage` on the parent organization (card 12), so
 *   tenant admins and organization admins can create; the handler then also
 *   rejects a soft-deleted organization with 404 — the engine deliberately
 *   lets `manage` through on deleted rows for the future restore services.
 * - `list` filters by readability with the shared `computeVisibility` model:
 *   a project is listed when the caller has ≥ reader on it, on its
 *   organization, on a book below, or when a public book sits below.
 * - `get`/`update` are gated on the project itself (`read`/`manage`).
 * - `key` is immutable; rename/move/reorder/delete arrive in card 14b.
 */

const ID_MAX = 64;

// keySchema/nameSchema/descriptionSchema come from the shared module the
// web create dialogs validate with (card F1).
const idSchema = z.string().min(1).max(ID_MAX);

/** A project as the API and the MCP tools see it. */
const projectSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  position: z.number().int(),
});

const objectRoleSchema = z.enum(['admin', 'editor', 'reader', 'none']);

type ProjectRow = z.infer<typeof projectSchema>;

function toProject(row: {
  id: string;
  organization_id: string;
  key: string;
  name: string;
  description: string | null;
  position: number;
}): ProjectRow {
  return {
    id: row.id,
    organizationId: row.organization_id,
    key: row.key,
    name: row.name,
    description: row.description,
    position: row.position,
  };
}

/** The live project row, or undefined for foreign/unknown/deleted ids. */
async function liveProjectRow(
  db: Kysely<Database>,
  tenantId: string,
  id: string,
): Promise<ProjectRow | undefined> {
  const row = await scoped(db, tenantId)
    .selectFrom('projects')
    .select(['id', 'organization_id', 'key', 'name', 'description', 'position'])
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row === undefined ? undefined : toProject(row);
}

/** The live organization row (existence + name fields are not needed by the
 * handlers, only the 404 distinction against soft-deleted). */
async function requireLiveOrganization(
  db: Kysely<Database>,
  tenantId: string,
  organizationId: string,
): Promise<void> {
  const found = await scoped(db, tenantId)
    .selectFrom('organizations')
    .select('id')
    .where('id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (found === undefined) {
    throw new NotFoundError();
  }
}

export const projectsCreateService = defineService({
  name: 'projects.create',
  description:
    'Creates a project inside an organization. The key is optional: without it the server ' +
    'generates one from the name (slugified, `-2`, `-3` … on conflict within the ' +
    'organization). An explicit key is lowercase a-z, 0-9 and hyphens, 2-32 characters, ' +
    'and unique per organization. Requires manage on the organization.',
  input: z.object({
    orgId: idSchema,
    key: keySchema.optional(),
    name: nameSchema,
    description: descriptionSchema.optional(),
  }),
  output: projectSchema,
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'organization', id: input.orgId }),
  },
  http: { method: 'POST', path: '/api/organizations/:orgId/projects' },
  mcp: { tool: 'create_project' },
  handler: async (ctx, { orgId, key: requestedKey, name, description }) => {
    const { tenantId } = requireTenantContext(ctx, 'Project administration');
    // `manage` allowDeleted semantics make soft-deleted organizations pass
    // the checker, so the handler enforces visibility here.
    await requireLiveOrganization(ctx.db, tenantId, orgId);
    let key = requestedKey;
    if (key !== undefined) {
      // Duplicate check spans soft-deleted rows on purpose: the unique
      // constraint on (tenant_id, organization_id, key) covers them too.
      const duplicate = await scoped(ctx.db, tenantId)
        .selectFrom('projects')
        .select('id')
        .where('organization_id', '=', orgId)
        .where('key', '=', key)
        .executeTakeFirst();
      if (duplicate !== undefined) {
        throw new KeyTakenError();
      }
    } else {
      // No key in the input: the server generates one from the name
      // (spec 10 §2). The taken set covers soft-deleted rows for the same
      // reason the duplicate check above does.
      const takenRows = await scoped(ctx.db, tenantId)
        .selectFrom('projects')
        .select('key')
        .where('organization_id', '=', orgId)
        .execute();
      key = firstFreeKey(name, 'project', new Set(takenRows.map((row) => row.key)));
    }
    const siblings = await scoped(ctx.db, tenantId)
      .selectFrom('projects')
      .select('position')
      .where('organization_id', '=', orgId)
      .where('deleted_at', 'is', null)
      .execute();
    const position = nextPosition(siblings.map((row) => row.position));
    const id = newId();
    const now = ctx.now().getTime();
    const createdBy = ctx.user!.id;
    await scoped(ctx.db, tenantId)
      .insertInto('projects', {
        id,
        organization_id: orgId,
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
    return {
      id,
      organizationId: orgId,
      key,
      name,
      description: description ?? null,
      position,
    };
  },
});

export const projectsListService = defineService({
  name: 'projects.list',
  description: 'Lists the readable projects of an organization, ordered by their sibling position.',
  input: z.object({ orgId: idSchema }),
  output: z.object({ projects: z.array(projectSchema) }),
  // Per-row visibility filter, same as `organizations.list`; the
  // organization itself needs no separate existence check for readable
  // projects — without a live organization none can exist.
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/organizations/:orgId/projects' },
  mcp: { tool: 'list_projects' },
  handler: async (ctx, { orgId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Listing projects');
    // A foreign or unknown organization answers 404 like the other services
    // of this path prefix; a soft-deleted one is invisible as well.
    await requireLiveOrganization(ctx.db, tenantId, orgId);
    const { readableProjectIds } = await computeVisibility(ctx, tenantId);
    if (readableProjectIds.size === 0) {
      return { projects: [] };
    }
    const rows = await scoped(ctx.db, tenantId)
      .selectFrom('projects')
      .select(['id', 'organization_id', 'key', 'name', 'description', 'position'])
      .where('deleted_at', 'is', null)
      .where('organization_id', '=', orgId)
      .where('id', 'in', [...readableProjectIds])
      .orderBy('position')
      .orderBy('id')
      .execute();
    return { projects: rows.map(toProject) };
  },
});

export const projectsGetService = defineService({
  name: 'projects.get',
  description: "Reads one project, including the caller's effective role on it.",
  input: z.object({ id: idSchema }),
  output: projectSchema.extend({ role: objectRoleSchema }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'project', id: input.id }),
  },
  http: { method: 'GET', path: '/api/projects/:id' },
  mcp: { tool: 'get_project' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Reading projects');
    const project = await liveProjectRow(ctx.db, tenantId, id);
    if (project === undefined) {
      throw new NotFoundError();
    }
    // Cached from the checker's `read` resolution; no new queries.
    const role = await effectiveRole(ctx, { type: 'project', id });
    return { ...project, role };
  },
});

export const projectsUpdateService = defineService({
  name: 'projects.update',
  description: 'Updates the name and/or description of a project. The key is immutable.',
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
  output: projectSchema,
  permission: {
    action: 'manage',
    object: (input) => ({ type: 'project', id: input.id }),
  },
  http: { method: 'PATCH', path: '/api/projects/:id' },
  mcp: { tool: 'update_project' },
  handler: async (ctx, { id, name, description }) => {
    const { tenantId } = requireTenantContext(ctx, 'Updating projects');
    // Deleted rows pass the engine's `manage` (allowDeleted) but are
    // invisible to this service.
    const project = await liveProjectRow(ctx.db, tenantId, id);
    if (project === undefined) {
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
    await scoped(ctx.db, tenantId)
      .updateTable('projects')
      .set(patch)
      .where('id', '=', id)
      .execute();
    return {
      ...project,
      name: name ?? project.name,
      description: description === undefined ? project.description : description,
    };
  },
});

/** Project services registered with every instance. */
export const projectServices = [
  projectsCreateService,
  projectsListService,
  projectsGetService,
  projectsUpdateService,
];
