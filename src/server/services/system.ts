import { z } from 'zod';
import { tokenServices } from '../auth/token-services.js';
import { authServices } from '../auth/services.js';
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
import { defineService, type AnyServiceDefinition } from './define.js';
import { diagramServices } from './diagrams/validate.js';
import { pageDiagramServices } from './diagrams/page-diagrams.js';
import { invitationServices } from './invitations/invitations.js';
import { languageServices } from './languages/languages.js';
import { preferencesServices } from './preferences/preferences.js';
import { organizationServices } from './hierarchy/organizations.js';
import { nodeServices } from './hierarchy/nodes.js';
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

/** Services every Moniki instance registers; domain services join as cards land. */
export const coreServices: readonly AnyServiceDefinition[] = [
  systemInfoService,
  ...authServices,
  ...tokenServices,
  ...adminUserServices,
  ...adminGroupServices,
  ...permissionServices,
  ...organizationServices,
  ...projectServices,
  ...nodeServices,
  ...bookServices,
  ...chapterServices,
  ...pageServices,
  ...pageContentServices,
  ...diagramServices,
  ...pageDiagramServices,
  ...treeServices,
  ...accountServices,
  ...versionServices,
  ...preferencesServices,
  ...invitationServices,
  ...tenantServices,
  ...languageServices,
];
