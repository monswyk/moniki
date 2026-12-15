import { z } from 'zod';
import { DEFAULT_TENANT_KEY } from '../../auth/bootstrap.js';
import { scoped } from '../../db/repositories/scoped.js';
import { newId } from '../../db/util.js';
import { defineService, type ServiceContext } from '../define.js';
import { ConflictError, KeyTakenError, NotFoundError, UnauthorizedError } from '../errors.js';
import {
  hashInvitationToken,
  INVITATION_TTL_MS,
  newInvitationToken,
} from '../invitations/invitations.js';

/**
 * Tenant administration for the instance administrator (card U13,
 * docs/spec/03 §Tenants): list, create (with the first administrator's
 * invitation), disable and re-enable tenants. Every service guards with the
 * `instanceAdmin` action; tenant members never reach these paths.
 *
 * Instance-wide table exception (docs/rules/hermes-rules.md g): `tenants` *is*
 * the tenancy — it has no `tenant_id` column to filter with — and the member
 * count aggregates `tenant_members` across all tenants on purpose, mirroring
 * the documented exception of `listTenantMemberships()` in auth/services.ts.
 * The only tenant-scoped write here (the U11 invitation of the freshly
 * created tenant) still goes through `scoped()`.
 *
 * Disabling keeps all data (docs/spec/03): members simply lose access,
 * because login already excludes disabled tenants
 * (`listTenantMemberships()` filters `tenants.status = 'active'`) and tenant
 * selection rejects them (auth `selectTenant`). No auth code changes needed.
 */

const SLUG_PATTERN = /^[a-z0-9-]{2,40}$/;
const NAME_MAX = 80;

/** Epoch millis -> ISO string (same API shape as the other services). */
function iso(ms: number): string {
  return new Date(ms).toISOString();
}

const isoString = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

const tenantStatusSchema = z.enum(['active', 'disabled']);

const tenantSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  status: tenantStatusSchema,
  createdAt: isoString,
});

interface TenantRow {
  id: string;
  key: string;
  name: string;
  status: string;
  created_at: number;
}

function tenantSummary(row: TenantRow): z.infer<typeof tenantSummarySchema> {
  return {
    id: row.id,
    name: row.name,
    slug: row.key,
    status: row.status === 'disabled' ? 'disabled' : 'active',
    createdAt: iso(row.created_at),
  };
}

/** Looks a tenant up by its slug (the public `tenants.key`). */
async function findTenantBySlug(ctx: ServiceContext, slug: string): Promise<TenantRow> {
  const row = await ctx.db
    .selectFrom('tenants')
    .select(['id', 'key', 'name', 'status', 'created_at'])
    .where('key', '=', slug)
    .executeTakeFirst();
  if (row === undefined) {
    throw new NotFoundError('No tenant with this short name exists.');
  }
  return row;
}

export const tenantsListService = defineService({
  name: 'tenants.list',
  description:
    'List all tenants of the instance with name, short name, member count, status and creation date. Instance administrators only.',
  permission: { action: 'instanceAdmin' },
  http: { method: 'GET', path: '/api/admin/tenants' },
  mcp: { tool: 'list_tenants' },
  input: z.object({}).strict(),
  output: z.object({
    tenants: z.array(tenantSummarySchema.extend({ memberCount: z.number().int().nonnegative() })),
  }),
  handler: async (ctx) => {
    // Instance-wide on purpose (see the file header): every tenant and its
    // member count, ordered by short name like the tenant picker does.
    const rows = await ctx.db
      .selectFrom('tenants')
      .leftJoin('tenant_members', 'tenant_members.tenant_id', 'tenants.id')
      .select(['tenants.id', 'tenants.key', 'tenants.name', 'tenants.status', 'tenants.created_at'])
      .select((eb) => eb.fn.count('tenant_members.id').as('member_count'))
      .groupBy([
        'tenants.id',
        'tenants.key',
        'tenants.name',
        'tenants.status',
        'tenants.created_at',
      ])
      .orderBy('tenants.key')
      .execute();
    return {
      tenants: rows.map((row) => ({
        ...tenantSummary(row),
        memberCount: Number(row.member_count),
      })),
    };
  },
});

