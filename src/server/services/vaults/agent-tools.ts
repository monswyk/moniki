import { z } from 'zod';
import { scoped } from '../../db/repositories/scoped.js';
import { defineService, type ServiceContext } from '../define.js';
import {
  ConflictError,
  NotFoundError,
  ServiceError,
  ValidationError,
  VersionConflictError,
} from '../errors.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import { liveVaultRow, requireVaultRole, requireVaultsEnabled, sha256Hex } from './guard.js';
import {
  vaultsCreateFolderService,
  vaultsReadFileService,
  vaultsRenameNodeService,
  vaultsMoveNodeService,
  vaultsWriteFileService,
  vaultsProtectNodeService,
} from './nodes.js';
import { vaultsListService, vaultsTreeService } from './vaults.js';
import { vaultsBacklinksService } from './links.js';
import { vaultsGetVersionService, vaultsListVersionsService } from './versions.js';
import {
  vaultsDeleteNodeService,
  vaultsPurgeNodeService,
  vaultsRestoreNodeService,
} from './trash.js';
import { permissionsSetService } from '../permissions/permissions.js';

/**
 * The MCP file tools of spec 13 §11 (card V4): an agent works in a vault
 * exactly like with files in a folder — every tool addresses a `vault` by
 * its name or id and a node by its `/`-joined `path`. The tools are thin
 * path-resolving wrappers over the V3/V3b services: the inner handlers keep
 * ownership of roles, the protected-folder rule, the atomic base-hash write
 * and the link rewrite, so REST and MCP cannot drift apart. All services
 * have no HTTP binding (agents reach them only over `/mcp`); readers carry
 * `readOnly: true` for the F4 classification, deleting ones `destructive`.
 */

const vaultRefSchema = z
  .string()
  .min(1)
  .max(200)
  .describe('The vault by name or id, e.g. "team-notes" or "vlt_..."');
const pathSchema = z
  .string()
  .min(1)
  .max(1000)
  .superRefine((path, ctx) => {
    // spec 13 §2: dot segments are rejected, not silently resolved.
    if (path.startsWith('/') || path.split('/').some((s) => s === '' || s === '.' || s === '..')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path'],
        message:
          'Paths inside the vault are folder segments joined by "/" without leading slash and without "." or ".." segments — list vault_list to see the tree',
      });
    }
  })
  .describe('Node path inside the vault, folders joined by "/", no leading slash');
const hashSchema = z
  .string()
  .length(64)
  .regex(/^[0-9a-f]{64}$/u)
  .describe('64-char sha-256 hex digest of the content you read');

/** A write arrived based on a stale view: names the current hash to retry with. */
class StaleBaseHashError extends ServiceError {
  constructor(path: string, currentHash: string, currentVersion: number) {
    super(
      `version_conflict: "${path}" changed since you read it (current contentHash ${currentHash}, version ${currentVersion}); read it again and retry with this hash.`,
      409,
      'version_conflict',
      { current_hash: currentHash, current_version: currentVersion },
    );
  }
}

// ---------------------------------------------------------------------------
// path helpers
// ---------------------------------------------------------------------------

interface NodeRow {
  id: string;
  parent_id: string | null;
  kind: 'folder' | 'file' | 'attachment';
  name: string;
  content_hash: string | null;
  version: number;
  protected: boolean;
  mime: string | null;
  size: number | null;
  updated_at: number;
}

/** All live nodes of a vault (order-stable; paths are assembled in code). */
async function allNodes(
  ctx: ServiceContext,
  tenantId: string,
  vaultId: string,
): Promise<NodeRow[]> {
  return scoped(ctx.db, tenantId)
    .selectFrom('vault_nodes')
    .select([
      'id',
      'parent_id',
      'kind',
      'name',
      'content_hash',
      'version',
      'protected',
      'mime',
      'size',
      'updated_at',
    ])
    .where('vault_id', '=', vaultId)
    .where('deleted_at', 'is', null)
    .orderBy('position')
    .orderBy('name')
    .execute();
}

function pathIndex(rows: NodeRow[]): Map<string, string> {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const cache = new Map<string, string>();
  const pathOf = (row: NodeRow): string => {
    const cached = cache.get(row.id);
    if (cached !== undefined) {
      return cached;
    }
    const parent = row.parent_id === null ? undefined : byId.get(row.parent_id);
    const path = parent === undefined ? row.name : `${pathOf(parent)}/${row.name}`;
    cache.set(row.id, path);
    return path;
  };
  return new Map(rows.map((row) => [pathOf(row).toLowerCase(), row.id]));
}

function splitPath(path: string): string[] {
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new ValidationError([
      {
        path: 'path',
        message: `Invalid path "${path}": empty, "." and ".." segments are not allowed`,
      },
    ]);
  }
  return segments;
}

/** Small bounded Levenshtein used only for "did you mean" suggestions. */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 8) {
    return 99;
  }
  let prev: number[] = [];
  for (let i = 0; i <= b.length; i += 1) {
    prev.push(i);
  }
  for (let i = 1; i <= a.length; i += 1) {
    const cur: number[] = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur.push(
        Math.min(
          (prev[j] ?? 0) + 1,
          (cur[j - 1] ?? 0) + 1,
          (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      );
    }
    prev = cur;
  }
  return prev[b.length] ?? 99;
}

function suggestPaths(wanted: string, known: string[]): string[] {
  const lower = wanted.toLowerCase();
  const scored = known
    .map((path) => ({ path, score: editDistance(lower, path.toLowerCase()) }))
    .filter((entry) => entry.score <= 6)
    .sort((x, y) => x.score - y.score)
    .slice(0, 3);
  return scored.map((entry) => entry.path);
}

