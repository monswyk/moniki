import Fastify from 'fastify';
import { sql } from 'kysely';
import type { AppConfig } from './config.js';
import { createDb, type DatabaseHandle } from './db/index.js';
import { migrateToLatest } from './db/migrate.js';
import { createLogger } from './logger.js';
import { commit, version } from './version.js';
import { registerI18n } from './i18n.js';

/** Optional dependencies; tests inject a database they control. */
export interface AppDeps {
  db?: DatabaseHandle;
  /** Set to false to skip running migrations (tests that skip the schema). */
  migrate?: boolean;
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

  // Migrations run once at startup and must have finished before any route
  // serves traffic; the onReady hook covers listen() and inject().
  if (deps.migrate !== false) {
    app.addHook('onReady', async () => {
      await migrateToLatest(database.db, { kind: database.kind, log: app.log });
    });
  }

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

  return app;
}
