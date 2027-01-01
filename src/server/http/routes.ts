import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RawServerDefault,
} from 'fastify';
import type { TFunction } from 'i18next';
import type { Kysely } from 'kysely';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdir, rm } from 'node:fs/promises';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
// Pulls in the @fastify/multipart request augmentation (request.file()).
import type { MultipartFile } from '@fastify/multipart';
import { createAuthContextBuilder } from '../auth/context.js';
import { serializeSetCookie } from '../auth/sessions.js';
import { DEFAULT_SOURCE_URL } from '../config.js';
import type { Database } from '../db/schema.js';
import type { ServiceContext, ServiceRuntime } from '../services/define.js';
import {
  ConflictError,
  FileTooLargeError,
  ServiceError,
  ValidationError,
  type ServiceErrorCode,
} from '../services/errors.js';
import { basicChecker, createInvoker, type PermissionChecker } from '../services/invoke.js';
import type { ServiceRegistry } from '../services/registry.js';
import type { StorageAdapter } from '../storage/types.js';

/** Builds the ServiceContext for one request. The default
 * (createAuthContextBuilder) resolves user and tenant from the session cookie;
 * injectable for tests and embedding. The `runtime` block is the route's
 * responsibility, so builders never provide it. */
export type BuildContext = (
  request: FastifyRequest,
) => Promise<Omit<ServiceContext, 'runtime'>> | Omit<ServiceContext, 'runtime'>;

export interface ServiceRouteDeps {
  registry: ServiceRegistry;
  db: Kysely<Database>;
  checker?: PermissionChecker;
  buildContext?: BuildContext;
  /** Secure flag for cookies handlers emit (true when BASE_URL is https). */
  cookieSecure?: boolean;
  /** Storage, upload cap and public URL injected into every context. The
   * default is a placeholder whose storage calls fail — only attachment
   * services touch it, and `buildApp` always passes the real runtime. */
  runtime?: ServiceRuntime;
}

/** The streaming reply shape a `stream: true` route sends (card 21). */
export interface StreamReply {
  headers?: Record<string, string>;
  stream: Readable;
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
    case 'email_taken':
      return t('errors:emailTaken');
    case 'internal_error':
      return t('errors:internal');
    case 'invalid_credentials':
      return t('auth:invalidCredentials');
    case 'invalid_token':
      return t('auth:invalidToken');
    case 'session_required':
      return t('auth:sessionRequired');
    case 'token_read_only':
      return t('errors:tokenReadOnly');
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
    case 'file_too_large':
      return t('errors:fileTooLarge');
    case 'invalid_invitation':
      return t('auth:invalidInvitation');
    case 'restore_parent_missing':
      return t('errors:restoreParentMissing');
    case 'restore_busy':
      return t('errors:restoreBusy');
    case 'version_conflict':
      return t('errors:versionConflict');
    case 'vaults_disabled':
      return t('errors:vaultsDisabled');
    case 'name_taken':
      return t('errors:nameTaken');
    case 'invalid_diagram':
      return t('errors:invalidDiagram');
    case 'speech_unavailable':
      return t('errors:speechUnavailable');
    case 'speech_rejected':
      return t('errors:speechRejected');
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
      ...(err.code === 'validation_error' || err.details === undefined
        ? {}
        : { details: err.details }),
    },
  };
  return { status: err.statusCode, body };
}

/** Placeholder storage for route wiring without a runtime (tests, probes):
 * any actual storage call is a wiring mistake and says so. */
function unusedStorage(): StorageAdapter {
  const fail = () => Promise.reject(new Error('storage is not configured for this app'));
  return {
    put: fail,
    delete: fail,
    exists: fail,
    get: () => {
      throw new Error('storage is not configured for this app');
    },
  };
}

/** Reads the single file part of a multipart request into memory, enforcing
 * the upload cap while streaming so an oversized body is cut off early.
 * The part's field name is irrelevant; its filename and declared MIME type
 * are passed to the service untouched (sanitising is the service's job). */
async function readMultipartFile(
  request: FastifyRequest,
  maxBytes: number,
): Promise<{ filename: string; mimeType: string; data: Buffer }> {
  const part: MultipartFile | undefined = await request.file();
  if (part === undefined) {
    throw new ValidationError([{ path: 'file', message: 'A multipart file part is required' }]);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of part.file) {
    total += chunk.length;
    if (total > maxBytes) {
      part.file.destroy();
      throw new FileTooLargeError();
    }
    chunks.push(chunk as Buffer);
  }
  // The plugin applies its own fileSize limit by truncating the stream; a
  // truncated read means the body exceeded the cap as well.
  if (part.file.truncated) {
    throw new FileTooLargeError();
  }
  return { filename: part.filename, mimeType: part.mimetype, data: Buffer.concat(chunks) };
}

/**
 * Streams the single file part of a multipart request into `tempPath` instead
 * of buffering it (card BR2: restore archives are capped by
 * MONIKI_RESTORE_MAX_MB, far above what may sit in memory). The cap is
 * enforced while streaming, so an oversized body is cut off early and the
 * partial file is removed. On success the service owns the file.
 */
async function streamPartToTemp(
  part: MultipartFile,
  maxBytes: number,
  tempPath: string,
): Promise<{ filename: string; mimeType: string; path: string; bytes: number }> {
  await mkdir(dirname(tempPath), { recursive: true });
  const out = createWriteStream(tempPath);
  let total = 0;
  let oversized = false;
  try {
    for await (const chunk of part.file) {
      total += (chunk as Buffer).length;
      if (total > maxBytes) {
        oversized = true;
        part.file.destroy();
        break;
      }
      if (!out.write(chunk as Buffer)) {
        await once(out, 'drain');
      }
    }
    // The plugin applies its own fileSize limit by truncating the stream; a
    // truncated read means the body exceeded the cap as well.
    if (part.file.truncated) {
      oversized = true;
    }
  } finally {
    out.end();
    await once(out, 'close');
  }
  if (oversized) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw new FileTooLargeError();
  }
  return { filename: part.filename, mimeType: part.mimetype, path: tempPath, bytes: total };
}