async function resolveAgentVault(ctx: ServiceContext, ref: string) {
  const tenantId = requireTenantContext(ctx, 'Vaults').tenantId;
  await requireVaultsEnabled(ctx, tenantId);
  const db = scoped(ctx.db, tenantId);
  const byId = await liveVaultRow(db, ref);
  if (byId !== undefined) {
    return { tenantId, vault: byId };
  }
  const wanted = ref.toLowerCase();
  const rows = await db
    .selectFrom('vaults')
    .select(['id', 'key', 'name'])
    .where('deleted_at', 'is', null)
    .execute();
  const sameKey = rows.filter((row) => row.key.toLowerCase() === wanted);
  const sameName = rows.filter((row) => row.name.toLowerCase() === wanted);
  const matches = sameKey.length > 0 ? sameKey : sameName;
  if (matches.length === 1) {
    const vault = await liveVaultRow(db, matches[0]!.id);
    if (vault !== undefined) {
      return { tenantId, vault };
    }
  }
  if (matches.length > 1) {
    throw new ValidationError([
      {
        path: 'vault',
        message: `Vault name "${ref}" is ambiguous (${matches.map((m) => m.id).join(', ')}); pass the vault id instead`,
      },
    ]);
  }
  const known = rows.map((row) => row.name);
  const hints = suggestPaths(ref, known);
  throw new NotFoundError(
    `No vault "${ref}".` +
      (hints.length > 0
        ? ` Did you mean one of: ${hints.join(', ')}?`
        : ' Use list_vaults to see the vaults.'),
  );
}

/** Resolves a path to one live node row; the error names similar paths. */
async function resolveNode(
  ctx: ServiceContext,
  tenantId: string,
  vaultId: string,
  path: string,
): Promise<{ row: NodeRow; rows: NodeRow[] }> {
  const rows = await allNodes(ctx, tenantId, vaultId);
  const id = pathIndex(rows).get(path.toLowerCase());
  if (id !== undefined) {
    return { row: rows.find((row) => row.id === id)!, rows };
  }
  const hints = suggestPaths(path, rows.map((row) => row.name).concat(displayPaths(rows)));
  throw new NotFoundError(
    `No file or folder "${path}" in this vault.` +
      (hints.length > 0 ? ` Similar paths: ${hints.join(', ')}.` : '') +
      ' Use vault_list to see the tree.',
  );
}

function displayPaths(rows: NodeRow[]): string[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const cache = new Map<string, string>();
  const pathOf = (row: NodeRow): string => {
    const hit = cache.get(row.id);
    if (hit !== undefined) {
      return hit;
    }
    const parent = row.parent_id === null ? undefined : byId.get(row.parent_id);
    const value = parent === undefined ? row.name : `${pathOf(parent)}/${row.name}`;
    cache.set(row.id, value);
    return value;
  };
  return rows.map(pathOf);
}

/** The folder id a path's parent names; root for a single segment. */
function parentOfPath(rows: NodeRow[], path: string): string | null {
  const cut = path.lastIndexOf('/');
  if (cut === -1) {
    return null;
  }
  const parentId = pathIndex(rows).get(path.slice(0, cut).toLowerCase());
  return parentId ?? null;
}

/** Delegates to an inner service handler; the wrapper already enforced roles. */
async function delegate<TInput, TOutput>(
  service: { handler(ctx: ServiceContext, input: TInput): TOutput | Promise<TOutput> },
  ctx: ServiceContext,
  input: TInput,
): Promise<TOutput> {
  return service.handler(ctx, input);
}

const roleGate = { action: 'authenticated' } as const;

// ---------------------------------------------------------------------------
// list_vaults
// ---------------------------------------------------------------------------

export const vaultAgentListService = defineService({
  name: 'vaults.agent_list',
  description:
    'Lists the vaults you may read, each with your role. Use first to find the vault name for the other vault tools. ' +
    'Example: {}',
  input: z.object({}),
  output: z.object({
    vaults: z.array(
      z.object({
        id: z.string(),
        key: z.string(),
        name: z.string(),
        position: z.number().int(),
        role: z.enum(['admin', 'editor', 'reader']),
      }),
    ),
  }),
  permission: roleGate,
  readOnly: true,
  mcp: { tool: 'list_vaults' },
  handler: (ctx) => delegate(vaultsListService, ctx, {}),
});

// ---------------------------------------------------------------------------
// vault_list
// ---------------------------------------------------------------------------

const folderFilterSchema = z
  .string()
  .max(1000)
  .optional()
  .describe('Only show this folder subtree; empty or omitted: the whole vault');

export const vaultAgentTreeService = defineService({
  name: 'vaults.agent_tree',
  description:
    'Lists files and folders with path, kind, size and change date. Use to see what exists before reading or writing. ' +
    'Example: {"vault":"team-notes","folder":"meetings","depth":2}',
  input: z.object({
    vault: vaultRefSchema,
    folder: folderFilterSchema,
    depth: z
      .number()
      .int()
      .min(0)
      .max(25)
      .optional()
      .describe('How many folder levels under the start to include; default: everything'),
  }),
  output: z.object({
    vault: z.object({ id: z.string(), key: z.string(), name: z.string() }),
    nodes: z.array(
      z.object({
        path: z.string(),
        kind: z.enum(['folder', 'file', 'attachment']),
        size: z.number().nullable(),
        updatedAt: z.number().int(),
        contentHash: z.string().nullable(),
        version: z.number().int(),
        protected: z.boolean(),
      }),
    ),
  }),
  permission: roleGate,
  readOnly: true,
  mcp: { tool: 'vault_list' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'reader');
    const tree = await delegate(vaultsTreeService, ctx, { id: vault.id });
    let nodes = tree.nodes;
    let basePath = '';
    if (input.folder !== undefined && input.folder !== '') {
      const folder = await resolveNode(ctx, tenantId, vault.id, input.folder);
      if (folder.row.kind !== 'folder') {
        throw new ValidationError([
          { path: 'folder', message: `"${input.folder}" is not a folder` },
        ]);
      }
      basePath = `${input.folder}/`;
      nodes = nodes.filter(
        (node) =>
          node.path === input.folder || node.path.toLowerCase().startsWith(basePath.toLowerCase()),
      );
    }
    if (input.depth !== undefined) {
      const startRef = basePath === '' ? 0 : input.folder!.split('/').length - 1;
      nodes = nodes.filter((node) => node.path.split('/').length - 1 - startRef <= input.depth!);
    }
    return {
      vault: { id: vault.id, key: vault.key, name: vault.name },
      nodes: nodes.map((node) => ({
        path: node.path,
        kind: node.kind,
        size: node.size,
        updatedAt: node.updatedAt,
        contentHash: node.contentHash,
        version: node.version,
        protected: node.protected,
      })),
    };
  },
});

