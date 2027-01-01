import { z } from 'zod';
import {
  mcpEnabledFor,
  parseStoredJson,
  tenantSettingsSchema,
} from '../../shared/preferences/schema.js';
import { tokenServices } from '../auth/token-services.js';
import { authServices } from '../auth/services.js';
import { scoped } from '../db/repositories/scoped.js';
import {
  databaseConnected,
  databaseProduct,
  databaseServerVersion,
  memoryLimitBytes,
} from '../instance-info.js';
import { stackGroups } from '../stack-manifest.js';
import { commit, version } from '../version.js';
import { DEFAULT_SOURCE_URL } from '../config.js';
import { adminGroupServices } from './admin/groups.js';
import { adminUserServices } from './admin/users.js';
import { accountServices } from './account/account.js';
import { bookServices } from './content/books.js';
import { chapterServices } from './content/chapters.js';
import { pageContentServices } from './content/page-content.js';
import { pageServices } from './content/pages.js';
import { treeServices } from './content/tree.js';
import { transferServices } from './transfers.js';
import { defineService, type AnyServiceDefinition, type ServiceContext } from './define.js';
import { diagramServices } from './diagrams/validate.js';
import { pageDiagramServices } from './diagrams/page-diagrams.js';
import { invitationServices } from './invitations/invitations.js';
import { languageServices } from './languages/languages.js';
import { preferencesServices } from './preferences/preferences.js';
import { spaceServices } from './hierarchy/spaces.js';
import { nodeServices } from './hierarchy/nodes.js';
import { vaultLevelServices } from './vaults/vaults.js';
import { vaultNodeServices } from './vaults/nodes.js';
import { vaultLiveServices } from './vaults/live.js';
import { vaultVersionServices } from './vaults/versions.js';
import { vaultLinkServices } from './vaults/links.js';
import { vaultAttachmentServices } from './vaults/attachments.js';
import { vaultTrashServices } from './vaults/trash.js';
import { vaultAgentServices } from './vaults/agent-tools.js';
import { vaultArchiveImportServices } from './vaults/archive-import.js';
import { vaultMirrorServices } from './vaults/mirror.js';
import { vaultArchiveExportServices } from './vaults/archive-export.js';
import { vaultOverviewServices } from './vaults/overview.js';
import { projectServices } from './hierarchy/projects.js';
import { permissionServices } from './permissions/permissions.js';
import { tenantServices } from './tenants/tenants.js';
import { versionServices } from './versions/versions.js';

/**
 * Sample service that proves the pipeline end to end: one definition yields
 * the REST route and the MCP tool registration, with a public permission.
 */
export const systemInfoService = defineService({
  name: 'system.info',
  description: 'Report the running Moniki version and build commit.',
  input: z.object({}),
  output: z.object({
    version: z.string(),
    commit: z.string(),
    /** Source address behind the footer link (SOURCE_URL, card L1). */
    sourceUrl: z.string(),
  }),
  permission: { action: 'public' },
  http: { method: 'GET', path: '/api/system/info' },
  mcp: { tool: 'system_info' },
  handler: async (ctx) => ({
    version,
    commit,
    sourceUrl: ctx.runtime?.sourceUrl ?? DEFAULT_SOURCE_URL,
  }),
});

/** Moniki's own license identifier (card L1; shown next to the version). */
const MONIKI_LICENSE = 'AGPL-3.0-only';

const stackComponentSchema = z.object({
  /** npm package the version and license were read from. */
  package: z.string(),
  /** Display name exactly as in About.dc.html. */
  name: z.string(),
  /** i18n key of the purpose line, resolved by the About page (card F6). */
  purposeKey: z.string(),
  version: z.string(),
  license: z.string().nullable(),
});

const stackGroupSchema = z.object({
  /** server|web|editor|build; the UI maps the id to a section title. */
  id: z.string(),
  components: z.array(stackComponentSchema),
});

/**
 * Everything the Settings > About page shows to every signed-in user:
 * identity plus the stack manifest collected at build time (card F5,
 * docs/spec/01 "About"). system.info stays untouched for the footer.
 */
