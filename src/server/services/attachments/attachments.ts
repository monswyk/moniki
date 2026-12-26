import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { fileTypeFromBuffer } from 'file-type';
import { scoped } from '../../db/repositories/scoped.js';
import type { Database } from '../../db/schema.js';
import type { Kysely } from 'kysely';
import { newId } from '../../db/util.js';
import { effectiveRole } from '../../permissions/engine.js';
import { defineService } from '../define.js';
import type { AnyServiceDefinition } from '../define.js';
import { FileTooLargeError, NotFoundError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/organizations.js';

/**
 * Attachment services (card 21, docs/spec/02 `attachments` row, docs/spec/01
 * STORAGE). Files live behind the `StorageAdapter`; the row carries the
 * display filename, the effective MIME type, the size and the storage key.
 *
 * Uploads arrive in two shapes: multipart over REST (`file`) and
 * `{ filename, contentBase64 }` for the MCP tool — one service accepts both
 * and enforces `MAX_UPLOAD_MB` on either (for base64 already before
 * decoding). The MIME type is sniffed from the magic bytes (`file-type`)
 * with the declared type as fallback, so a mislabelled upload cannot make
 * the browser inline-execute a file it should download.
 *
 * Dedupe: bytes with the same SHA-256 on the same page answer with the
 * existing row; the same bytes on another page of the tenant share the
 * storage key (one file, several rows). `attachments.delete` therefore only
 * removes the file once no other row references the key, and clears book
 * covers pointing at the deleted row (docs/spec/02: no FK on purpose).
 *
 * Serving: `Cache-Control: private, max-age=31536000, immutable` is safe
 * because a row's bytes never change (a modified file is a new row) and the
 * URL carries the filename as a path segment. `X-Content-Type-Options:
 * nosniff` plus the sniffed MIME type pin what browsers may do with the
 * bytes; inline rendering is limited to images and PDFs, and SVG — which can
 * carry script — always downloads. Drafts follow the pages.get doctrine:
 * readers get 404, so an attachment cannot leak a draft's existence.
 */

const ID_MAX = 64;
const FILENAME_MAX = 200; // attachments.filename is varchar(255); rows stay short
const MIME_MAX = 100; // attachments.mime is varchar(100)
const BASE64_LINE = /^[A-Za-z0-9+/]*={0,2}$/;
/** Magic-byte detection only needs a prefix of the file. */
const SNIFF_SAMPLE = 4192;

const idSchema = z.string().min(1).max(ID_MAX);

/** An attachment row as the API and MCP tools see it. */
const attachmentSchema = z.object({
  id: z.string(),
  pageId: z.string(),
  filename: z.string(),
  mime: z.string(),
  size: z.number().int(),
});

type Attachment = z.infer<typeof attachmentSchema>;

interface AttachmentRow {
  id: string;
  page_id: string;
  filename: string;
  mime: string;
  size: number;
  storage_key: string;
  sha256: string;
}

function toAttachment(row: AttachmentRow): Attachment {
  return {
    id: row.id,
    pageId: row.page_id,
    filename: row.filename,
    mime: row.mime,
    size: Number(row.size),
  };
}

/**
 * Filename from any client claim: the last path segment (Windows and POSIX
 * separators alike), no control characters, quotes or shell-hostile
 * punctuation, no leading dots, collapsed whitespace, max 200 characters.
 * Letters of any script survive — the Content-Disposition header carries the
 * UTF-8 name through RFC 5987 encoding.
 */
export function sanitizeFilename(name: string): string {
  const base = name
    .split(/[/\\]/)
    .at(-1)!
    .trim()
    .replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[./\\]+/, '')
    .trim()
    .slice(0, FILENAME_MAX)
    .trim();
  return base === '' ? 'file' : base;
}

/** A declared MIME type is trusted only as a well-formed, short token. */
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

/** `Content-Disposition` for one row: inline only images and PDFs, SVG and
 * everything else as attachment (card 21). */