// ---------------------------------------------------------------------------
// vault_read (+ the moniki://vault resource)
// ---------------------------------------------------------------------------

export const vaultAgentReadService = defineService({
  name: 'vaults.agent_read',
  description:
    'Reads one Markdown file as text with its contentHash and version. Use before vault_edit or vault_write. ' +
    'Optional from_line/to_line (1-based, inclusive) return only a range. ' +
    'Example: {"vault":"team-notes","path":"meetings/2026-12.md"}',
  input: z.object({
    vault: vaultRefSchema,
    path: pathSchema,
    from_line: z.number().int().min(1).optional(),
    to_line: z.number().int().min(1).optional(),
  }),
  output: z.object({
    path: z.string(),
    content: z.string(),
    contentHash: z.string(),
    version: z.number().int(),
    updatedAt: z.number().int(),
    protected: z.boolean(),
    totalLines: z.number().int(),
  }),
  permission: roleGate,
  readOnly: true,
  mcp: { tool: 'vault_read' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    const { row } = await resolveNode(ctx, tenantId, vault.id, input.path);
    const file = await delegate(vaultsReadFileService, ctx, { id: vault.id, nodeId: row.id });
    const totalLines = file.content.split('\n').length;
    let content = file.content;
    if (input.from_line !== undefined || input.to_line !== undefined) {
      const lines = file.content.split('\n');
      const from = (input.from_line ?? 1) - 1;
      const to = input.to_line ?? lines.length;
      content = lines.slice(from, to).join('\n');
    }
    return {
      path: file.path,
      content,
      contentHash: file.contentHash,
      version: file.version,
      updatedAt: file.updatedAt,
      protected: file.protected,
      totalLines,
    };
  },
});

// ---------------------------------------------------------------------------
// vault_write
// ---------------------------------------------------------------------------

export const vaultAgentWriteService = defineService({
  name: 'vaults.agent_write',
  description:
    'Creates a Markdown file or replaces one entirely. Creating: omit base_hash. Replacing: base_hash must be the contentHash you read — a stale hash answers version_conflict and writes nothing. ' +
    'Example: {"vault":"team-notes","path":"notes/idea.md","content":"# Idea\\n"}',
  input: z.object({
    vault: vaultRefSchema,
    path: pathSchema,
    content: z.string().describe('The full new file content, stored byte for byte'),
    base_hash: hashSchema.optional(),
  }),
  output: z.object({
    path: z.string(),
    contentHash: z.string(),
    version: z.number().int(),
    updatedAt: z.number().int(),
    created: z.boolean(),
  }),
  permission: roleGate,
  mcp: { tool: 'vault_write' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'editor');
    const rows = await allNodes(ctx, tenantId, vault.id);
    const index = pathIndex(rows);
    const segments = splitPath(input.path);
    const name = segments[segments.length - 1]!;
    const parentPath = segments.slice(0, -1).join('/');
    let parentId: string | null = null;
    if (parentPath !== '') {
      const parent = index.get(parentPath.toLowerCase());
      if (parent === undefined || rows.find((r) => r.id === parent)!.kind !== 'folder') {
        throw new NotFoundError(
          `Folder "${parentPath}" does not exist — create it first with vault_mkdir {"vault":"${input.vault}","path":"${parentPath}"}.`,
        );
      }
      parentId = parent;
    }
    const existingId = index.get(input.path.toLowerCase());
    const existing = existingId === undefined ? undefined : rows.find((r) => r.id === existingId);
    if (existing !== undefined && existing.kind !== 'file') {
      throw new ConflictError(`"${input.path}" is a ${existing.kind}, not a Markdown file`);
    }
    if (existing !== undefined && input.base_hash === undefined) {
      throw new ValidationError([
        {
          path: 'base_hash',
          message: `Replacing "${input.path}" requires base_hash — read the file first and pass its current contentHash (${existing.content_hash ?? ''})`,
        },
      ]);
    }
    try {
      const result = await delegate(vaultsWriteFileService, ctx, {
        id: vault.id,
        parentId,
        name,
        content: input.content,
        baseHash: input.base_hash,
      });
      return {
        path: result.path,
        contentHash: result.contentHash,
        version: result.version,
        updatedAt: result.updatedAt,
        created: existing === undefined,
      };
    } catch (err) {
      if (err instanceof VersionConflictError && existing !== undefined) {
        throw new StaleBaseHashError(input.path, existing.content_hash ?? '', err.currentVersion);
      }
      throw err;
    }
  },
});

// ---------------------------------------------------------------------------
// vault_edit / vault_append
// ---------------------------------------------------------------------------

const editSchema = z.object({
  old_text: z
    .string()
    .min(1)
    .describe('Exact text to find; must occur exactly once unless replace_all'),
  new_text: z.string().describe('Replacement text'),
  replace_all: z
    .boolean()
    .optional()
    .describe('Replace every occurrence instead of demanding uniqueness'),
});

/** Applies the edits in memory; every mismatch throws with line numbers. */
export function applyEdits(
  content: string,
  path: string,
  edits: z.infer<typeof editSchema>[],
): { content: string; replaced: number } {
  let text = content;
  let replaced = 0;
  for (const edit of edits) {
    const parts = text.split(edit.old_text);
    const occurrences = parts.length - 1;
    if (occurrences === 0) {
      throw new ValidationError([
        {
          path: 'edits',
          message: `old_text not found in "${path}": ${JSON.stringify(edit.old_text.slice(0, 80))} — read the file with vault_read and copy the exact text (line endings included).`,
        },
      ]);
    }
    if (occurrences > 1 && edit.replace_all !== true) {
      const lines: number[] = [];
      let cursor = 0;
      while (true) {
        const at = text.indexOf(edit.old_text, cursor);
        if (at === -1) break;
        lines.push(text.slice(0, at).split('\n').length);
        cursor = at + edit.old_text.length;
      }
      throw new ValidationError([
        {
          path: 'edits',
          message: `old_text found ${occurrences} times in "${path}" (lines ${lines.join(', ')}) — make it unique or set replace_all: true.`,
        },
      ]);
    }
    text = parts.join(edit.new_text);
    replaced += occurrences;
  }
  return { content: text, replaced };
}

