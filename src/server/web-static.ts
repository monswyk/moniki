import fastifyStatic from '@fastify/static';
import type {
  FastifyBaseLogger,
  FastifyInstance,
  RawServerDefault,
  RouteHandlerMethod,
} from 'fastify';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, relative, sep } from 'node:path';

/** Path prefixes that keep API semantics (card 15: never SPA fallbacks). */
const API_PREFIXES = ['/api', '/collab', '/mcp'];

/**
 * Production default: `<package root>/dist/web`, used only when the server
 * runs with NODE_ENV=production and the web bundle was actually built. Tests
 * and development never see it, so their JSON 404 behaviour is untouched.
 */
export function resolveDefaultWebDist(packageRoot: string): string | null {
  if (process.env.NODE_ENV !== 'production') {
    return null;
  }
  const dir = join(packageRoot, 'dist', 'web');
  return existsSync(join(dir, 'index.html')) ? dir : null;
}

export interface WebStatic {
  /** Answers non-API GET misses with index.html; everything else keeps the
   * JSON error envelope (registerI18n's default behaviour). */
  notFoundHandler: RouteHandlerMethod;
}

/**
 * Serves the built web client (docs/spec/01: "Web | React + Vite SPA, served
 * by Fastify from dist/web"). Hashed assets under assets/ get an immutable
 * year-long cache; index.html must always be revalidated so deploys land
 * immediately.
 */
export function registerWebStatic<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse<IncomingMessage>, Logger>,
  root: string,
): WebStatic {
  const indexPath = join(root, 'index.html');
  if (!existsSync(indexPath)) {
    throw new Error(`web dist configured but ${indexPath} does not exist`);
  }
  const indexHtml = readFileSync(indexPath);

  app.register(fastifyStatic, {
    root,
    index: 'index.html',
    setHeaders: (reply, filePath) => {
      const relPath = relative(root, filePath).split(sep).join('/');
      if (relPath === 'index.html') {
        reply.header('cache-control', 'no-cache');
      } else if (relPath.startsWith('assets/')) {
        reply.header('cache-control', 'public, max-age=31536000, immutable');
      } else if (relPath === 'downloads/moniki.mcpb') {
        // Claude Desktop extension download (card F8): unknown extension, so
        // the browser must save it under the exact file name.
        reply.header('content-disposition', 'attachment; filename="moniki.mcpb"');
      }
    },
  });

  const notFoundHandler: RouteHandlerMethod = (request, reply) => {
    const path = new URL(request.url, 'http://internal.invalid').pathname;
    const isApiPath = API_PREFIXES.some(
      (prefix) => path === prefix || path.startsWith(`${prefix}/`),
    );
    if (request.method === 'GET' && !isApiPath) {
      return reply
        .code(200)
        .header('cache-control', 'no-cache')
        .type('text/html; charset=utf-8')
        .send(indexHtml);
    }
    return reply
      .code(404)
      .send({ error: { code: 'not_found', message: request.t('errors:notFound') } });
  };

  return { notFoundHandler };
}

/**
 * Serves the committed brand files from `<package root>/public/` under the
 * `/public/` URL prefix (docs/spec/design README §Brand: icon-512.png and
 * apple-touch-icon.png are "served under /public/"). Registered independently
 * of the web dist so the icons answer in development too; the files only
 * change with `npm run build:icons`, so they get a year-long immutable cache.
 */
export function registerPublicAssets<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse<IncomingMessage>, Logger>,
  packageRoot: string,
): void {
  const root = join(packageRoot, 'public');
  if (!existsSync(root)) {
    return;
  }
  app.register(fastifyStatic, {
    root,
    prefix: '/public/',
    // The web-dist registration already added the reply.sendFile decorator;
    // a second one would throw, and plain prefix serving needs no decorator.
    decorateReply: false,
    setHeaders: (reply) => {
      reply.header('cache-control', 'public, max-age=31536000, immutable');
    },
  });
}
