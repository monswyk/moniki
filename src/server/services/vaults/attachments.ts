import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { fileTypeFromBuffer } from 'file-type';
import { scoped } from '../../db/repositories/scoped.js';
import { newId } from '../../db/util.js';
import { defineService } from '../define.js';
import { FileTooLargeError, NotFoundError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import { publishVaultNodeEvent } from './live.js';
import { contentDisposition, sanitizeFilename } from '../attachments/attachments.js';
import {
  assertNotProtectedWrite,
  folderPrefix,
  liveVaultRow,
  nameKeyOf,
  requireVaultRole,
  requireVaultsEnabled,
  requireVaultWrite,
  validateNodeName,
  type VaultDb,
} from './guard.js';
import { nextPosition } from '../hierarchy/position.js';
import { reresolveVaultLinks } from './links.js';
import { uniqueName } from './naming.js';

/**
 * Vault attachments (card V3b, docs/spec/13 §3/§8): binaries stored through
 * the same `StorageAdapter` as page attachments, addressed as vault nodes
 * (`kind: 'attachment'`) so the tree, trash and links treat them uniformly.
 * Upload enforces `MAX_UPLOAD_MB` (`ctx.runtime.maxUploadBytes`), sniffs the
 * MIME type from magic bytes with the declared type as fallback, and answers
 * a name clash with a numbered free name — spec 13 §3 lets an upload pick
 * its name, §2 keeps names unique per folder. Serving uses the page
 * attachment headers (card 21): the sniffed type, a safe
 * Content-Disposition (SVG always downloads), immutable private caching and
 * nosniff.
 */

const idSchema = z.string().min(1).max(64);
const parentIdSchema = z.string().min(1).max(64).nullable();
const MIME_MAX = 100;
const SNIFF_SAMPLE = 4192;

const uploadInputSchema = z.object({
  id: idSchema,
  // multipart carries the file part; the target folder arrives as the
  // `parentId` query parameter (omitted: the vault root)
  parentId: parentIdSchema.optional(),
  file: z.object({
    filename: z.string().min(1),
    mimeType: z.string().optional(),
    data: z.instanceof(Buffer),
  }),
});

type UploadInput = z.infer<typeof uploadInputSchema>;

function oversizeMessage(filename: string, bytes: number, maxBytes: number): string {
  return `"${filename}" is ${bytes} bytes; the limit is ${maxBytes} bytes`;
}

function decodeUpload(
  input: UploadInput,
  maxBytes: number,
): { filename: string; mimeType: string | undefined; bytes: Buffer } {
  if (input.file.data.length > maxBytes) {
    throw new FileTooLargeError(
      oversizeMessage(input.file.filename, input.file.data.length, maxBytes),
    );
  }
  return { filename: input.file.filename, mimeType: input.file.mimeType, bytes: input.file.data };
}

/** A declared MIME type is trusted only as a well-formed, short token
 * (same rule as page attachments, card 21). */
function normaliseDeclaredMime(declared: string | undefined): string {
  const value = (declared ?? '').trim().toLowerCase();
  if (
    value.length === 0 ||
    value.length > MIME_MAX ||
    !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(value)
  ) {
    return 'application/octet-stream';
  }
  return value;
}

/** Next sibling position (step 1024) inside a transaction (spec 02). */
async function siblingPosition(
  db: VaultDb,
  vaultId: string,
  parentId: string | null,
): Promise<number> {
  const rows = await db
    .selectFrom('vault_nodes')
    .select('position')
    .where('vault_id', '=', vaultId)
    .where('parent_id', parentId === null ? 'is' : '=', parentId)
    .where('deleted_at', 'is', null)
    .execute();
  return nextPosition(rows.map((row) => row.position));
}

async function takenNames(
  db: VaultDb,
  vaultId: string,
  parentId: string | null,
): Promise<Set<string>> {
  const rows = await db
    .selectFrom('vault_nodes')
    .select('name')
    .where('vault_id', '=', vaultId)
    .where('parent_id', parentId === null ? 'is' : '=', parentId)
    .where('deleted_at', 'is', null)
    .execute();
  return new Set(rows.map((row) => row.name.toLowerCase()));
}

export const vaultsUploadAttachmentService = defineService({
  name: 'vaults.upload_attachment',
  description:
    'Uploads a binary as an attachment node of a vault folder (spec 13 §3). ' +
    'REST multipart upload only (the target folder travels as the parentId ' +
    'query parameter); files above MAX_UPLOAD_MB are refused, the MIME type ' +
    'is sniffed from magic bytes with the declared type as fallback, and a ' +
    'taken name yields a numbered free name. Needs editor; protected folders ' +
    'are admin-only.',
  input: uploadInputSchema,
  output: z.object({
    id: z.string(),
    parentId: z.string().nullable(),
    name: z.string(),
    path: z.string(),
    mime: z.string(),
    size: z.number().int(),
    renamed: z.boolean(),
  }),
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'POST', path: '/api/vaults/:id/attachments', multipart: true },
  mcp: false,
  mcpReason: 'binary uploads are not MCP tools (spec 13 §3)',
  handler: async (ctx, input) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db0 = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db0, idOf(input));
    if (vault === undefined) {
      throw new NotFoundError();
    }
    const parentId = input.parentId ?? null;
    await requireVaultWrite(ctx, tenantId, vault.id, parentId);
    const { filename, mimeType, bytes } = decodeUpload(input, ctx.runtime.maxUploadBytes);
    const cleanName = sanitizeFilename(filename);
    validateNodeName(cleanName, 'filename');
    const sniffed = await fileTypeFromBuffer(bytes.subarray(0, SNIFF_SAMPLE));
    const mime = sniffed?.mime ?? normaliseDeclaredMime(mimeType);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const objectKey = newId();
    const storageKey = `${tenantId}/${objectKey.slice(0, 2)}/${objectKey}`;
    const stored = await ctx.runtime.storage.put(storageKey, bytes);
    const nodeId = newId();
    const now = ctx.now().getTime();
    const userId = ctx.user!.id;
    let name = cleanName;
    let renamed = false;
    let path = '';
    await ctx.db.transaction().execute(async (trx) => {
      const db = scoped(trx, tenantId);
      await assertNotProtectedWrite(ctx, db, vault.id, parentId);
      const taken = await takenNames(db, vault.id, parentId);
      if (taken.has(name.toLowerCase())) {
        name = uniqueName(name, (candidate) => taken.has(candidate.toLowerCase()));
        renamed = true;
      }
      const prefix = await folderPrefix(db, vault.id, parentId);
      if (prefix === null) {
        throw new NotFoundError('Parent folder not found');
      }
      path = prefix === '' ? name : `${prefix}${name}`;
      const position = await siblingPosition(db, vault.id, parentId);
      await db
        .insertInto('vault_nodes', {
          id: nodeId,
          vault_id: vault.id,
          parent_id: parentId,
          kind: 'attachment',
          name,
          name_key: nameKeyOf(name),
          content: null,
          content_hash: null,
          mime,
          size: stored.size,
          storage_key: storageKey,
          sha256,
          position,
          created_at: now,
          updated_at: now,
          created_by: userId,
          updated_by: userId,
        })
        .execute();
      // links waiting for this file become resolvable now (spec 13 §7)
      await reresolveVaultLinks(db, vault.id);
    });
    publishVaultNodeEvent(ctx, 'created', { vaultId: vault.id, nodeId, path });
    return { id: nodeId, parentId, name, path, mime, size: stored.size, renamed };
  },
});

