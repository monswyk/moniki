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
  // card V4: one Markdown file of a vault, path-based (docs/spec/13 §11)
  vault: 'vaults.agent_read',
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
  {
    uriTemplate: 'moniki://vault/{vaultId}/{path}',
    name: 'vault file',
    title: 'Moniki vault file',
    description:
      'One Markdown file of a vault, byte for byte as stored (card V4, docs/spec/13 §11). ' +
      '{vaultId} is the vault id from list_vaults, {path} the slash-joined file path.',
    mimeType: 'text/markdown',
  },
] as const;

/** Parses `moniki://<type>/<id>`; every deviation is a clean InvalidParams.
 * The `vault` type is the exception (card V4): after the vault id the URI
 * carries the file path, so slashes are allowed there. */
function parseMonikiUri(uri: string): { kind: ResourceKind; id: string; path: string } {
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
      `Unknown resource type "${url.hostname}" — expected page, chapter, book or vault`,
    );
  }
  let id: string;
  let path = '';
  try {
    const segments = decodeURIComponent(url.pathname.replace(/^\//, '')).split('/');
    id = segments.shift() ?? '';
    path = segments.join('/');
  } catch {
    // A malformed percent-escape ("moniki://page/%ZZ") is a protocol error,
    // not an internal failure — decodeURIComponent throws URIError here.
    throw new McpError(ErrorCode.InvalidParams, `Not a valid URI: "${uri}"`);
  }
  if (id === '') {
    throw new McpError(ErrorCode.InvalidParams, `Expected moniki://${kind}/<id>, got "${uri}"`);
  }
  if (kind === 'vault') {
    if (path === '') {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Expected moniki://vault/<vaultId>/<path>, got "${uri}"`,
      );
    }
  } else if (path !== '') {
    throw new McpError(ErrorCode.InvalidParams, `Expected moniki://${kind}/<id>, got "${uri}"`);
  }
  return { kind, id, path };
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
    const { kind, id, path } = parseMonikiUri(uri);
    try {
      // Same pipeline as tool calls: the checker enforces the read grant,
      // drafts and foreign objects answer their service errors unchanged.
      const result = await invoke(
        RESOURCE_SERVICES[kind],
        ctx,
        kind === 'vault' ? { vault: id, path } : { id },
      );
      if (kind === 'page') {
        // Card D4: page content crosses the wire as GitHub-flavoured
        // Markdown, not ProseMirror JSON (docs/spec/06 "Content format").
        const { markdown } = result as { markdown: string };
        return { contents: [{ uri, mimeType: 'text/markdown', text: markdown }] };
      }
      if (kind === 'vault') {
        // Card V4: the vault file crosses as its stored Markdown text.
        const { content } = result as { content: string };
        return { contents: [{ uri, mimeType: 'text/markdown', text: content }] };
      }
      return {
        contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(result ?? null) }],
      };
    } catch (err) {
      if (err instanceof ServiceError) {
        // Machine code + translated message as JSON text of the protocol
        // error — clients see why the read failed, never a stack trace.
        // Vault resources (card V4) carry their agent tool's guidance text.
        const { code, message } = errorResponseBody(err, ctx.t).body.error;
        const text = kind === 'vault' || err.details !== undefined ? err.message : message;
        throw new McpError(ErrorCode.InvalidParams, JSON.stringify({ code, message: text }));
      }
      ctx.logger.error({ uri }, 'MCP resource read failed');
      ctx.logger.debug({ err }, 'MCP resource read failure details');
      throw new McpError(ErrorCode.InternalError, ctx.t('errors:internal'));
    }
  });
}
