import { z } from 'zod';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { serviceChangesData } from '../services/access.js';
import type { AnyServiceDefinition } from '../services/define.js';
import type { ServiceRegistry } from '../services/registry.js';
import { mcpFileInputAdapters, type McpFileInputAdapter } from './file-input.js';

/** One MCP tool derived from a service definition (docs/spec/06). */
export interface McpToolDefinition {
  /** Tool name — the service's `mcp.tool`. */
  name: string;
  description: string;
  /** JSON Schema of the service's Zod input; the top level is always
   * `type: "object"` as the MCP Tool schema demands. Services with a file
   * input adapter publish the adapter's schema instead — it describes the
   * base64 form the MCP client sends (card D3 point 4). */
  inputSchema: Tool['inputSchema'];
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
  /** Dotted service name handed to `invoke` on tools/call. */
  service: string;
  /** True when the service answers with an HTTP stream (`http.stream`);
   * the call embeds the bytes as an MCP resource up to the size cap
   * (card D3 point 3). */
  stream: boolean;
  /** Central classification (card F4): calling this tool changes data.
   * `tools/list` hides such tools from a read token; a direct call still
   * reaches the invoker, which answers `token_read_only`. */
  changesData: boolean;
  /** Converts MCP file-input JSON into the service's multipart shape;
   * null when the service takes its file form natively (attachments and
   * fonts accept `contentBase64` in their own input schema). */
  fileInput: McpFileInputAdapter | null;
}

/**
 * JSON Schema of a service input, normalised for MCP: the input side of the
 * schema (defaults apply, output transforms do not), no `$schema` keyword and
 * a guaranteed top-level `type: "object"` — Zod 4 keeps that type across
 * `.refine()` and only drops it for unions, where every branch is an object
 * for all service inputs today, so adding it to the top stays truthful.
 */
function inputJsonSchema(input: z.ZodType<unknown>): Tool['inputSchema'] {
  const { $schema: _dropped, ...schema } = z.toJSONSchema(input, {
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  const normalised = schema.type === 'object' ? schema : { type: 'object', ...schema };
  return normalised as Tool['inputSchema'];
}

/**
 * Tool annotations derived from the central data-change classification
 * (card F4 — the same `serviceChangesData` that gates read tokens): a tool
 * is read-only exactly when invoking it changes no data. DELETE is
 * destructive. Both hints are always set explicitly because the MCP default
 * for `destructiveHint` is `true` — omitting it would brand every writing
 * tool destructive.
 */
function toolAnnotations(def: AnyServiceDefinition): McpToolDefinition['annotations'] {
  const readOnly = !serviceChangesData(def);
  return {
    readOnlyHint: readOnly,
    destructiveHint: def.destructive === true || def.http?.method === 'DELETE',
  };
}

/**
 * The MCP tool set of a registry: one entry per service that did not opt out
 * with `mcp: false`, in registration order. Computed once at route
 * registration; the per-request server instances only reference it.
 */
export function buildToolDefinitions(registry: ServiceRegistry): McpToolDefinition[] {
  const tools: McpToolDefinition[] = [];
  for (const def of registry.list()) {
    if (def.mcp === false) {
      continue;
    }
    const fileInput = mcpFileInputAdapters[def.name] ?? null;
    tools.push({
      name: def.mcp.tool,
      description: def.description,
      inputSchema: fileInput !== null ? fileInput.inputSchema : inputJsonSchema(def.input),
      annotations: toolAnnotations(def),
      service: def.name,
      stream: def.http?.stream === true,
      changesData: serviceChangesData(def),
      fileInput,
    });
  }
  return tools;
}
