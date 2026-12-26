import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RawServerDefault,
} from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { extractBearerToken } from '../auth/tokens.js';
import { errorResponseBody, type BuildContext } from '../http/routes.js';
import type { ServiceContext, ServiceRuntime } from '../services/define.js';
import { ServiceError, UnauthorizedError, ValidationError } from '../services/errors.js';
import {
  basicChecker,
  createInvoker,
  type InvokeFn,
  type PermissionChecker,
} from '../services/invoke.js';
import type { ServiceRegistry } from '../services/registry.js';
import { commit, version } from '../version.js';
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
 * A fresh MCP server for one request (stateless mode: no session ids, JSON
 * responses, card D2 point 2). It shares the app registry, permission checker
 * and invoker; the only MCP-specific context changes are `source: 'mcp'` and
 * the absent cookie sink.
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
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const tool = byTool.get(request.params.name);
    if (tool === undefined) {
      return errorResult({
        code: 'not_found',
        message: `Unknown tool "${request.params.name}"`,
      });
    }
    // Stream services (attachments, font files, backup exports) answer with
    // headers plus a body stream; MCP streaming arrives with card D3.
    if (tool.stream) {
      return errorResult({
        code: 'not_supported',
        message: `Tool "${tool.name}" returns a byte stream and is not exposed over MCP until streaming support lands.`,
      });
    }
    try {
      const result = await invoke(tool.service, ctx, request.params.arguments ?? {});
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
        return err instanceof ValidationError
          ? errorResult({ code, message, issues: err.issues })
          : errorResult({ code, message });
      }
      // Unexpected failure: details go to the log only (never tool
      // arguments, never the token); the client sees the generic message.
      ctx.logger.error({ tool: tool.name, service: tool.service }, 'MCP tool call failed');
      ctx.logger.debug({ err }, 'MCP tool call failure details');
      return errorResult({ code: 'internal_error', message: ctx.t('errors:internal') });
    }
  });

  return server;
}

/** Error payloads ride as text content of an `isError` result (spec 06,
 * card D2 point 6): `{ code, message, issues? }`, same codes as REST. */
function errorResult(payload: { code: string; message: string; issues?: unknown }): CallToolResult {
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
