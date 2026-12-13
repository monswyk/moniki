import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RawServerDefault,
} from 'fastify';
import type { TFunction } from 'i18next';
import type { Kysely } from 'kysely';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Database } from '../db/schema.js';
import type { ServiceContext } from '../services/define.js';
import {
  ConflictError,
  ServiceError,
  ValidationError,
  type ServiceErrorCode,
} from '../services/errors.js';
import { basicChecker, createInvoker, type PermissionChecker } from '../services/invoke.js';
import type { ServiceRegistry } from '../services/registry.js';

/** Builds the ServiceContext for one request. Card 10 fills user and tenant
 * from the session; until then both are null and source is "ui". */
export type BuildContext = (request: FastifyRequest) => ServiceContext | Promise<ServiceContext>;

export interface ServiceRouteDeps {
  registry: ServiceRegistry;
  db: Kysely<Database>;
  checker?: PermissionChecker;
  buildContext?: BuildContext;
}

/** Default hook: anonymous context, real database handle, request-scoped logger and t. */
export function defaultBuildContext(db: Kysely<Database>): BuildContext {
  return (request) => ({
    tenantId: null,
    user: null,
    db,
    logger: request.log,
    t: request.t,
    now: () => new Date(),
    source: 'ui',
  });
}

/** Machine code → `errors:*` key; literal calls so `npm run check-i18n` sees them. */
function errorMessage(code: ServiceErrorCode, t: TFunction): string {
  switch (code) {
    case 'validation_error':
      return t('errors:validation');
    case 'unauthorized':
      return t('errors:unauthorized');
    case 'forbidden':
      return t('errors:forbidden');
    case 'not_found':
      return t('errors:notFound');
    case 'conflict':
      return t('errors:conflict');
    case 'internal_error':
      return t('errors:internal');
  }
}

/**
 * Maps a ServiceError to the HTTP envelope `{ error: { code, message, details? } }`.
 * `details` carries field issues (400) or the conflict payload (409); internal
 * errors never leak their message.
 */
export function errorResponseBody(
  err: ServiceError,
  t: TFunction,
): {
  status: number;
  body: { error: { code: ServiceErrorCode; message: string; details?: unknown } };
} {
  const body = {
    error: {
      code: err.code,
      message: errorMessage(err.code, t),
      ...(err instanceof ValidationError ? { details: err.issues } : {}),
      ...(err instanceof ConflictError && err.details !== undefined
        ? { details: err.details }
        : {}),
    },
  };
  return { status: err.statusCode, body };
}

/** Registers one Fastify route per service that declares an `http` binding. */
export function registerServiceRoutes<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse<IncomingMessage>, Logger>,
  deps: ServiceRouteDeps,
): readonly string[] {
  const invoke = createInvoker(deps.registry, { checker: deps.checker ?? basicChecker });
  const buildContext = deps.buildContext ?? defaultBuildContext(deps.db);
  const registered: string[] = [];

  for (const def of deps.registry.list()) {
    if (!def.http) {
      continue;
    }
    const { method, path } = def.http;
    app.route({
      method,
      url: path,
      handler: async (request: FastifyRequest, reply: FastifyReply) => {
        const ctx = await buildContext(request);
        const input = {
          ...(request.params as object),
          ...(request.query as object),
          ...(typeof request.body === 'object' && request.body !== null ? request.body : {}),
        };
        try {
          return await invoke(def.name, ctx, input);
        } catch (err) {
          if (err instanceof ServiceError) {
            const mapped = errorResponseBody(err, request.t);
            return reply.code(mapped.status).send(mapped.body);
          }
          throw err;
        }
      },
    });
    registered.push(`${method} ${path} -> ${def.name}`);
  }
  return registered;
}
