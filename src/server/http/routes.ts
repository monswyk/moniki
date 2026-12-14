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
import { createAuthContextBuilder } from '../auth/context.js';
import { serializeSetCookie } from '../auth/sessions.js';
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

/** Builds the ServiceContext for one request. The default
 * (createAuthContextBuilder) resolves user and tenant from the session cookie;
 * injectable for tests and embedding. */
export type BuildContext = (request: FastifyRequest) => ServiceContext | Promise<ServiceContext>;

export interface ServiceRouteDeps {
  registry: ServiceRegistry;
  db: Kysely<Database>;
  checker?: PermissionChecker;
  buildContext?: BuildContext;
  /** Secure flag for cookies handlers emit (true when BASE_URL is https). */
  cookieSecure?: boolean;
}

/** Machine code → translated message; literal `t` calls so `npm run check-i18n`
 * sees every key. */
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
    case 'invalid_credentials':
      return t('auth:invalidCredentials');
    case 'invalid_token':
      return t('auth:invalidToken');
    case 'session_required':
      return t('auth:sessionRequired');
    case 'too_many_requests':
      return t('errors:tooManyAttempts');
    case 'password_mismatch':
      return t('auth:passwordMismatch');
    case 'last_admin':
      return t('admin:lastAdmin');
    case 'already_member':
      return t('admin:alreadyMember');
    case 'group_name_taken':
      return t('admin:groupNameTaken');
    case 'invalid_principal':
      return t('admin:invalidPrincipal');
    case 'key_taken':
      return t('admin:keyTaken');
    case 'invalid_move_target':
      return t('errors:invalidMoveTarget');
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
  const buildContext = deps.buildContext ?? createAuthContextBuilder(deps.db);
  const cookieSecure = deps.cookieSecure ?? false;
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
        // The route owns the cookie sink: handlers declare cookies through the
        // context, this layer serialises them with the BASE_URL-derived Secure
        // flag and flushes them to the response — also on error paths.
        const setCookies: string[] = [];
        const input = {
          ...(request.params as object),
          ...(request.query as object),
          ...(typeof request.body === 'object' && request.body !== null ? request.body : {}),
        };
        try {
          // Building the context can itself reject — an invalid bearer token
          // is a 401 — so it runs inside the mapped error path.
          const base = await buildContext(request);
          const ctx: ServiceContext = {
            ...base,
            setCookie: (name, value, attributes) => {
              setCookies.push(
                serializeSetCookie(name, value, {
                  ...attributes,
                  secure: attributes.secure ?? cookieSecure,
                }),
              );
            },
          };
          const result = await invoke(def.name, ctx, input);
          if (setCookies.length > 0) {
            reply.header('set-cookie', setCookies);
          }
          return result;
        } catch (err) {
          if (err instanceof ServiceError) {
            if (setCookies.length > 0) {
              reply.header('set-cookie', setCookies);
            }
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