export const systemAboutService = defineService({
  name: 'system.about',
  description: 'Report version, license, source URL and the build-time stack manifest.',
  input: z.object({}),
  output: z.object({
    version: z.string(),
    license: z.string(),
    /** Source address behind the "Source on GitHub" link (SOURCE_URL). */
    repositoryUrl: z.string(),
    groups: z.array(stackGroupSchema),
  }),
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/system/about' },
  mcp: { tool: 'system_about' },
  handler: async (ctx) => ({
    version,
    license: MONIKI_LICENSE,
    repositoryUrl: ctx.runtime?.sourceUrl ?? DEFAULT_SOURCE_URL,
    groups: stackGroups().map((group) => ({
      id: group.id,
      components: group.components.map((component) => ({ ...component })),
    })),
  }),
});

/** Tenant MCP switch for the current tenant; null without a tenant and null
 * when the settings row cannot be read — a failing part never fails the
 * whole answer (card F5 point 5). Mirrors the MCP route's default-on rule. */
async function tenantMcpState(ctx: ServiceContext): Promise<boolean | null> {
  if (ctx.tenantId === null) {
    return null;
  }
  try {
    const row = await scoped(ctx.db, ctx.tenantId)
      .selectFrom('tenant_settings')
      .select('settings')
      .executeTakeFirst();
    return mcpEnabledFor(parseStoredJson(tenantSettingsSchema, row?.settings ?? null));
  } catch {
    return null;
  }
}

/**
 * Live instance facts for the About page, instance admins only (docs/spec/01
 * "About", card F5). Every value is best-effort: a failing probe yields null
 * (or a falsy state) instead of an error for the whole answer. The answer
 * carries no host names, addresses, database names, user names or
 * environment values — only these whitelisted fields.
 */
export const systemInstanceService = defineService({
  name: 'system.instance',
  description: 'Report Node.js version, database, memory, uptime and MCP state.',
  input: z.object({}),
  output: z.object({
    /** process.version, e.g. "v24.1.0". */
    nodeVersion: z.string(),
    database: z.object({
      product: z.string(),
      /** Server/library version per dialect; null when unknown or failing. */
      serverVersion: z.string().nullable(),
      /** True while a trivial query completes within the probe budget. */
      connected: z.boolean(),
    }),
    memory: z.object({
      rssBytes: z.number(),
      /** Container limit from cgroup v2/v1; null when unlimited/unreadable. */
      limitBytes: z.number().nullable(),
    }),
    /** Seconds since process start. */
    uptimeSeconds: z.number(),
    mcp: z.object({
      /** Instance switch MCP_ENABLED. */
      instanceEnabled: z.boolean(),
      /** Tenant switch of the current tenant; null without a tenant. */
      tenantEnabled: z.boolean().nullable(),
    }),
  }),
  permission: { action: 'instanceAdmin' },
  http: { method: 'GET', path: '/api/system/instance' },
  mcp: { tool: 'system_instance' },
  handler: async (ctx) => {
    const kind = ctx.runtime?.databaseKind ?? '';
    const [connected, serverVersion, tenantEnabled] = await Promise.all([
      databaseConnected(ctx.db),
      databaseServerVersion(ctx.db, kind),
      tenantMcpState(ctx),
    ]);
    return {
      nodeVersion: process.version,
      database: { product: databaseProduct(kind), serverVersion, connected },
      memory: { rssBytes: process.memoryUsage().rss, limitBytes: memoryLimitBytes() },
      uptimeSeconds: process.uptime(),
      mcp: { instanceEnabled: ctx.runtime?.mcpEnabled ?? false, tenantEnabled },
    };
  },
});

/** Services every Moniki instance registers; domain services join as cards land. */
export const coreServices: readonly AnyServiceDefinition[] = [
  systemInfoService,
  systemAboutService,
  systemInstanceService,
  ...authServices,
  ...tokenServices,
  ...adminUserServices,
  ...adminGroupServices,
  ...permissionServices,
  ...spaceServices,
  ...projectServices,
  ...nodeServices,
  ...bookServices,
  ...chapterServices,
  ...pageServices,
  ...pageContentServices,
  ...diagramServices,
  ...pageDiagramServices,
  ...treeServices,
  ...transferServices,
  ...accountServices,
  ...versionServices,
  ...preferencesServices,
  ...invitationServices,
  ...tenantServices,
  ...languageServices,
  ...vaultLevelServices,
  ...vaultNodeServices,
  ...vaultLiveServices,
  ...vaultVersionServices,
  ...vaultLinkServices,
  ...vaultAttachmentServices,
  ...vaultTrashServices,
  ...vaultMirrorServices,
  ...vaultAgentServices,
  ...vaultArchiveImportServices,
  ...vaultArchiveExportServices,
  ...vaultOverviewServices,
];