/** Read-apply-guarded-write: the guarded inner write makes it all-or-nothing. */
async function editFile(
  ctx: ServiceContext,
  input: { vault: string; path: string },
  apply: (content: string, path: string) => string,
): Promise<{ path: string; contentHash: string; version: number; updatedAt: number }> {
  const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
  await requireVaultRole(ctx, vault.id, 'editor');
  const { row } = await resolveNode(ctx, tenantId, vault.id, input.path);
  if (row.kind !== 'file') {
    throw new ConflictError(`"${input.path}" is a ${row.kind}, only Markdown files can be edited`);
  }
  const file = await delegate(vaultsReadFileService, ctx, { id: vault.id, nodeId: row.id });
  const next = apply(file.content, file.path);
  try {
    const result = await delegate(vaultsWriteFileService, ctx, {
      id: vault.id,
      parentId: parentOfPath(await allNodes(ctx, tenantId, vault.id), file.path),
      name: file.name,
      content: next,
      baseHash: file.contentHash,
    });
    return {
      path: result.path,
      contentHash: result.contentHash,
      version: result.version,
      updatedAt: result.updatedAt,
    };
  } catch (err) {
    if (err instanceof VersionConflictError) {
      const fresh = await delegate(vaultsReadFileService, ctx, { id: vault.id, nodeId: row.id });
      throw new StaleBaseHashError(file.path, fresh.contentHash, fresh.version);
    }
    throw err;
  }
}

export const vaultAgentEditService = defineService({
  name: 'vaults.agent_edit',
  description:
    'Replaces exact text passages in a Markdown file — the exact old_text is the conflict check, no base_hash needed. Each old_text must occur exactly once unless replace_all. All edits land in one write or none. The answer carries the new contentHash. ' +
    'Example: {"vault":"team-notes","path":"todo.md","edits":[{"old_text":"- [ ] write spec","new_text":"- [x] write spec"}]}',
  input: z.object({
    vault: vaultRefSchema,
    path: pathSchema,
    edits: z.array(editSchema).min(1).describe('Edits applied in order'),
  }),
  output: z.object({
    path: z.string(),
    contentHash: z.string(),
    version: z.number().int(),
    updatedAt: z.number().int(),
  }),
  permission: roleGate,
  mcp: { tool: 'vault_edit' },
  handler: async (ctx, input) =>
    editFile(ctx, input, (content, path) => applyEdits(content, path, input.edits).content),
});

export const vaultAgentAppendService = defineService({
  name: 'vaults.agent_append',
  description:
    'Adds text to the end of a Markdown file without sending the whole file. base_hash must be the contentHash you read (a stale hash answers version_conflict). ' +
    'Example: {"vault":"team-notes","path":"journal.md","text":"## 2026-12-29\\nDone.\\n","base_hash":"<hash>"}',
  input: z.object({
    vault: vaultRefSchema,
    path: pathSchema,
    text: z.string().min(1).describe('Text appended byte for byte behind the current content'),
    base_hash: hashSchema.optional(),
  }),
  output: z.object({
    path: z.string(),
    contentHash: z.string(),
    version: z.number().int(),
    updatedAt: z.number().int(),
  }),
  permission: roleGate,
  mcp: { tool: 'vault_append' },
  handler: async (ctx, input) => {
    if (input.base_hash === undefined) {
      // the hash is still looked up so a plain append cannot clobber a
      // concurrent change silently; spec 13 §5 wants every write based on it
      const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
      const { row } = await resolveNode(ctx, tenantId, vault.id, input.path);
      if (row.kind !== 'file') {
        throw new ConflictError(
          `"${input.path}" is a ${row.kind}, only Markdown files can be appended`,
        );
      }
      const file = await delegate(vaultsReadFileService, ctx, { id: vault.id, nodeId: row.id });
      throw new ValidationError([
        {
          path: 'base_hash',
          message: `vault_append requires base_hash — the current contentHash of "${input.path}" is ${file.contentHash}`,
        },
      ]);
    }
    // the append always races: refuse when the hash does not match the live row
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    const { row } = await resolveNode(ctx, tenantId, vault.id, input.path);
    if (row.kind !== 'file') {
      throw new ConflictError(
        `"${input.path}" is a ${row.kind}, only Markdown files can be appended`,
      );
    }
    if (row.content_hash !== input.base_hash) {
      throw new StaleBaseHashError(input.path, row.content_hash ?? '', row.version);
    }
    return editFile(ctx, input, (content) => content + input.text);
  },
});

// ---------------------------------------------------------------------------
// vault_mkdir
// ---------------------------------------------------------------------------

export const vaultAgentMkdirService = defineService({
  name: 'vaults.agent_mkdir',
  description:
    'Creates a folder, including missing parent folders (like mkdir -p); an existing folder is reported, nothing is changed. ' +
    'Example: {"vault":"team-notes","path":"projects/2026/planning"}',
  input: z.object({ vault: vaultRefSchema, path: pathSchema }),
  output: z.object({ path: z.string(), created: z.boolean() }),
  permission: roleGate,
  mcp: { tool: 'vault_mkdir' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'editor');
    const segments = splitPath(input.path);
    let parentId: string | null = null;
    let created = false;
    let currentPath = '';
    for (const segment of segments) {
      const rows = await allNodes(ctx, tenantId, vault.id);
      const index = pathIndex(rows);
      currentPath = currentPath === '' ? segment : `${currentPath}/${segment}`;
      const hit = index.get(currentPath.toLowerCase());
      if (hit !== undefined) {
        const node = rows.find((r) => r.id === hit)!;
        if (node.kind !== 'folder') {
          throw new ConflictError(
            `"${currentPath}" exists as a ${node.kind} — a folder is needed here`,
          );
        }
        parentId = node.id;
        continue;
      }
      const made: { id: string } = await delegate(vaultsCreateFolderService, ctx, {
        id: vault.id,
        parentId,
        name: segment,
      });
      parentId = made.id;
      created = true;
    }
    return { path: currentPath, created };
  },
});

