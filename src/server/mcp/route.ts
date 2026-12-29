import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RawServerDefault,
} from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { extractBearerToken } from '../auth/tokens.js';
import { errorResponseBody, type BuildContext } from '../http/routes.js';
import {
  mcpEnabledFor,
  parseStoredJson,
  tenantSettingsSchema,
} from '../../shared/preferences/schema.js';
import type { ServiceContext, ServiceRuntime } from '../services/define.js';
import {
  FileTooLargeError,
  ServiceError,
  UnauthorizedError,
  ValidationError,
} from '../services/errors.js';
import {
  basicChecker,
  createInvoker,
  type InvokeFn,
  type PermissionChecker,
} from '../services/invoke.js';
import type { ServiceRegistry } from '../services/registry.js';
import { commit, version } from '../version.js';
import { removeTempDir } from './file-input.js';
import { registerResourceHandlers } from './resources.js';
import { buildToolDefinitions, type McpToolDefinition } from './tools.js';

export interface McpRouteDeps {
  registry: ServiceRegistry;
  checker?: PermissionChecker;
  /** The app-wide auth context builder (session cookie or bearer token); MCP
   * calls only ever present a bearer token — see the route handler. */
  buildContext: BuildContext;
  /** Same runtime the REST routes inject (card D2 point 4). */
  runtime: ServiceRuntime;
  /** MCP_ENABLED; false answers 404 on every method (spec 06). */
  enabled: boolean;
  /** Public BASE_URL; its origin is the only accepted Origin header. */
  baseUrl: string;
}

/** The REST error envelope reused for pre-transport answers (401/403/404). */
function envelope(code: string, message: string) {
  return { error: { code, message } };
}

/** 401 always carries `WWW-Authenticate: Bearer` (RFC 9728 discovery hint). */
function sendUnauthorized(
  reply: FastifyReply,
  request: FastifyRequest,
  err: ServiceError = new UnauthorizedError(),
): FastifyReply {
  const mapped = errorResponseBody(err, request.t);
  return reply.code(mapped.status).header('www-authenticate', 'Bearer').send(mapped.body);
}

/**
 * The tenant switch (card D3 point 6, spec 06 "can be disabled per tenant"):
 * `mcpEnabled` in tenant settings, changed through `update_tenant_settings`.
 * Rows written before this key exist, absent rows and even corrupt JSON
 * enable — `mcpEnabledFor` encodes the default-on rule, so the switch is a
 * pure opt-out. Instance-scope callers carry no tenant and are unaffected.
 */
async function tenantAllowsMcp(ctx: ServiceContext): Promise<boolean> {
  if (ctx.tenantId === null) {
    return true;
  }
  const row = await ctx.db
    .selectFrom('tenant_settings')
    .select('settings')
    .where('tenant_id', '=', ctx.tenantId)
    .executeTakeFirst();
  return mcpEnabledFor(parseStoredJson(tenantSettingsSchema, row?.settings ?? null));
}

/**
 * A fresh MCP server for one request (stateless mode: no session ids, JSON
 * responses, card D2 point 2). It shares the app registry, permission checker
 * and invoker; the only MCP-specific context changes are `source: 'mcp'` and
 * the absent cookie sink. Tools answer through the invoker; resources
 * (card D3 point 5) read page/chapter/book through the same pipeline.
 */
