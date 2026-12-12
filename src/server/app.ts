import Fastify, { type FastifyInstance } from 'fastify';
import { commit, version } from './version.js';

/** Builds the Fastify instance without starting it; used by main.ts and by tests. */
export function buildApp(): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get('/healthz', async () => {
    return { status: 'ok', version, commit };
  });

  return app;
}