// ---------------------------------------------------------------------------
// vault_move
// ---------------------------------------------------------------------------

export const vaultAgentMoveService = defineService({
  name: 'vaults.agent_move',
  description:
    'Moves or renames a file, attachment or folder to a new path (links pointing at it are rewritten and listed in the answer). The target folder must already exist. ' +
    'Example: {"vault":"team-notes","path":"draft.md","new_path":"pages/draft-v2.md"}',
  input: z.object({
    vault: vaultRefSchema,
    path: pathSchema,
    new_path: z
      .string()
      .min(1)
      .max(1000)
      .describe('Full new path; parent = target folder, last segment = new name'),
  }),
  output: z.object({
    path: z.string(),
    linksUpdated: z.array(z.object({ path: z.string() })),
    linksSkipped: z.array(z.object({ path: z.string() })),
  }),
  permission: roleGate,
  mcp: { tool: 'vault_move' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'editor');
    const rows = await allNodes(ctx, tenantId, vault.id);
    const sourceId = pathIndex(rows).get(input.path.toLowerCase());
    if (sourceId === undefined) {
      const hints = suggestPaths(input.path, displayPaths(rows));
      throw new NotFoundError(
        `Nothing to move at "${input.path}".` +
          (hints.length > 0 ? ` Similar paths: ${hints.join(', ')}.` : ''),
      );
    }
    const target = pathIndex(rows).get(input.new_path.toLowerCase());
    if (target !== undefined && target !== sourceId) {
      throw new ConflictError(`"${input.new_path}" already exists — pick a free name`);
    }
    const newSegments = splitPath(input.new_path);
    const newName = newSegments[newSegments.length - 1]!;
    const newParentPath = newSegments.slice(0, -1).join('/');
    let targetParentId: string | null = null;
    if (newParentPath !== '') {
      const parent = pathIndex(rows).get(newParentPath.toLowerCase());
      if (parent === undefined || rows.find((r) => r.id === parent)!.kind !== 'folder') {
        throw new NotFoundError(
          `Target folder "${newParentPath}" does not exist — create it with vault_mkdir first.`,
        );
      }
      targetParentId = parent;
    }
    const currentParentId = rows.find((r) => r.id === sourceId)!.parent_id;
    const merged = {
      updated: new Map<string, { path: string }>(),
      skipped: new Map<string, { path: string }>(),
    };
    if (targetParentId !== currentParentId) {
      const moved = await delegate(vaultsMoveNodeService, ctx, {
        id: vault.id,
        nodeId: sourceId,
        targetParentId,
      });
      for (const file of moved.linksUpdated)
        merged.updated.set(file.path.toLowerCase(), { path: file.path });
      for (const file of moved.linksSkipped)
        merged.skipped.set(file.path.toLowerCase(), { path: file.path });
    }
    const nodeNow = rows.find((r) => r.id === sourceId)!;
    const wantedName =
      newName.toLowerCase() !== nodeNow.name.toLowerCase() || newName !== nodeNow.name;
    if (wantedName) {
      const renamed = await delegate(vaultsRenameNodeService, ctx, {
        id: vault.id,
        nodeId: sourceId,
        name: newName,
      });
      for (const file of renamed.linksUpdated)
        merged.updated.set(file.path.toLowerCase(), { path: file.path });
      for (const file of renamed.linksSkipped)
        merged.skipped.set(file.path.toLowerCase(), { path: file.path });
    }
    return {
      path: input.new_path,
      linksUpdated: [...merged.updated.values()],
      linksSkipped: [...merged.skipped.values()],
    };
  },
});

// ---------------------------------------------------------------------------
// vault_delete / vault_restore / vault_purge
// ---------------------------------------------------------------------------

/** Finds a trashed node by its path (walking also through deleted folders). */
async function resolveTrashedPath(
  ctx: ServiceContext,
  tenantId: string,
  vaultId: string,
  path: string,
): Promise<string> {
  const segments = splitPath(path);
  let parentId: string | null = null;
  let current = '';
  for (const segment of segments) {
    const wanted = segment.toLowerCase();
    const base = scoped(ctx.db, tenantId)
      .selectFrom('vault_nodes')
      .select(['id'])
      .where('vault_id', '=', vaultId)
      .where((eb) => eb.or([eb(eb.fn('lower', ['name']), '=', wanted), eb('name', '=', segment)]));
    const step =
      parentId === null
        ? base.where('parent_id', 'is', null)
        : base.where('parent_id', '=', parentId);
    const candidates: { id: string }[] = await step.execute();
    if (candidates.length === 0) {
      throw new NotFoundError(
        `Nothing trashed at "${path}" — the path does not exist in the trash (deleted_at is set for trashed nodes).`,
      );
    }
    const hit = candidates[0]!;
    parentId = hit.id;
    current = current === '' ? segment : `${current}/${segment}`;
  }
  return parentId!;
}

export const vaultAgentDeleteService = defineService({
  name: 'vaults.agent_delete',
  description:
    'Moves a file, attachment or folder (with its subtree) into the trash — restore it later with vault_restore. Destructive: nothing is lost, but it disappears from the live tree. ' +
    'Example: {"vault":"team-notes","path":"drafts/old-draft.md"}',
  input: z.object({ vault: vaultRefSchema, path: pathSchema }),
  output: z.object({ path: z.string(), deletedNodes: z.number().int() }),
  permission: roleGate,
  destructive: true,
  mcp: { tool: 'vault_delete' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'editor');
    const { row } = await resolveNode(ctx, tenantId, vault.id, input.path);
    const result = await delegate(vaultsDeleteNodeService, ctx, { id: vault.id, nodeId: row.id });
    return { path: input.path, deletedNodes: result.deletedNodes };
  },
});

