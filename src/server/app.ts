import Fastify from 'fastify';
import type { AppConfig } from './config.js';
import { createLogger } from './logger.js';
import { commit, version } from './version.js';

/** Builds the Fastify instance without starting it; used by main.ts and by tests. */
export function buildApp(config: AppConfig) {
  const app = Fastify({ loggerInstance: createLogger(config) });

  app.get('/healthz', async () => {
    return { status: 'ok', version, commit };
  });

  return app;
}
