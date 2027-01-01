import type { FastifyBaseLogger } from 'fastify';
import type { TFunction } from 'i18next';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { StorageAdapter } from '../storage/types.js';
import type { Database, ApiTokenAccess, ObjectRole, TenantRole } from '../db/schema.js';

/** Object a permission check is scoped to (spec 01, service layer example). */
export interface PermissionObjectRef {
  type: string;
  id: string;
}

/** Coarse actions a service can require; the engine behind them arrives in card 11. */
export type PermissionAction =
  | 'read'
  | 'comment'
  | 'edit'
  | 'manage'
  | 'tenantAdmin'
  | 'instanceAdmin'
  | 'authenticated'
  | 'public';

export interface PermissionDef<TInput> {
  action: PermissionAction;
  /** Derives the object the action applies to from the validated input.
   * Method syntax keeps the parameter bivariant (see ServiceDefinition). */
  object?(input: TInput): PermissionObjectRef;
}

/** How the invocation reached the service; drives audit and rate-limit decisions later. */
export type ServiceSource = 'ui' | 'mcp' | 'import';

/** Cookie attributes a handler requests through the context's cookie sink.
 * `secure` defaults to the HTTP layer's BASE_URL decision when left out. */
export interface CookieAttributes {
  path?: string;
  httpOnly?: boolean;
  sameSite?: 'lax' | 'strict' | 'none';
  secure?: boolean;
  maxAgeSeconds?: number;
}

/** Cookie sink injected by the REST layer; handlers never touch the reply object. */
export type CookieSetter = (name: string, value: string, attributes: CookieAttributes) => void;

/** Voice-to-text settings injected by the transport layer (card D9). The
 * endpoint block is null while STT_URL is empty; `maxSeconds`
 * (STT_MAX_SECONDS) is reported to the UI even then. */
export interface SpeechRuntimeSettings {
  enabled: boolean;
  maxSeconds: number;
  /** Fully resolved transcription address plus model and optional bearer
   * key; null when the feature is off. The key is never logged. */
  endpoint: { url: string; model: string; apiKey: string | null } | null;
}

/** Instance-wide runtime dependencies a handler may use besides the database
 * (card 21). The HTTP layer injects them into every context; handlers never
 * import configuration or storage themselves. */
export interface ServiceRuntime {
  /** Blob storage behind the attachment services (`STORAGE`). */
  storage: StorageAdapter;
  /** Upload size cap in bytes (MAX_UPLOAD_MB, card 21). */
  maxUploadBytes: number;
  /** Public URL without a trailing slash (BASE_URL); builds absolute links. */
  baseUrl: string;
  /** Root of the managed data directory (DATA_DIR); the backup services
   * materialise MCP exports under `<dataDir>/backups/` (card BR1). */
  dataDir: string;
  /** Root of the vault folder mirror (VAULT_MIRROR_DIR, card V12); null when
   * the feature is off. The mirror services resolve every target below this
   * directory and never follow links out of it. */
  vaultMirrorDir: string | null;
  /** Restore upload size cap in bytes (MONIKI_RESTORE_MAX_MB); bounds both
   * the request body and the total uncompressed bytes of one archive
   * (docs/spec/11 section 8, card BR2). */
  restoreMaxBytes: number;
  /** Voice-to-text upstream (card D9); `enabled` is false when STT_URL is
   * empty. Handlers read it through the context, never the config. */
  speech: SpeechRuntimeSettings;
  /** Activated add-on language codes (MONIKI_LANGUAGES, card E1); the
   * `languages.*` services treat packs whose code is in this list as
   * enabled, independent of the `addons` table. */
  enabledLanguages: readonly string[];
  /** Source address behind the footer link of every page (SOURCE_URL,
   * card L1, AGPL-3.0 section 13). */
  sourceUrl: string;
  /** Instance MCP switch (MCP_ENABLED, spec 06); reported by system.instance
   * (card F5) — handlers never read the config themselves. */
  mcpEnabled: boolean;
  /** Dialect kind of DATABASE_URL (postgres|mysql|sqlite); system.instance
   * maps it to a product name and version probe (card F5). Plain string so
   * this module stays free of db imports. */
  databaseKind: string;
}

/** The caller identity part of a ServiceContext. */
export interface ServiceUser {
  id: string;
  email: string;
  name: string;
  isInstanceAdmin: boolean;
  tenantRole: TenantRole | null;
}