export const vaultAgentRestoreService = defineService({
  name: 'vaults.agent_restore',
  description:
    'Restores a trashed file or folder (with its subtree) to its old place; a name a live sibling took meanwhile yields a numbered name, so the answer names the restored path. ' +
    'Example: {"vault":"team-notes","path":"drafts/old-draft.md"}',
  input: z.object({ vault: vaultRefSchema, path: pathSchema }),
  output: z.object({ path: z.string(), renamed: z.boolean(), restoredNodes: z.number().int() }),
  permission: roleGate,
  mcp: { tool: 'vault_restore' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'editor');
    const nodeId = await resolveTrashedPath(ctx, tenantId, vault.id, input.path);
    const result = await delegate(vaultsRestoreNodeService, ctx, { id: vault.id, nodeId });
    return { path: result.path, renamed: result.renamed, restoredNodes: result.restoredNodes };
  },
});

export const vaultAgentPurgeService = defineService({
  name: 'vaults.agent_purge',
  description:
    'Removes a trashed node and its whole content for good (rows, versions, stored bytes). Needs vault admin. Destructive and irreversible — only after vault_delete. ' +
    'Example: {"vault":"team-notes","path":"drafts/old-draft.md"}',
  input: z.object({ vault: vaultRefSchema, path: pathSchema }),
  output: z.object({ purgedNodes: z.number().int() }),
  permission: roleGate,
  destructive: true,
  mcp: { tool: 'vault_purge' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'admin');
    const nodeId = await resolveTrashedPath(ctx, tenantId, vault.id, input.path);
    const result = await delegate(vaultsPurgeNodeService, ctx, { id: vault.id, nodeId });
    return { purgedNodes: result.purgedNodes };
  },
});

// ---------------------------------------------------------------------------
// vault_search
// ---------------------------------------------------------------------------

const SEARCH_DEADLINE_MS = 3000;
const SEARCH_MAX_BYTES = 8 * 1024 * 1024;
const SEARCH_MAX_HITS = 200;
const SEARCH_MAX_LINE_CHARS = 4096;
const SEARCH_MAX_PATTERN = 200;