function createRequestServer(
  ctx: ServiceContext,
  tools: readonly McpToolDefinition[],
  invoke: InvokeFn,
): Server {
  const byTool = new Map(tools.map((tool) => [tool.name, tool]));
  // serverInfo: name `moniki`, version and commit from src/server/version.ts
  // (the `+` is semver build metadata, so the field stays parseable).
  const server = new Server(
    { name: 'moniki', version: `${version}+${commit}` },
    { capabilities: { tools: {}, resources: {} } },
  );

  registerResourceHandlers(server, ctx, invoke);

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // A read token only sees the tools it can actually use (card F4):
    // changing tools stay callable (they answer `token_read_only`) but the
    // listing never advertises them.
    const visible = ctx.tokenAccess === 'read' ? tools.filter((tool) => !tool.changesData) : tools;
    return {
      tools: visible.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const tool = byTool.get(request.params.name);
    if (tool === undefined) {
      return errorResult({
        code: 'not_found',
        message: `Unknown tool "${request.params.name}"`,
      });
    }
    let tempDir: string | null = null;
    try {
      // File-input services (card D3 point 4): the adapter turns the
      // base64/backupFile JSON form into the service's multipart shape and
      // materialises a temporary file that the `finally` block always removes.
      let args: unknown = request.params.arguments ?? {};
      if (tool.fileInput !== null) {
        const converted = await tool.fileInput.toServiceInput(
          args as Record<string, unknown>,
          ctx.runtime,
        );
        tempDir = converted.tempDir;
        args = converted.input;
      }
      const result = await invoke(tool.service, ctx, args);
      if (tool.stream) {
        const embedded = await embedStreamResult(tool, result, ctx);
        if (embedded !== null) {
          return embedded;
        }
        // else: the service chose a plain JSON answer for this call (e.g.
        // create_backup materialising the archive for MCP callers).
      }
      const text = JSON.stringify(result ?? null);
      // Every service output is a JSON object, so it doubles as
      // structuredContent; anything else is wrapped rather than dropped.
      const structured =
        typeof result === 'object' && result !== null && !Array.isArray(result)
          ? (result as Record<string, unknown>)
          : { result };
      return {
        content: [{ type: 'text', text }],
        structuredContent: structured,
        isError: false,
      };
    } catch (err) {
      if (err instanceof ServiceError) {
        // Same machine codes and translated messages as the REST envelope;
        // field issues travel as `issues` (the REST `details` equivalent).
        const { code, message } = errorResponseBody(err, ctx.t).body.error;
        // `file_too_large` carries the concrete sizes in its message — too
        // dynamic for the i18n catalogue, so over MCP the thrown text wins
        // (card D3: "a clear error with the size"). The same holds for any
        // error carrying `details` and for the vault agent tools, whose
        // guidance text (similar paths, current hashes, line numbers) is the
        // whole point of their errors (card V4 task 3, spec 13 §11).
        const dynamic =
          err instanceof FileTooLargeError ||
          err.details !== undefined ||
          tool.service.startsWith('vaults.agent_');
        const text = dynamic ? err.message : message;
        return err instanceof ValidationError
          ? errorResult({ code, message: text, issues: err.issues })
          : err.details === undefined
            ? errorResult({ code, message: text })
            : // `version_conflict` carries the current version in `details`
              // (card D4): any error that set details transports them unchanged.
              errorResult({ code, message: text, details: err.details });
      }
      // Unexpected failure: details go to the log only (never tool
      // arguments, never the token); the client sees the generic message.
      ctx.logger.error({ tool: tool.name, service: tool.service }, 'MCP tool call failed');
      ctx.logger.debug({ err }, 'MCP tool call failure details');
      return errorResult({ code: 'internal_error', message: ctx.t('errors:internal') });
    } finally {
      if (tempDir !== null) {
        await removeTempDir(tempDir);
      }
    }
  });

  return server;
}

/**
 * Turns a stream-service result into an embedded MCP resource (card D3
 * point 3): the metadata stays as text and structuredContent, the bytes
 * ride as a base64 blob up to `runtime.maxUploadBytes`. Beyond the cap a
 * `FileTooLargeError` naming the size leaves through the caller's
 * ServiceError mapping — the same `file_too_large` code as REST. Results
 * without a binary (a stream service that answered JSON for this call)
 * return null and are serialised as plain JSON by the caller.
 */
async function embedStreamResult(
  tool: McpToolDefinition,
  result: unknown,
  ctx: ServiceContext,
): Promise<CallToolResult | null> {
  const out = (result ?? {}) as Record<string, unknown>;
  const headers = out.headers as Record<string, string> | undefined;
  const filename =
    typeof out.filename === 'string'
      ? out.filename
      : typeof out.file === 'string'
        ? out.file
        : `${tool.name}-file`;
  const mimeType =
    typeof out.mime === 'string'
      ? out.mime
      : typeof headers?.['content-type'] === 'string'
        ? headers['content-type']
        : 'application/octet-stream';
  let blob: string;
  if (typeof out.content === 'string') {
    // The service already read the bytes for MCP (attachments, font files).
    blob = out.content;
  } else if (out.stream instanceof Readable) {
    const maxBytes = ctx.runtime.maxUploadBytes;
    // A declared content-length rejects oversized payloads before a single
    // byte is read; an undeclared stream is capped while collecting.
    const declared = Number(headers?.['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      out.stream.destroy();
      await finished(out.stream).catch(() => undefined);
      throw new FileTooLargeError(
        `"${filename}" is ${declared} bytes; the limit is ${maxBytes} bytes`,
      );
    }
    blob = (await collectCapped(out.stream, maxBytes, filename)).toString('base64');
  } else {
    return null;
  }
  const { headers: _h, stream: _s, content: _c, ...meta } = out;
  return {
    content: [
      { type: 'text', text: JSON.stringify(meta) },
      {
        type: 'resource',
        resource: {
          uri: `moniki://file/${encodeURIComponent(filename)}`,
          mimeType,
          blob,
        },
      },
    ],
    structuredContent: meta,
    isError: false,
  };
}

/** Collects a stream into memory enforcing `maxBytes`; on any failure the
 * stream is destroyed and awaited closed before the error propagates. */
async function collectCapped(
  stream: Readable,
  maxBytes: number,
  filename: string,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      total += (chunk as Buffer).length;
      if (total > maxBytes) {
        throw new FileTooLargeError(
          `"${filename}" exceeds ${maxBytes} bytes (read at least ${total})`,
        );
      }
      chunks.push(chunk as Buffer);
    }
  } catch (err) {
    stream.destroy();
    await finished(stream).catch(() => undefined);
    throw err;
  }
  return Buffer.concat(chunks);
}

