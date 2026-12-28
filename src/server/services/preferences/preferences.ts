import { z } from 'zod';
import {
  effectivePreferencesSchema,
  mergeDefined,
  parseStoredJson,
  preferencesPatchSchema,
  preferencesSchema,
  resolveEffectivePreferences,
  tenantSettingsSchema,
  type Preferences,
  type TenantSettings,
} from '../../../shared/preferences/schema.js';
import { scoped } from '../../db/repositories/scoped.js';
import { defineService, type ServiceContext } from '../define.js';
import { ForbiddenError, UnauthorizedError } from '../errors.js';

/**
 * Preference services (card U3, docs/spec/design/README.md §Themes/§Font
 * combinations). `preferences.*` address the caller's own row in
 * `user_preferences` — like `account.update` the user id comes from the
 * authenticated context, no tenant filter exists or applies (the
 * `tenant_id` column is provenance only). `tenantSettings.*` are tenant
 * data: every access goes through `scoped()`, updates require `tenantAdmin`.
 *
 * PUT merges the given keys over the stored JSON (absent keys keep their
 * value); there is no way to delete a single stored key yet — an open point
 * for the settings cards. The output always carries the raw layers plus the
 * effective values (user → tenant default → built-in).
 */

function requireUser(ctx: ServiceContext): { userId: string } {
  if (ctx.user === null) {
    // The pipeline pre-check already rejects; this keeps the type honest.
    throw new UnauthorizedError();
  }
  return { userId: ctx.user.id };
}

function requireTenantId(ctx: ServiceContext): { tenantId: string } {
  if (ctx.tenantId === null) {
    throw new ForbiddenError('Tenant settings require a selected tenant.');
  }
  return { tenantId: ctx.tenantId };
}

/** Stored preferences of `userId`, `{}` when the row or a key is missing. */
async function readUserPreferences(ctx: ServiceContext, userId: string): Promise<Preferences> {
  const row = await ctx.db
    .selectFrom('user_preferences')
    .select('prefs')
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return parseStoredJson(preferencesSchema, row?.prefs ?? null);
}

/** Stored tenant defaults of the context tenant; `{}` without a tenant. */
async function readTenantSettings(ctx: ServiceContext): Promise<TenantSettings> {
  if (ctx.tenantId === null) {
    return {};
  }
  const row = await scoped(ctx.db, ctx.tenantId)
    .selectFrom('tenant_settings')
    .select('settings')
    .executeTakeFirst();
  return parseStoredJson(tenantSettingsSchema, row?.settings ?? null);
}

/** The full answer of both preferences services: raw layers + effective. */
const preferencesResponse = z.object({
  preferences: preferencesSchema,
  tenantSettings: tenantSettingsSchema,
  effective: effectivePreferencesSchema,
});

async function preferencesResponseFor(
  ctx: ServiceContext,
  userId: string,
): Promise<z.infer<typeof preferencesResponse>> {
  const preferences = await readUserPreferences(ctx, userId);
  const tenantSettings = await readTenantSettings(ctx);
  return {
    preferences,
    tenantSettings,
    effective: resolveEffectivePreferences(preferences, tenantSettings),
  };
}

export const preferencesGetService = defineService({
  name: 'preferences.get',
  description:
    'Reads the caller preferences (theme, follow-system, font) with the tenant defaults and the effective values.',
  input: z.object({}),
  output: preferencesResponse,
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/me/preferences' },
  mcp: { tool: 'get_preferences' },
  handler: async (ctx) => {
    const { userId } = requireUser(ctx);
    return preferencesResponseFor(ctx, userId);
  },
});