/** Rejects patterns whose shape can blow up exponentially (card V4 task 4). */
export function assertSafePattern(pattern: string): RegExp {
  if (pattern.length > SEARCH_MAX_PATTERN) {
    throw new ValidationError([
      {
        path: 'query',
        message: `Regular expressions are limited to ${SEARCH_MAX_PATTERN} characters`,
      },
    ]);
  }
  if (/\\\d/u.test(pattern) || /\{(\d{3,})(,\d*)?\}/u.test(pattern)) {
    throw new ValidationError([
      {
        path: 'query',
        message:
          'Pattern rejected: backreferences and repetitions above 99 are not allowed in vault_search.',
      },
    ]);
  }
  // A group followed by a quantifier can backtrack exponentially (`(a{2,9})+`, `((a)){100}`,
  // `(a|b)+`) and `regex.test` cannot be preempted — reject the whole shape before executing
  // anything. Escaped sequences are blanked first so `\(` or `\\` never count as a group.
  const shape = pattern.replace(/\\[\s\S]/gu, '\u0001');
  if (/\((?:[^()]|\([^()]*\))*\)\s*[*+{]/u.test(shape)) {
    throw new ValidationError([
      {
        path: 'query',
        message:
          'Pattern rejected: quantified groups — a group followed by *, + or {n,m} — are not allowed in vault_search because they can hang the search. Rewrite the pattern without repeating a group, or use mode "text".',
      },
    ]);
  }
  try {
    return new RegExp(pattern, 'gu');
  } catch {
    throw new ValidationError([
      { path: 'query', message: `"${pattern}" is not a valid regular expression` },
    ]);
  }
}

function likeEscape(term: string): string {
  return term.replace(/[\\%_]/gu, (char) => `\\${char}`);
}

interface SearchHit {
  path: string;
  line: number;
  text: string;
  context: string[];
}

export const vaultAgentSearchService = defineService({
  name: 'vaults.agent_search',
  description:
    'Finds text or a safe regular expression in file contents; hits carry path, line number and context lines. Use to locate a passage before vault_edit. Pagination: pass the returned cursor to continue. ' +
    'Example: {"vault":"team-notes","query":"deadline","folder":"meetings","limit":20}',
  input: z.object({
    vault: vaultRefSchema,
    query: z
      .string()
      .min(1)
      .max(500)
      .describe('Text to find (mode "text") or regular expression (mode "regex")'),
    mode: z
      .enum(['text', 'regex'])
      .optional()
      .describe('Default "text": case-insensitive plain substring'),
    folder: folderFilterSchema,
    name_filter: z
      .string()
      .max(200)
      .optional()
      .describe('Only files whose name contains this text'),
    case_sensitive: z.boolean().optional(),
    context_lines: z
      .number()
      .int()
      .min(0)
      .max(5)
      .optional()
      .describe('Lines around a hit; default 1'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(SEARCH_MAX_HITS)
      .optional()
      .describe('Max hits per call; default 50'),
    cursor: z
      .string()
      .optional()
      .describe(
        'The cursor from the previous answer to continue; it marks where the scan stopped, so it also resumes a search that ended by deadline or size without a hit',
      ),
  }),
  output: z.object({
    hits: z.array(
      z.object({
        path: z.string(),
        line: z.number().int(),
        text: z.string(),
        context: z.array(z.string()),
      }),
    ),
    has_more: z.boolean(),
    cursor: z.string().nullable(),
    stopped_by: z
      .enum(['limit', 'deadline', 'size', 'done'])
      .describe('Why the answer stopped — deadline/size mean more files were not scanned'),
  }),
  permission: roleGate,
  readOnly: true,
  mcp: { tool: 'vault_search' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'reader');
    const deadline = Date.now() + SEARCH_DEADLINE_MS;
    const limit = input.limit ?? 50;
    const contextLines = input.context_lines ?? 1;

    // portable SQL pre-filter: live Markdown files, name filter pushed down
    let query = scoped(ctx.db, tenantId)
      .selectFrom('vault_nodes')
      .select(['id', 'parent_id', 'name'])
      .where('vault_id', '=', vault.id)
      .where('deleted_at', 'is', null)
      .where('kind', '=', 'file');
    if (input.name_filter !== undefined && input.name_filter !== '') {
      query = query.where((eb) =>
        eb(eb.fn('lower', ['name']), 'like', `%${likeEscape(input.name_filter!.toLowerCase())}%`),
      );
    }
    let candidates = await query.orderBy('position').execute();
    if (input.folder !== undefined && input.folder !== '') {
      const tree = await delegate(vaultsTreeService, ctx, { id: vault.id });
      const folder = tree.nodes.find(
        (node) => node.kind === 'folder' && node.path.toLowerCase() === input.folder!.toLowerCase(),
      );
      if (folder === undefined) {
        throw new NotFoundError(`Folder "${input.folder}" not found — see vault_list.`);
      }
      const prefix = `${folder.path.toLowerCase()}/`;
      const inside = new Set(
        tree.nodes
          .filter((node) => node.path.toLowerCase().startsWith(prefix))
          .map((node) => node.id),
      );
      candidates = candidates.filter((row) => inside.has(row.id));
    }
    const allRows = await allNodes(ctx, tenantId, vault.id);
    const pathOfId = new Map<string, string>();
    for (const candidate of candidates) {
      pathOfId.set(candidate.id, findPath(allRows, candidate.id));
    }
    const ordered = [...candidates].sort((a, b) => {
      const pa = pathOfId.get(a.id) ?? '';
      const pb = pathOfId.get(b.id) ?? '';
      return pa < pb ? -1 : pa > pb ? 1 : 0;
    });

    const regex = input.mode === 'regex' ? assertSafePattern(input.query) : null;
    const needle = input.case_sensitive === true ? input.query : input.query.toLowerCase();
    let resumeFile = '';
    let resumeLine = 0;
    if (input.cursor !== undefined) {
      try {
        const parsed = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as {
          path: string;
          line: number;
        };
        resumeFile = parsed.path;
        resumeLine = parsed.line;
      } catch {
        throw new ValidationError([
          { path: 'cursor', message: 'cursor is not a value returned by vault_search' },
        ]);
      }
    }

    const scan = await scanVaultFiles({
      files: ordered.map((candidate) => ({
        id: candidate.id,
        path: pathOfId.get(candidate.id) ?? '',
      })),
      loadContent: async (id) =>
        (
          await scoped(ctx.db, tenantId)
            .selectFrom('vault_nodes')
            .select(['content'])
            .where('id', '=', id)
            .executeTakeFirst()
        )?.content ?? '',
      matches:
        regex !== null
          ? (line) => matchLine(regex, line)
          : (line) => (input.case_sensitive === true ? line : line.toLowerCase()).includes(needle),
      limit,
      contextLines,
      deadline,
      resume: resumeFile === '' ? null : { path: resumeFile, line: resumeLine },
    });

    const cursor =
      scan.frontier !== null
        ? Buffer.from(JSON.stringify(scan.frontier), 'utf8').toString('base64url')
        : null;
    return {
      hits: scan.hits,
      has_more: scan.stopped !== 'done',
      cursor,
      stopped_by: scan.stopped,
    };
  },
});

interface ScanFrontier {
  path: string;
  line: number;
}

/**
 * The file scan of vault_search, split out so the frontier semantics are testable directly.
 * The cursor is the SCAN frontier — the file/line the scan stopped at — never the last hit,
 * so a deadline or size stop that found nothing is still resumable (card V4 task 1:
 * "limit with continuation"). `matches` is only ever called with a line at most
 * SEARCH_MAX_LINE_CHARS long; the pattern guard in assertSafePattern runs before this.
 */
export async function scanVaultFiles(options: {
  files: Array<{ id: string; path: string }>;
  loadContent: (id: string) => Promise<string>;
  matches: (line: string) => boolean;
  limit: number;
  contextLines: number;
  deadline: number;
  now?: () => number;
  maxBytes?: number;
  resume: ScanFrontier | null;
}): Promise<{
  hits: SearchHit[];
  stopped: 'limit' | 'deadline' | 'size' | 'done';
  frontier: ScanFrontier | null;
}> {
  const now = options.now ?? ((): number => Date.now());
  const maxBytes = options.maxBytes ?? SEARCH_MAX_BYTES;
  const hits: SearchHit[] = [];
  let scannedBytes = 0;
  let stopped: 'limit' | 'deadline' | 'size' | 'done' = 'done';
  let frontier: ScanFrontier | null = null;
  outer: for (const file of options.files) {
    const resume = options.resume;
    if (resume !== null && file.path < resume.path) {
      // fully scanned before the frontier — skip it entirely, do not count it against the caps
      continue;
    }
    if (scannedBytes > 0 && now() > options.deadline) {
      stopped = 'deadline';
      frontier = { path: file.path, line: 0 };
      break outer;
    }
    if (scannedBytes > maxBytes) {
      stopped = 'size';
      frontier = { path: file.path, line: 0 };
      break outer;
    }
    const content = await options.loadContent(file.id);
    scannedBytes += Buffer.byteLength(content, 'utf8');
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (line.length > SEARCH_MAX_LINE_CHARS) {
        continue;
      }
      if (!options.matches(line)) {
        continue;
      }
      if (resume !== null && file.path === resume.path && i + 1 <= resume.line) {
        continue;
      }
      hits.push({
        path: file.path,
        line: i + 1,
        text: line.slice(0, SEARCH_MAX_LINE_CHARS),
        context: lines.slice(Math.max(0, i - options.contextLines), i + 1 + options.contextLines),
      });
      if (hits.length >= options.limit) {
        stopped = 'limit';
        frontier = { path: file.path, line: i + 1 };
        break outer;
      }
    }
  }
  return { hits, stopped, frontier };
}

function matchLine(regex: RegExp, line: string): boolean {
  regex.lastIndex = 0;
  return regex.test(line);
}

/** Rebuilds one node's display path without walking all nodes again. */
function findPath(rows: NodeRow[], id: string): string {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const parts: string[] = [];
  let current = byId.get(id);
  while (current !== undefined) {
    parts.unshift(current.name);
    current = current.parent_id === null ? undefined : byId.get(current.parent_id);
  }
  return parts.join('/');
}

// ---------------------------------------------------------------------------
// vault_backlinks / vault_history / vault_read_version
// ---------------------------------------------------------------------------