/** The restore validate upload carries the archive plus its target fields
 * (`scope_type`, `scope_id`) in one multipart body: the file is streamed to
 * `tempPath` under MONIKI_RESTORE_MAX_MB, every text field arrives as its
 * string value. */
async function readMultipartTempUpload(
  request: FastifyRequest,
  maxBytes: number,
  tempPath: string,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  let file: { filename: string; mimeType: string; path: string; bytes: number } | undefined;
  for await (const part of request.parts()) {
    if (part.type === 'file') {
      if (file !== undefined) {
        throw new ValidationError([{ path: 'file', message: 'exactly one file part is expected' }]);
      }
      file = await streamPartToTemp(part, maxBytes, tempPath);
      out[part.fieldname] = file;
    } else if (typeof part.value === 'string') {
      out[part.fieldname] = part.value;
    }
  }
  if (file === undefined) {
    throw new ValidationError([{ path: 'file', message: 'A multipart file part is required' }]);
  }
  return out;
}

/** Reads a multipart body whose file parts carry meaning through their field
 * name (card U10): every file part becomes `{ filename, mimeType, data }`
 * under its field name, every text field its string value. File sizes are
 * capped while streaming exactly like `readMultipartFile`. */
async function readMultipartNamedParts(
  request: FastifyRequest,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const parts: Record<string, unknown> = {};
  for await (const part of request.parts()) {
    if (part.type === 'file') {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of part.file) {
        total += chunk.length;
        if (total > maxBytes) {
          part.file.destroy();
          throw new FileTooLargeError();
        }
        chunks.push(chunk as Buffer);
      }
      if (part.file.truncated) {
        throw new FileTooLargeError();
      }
      parts[part.fieldname] = {
        filename: part.filename,
        mimeType: part.mimetype,
        data: Buffer.concat(chunks),
      };
    } else if (typeof part.value === 'string') {
      parts[part.fieldname] = part.value;
    }
  }
  return parts;
}

/** Registers one Fastify route per service that declares an `http` binding. */
export function registerServiceRoutes<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse<IncomingMessage>, Logger>,
  deps: ServiceRouteDeps,
): readonly string[] {
  const invoke = createInvoker(deps.registry, { checker: deps.checker ?? basicChecker });
  const buildContext = deps.buildContext ?? createAuthContextBuilder(deps.db);
  const cookieSecure = deps.cookieSecure ?? false;
  const runtime: ServiceRuntime = deps.runtime ?? {
    storage: unusedStorage(),
    maxUploadBytes: 0,
    baseUrl: '',
    dataDir: '',
    vaultMirrorDir: null,
    restoreMaxBytes: 0,
    // Route tests without an injected runtime never exercise voice input.
    speech: { enabled: false, maxSeconds: 0, endpoint: null },
    // ...nor language add-ons (card E1).
    enabledLanguages: [],
    // The footer link always shows a source (card L1, AGPL-3.0 section 13).
    sourceUrl: DEFAULT_SOURCE_URL,
    // Route harness defaults: MCP reports its env default, and the injected
    // test database is the PostgreSQL harness (tests/db/helpers.ts).
    mcpEnabled: true,
    databaseKind: 'postgres',
  };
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
        try {
          // Multipart parsing happens inside the mapped error path: an
          // oversized part must answer the 413 envelope, not a raw 500.
          const body =
            def.http!.multipart === true
              ? def.http!.multipartNamed === true
                ? await readMultipartNamedParts(
                    request,
                    def.http!.multipartMaxBytes ?? runtime.maxUploadBytes,
                  )
                : def.http!.multipartToTemp === true
                  ? // Staging lives next to the restore upload directory so
                    // the service can rename without a cross-device copy and
                    // one sweep covers leftovers from failed requests
                    // (docs/spec/11 section 7 point 1).
                    await readMultipartTempUpload(
                      request,
                      runtime.restoreMaxBytes,
                      join(runtime.dataDir, 'backups', 'incoming', `.upload-${randomUUID()}.zip`),
                    )
                  : { file: await readMultipartFile(request, runtime.maxUploadBytes) }
              : typeof request.body === 'object' && request.body !== null
                ? (request.body as object)
                : {};
          const input = {
            ...(request.params as object),
            ...(request.query as object),
            ...body,
          };
          // Building the context can itself reject — an invalid bearer token
          // is a 401 — so it runs inside the mapped error path.
          const base = await buildContext(request);
          // A disconnecting client aborts in-flight upstream work (card D9):
          // the raw response closing before it was fully written means the
          // reader is gone. Services honour the signal; nothing else does.
          const disconnect = new AbortController();
          reply.raw.once('close', () => {
            if (!reply.raw.writableEnded) {
              disconnect.abort(new Error('client disconnected'));
            }
          });
          const ctx: ServiceContext = {
            ...base,
            runtime,
            signal: disconnect.signal,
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
          // A `stream: true` service answers with { headers, stream }: the
          // file goes out as-is instead of being serialised to JSON (card 21).
          if (def.http!.stream === true) {
            const streamReply = result as StreamReply;
            if (streamReply.headers !== undefined) {
              for (const [name, value] of Object.entries(streamReply.headers)) {
                reply.header(name, value);
              }
            }
            return reply.send(streamReply.stream);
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