export const preferencesUpdateService = defineService({
  name: 'preferences.update',
  description:
    'Updates the caller own theme/follow-system/font choices; given keys are merged over the stored ones. Returns the raw layers and the effective values.',
  /** Updates the caller own theme/follow-system/font choices; given keys are
   * merged over the stored ones, `null` deletes a key again (falls through
   * to the tenant default). Returns the raw layers and the effective values. */
  input: preferencesPatchSchema,
  output: preferencesResponse,
  permission: { action: 'authenticated' },
  http: { method: 'PUT', path: '/api/me/preferences' },
  mcp: { tool: 'update_preferences' },
  handler: async (ctx, patch) => {
    const { userId } = requireUser(ctx);
    const stored = await readUserPreferences(ctx, userId);
    // `null` values delete the stored key (card E2: "use the default");
    // the parse keeps `merged` honestly a full `Preferences` again.
    const merged = preferencesSchema.parse(mergeDefined(stored, patch));
    const prefs = JSON.stringify(merged);
    const updated = await ctx.db
      .updateTable('user_preferences')
      .set({ prefs, tenant_id: ctx.tenantId, updated_at: ctx.now().getTime() })
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) === 0) {
      await ctx.db
        .insertInto('user_preferences')
        .values({
          user_id: userId,
          tenant_id: ctx.tenantId,
          prefs,
          updated_at: ctx.now().getTime(),
        })
        .execute();
    }
    const tenantSettings = await readTenantSettings(ctx);
    return {
      preferences: merged,
      tenantSettings,
      effective: resolveEffectivePreferences(merged, tenantSettings),
    };
  },
});

export const tenantSettingsGetService = defineService({
  name: 'tenantSettings.get',
  description: 'Reads the tenant default theme/follow-system/font set by tenant admins.',
  input: z.object({}),
  output: z.object({
    settings: tenantSettingsSchema,
    // The MCP page renders its switch knowing the instance layer (MCP_ENABLED)
    // without the instance-admin-only system.instance service (card F7).
    instanceMcpEnabled: z.boolean(),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/tenant/settings' },
  mcp: { tool: 'get_tenant_settings' },
  handler: async (ctx) => {
    requireUser(ctx);
    requireTenantId(ctx);
    return {
      settings: await readTenantSettings(ctx),
      instanceMcpEnabled: ctx.runtime?.mcpEnabled ?? false,
    };
  },
});

export const tenantSettingsUpdateService = defineService({
  name: 'tenantSettings.update',
  description:
    'Tenant admin: updates the tenant default theme/follow-system/font and the tenant MCP switch (mcpEnabled, default true); given keys are merged over the stored ones.',
  input: tenantSettingsSchema,
  output: z.object({
    settings: tenantSettingsSchema,
    // The MCP page renders its switch knowing the instance layer (MCP_ENABLED)
    // without the instance-admin-only system.instance service (card F7).
    instanceMcpEnabled: z.boolean(),
  }),
  permission: { action: 'tenantAdmin' },
  http: { method: 'PUT', path: '/api/tenant/settings' },
  mcp: { tool: 'update_tenant_settings' },
  handler: async (ctx, patch) => {
    requireUser(ctx);
    const { tenantId } = requireTenantId(ctx);
    const stored = await readTenantSettings(ctx);
    const merged = mergeDefined(stored, patch);
    const settings = JSON.stringify(merged);
    const existing = await scoped(ctx.db, tenantId)
      .selectFrom('tenant_settings')
      .select('tenant_id')
      .executeTakeFirst();
    if (existing === undefined) {
      await scoped(ctx.db, tenantId)
        .insertInto('tenant_settings', {
          tenant_id: tenantId,
          settings,
          updated_at: ctx.now().getTime(),
        })
        .execute();
    } else {
      await scoped(ctx.db, tenantId)
        .updateTable('tenant_settings')
        .set({ settings, updated_at: ctx.now().getTime() })
        .execute();
    }
    return { settings: merged, instanceMcpEnabled: ctx.runtime?.mcpEnabled ?? false };
  },
});

/** Preference services registered with every instance. */
export const preferencesServices = [
  preferencesGetService,
  preferencesUpdateService,
  tenantSettingsGetService,
  tenantSettingsUpdateService,
];