export const vaultAgentBacklinksService = defineService({
  name: 'vaults.agent_backlinks',
  description:
    'Lists the files whose links point at one node (with the path each link uses). Use before moving or deleting to see what refers to a file. ' +
    'Example: {"vault":"team-notes","path":"pages/architecture.md"}',
  input: z.object({ vault: vaultRefSchema, path: pathSchema }),
  output: z.object({
    links: z.array(
      z.object({
        path: z.string(),
        targetPath: z.string(),
        anchor: z.string().nullable(),
      }),
    ),
  }),
  permission: roleGate,
  readOnly: true,
  mcp: { tool: 'vault_backlinks' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'reader');
    const { row } = await resolveNode(ctx, tenantId, vault.id, input.path);
    const result = await delegate(vaultsBacklinksService, ctx, { id: vault.id, nodeId: row.id });
    return {
      links: result.links.map((link) => ({
        path: link.path,
        targetPath: link.targetPath,
        anchor: link.anchor,
      })),
    };
  },
});

export const vaultAgentHistoryService = defineService({
  name: 'vaults.agent_history',
  description:
    'Lists the stored versions of a file, newest first (version, author, source, token name, date) — without content. Read one with vault_read_version. ' +
    'Example: {"vault":"team-notes","path":"journal.md"}',
  input: z.object({ vault: vaultRefSchema, path: pathSchema }),
  output: z.object({
    versions: z.array(
      z.object({
        version: z.number().int(),
        authorId: z.string().nullable(),
        source: z.enum(['ui', 'mcp', 'import']),
        tokenName: z.string().nullable(),
        createdAt: z.number().int(),
      }),
    ),
  }),
  permission: roleGate,
  readOnly: true,
  mcp: { tool: 'vault_history' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'reader');
    const { row } = await resolveNode(ctx, tenantId, vault.id, input.path);
    if (row.kind !== 'file') {
      throw new ConflictError(`"${input.path}" is a ${row.kind}, only files have versions`);
    }
    return delegate(vaultsListVersionsService, ctx, { id: vault.id, nodeId: row.id });
  },
});

export const vaultAgentReadVersionService = defineService({
  name: 'vaults.agent_read_version',
  description:
    'Reads one stored version of a file with its content. Use to compare against the live text. ' +
    'Example: {"vault":"team-notes","path":"journal.md","version":3}',
  input: z.object({
    vault: vaultRefSchema,
    path: pathSchema,
    version: z.number().int().min(1),
  }),
  output: z.object({
    version: z.number().int(),
    authorId: z.string().nullable(),
    source: z.enum(['ui', 'mcp', 'import']),
    tokenName: z.string().nullable(),
    createdAt: z.number().int(),
    content: z.string(),
    contentHash: z.string(),
  }),
  permission: roleGate,
  readOnly: true,
  mcp: { tool: 'vault_read_version' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'reader');
    const { row } = await resolveNode(ctx, tenantId, vault.id, input.path);
    if (row.kind !== 'file') {
      throw new ConflictError(`"${input.path}" is a ${row.kind}, only files have versions`);
    }
    const result = await delegate(vaultsGetVersionService, ctx, {
      id: vault.id,
      nodeId: row.id,
      version: input.version,
    });
    return { ...result, contentHash: sha256Hex(result.content) };
  },
});

// ---------------------------------------------------------------------------
// administration: vault_set_role / vault_protect (vault_purge lives above)
// ---------------------------------------------------------------------------

export const vaultAgentSetRoleService = defineService({
  name: 'vaults.agent_set_role',
  description:
    'Grants a role (admin, editor, reader) or removes it (none) for a user or group on a vault. Needs vault admin. Principal ids come from list_users / list_groups. ' +
    'Example: {"vault":"team-notes","principal_id":"usr_...","role":"editor"}',
  input: z.object({
    vault: vaultRefSchema,
    principal_id: z.string().min(1).max(64),
    principal_type: z.enum(['user', 'group']).optional().describe('Default "user"'),
    role: z.enum(['admin', 'editor', 'reader', 'none']),
  }),
  output: z.object({
    vault_id: z.string(),
    principal_id: z.string(),
    role: z.enum(['admin', 'editor', 'reader', 'none']),
  }),
  permission: roleGate,
  mcp: { tool: 'vault_set_role' },
  handler: async (ctx, input) => {
    const { vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'admin');
    await delegate(permissionsSetService, ctx, {
      objectType: 'vault',
      objectId: vault.id,
      principalType: input.principal_type ?? 'user',
      principalId: input.principal_id,
      role: input.role,
    });
    return {
      vault_id: vault.id,
      principal_id: input.principal_id,
      role: input.role,
    };
  },
});

export const vaultAgentProtectService = defineService({
  name: 'vaults.agent_protect',
  description:
    'Marks a folder protected (only vault admins may write below it) or lifts the mark. Needs vault admin. Guidance folders stay writable for humans only. ' +
    'Example: {"vault":"team-notes","path":"guidance","protected":true}',
  input: z.object({
    vault: vaultRefSchema,
    path: pathSchema,
    protected: z.boolean(),
  }),
  output: z.object({ path: z.string(), protected: z.boolean() }),
  permission: roleGate,
  mcp: { tool: 'vault_protect' },
  handler: async (ctx, input) => {
    const { tenantId, vault } = await resolveAgentVault(ctx, input.vault);
    await requireVaultRole(ctx, vault.id, 'admin');
    const { row } = await resolveNode(ctx, tenantId, vault.id, input.path);
    await delegate(vaultsProtectNodeService, ctx, {
      id: vault.id,
      nodeId: row.id,
      protected: input.protected,
    });
    return { path: input.path, protected: input.protected };
  },
});

/** Every vault agent tool (spec 13 §11, card V4), registered with the app. */
export const vaultAgentServices = [
  vaultAgentListService,
  vaultAgentTreeService,
  vaultAgentReadService,
  vaultAgentWriteService,
  vaultAgentEditService,
  vaultAgentAppendService,
  vaultAgentMkdirService,
  vaultAgentMoveService,
  vaultAgentDeleteService,
  vaultAgentRestoreService,
  vaultAgentPurgeService,
  vaultAgentSearchService,
  vaultAgentBacklinksService,
  vaultAgentHistoryService,
  vaultAgentReadVersionService,
  vaultAgentSetRoleService,
  vaultAgentProtectService,
];