export const tenantsCreateService = defineService({
  name: 'tenants.create',
  description:
    'Create a tenant and invite its first administrator with the tenant-admin role. Returns the one-time invitation link exactly once. Instance administrators only.',
  permission: { action: 'instanceAdmin' },
  http: { method: 'POST', path: '/api/admin/tenants' },
  mcp: { tool: 'create_tenant' },
  input: z.object({
    name: z.string().trim().min(1).max(NAME_MAX),
    slug: z.string().regex(SLUG_PATTERN, {
      message: 'Lowercase letters, digits and hyphens, 2 to 40 characters.',
    }),
    adminEmail: z.string().trim().toLowerCase().pipe(z.email()),
  }),
  output: z.object({
    tenant: tenantSummarySchema.extend({ memberCount: z.number().int().nonnegative() }),
    invitation: z.object({
      id: z.string(),
      email: z.email(),
      role: z.enum(['admin', 'user']),
      url: z.string().url(),
      expiresAt: isoString,
    }),
  }),
  handler: async (ctx, { name, slug, adminEmail }) => {
    if (ctx.user === null) {
      throw new UnauthorizedError();
    }
    const existing = await ctx.db
      .selectFrom('tenants')
      .select('id')
      .where('key', '=', slug)
      .limit(1)
      .executeTakeFirst();
    if (existing !== undefined) {
      // The `tenants_key_unique` constraint backstops a concurrent insert.
      throw new KeyTakenError(`The short name "${slug}" is already used by a tenant.`);
    }
    const ts = ctx.now().getTime();
    const tenantId = newId();
    // Instance-wide table — `scoped()` has nothing to add here (see header).
    await ctx.db
      .insertInto('tenants')
      .values({
        id: tenantId,
        key: slug,
        name,
        status: 'active',
        accent_color: null,
        created_at: ts,
        updated_at: ts,
      })
      .execute();
    // The first administrator arrives the U11 way: an invitation with the
    // tenant-admin role, never a silently created account.
    const token = newInvitationToken();
    const expiresAt = ts + INVITATION_TTL_MS;
    const invitationId = newId();
    await scoped(ctx.db, tenantId)
      .insertInto('invitations', {
        id: invitationId,
        email: adminEmail,
        role: 'admin',
        token_hash: hashInvitationToken(token),
        invited_by: ctx.user.id,
        expires_at: expiresAt,
        created_at: ts,
      })
      .execute();
    return {
      tenant: { ...tenantSummary(rowShape(tenantId, name, slug, ts)), memberCount: 0 },
      invitation: {
        id: invitationId,
        email: adminEmail,
        role: 'admin' as const,
        url: `${ctx.runtime.baseUrl}/invite/${token}`,
        expiresAt: iso(expiresAt),
      },
    };
  },
});

function rowShape(id: string, name: string, key: string, createdAt: number): TenantRow {
  return { id, key, name, status: 'active', created_at: createdAt };
}

/** Shared by disable and enable: flip the status, keep all data. */
async function setTenantStatus(
  ctx: ServiceContext,
  tenant: TenantRow,
  status: 'active' | 'disabled',
): Promise<z.infer<typeof tenantSummarySchema>> {
  if (tenant.status !== status) {
    // Instance-wide table (see file header). Disabling keeps every row of the
    // tenant (docs/spec/03) — only the status flag changes.
    await ctx.db
      .updateTable('tenants')
      .set({ status, updated_at: ctx.now().getTime() })
      .where('id', '=', tenant.id)
      .execute();
  }
  return tenantSummary({ ...tenant, status });
}

export const tenantsDisableService = defineService({
  name: 'tenants.disable',
  description:
    'Disable a tenant: its members can no longer log in to it, all data is kept. The default tenant cannot be disabled. Instance administrators only.',
  permission: { action: 'instanceAdmin' },
  http: { method: 'POST', path: '/api/admin/tenants/:slug/disable' },
  mcp: { tool: 'disable_tenant' },
  input: z.object({ slug: z.string().min(1).max(50) }).strict(),
  output: tenantSummarySchema,
  handler: async (ctx, { slug }) => {
    const tenant = await findTenantBySlug(ctx, slug);
    if (tenant.key === DEFAULT_TENANT_KEY) {
      throw new ConflictError('The default tenant cannot be disabled.');
    }
    return setTenantStatus(ctx, tenant, 'disabled');
  },
});

export const tenantsEnableService = defineService({
  name: 'tenants.enable',
  description:
    'Re-enable a disabled tenant so its members can log in again. Instance administrators only.',
  permission: { action: 'instanceAdmin' },
  http: { method: 'POST', path: '/api/admin/tenants/:slug/enable' },
  mcp: { tool: 'enable_tenant' },
  input: z.object({ slug: z.string().min(1).max(50) }).strict(),
  output: tenantSummarySchema,
  handler: async (ctx, { slug }) => {
    const tenant = await findTenantBySlug(ctx, slug);
    return setTenantStatus(ctx, tenant, 'active');
  },
});

/** All tenant services (card U13). */
export const tenantServices = [
  tenantsListService,
  tenantsCreateService,
  tenantsDisableService,
  tenantsEnableService,
];