/** Everything a handler may use. Handlers never read the request directly (spec 01). */
export interface ServiceContext {
  tenantId: string | null;
  user: ServiceUser | null;
  db: Kysely<Database>;
  logger: FastifyBaseLogger;
  /** Translations for the locale resolved for this request. */
  t: TFunction;
  /** Single clock for the whole invocation. */
  now(): Date;
  source: ServiceSource;
  /** Client IP of the request; null when the call did not arrive over HTTP.
   * The login rate limit keys on it. */
  ip: string | null;
  /** Hashed id of the caller's session row; null without a live session
   * (anonymous or API-token calls). */
  sessionId: string | null;
  /** Name of the API token that authenticated this request (card 10b); null
   * for session-cookie and non-HTTP calls. Later cards derive the page
   * version source "mcp" from it. */
  tokenName: string | null;
  /** Access level of the API token that authenticated this request (card F4);
   * null for session-cookie and non-HTTP calls. A `read` token can never
   * invoke a service that changes data — enforced centrally in the invoker. */
  tokenAccess: ApiTokenAccess | null;
  /** Storage adapter, upload cap and public URL; injected by the transport
   * layer (HTTP routes today, the MCP server when it lands). */
  runtime: ServiceRuntime;
  /** Cookie sink the REST layer injects for every HTTP call; null for other
   * sources. Handlers set cookies exclusively through it. */
  setCookie: CookieSetter | null;
  /** Per-request memo for resolved effective roles (card 11 engine), keyed
   * `${type}:${id}`. Lives on the context object, so nothing survives the
   * request; the permission engine creates it lazily. */
  roleCache?: Map<string, ObjectRole>;
  /** Aborted when the calling client disconnects (card D9: an in-flight
   * upstream transcription is cancelled with it). Injected by the HTTP
   * layer only; null/undefined for other sources. */
  signal?: AbortSignal;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface HttpBinding {
  method: HttpMethod;
  path: string;
  /** The route reads its input from a `multipart/form-data` file part
   * (card 21); the HTTP layer turns it into the service's file input. */
  multipart?: boolean;
  /** Together with `multipart`: instead of a single `file` part the route
   * reads every part — file parts become `{ filename, mimeType, data }`
   * under their field name, text fields become string values (card U10
   * `fonts.upload` with heading/body/code parts). */
  multipartNamed?: boolean;
  /** Together with `multipart`: the single file part is streamed to a
   * temporary file instead of being buffered in memory; the service input
   * carries `{ filename, mimeType, path, bytes }` and the service takes
   * ownership of the file (it must delete it when done). The cap is
   * `runtime.restoreMaxBytes` — used by `backup.validate_restore`, whose
   * limit is `MONIKI_RESTORE_MAX_MB` (docs/spec/11 sections 7 and 8). */
  multipartToTemp?: boolean;
  /** Together with `multipart`: overrides the size cap enforced while
   * reading, in bytes, independent of `runtime.maxUploadBytes` (card D9:
   * `speech.transcribe` caps a recording at 25 MB of its own). */
  multipartMaxBytes?: number;
  /** The service returns `{ headers, stream }` and the route answers with
   * those headers and that stream instead of a JSON body (card 21). */
  stream?: boolean;
}

export interface McpBinding {
  tool: string;
}

/**
 * The full definition of one service. Prefer `defineService` over typing
 * this interface by hand — it infers input/output types from the Zod schemas.
 * `permission.object` and `handler` use method syntax (bivariant parameters),
 * which is what lets the registry erase generics into `AnyServiceDefinition`.
 * Authoring stays fully typed through `ServiceSpec` in `defineService`.
 */
export interface ServiceDefinition<TInput = unknown, TOutput = unknown> {
  /** Globally unique, dotted, e.g. `pages.create`. */
  name: string;
  /** English, also used as the MCP tool description. */
  description: string;
  input: z.ZodType<TInput>;
  output: z.ZodType<TOutput>;
  permission: PermissionDef<TInput>;
  http?: HttpBinding;
  /** Central data-change classification (card F4): does invoking this
   * service change data? The default is derived — HTTP GET reads, anything
   * else (including a service without an HTTP binding) changes. A service
   * whose method is not GET but which only reads (validation, search) sets
   * `readOnly: true` explicitly. `readOnly: false` on a GET service declares
   * a GET that writes — legal to keep read tokens out, but the registry
   * audit reports it as a bug. See `serviceChangesData`. */
  readOnly?: boolean;
  /** Marks a changing service as destroying data (MCP `destructiveHint`);
   * HTTP DELETE services are destructive without it. Card V4: tools without
   * an HTTP binding (the MCP-only vault agents) declare it themselves. */
  destructive?: boolean;
  /** `false` requires `mcpReason`; the MCP coverage test enforces the decision. */
  mcp: McpBinding | false;
  mcpReason?: string;
  handler(ctx: ServiceContext, input: TInput): TOutput | Promise<TOutput>;
}

/** A service with erased generics, the shape the registry stores. */
export type AnyServiceDefinition = ServiceDefinition<unknown, unknown>;

/** `defineService` argument: Zod schemas instead of inferred types. */
export interface ServiceSpec<I extends z.ZodType, O extends z.ZodType> {
  name: string;
  description: string;
  input: I;
  output: O;
  permission: PermissionDef<z.infer<I>>;
  http?: HttpBinding;
  readOnly?: boolean;
  destructive?: boolean;
  mcp: McpBinding | false;
  mcpReason?: string;
  handler: (ctx: ServiceContext, input: z.infer<I>) => z.infer<O> | Promise<z.infer<O>>;
}

/**
 * Declares a service with type-safe inference: `input`/`output` Zod schemas
 * determine the handler's parameter and return types. Runtime-checked here so
 * a missing `mcpReason` fails at import time, not in a later request.
 */
export function defineService<I extends z.ZodType, O extends z.ZodType>(
  spec: ServiceSpec<I, O>,
): ServiceDefinition<z.infer<I>, z.infer<O>> {
  if (!spec.name || !spec.description) {
    throw new Error('Service definition requires a non-empty name and description');
  }
  if (spec.mcp === false && !spec.mcpReason) {
    throw new Error(`Service "${spec.name}" sets mcp:false and must give an mcpReason`);
  }
  return {
    name: spec.name,
    description: spec.description,
    // Zod v4 types are invariant in their internals parameter, so the schema
    // is not assignable to the inferred output type without a cast; `I`/`O`
    // are exactly the schemas that were passed in, which keeps this sound.
    input: spec.input as unknown as z.ZodType<z.infer<I>>,
    output: spec.output as unknown as z.ZodType<z.infer<O>>,
    permission: spec.permission,
    http: spec.http,
    readOnly: spec.readOnly,
    destructive: spec.destructive,
    mcp: spec.mcp,
    mcpReason: spec.mcpReason,
    handler: spec.handler,
  };
}