/** Error payloads ride as text content of an `isError` result (spec 06,
 * card D2 point 6): `{ code, message, issues? }`, same codes as REST. */
function errorResult(payload: {
  code: string;
  message: string;
  issues?: unknown;
  details?: unknown;
}): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: true,
  };
}

/**
 * Registers `/mcp` (Streamable HTTP, docs/spec/06): POST is served by the SDK
 * transport in stateless JSON mode with one server instance per request;
 * GET and DELETE answer 405; with MCP_ENABLED=false every method answers
 * 404. Authentication is the bearer API token only — a session cookie alone
 * is rejected (CSRF), and an Origin header must match the instance origin.
 */
export function registerMcpRoute<Logger extends FastifyBaseLogger>(
  app: FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse<IncomingMessage>, Logger>,
  deps: McpRouteDeps,
): void {
  const invoke = createInvoker(deps.registry, { checker: deps.checker ?? basicChecker });
  const tools = deps.enabled ? buildToolDefinitions(deps.registry) : [];
  const expectedOrigin = new URL(deps.baseUrl).origin;

  const notFound = (reply: FastifyReply, request: FastifyRequest) =>
    reply.code(404).send(envelope('not_found', request.t('errors:notFound')));

  const methodNotAllowed = (reply: FastifyReply) =>
    reply
      .header('allow', 'POST')
      .code(405)
      .send(envelope('not_supported', 'The MCP endpoint only supports POST requests.'));

  app.route({
    method: 'GET',
    url: '/mcp',
    handler: async (request, reply) => {
      // A stateless server has no SSE stream to offer; MCP says 405.
      if (!deps.enabled) return notFound(reply, request);
      return methodNotAllowed(reply);
    },
  });
  app.route({
    method: 'DELETE',
    url: '/mcp',
    handler: async (request, reply) => {
      // Stateless mode has no session to terminate.
      if (!deps.enabled) return notFound(reply, request);
      return methodNotAllowed(reply);
    },
  });

  app.route({
    method: 'POST',
    url: '/mcp',
    handler: async (request, reply) => {
      if (!deps.enabled) {
        return notFound(reply, request);
      }
      // Browser contexts send an Origin header; only this instance's own
      // origin may drive the endpoint (DNS rebinding / CSRF defence).
      const origin = request.headers.origin;
      if (typeof origin === 'string' && origin !== expectedOrigin) {
        return reply.code(403).send(envelope('forbidden', request.t('errors:forbidden')));
      }
      // Bearer API token only: a session cookie alone is not accepted, so a
      // cross-site request cannot ride an existing browser session (CSRF).
      const bearer = extractBearerToken(request.headers.authorization);
      if (bearer === null) {
        return sendUnauthorized(reply, request);
      }
      let ctx: ServiceContext;
      try {
        // Same resolution as REST — unknown, revoked, expired or
        // disabled-tenant tokens all answer the same 401 here.
        const base = await deps.buildContext(request);
        ctx = { ...base, runtime: deps.runtime, source: 'mcp', setCookie: null };
      } catch (err) {
        if (err instanceof ServiceError) {
          return err.statusCode === 401
            ? sendUnauthorized(reply, request, err)
            : reply.code(err.statusCode).send(errorResponseBody(err, request.t).body);
        }
        throw err;
      }

      // Per-tenant switch: tokens of a tenant with `mcpEnabled: false` are
      // fully authenticated but the endpoint stays shut for them.
      if (!(await tenantAllowsMcp(ctx))) {
        return reply
          .code(403)
          .send(
            envelope(
              'forbidden',
              'MCP is disabled for this tenant. A tenant admin can enable it again with update_tenant_settings (mcpEnabled: true).',
            ),
          );
      }

      // The SDK transport writes the raw response itself.
      reply.hijack();
      const server = createRequestServer(ctx, tools, invoke);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      transport.onerror = (err) => {
        request.log.warn({ err }, 'MCP transport error');
      };
      try {
        await server.connect(transport);
        // Fastify already parsed the JSON body; the transport takes it as
        // the pre-parsed third argument instead of re-reading the stream.
        await transport.handleRequest(request.raw, reply.raw, request.body);
      } catch (err) {
        request.log.error({ err }, 'MCP request failed');
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(500, { 'content-type': 'application/json' });
          reply.raw.end(JSON.stringify(envelope('internal_error', request.t('errors:internal'))));
        }
      } finally {
        await server.close().catch(() => undefined);
      }
      return reply;
    },
  });
}
