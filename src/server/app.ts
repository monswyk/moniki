import Fastify from 'fastify';
import { sql } from 'kysely';
import type { AppConfig } from './config.js';
import { createDb, type DatabaseHandle } from './db/index.js';
import { createLogger } from './logger.js';
import { commit, version } from './version.js';

/** Optional dependencies; tests inject a database they control. */
export interface AppDeps {
  db?: DatabaseHandle;
}

/** Builds the Fastify instance without starting it; used by main.ts and by tests. */
export function buildApp(config: AppConfig, deps: AppDeps = {}) {
  const app = Fastify({ loggerInstance: createLogger(config) });
  const database = deps.db ?? createDb(config);

  app.addHook('onClose', async () => {
    try {
      await database.destroy();
    } catch (err) {
      app.log.error(err, 'database shutdown failed');
    }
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

  return app;
}
