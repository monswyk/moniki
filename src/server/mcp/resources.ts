import {
  ErrorCode,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { ServiceContext } from '../services/define.js';
import { ServiceError } from '../services/errors.js';
import type { InvokeFn } from '../services/invoke.js';
import { errorResponseBody } from '../http/routes.js';

/**
 * MCP resources (card D3 point 5, spec 06 "Resources"):
 * `moniki://page/<id>`, `moniki://chapter/<id>` and `moniki://book/<id>`.
 * Reading runs the existing read services through the same invoker and
 * permission checker as tools, so grants behave exactly like REST. Page
 * content is the JSON document for now; card D4 switches it to Markdown.
 */

/** Resource type segment -> read service. */
const RESOURCE_SERVICES = {
  page: 'pages.getContent',
  chapter: 'chapters.get',
  book: 'books.get',
} as const;

type ResourceKind = keyof typeof RESOURCE_SERVICES;

function isResourceKind(kind: string): kind is ResourceKind {
  return kind in RESOURCE_SERVICES;
}

const TEMPLATES = [
  {
    uriTemplate: 'moniki://page/{id}',
    name: 'page',
    title: 'Moniki page',
    description:
      'One page as GitHub-flavoured Markdown — editors read the live working state, readers the published state (card D4, docs/spec/06).',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'moniki://chapter/{id}',
    name: 'chapter',
    title: 'Moniki chapter',
    description: 'One chapter with its position and book.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'moniki://book/{id}',
    name: 'book',
    title: 'Moniki book',
    description: 'One book with the caller role and the counts of its chapters and pages.',
    mimeType: 'application/json',
  },
] as const;

/** Parses `moniki://<type>/<id>`; every deviation is a clean InvalidParams. */
function parseMonikiUri(uri: string): { kind: ResourceKind; id: string } {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new McpError(ErrorCode.InvalidParams, `Not a valid URI: "${uri}"`);
  }
  if (url.protocol !== 'moniki:') {
    throw new McpError(ErrorCode.InvalidParams, `Unsupported URI scheme "${url.protocol}"`);
  }
  const kind = url.hostname.toLowerCase();
  if (!isResourceKind(kind)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Unknown resource type "${url.hostname}" — expected page, chapter or book`,
    );
  }
  let id: string;
  try {
    id = decodeURIComponent(url.pathname.replace(/^\//, ''));
  } catch {
    // A malformed percent-escape ("moniki://page/%ZZ") is a protocol error,
    // not an internal failure — decodeURIComponent throws URIError here.
    throw new McpError(ErrorCode.InvalidParams, `Not a valid URI: "${uri}"`);
  }
  if (id === '' || id.includes('/')) {
    throw new McpError(ErrorCode.InvalidParams, `Expected moniki://${kind}/<id>, got "${uri}"`);
  }
  return { kind, id };
}

/** Registers the resource template and read handlers on one request server. */
export function registerResourceHandlers(
  server: Server,
  ctx: ServiceContext,
  invoke: InvokeFn,
): void {
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: TEMPLATES.map((template) => ({ ...template })),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    const { kind, id } = parseMonikiUri(uri);
    try {
      // Same pipeline as tool calls: the checker enforces the read grant,
      // drafts and foreign objects answer their service errors unchanged.
      const result = await invoke(RESOURCE_SERVICES[kind], ctx, { id });
      if (kind === 'page') {
        // Card D4: page content crosses the wire as GitHub-flavoured
        // Markdown, not ProseMirror JSON (docs/spec/06 "Content format").
        const { markdown } = result as { markdown: string };
        return { contents: [{ uri, mimeType: 'text/markdown', text: markdown }] };
      }
      return {
        contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(result ?? null) }],
      };
    } catch (err) {
      if (err instanceof ServiceError) {
        // Machine code + translated message as JSON text of the protocol
        // error — clients see why the read failed, never a stack trace.
        const { code, message } = errorResponseBody(err, ctx.t).body.error;
        throw new McpError(ErrorCode.InvalidParams, JSON.stringify({ code, message }));
      }
      ctx.logger.error({ uri }, 'MCP resource read failed');
      ctx.logger.debug({ err }, 'MCP resource read failure details');
      throw new McpError(ErrorCode.InternalError, ctx.t('errors:internal'));
    }
  });
}
