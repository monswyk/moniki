import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { sql } from 'kysely';
import { bootstrapAdmin } from './auth/bootstrap.js';
import { createAuthContextBuilder } from './auth/context.js';
import { startSessionCleanup } from './auth/sessions.js';
import { registerCollab, type CollabOptions } from './collab/server.js';
import { startImportJobSweeper } from './services/vaults/archive-import.js';
import { startVaultMirrorSweeper } from './services/vaults/mirror.js';
import { startRestoreJobSweeper } from './services/backup/restore.js';
import { closeVaultEventStreams, resetVaultEventStreams } from './services/vaults/live.js';
import type { AppConfig } from './config.js';
import { createDb, type DatabaseHandle } from './db/index.js';
import { migrateToLatest } from './db/migrate.js';
import { createLogger } from './logger.js';
import { commit, version } from './version.js';
import { registerMcpRoute } from './mcp/route.js';
import { packageRoot, registerI18n } from './i18n.js';
import { registerServiceRoutes, type BuildContext } from './http/routes.js';
import { engineChecker } from './permissions/engine.js';
import { attachmentServices } from './services/attachments/attachments.js';
import { backupServices } from './services/backup/backup.js';
import { backupAccessServices } from './services/backup/access.js';
import { backupRestoreServices } from './services/backup/restore.js';
import { fontServices } from './services/fonts/fonts.js';
import { SPEECH_MAX_AUDIO_BYTES, speechServices } from './services/speech/speech.js';
import { coreServices } from './services/system.js';
import { createRegistry } from './services/registry.js';
import type { AnyServiceDefinition, ServiceRuntime } from './services/define.js';
import type { PermissionChecker } from './services/invoke.js';
import { createStorage } from './storage/fs.js';
import { registerPublicAssets, registerWebStatic, resolveDefaultWebDist } from './web-static.js';

/**
 * The single source of the service registry: `buildApp` registers exactly
 * this list (plus `AppDeps.extraServices`), and the MCP coverage audit
 * (card D3) asserts over this same array — never a hand-kept copy.
 */
export const appServices: readonly AnyServiceDefinition[] = [
  ...coreServices,
  ...attachmentServices,
  ...fontServices,
  ...speechServices,
  ...backupServices,
  ...backupAccessServices,
  ...backupRestoreServices,
];

/** Optional dependencies; tests inject a database they control. */
export interface AppDeps {
  db?: DatabaseHandle;
  /** Set to false to skip running migrations (tests that skip the schema). */
  migrate?: boolean;
  /** Extra services registered alongside the core set (used by route tests). */
  extraServices?: readonly AnyServiceDefinition[];
  /** Overrides the permission checker; the default is the card 11 engine
   * (`engineChecker`), tests inject their own, e.g. an allow-all stub. */
  permissionChecker?: PermissionChecker;
  /** Overrides how a request becomes a ServiceContext; the default resolves
   * user and tenant from the session cookie (src/server/auth/context.ts). */
  buildContext?: BuildContext;
  /** Pass-through knobs for the collaboration server (tests shorten the idle
   * window and capture the instance; see CollabOptions in collab/server.ts). */
  collab?: CollabOptions;
  /** Directory of the built web client (index.html + assets/). When set it is
   * served with an SPA fallback; unset, production serves dist/web when it
   * exists (resolveDefaultWebDist), tests and dev serve the API only. */
  webDist?: string;
}

