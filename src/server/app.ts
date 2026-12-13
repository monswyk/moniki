import Fastify from 'fastify';
import { sql } from 'kysely';
import { bootstrapAdmin } from './auth/bootstrap.js';
import { startSessionCleanup } from './auth/sessions.js';
import type { AppConfig } from './config.js';
import { createDb, type DatabaseHandle } from './db/index.js';
import { migrateToLatest } from './db/migrate.js';
import { createLogger } from './logger.js';
import { commit, version } from './version.js';
import { registerI18n } from './i18n.js';
import { registerServiceRoutes, type BuildContext } from './http/routes.js';
import { engineChecker } from './permissions/engine.js';
import { coreServices } from './services/system.js';
import { createRegistry } from './services/registry.js';
import type { AnyServiceDefinition } from './services/define.js';
import type { PermissionChecker } from './services/invoke.js';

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
}

/** Builds the Fastify instance without starting it; used by main.ts and by tests. */
export function buildApp(config: AppConfig, deps: AppDeps = {}) {
  const app = Fastify({ loggerInstance: createLogger(config) });
  registerI18n(app);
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
      await migrateToLatest(database.db, { kind: database.kind, log: app.log });
      await bootstrapAdmin(database.db, config.admin, app.log);
    });
  }

  // Hourly cleanup of expired sessions. Registered after the database hook:
  // onClose runs in reverse order, so the timer stops before the pool closes.
  const stopSessionCleanup = startSessionCleanup(database.db, app.log);
  app.addHook('onClose', async () => {
    stopSessionCleanup();
  });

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
  for (const service of [...coreServices, ...(deps.extraServices ?? [])]) {
    registry.register(service);
  }
  registerServiceRoutes(app, {
    registry,
    db: database.db,
    checker: deps.permissionChecker ?? engineChecker,
    buildContext: deps.buildContext,
    // Session cookies go Secure only when the instance is served over https
    // (docs/spec/03).
    cookieSecure: new URL(config.baseUrl).protocol === 'https:',
  });

  return app;
}