export function contentDisposition(mime: string, filename: string): string {
  const inline =
    mime === 'application/pdf' || (mime.startsWith('image/') && mime !== 'image/svg+xml');
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(filename).replace(
    /['()]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii === '' ? 'file' : ascii}"; filename*=UTF-8''${encoded}`;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Attachment row of the current tenant, or undefined. Attachments have no
 * soft delete — a row disappears with its page (FK cascade) or with
 * `attachments.delete`. */
async function liveAttachmentRow(
  db: Kysely<Database>,
  tenantId: string,
  id: string,
): Promise<AttachmentRow | undefined> {
  return (await scoped(db, tenantId)
    .selectFrom('attachments')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst()) as AttachmentRow | undefined;
}

/** The live status of the owning page (its live-ness is already proven by
 * the permission engine and the attachment's own FK). */
async function ownerPageStatus(
  db: Kysely<Database>,
  tenantId: string,
  pageId: string,
): Promise<'draft' | 'published' | undefined> {
  const row = await scoped(db, tenantId)
    .selectFrom('pages')
    .select('status')
    .where('id', '=', pageId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row?.status as 'draft' | 'published' | undefined;
}

/** Draft pages are invisible to readers (spec 04) — their attachments are
 * invisible with them, answered exactly like a missing row. */
async function assertVisibleToRole(
  ctx: Parameters<typeof effectiveRole>[0],
  tenantId: string,
  pageId: string,
): Promise<void> {
  const role = await effectiveRole(ctx, { type: 'page', id: pageId });
  if (role === 'reader' || role === 'none') {
    const status = await ownerPageStatus(ctx.db, tenantId, pageId);
    if (status !== 'published') {
      throw new NotFoundError();
    }
  }
}

/** Both accepted upload shapes address one page and carry file bytes. */
const uploadFileSchema = z.object({
  filename: z.string().min(1).max(255),
  mimeType: z.string().max(255),
  data: z.instanceof(Buffer),
});

const uploadInputSchema = z.union([
  z.object({ pageId: idSchema, file: uploadFileSchema }),
  z.object({
    pageId: idSchema,
    filename: z.string().min(1).max(255),
    contentBase64: z.string().regex(BASE64_LINE),
  }),
]);

type UploadInput = z.infer<typeof uploadInputSchema>;

/** Worst-case base64 length for `maxBytes` decoded bytes: 3 bytes become 4
 * characters, so any longer string cannot fit. Checked before decoding so an
 * oversized upload never allocates its decoded buffer (card D3 point 4). */
function encodedLengthExceeds(encodedChars: number, maxBytes: number): boolean {
  return encodedChars > Math.ceil(maxBytes / 3) * 4;
}

/** `file_too_large` message naming both sizes (card D3 point 3: the error
 * states how big the file actually is). */
function oversizeMessage(filename: string, bytes: number, maxBytes: number): string {
  return `"${filename}" is ${bytes} bytes; the limit is ${maxBytes} bytes`;
}

/** Flattens either accepted shape into filename + bytes, enforcing the cap
 * the HTTP route also enforces while streaming (direct invocations, e.g. the
 * MCP server, must not bypass it) — for base64 input already before decoding. */
function decodeUpload(
  input: UploadInput,
  maxBytes: number,
): { filename: string; mimeType: string; bytes: Buffer } {
  if ('file' in input) {
    if (input.file.data.length > maxBytes) {
      throw new FileTooLargeError(
        oversizeMessage(input.file.filename, input.file.data.length, maxBytes),
      );
    }
    return { filename: input.file.filename, mimeType: input.file.mimeType, bytes: input.file.data };
  }
  if (encodedLengthExceeds(input.contentBase64.length, maxBytes)) {
    throw new FileTooLargeError(
      `"${input.filename}" decodes to more than ${maxBytes} bytes (base64 input of ${input.contentBase64.length} characters)`,
    );
  }
  const bytes = Buffer.from(input.contentBase64, 'base64');
  if (bytes.length > maxBytes) {
    throw new FileTooLargeError(oversizeMessage(input.filename, bytes.length, maxBytes));
  }
  return { filename: input.filename, mimeType: 'application/octet-stream', bytes };
}

export const attachmentsUploadService = defineService({
  name: 'attachments.upload',
  description:
    'Attaches one file to a page. Accepts multipart upload data or { pageId, filename, contentBase64 }; files above MAX_UPLOAD_MB are refused. The MIME type is sniffed from magic bytes with the declared type as fallback; identical bytes on the same page return the existing attachment instead of storing a copy. Requires edit on the page.',
  input: uploadInputSchema,
  output: attachmentSchema,
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'page', id: input.pageId }),
  },
  http: { method: 'POST', path: '/api/pages/:pageId/attachments', multipart: true },
  mcp: { tool: 'upload_attachment' },
  handler: async (ctx, input) => {
    const { tenantId } = requireTenantContext(ctx, 'Uploading attachments');
    const { filename, mimeType, bytes } = decodeUpload(input, ctx.runtime.maxUploadBytes);
    const sha256 = sha256Hex(bytes);
    const db = scoped(ctx.db, tenantId);

    // Same bytes, same page: the existing row is the answer.
    const samePage = (await db
      .selectFrom('attachments')
      .selectAll()
      .where('page_id', '=', input.pageId)
      .where('sha256', '=', sha256)
      .executeTakeFirst()) as AttachmentRow | undefined;
    if (samePage !== undefined) {
      return toAttachment(samePage);
    }

    // The live page was already resolved by the permission engine (404 for
    // foreign, unknown and deleted pages); dedupe across the tenant may
    // reuse a stored object.
    const otherPage = await db
      .selectFrom('attachments')
      .select('storage_key')
      .where('sha256', '=', sha256)
      .executeTakeFirst();

    const sniffed = await fileTypeFromBuffer(bytes.subarray(0, SNIFF_SAMPLE));
    const mime = sniffed?.mime ?? normaliseDeclaredMime(mimeType);
    const cleanName = sanitizeFilename(filename);

    let storageKey: string;
    let size = bytes.length;
    if (otherPage !== undefined) {
      storageKey = otherPage.storage_key;
    } else {
      const objectKey = newId();
      storageKey = `${tenantId}/${objectKey.slice(0, 2)}/${objectKey}`;
      const stored = await ctx.runtime.storage.put(storageKey, bytes);
      size = stored.size;
    }

    const id = newId();
    const now = ctx.now().getTime();
    const userId = ctx.user!.id;
    await db
      .insertInto('attachments', {
        id,
        page_id: input.pageId,
        filename: cleanName,
        mime,
        size,
        storage_key: storageKey,
        sha256,
        created_at: now,
        updated_at: now,
        created_by: userId,
        updated_by: userId,
      })
      .execute();
    return {
      id,
      pageId: input.pageId,
      filename: cleanName,
      mime,
      size,
    };
  },
});

export const attachmentsListService = defineService({
  name: 'attachments.list',
  description:
    'Lists the attachments of a page (id, filename, MIME type, size), oldest first. Requires read on the page; attachments of a draft page are invisible to readers.',
  input: z.object({ pageId: idSchema }),
  output: z.object({ attachments: z.array(attachmentSchema) }),
  permission: {
    action: 'read',
    object: (input) => ({ type: 'page', id: input.pageId }),
  },
  http: { method: 'GET', path: '/api/pages/:pageId/attachments' },
  mcp: { tool: 'list_attachments' },
  handler: async (ctx, { pageId }) => {
    const { tenantId } = requireTenantContext(ctx, 'Listing attachments');
    await assertVisibleToRole(ctx, tenantId, pageId);
    const rows = (await scoped(ctx.db, tenantId)
      .selectFrom('attachments')
      .selectAll()
      .where('page_id', '=', pageId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()) as AttachmentRow[];
    return { attachments: rows.map(toAttachment) };
  },
});

/** Streaming shape for HTTP and metadata shape for MCP in one schema; the
 * handler picks by the call channel (card 21). */
const getOutputSchema = attachmentSchema.extend({
  /** Set on HTTP: headers and stream the route sends verbatim. */
  headers: z.record(z.string(), z.string()).optional(),
  stream: z.custom<Readable>().optional(),
  /** Set for MCP calls: base64 of the bytes (card D3 point 3; files above
   * `runtime.maxUploadBytes` answer `file_too_large` with their size). */
  content: z.string().optional(),
});

export const attachmentsGetService = defineService({
  name: 'attachments.get',
  description:
    'Returns one attachment: over HTTP the file itself with its Content-Type, a safe Content-Disposition (images and PDFs inline, everything else — and always SVG — as attachment), immutable private caching and nosniff. The MCP tool returns metadata plus the bytes as base64 up to MAX_UPLOAD_MB; files above that limit answer file_too_large naming the size. Requires read on the owning page.',
  input: z.object({ id: idSchema, filename: z.string().max(255).optional() }),
  output: getOutputSchema,
  permission: {
    action: 'read',
    object: (input) => ({ type: 'attachment', id: input.id }),
  },
  http: { method: 'GET', path: '/api/attachments/:id/:filename', stream: true },
  mcp: { tool: 'get_attachment' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Reading attachments');
    const row = await liveAttachmentRow(ctx.db, tenantId, id);
    if (row === undefined) {
      throw new NotFoundError();
    }
    await assertVisibleToRole(ctx, tenantId, row.page_id);
    if (!(await ctx.runtime.storage.exists(row.storage_key))) {
      // Row without its bytes (e.g. a wiped data directory after a restore):
      // the honest answer is that the file is not there.
      throw new NotFoundError();
    }
    const meta = toAttachment(row);
    if (ctx.source === 'mcp') {
      if (meta.size > ctx.runtime.maxUploadBytes) {
        throw new FileTooLargeError(
          oversizeMessage(meta.filename, meta.size, ctx.runtime.maxUploadBytes),
        );
      }
      const bytes = await readAll(ctx.runtime.storage.get(row.storage_key));
      return { ...meta, content: bytes.toString('base64') };
    }
    return {
      ...meta,
      headers: {
        'content-type': meta.mime,
        'content-disposition': contentDisposition(meta.mime, meta.filename),
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-length': String(meta.size),
      },
      stream: ctx.runtime.storage.get(row.storage_key),
    };
  },
});

export const attachmentsDeleteService = defineService({
  name: 'attachments.delete',
  description:
    'Removes one attachment row and deletes the stored file once no other attachment of the tenant references the same storage key (deduped uploads share files). Book covers pointing at the row are cleared. Requires edit on the owning page.',
  input: z.object({ id: idSchema }),
  output: z.object({ id: z.string() }),
  permission: {
    action: 'edit',
    object: (input) => ({ type: 'attachment', id: input.id }),
  },
  http: { method: 'DELETE', path: '/api/attachments/:id' },
  mcp: { tool: 'delete_attachment' },
  handler: async (ctx, { id }) => {
    const { tenantId } = requireTenantContext(ctx, 'Deleting attachments');
    const db = scoped(ctx.db, tenantId);
    const row = await liveAttachmentRow(ctx.db, tenantId, id);
    if (row === undefined) {
      throw new NotFoundError();
    }
    await db.deleteFrom('attachments').where('id', '=', id).execute();
    // books.cover_attachment_id has no FK on purpose (docs/spec/02): this is
    // the place that must clear it when the row goes away.
    await db
      .updateTable('books')
      .set({ cover_attachment_id: null })
      .where('cover_attachment_id', '=', id)
      .execute();
    const referencing = await db
      .selectFrom('attachments')
      .select('id')
      .where('storage_key', '=', row.storage_key)
      .executeTakeFirst();
    if (referencing === undefined) {
      await ctx.runtime.storage.delete(row.storage_key);
    }
    return { id };
  },
});

/** Attachment services registered with every instance (card 21). Typed as
 * erased definitions so the registry accepts them, exactly like coreServices. */
export const attachmentServices: readonly AnyServiceDefinition[] = [
  attachmentsUploadService,
  attachmentsListService,
  attachmentsGetService,
  attachmentsDeleteService,
];