/** Builds the Fastify instance without starting it; used by main.ts and by tests. */
export function buildApp(config: AppConfig, deps: AppDeps = {}) {
  // STORAGE=s3 fails here, at startup: this version has no S3 adapter and
  // must not quietly store attachments somewhere else (card 21).
  const storage = createStorage(config);
  const maxUploadBytes = config.maxUploadMb * 1024 * 1024;
  const restoreMaxBytes = config.restoreMaxMb * 1024 * 1024;
  const app = Fastify({
    loggerInstance: createLogger(config),
    // JSON bodies also carry MCP-style base64 uploads, so the body cap fits
    // the encoded form of MAX_UPLOAD_MB plus slack for the surrounding JSON.
    // Restore archives stream in as multipart form data (card BR2), so the
    // cap also has to fit MONIKI_RESTORE_MAX_MB bytes plus form overhead.
    bodyLimit: Math.max(
      Math.ceil((maxUploadBytes * 4) / 3) + 1024 * 1024,
      restoreMaxBytes + 4 * 1024 * 1024,
      SPEECH_MAX_AUDIO_BYTES + 4 * 1024 * 1024,
    ),
  });
  // Multipart uploads (card 21). The route re-checks the cap while reading,
  // so the plugin limit is defence in depth; `files: 3` covers the
  // biggest named-part upload (card U10 fonts: heading, body, code), and
  // the attachment route simply uses one of them. The plugin's per-file cap
  // is the larger of the two upload limits because each route enforces its
  // own precise one while streaming (docs/spec/11 section 8).
  app.register(multipart, {
    throwFileSizeLimit: false,
    limits: {
      fileSize: Math.max(maxUploadBytes, restoreMaxBytes, SPEECH_MAX_AUDIO_BYTES),
      files: 3,
      fields: 8,
    },
  });
  // The web client changes how 404s are answered (SPA fallback), so the
  // static registration must happen before i18n installs its 404 handler.
  const webDist = deps.webDist ?? resolveDefaultWebDist(packageRoot) ?? undefined;
  const web = webDist === undefined ? null : registerWebStatic(app, webDist);
  registerPublicAssets(app, packageRoot);
  registerI18n(app, web === null ? undefined : { notFoundHandler: web.notFoundHandler });
  const database = deps.db ?? createDb(config);

  app.addHook('onClose', async () => {
    try {
      await database.destroy();
    } catch (err) {
      app.log.error(err, 'database shutdown failed');
    }
  });

  // Migrations and first-start admin bootstrap run once at startup and must
  // have finished before any route serves traffic; the onReady hook covers
  // listen() and inject().
  if (deps.migrate !== false) {
    app.addHook('onReady', async () => {
      // First start on PostgreSQL: create the configured database when it
      // does not exist yet (idempotent; no-op for other kinds and servers).
      await database.ensureDatabase?.(app.log);
      // `migrationSchema` is undefined for production URLs; the test harness
      // connects through a pinned search_path and the bookkeeping tables then
      // follow that schema (rule u: schema isolation).
      await migrateToLatest(database.db, {
        kind: database.kind,
        log: app.log,
        schema: database.migrationSchema,
      });
      await bootstrapAdmin(database.db, config.admin, app.log);
    });
  }

  // Hourly cleanup of expired sessions. Registered after the database hook:
  // onClose runs in reverse order, so the timer stops before the pool closes.
  const stopSessionCleanup = startSessionCleanup(database.db, app.log);
  app.addHook('onClose', async () => {
    await stopSessionCleanup();
  });

  // Closing vault import jobs whose process died (card V5 review round 2):
  // same posture as the session cleanup — timer stops before the pool closes.
  const stopImportSweeper = startImportJobSweeper(database.db, config, app.log);
  app.addHook('onClose', async () => {
    await stopImportSweeper();
  });

  // Vault folder mirror (card V12): wires the module-level sync handle used
  // by write triggers, then the sweeper — full hash comparison on start and
  // every hour, growing-distance retry for an unreachable share. Same
  // timer posture as the session cleanup: stops before the pool closes.
  const stopVaultMirror = startVaultMirrorSweeper(database.db, config, storage, app.log);
  app.addHook('onClose', async () => {
    await stopVaultMirror();
  });

  // Closing restore jobs whose process died (card t_5177f35c, same class as
  // above: the dead `running` row would hold the instance's single restore
  // slot forever through `restore_jobs_single_active`). Deliberately a
  // SEPARATE timer, not one merged housekeeping tick (the card left this
  // open): each service module owns its sweep and its in-flight guard, vaults
  // and backup never import each other's service layer, and a shared tick
  // would couple two unrelated lifecycles — a hung import sweep would then
  // also stall the restore sweep — for no measurable cost (two unref'd
  // 15-min intervals).
  const stopRestoreSweeper = startRestoreJobSweeper(database.db, app.log);
  app.addHook('onClose', async () => {
    await stopRestoreSweeper();
  });

  // Live event channels (card V9): terminate open SSE streams on shutdown.
  // Fastify's close() waits for open replies, and a browser holding an
  // EventSource keeps one open until the client goes away — without this
  // hook every graceful shutdown (and every e2e teardown) would idle on it.
  app.addHook('preClose', async () => {
    closeVaultEventStreams();
  });
  resetVaultEventStreams();

  app.get('/healthz', async () => {
    return { status: 'ok', version, commit };
  });

  app.get('/readyz', async (_request, reply) => {
    try {
      await sql`select 1`.execute(database.db);
      return { status: 'ready' };
    } catch (err) {
      app.log.error(err, 'readiness probe failed');
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  const registry = createRegistry();
  for (const service of [...appServices, ...(deps.extraServices ?? [])]) {
    registry.register(service);
  }
  // One auth resolution for HTTP and collaboration: the websocket route runs
  // the same builder over the upgrade request (card 23).
  const buildContext = deps.buildContext ?? createAuthContextBuilder(database.db);
  const runtime: ServiceRuntime = {
    storage,
    maxUploadBytes,
    baseUrl: config.baseUrl.replace(/\/+$/, ''),
    dataDir: config.dataDir,
    vaultMirrorDir: config.vaultMirrorDir,
    restoreMaxBytes,
    // Language add-ons (card E1): the codes MONIKI_LANGUAGES activated.
    enabledLanguages: config.languages,
    // Footer source link (card L1): SOURCE_URL or the upstream default.
    sourceUrl: config.sourceUrl,
    // About page (card F5): instance MCP switch and the dialect the app
    // actually runs on.
    mcpEnabled: config.mcpEnabled,
    databaseKind: database.kind,
    speech: {
      enabled: config.speech !== null,
      maxSeconds: config.speechMaxSeconds,
      endpoint:
        config.speech === null
          ? null
          : {
              url: config.speech.endpointUrl,
              model: config.speech.model,
              apiKey: config.speech.apiKey ?? null,
            },
    },
  };
  const checker = deps.permissionChecker ?? engineChecker;
  registerServiceRoutes(app, {
    registry,
    db: database.db,
    checker,
    buildContext,
    // Session cookies go Secure only when the instance is served over https
    // (docs/spec/03).
    cookieSecure: new URL(config.baseUrl).protocol === 'https:',
    runtime,
  });
  // MCP endpoint (card D2, docs/spec/06): same registry, checker, context
  // builder and runtime as REST; tool calls run with source `mcp`.
  registerMcpRoute(app, {
    registry,
    checker,
    buildContext,
    runtime,
    enabled: config.mcpEnabled,
    baseUrl: config.baseUrl,
  });

  // Collaboration (card 23): registered last so its onClose hook — flush the
  // pending Yjs stores, then close sockets — runs before the pool is destroyed.
  registerCollab(app, {
    db: database.db,
    buildContext,
    logger: app.log,
    maxLoadedDocuments: config.maxCollabDocs,
    ...deps.collab,
  });

  return app;
}