function idOf(input: UploadInput): string {
  return input.id;
}

// ---------------------------------------------------------------------------
// vaults.list_attachments / vaults.get_attachment
// ---------------------------------------------------------------------------

export const vaultsListAttachmentsService = defineService({
  name: 'vaults.list_attachments',
  description:
    'Lists the live attachment nodes of a vault (all folders, or one folder ' +
    'via parentId), ordered by tree position. Needs reader on the vault.',
  input: z.object({ id: idSchema, parentId: parentIdSchema.optional() }),
  output: z.object({
    attachments: z.array(
      z.object({
        id: z.string(),
        parentId: z.string().nullable(),
        name: z.string(),
        path: z.string(),
        mime: z.string(),
        size: z.number().int(),
        createdAt: z.number().int(),
      }),
    ),
  }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'GET', path: '/api/vaults/:id/attachments' },
  mcp: false,
  mcpReason: 'vault_list includes attachment nodes',
  handler: async (ctx, { id, parentId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    await requireVaultRole(ctx, vault.id, 'reader');
    let query = db
      .selectFrom('vault_nodes')
      .select(['id', 'parent_id', 'name', 'mime', 'size', 'created_at', 'position'])
      .where('vault_id', '=', vault.id)
      .where('kind', '=', 'attachment')
      .where('deleted_at', 'is', null)
      .orderBy('position', 'asc');
    if (parentId !== undefined) {
      query = query.where('parent_id', parentId === null ? 'is' : '=', parentId);
    }
    const rows = await query.execute();
    const prefixes = new Map<string | null, string>();
    const attachments: {
      id: string;
      parentId: string | null;
      name: string;
      path: string;
      mime: string;
      size: number;
      createdAt: number;
    }[] = [];
    for (const row of rows) {
      let prefix = prefixes.get(row.parent_id);
      if (prefix === undefined) {
        prefix = (await folderPrefix(db, vault.id, row.parent_id)) ?? '';
        prefixes.set(row.parent_id, prefix);
      }
      attachments.push({
        id: row.id,
        parentId: row.parent_id,
        name: row.name,
        path: prefix === '' ? row.name : `${prefix}${row.name}`,
        mime: row.mime ?? 'application/octet-stream',
        size: Number(row.size ?? 0),
        createdAt: row.created_at,
      });
    }
    return { attachments };
  },
});

export const vaultsGetAttachmentService = defineService({
  name: 'vaults.get_attachment',
  description:
    'Returns one vault attachment: over HTTP the file itself with its sniffed ' +
    'Content-Type, a safe Content-Disposition (images and PDFs inline, SVG ' +
    'and everything else as attachment), immutable private caching and ' +
    'nosniff — the page attachment doctrine (card 21). The MCP tool returns ' +
    'metadata plus the bytes as base64 up to MAX_UPLOAD_MB. Needs reader.',
  input: z.object({ id: idSchema, nodeId: idSchema }),
  output: z.object({
    id: z.string(),
    name: z.string(),
    mime: z.string(),
    size: z.number().int(),
    headers: z.record(z.string(), z.string()).optional(),
    stream: z.custom<Readable>().optional(),
    /** Set on MCP calls: base64 of the bytes (page doctrine, card D3). */
    content: z.string().optional(),
  }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'vault', id: input.id }),
  },
  http: { method: 'GET', path: '/api/vaults/:id/attachments/:nodeId', stream: true },
  mcp: { tool: 'get_vault_attachment' },
  handler: async (ctx, { id, nodeId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db = scoped(ctx.db, tenantId);
    const vault = await liveVaultRow(db, id);
    if (vault === undefined) {
      throw new NotFoundError();
    }
    await requireVaultRole(ctx, vault.id, 'reader');
    const node = await db
      .selectFrom('vault_nodes')
      .select(['id', 'kind', 'name', 'mime', 'size', 'storage_key'])
      .where('vault_id', '=', vault.id)
      .where('id', '=', nodeId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (node === undefined || node.kind !== 'attachment' || node.storage_key === null) {
      throw new NotFoundError();
    }
    if (!(await ctx.runtime.storage.exists(node.storage_key))) {
      // row without its bytes (wiped data directory after a restore): the
      // honest answer is that the file is not there (card 21 doctrine)
      throw new NotFoundError();
    }
    const mime = node.mime ?? 'application/octet-stream';
    const size = Number(node.size ?? 0);
    if (ctx.source === 'mcp') {
      if (size > ctx.runtime.maxUploadBytes) {
        throw new FileTooLargeError(
          `"${node.name}" is ${size} bytes; the limit is ${ctx.runtime.maxUploadBytes} bytes`,
        );
      }
      const chunks: Buffer[] = [];
      for await (const chunk of ctx.runtime.storage.get(node.storage_key)) {
        chunks.push(Buffer.from(chunk));
      }
      return {
        id: node.id,
        name: node.name,
        mime,
        size,
        content: Buffer.concat(chunks).toString('base64'),
      };
    }
    return {
      id: node.id,
      name: node.name,
      mime,
      size,
      headers: {
        'content-type': mime,
        'content-disposition': contentDisposition(mime, node.name),
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-length': String(size),
      },
      stream: ctx.runtime.storage.get(node.storage_key),
    };
  },
});

/** Vault attachment services registered with every instance (card V3b). */
export const vaultAttachmentServices = [
  vaultsUploadAttachmentService,
  vaultsListAttachmentsService,
  vaultsGetAttachmentService,
];
