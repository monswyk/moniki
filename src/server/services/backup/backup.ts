/**
 * Backup export services (card BR1, docs/spec/11-backup-restore.md sections
 * 2, 4, 6, 8 and 10). `backup.create` resolves the requested scope, enforces
 * the export permission matrix and answers with the streamed ZIP archive;
 * over MCP — which cannot carry binary content — it materialises the file
 * under `<dataDir>/backups/` and returns the manifest plus a one-shot
 * download URL served by `backup.download`.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { defineService, type AnyServiceDefinition, type ServiceContext } from '../define.js';
import { NotFoundError, ValidationError } from '../errors.js';
import {
  generateBackupArchive,
  writeBackupArchiveFile,
  backupArchiveStream,
} from '../../backup/archive.js';
import { claimBackupDownload, registerBackupDownload } from '../../backup/download-store.js';
import { backupFileName, SCOPE_TYPES, type BackupManifest } from '../../backup/format.js';
import { resolveBackupScope } from '../../backup/scope.js';

const idSchema = z.string().min(1).max(64);

const createInput = z.object({
  scope_type: z.enum(SCOPE_TYPES),
  scope_id: idSchema.optional(),
});

/** Manifest summary returned to MCP callers (no binary in-band). */
const manifestSummarySchema = z.object({
  format_version: z.number().int().min(1),
  moniki_version: z.string(),
  created_at: z.string(),
  created_by: z.object({ id: z.string(), email: z.string() }),
  scope: z.object({
    type: z.enum(SCOPE_TYPES),
    id: idSchema.nullable(),
    name: z.string(),
    path: z.array(
      z.object({
        type: z.enum(['tenant', 'organization', 'project', 'book']),
        id: z.string(),
        name: z.string(),
      }),
    ),
  }),
  entities: z.record(z.string(), z.number().int().min(0)),
});

const createOutput = z.object({
  /** Download file name (spec 11 section 2). */
  filename: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  stream: z.custom<Readable>().optional(),
  /** MCP branch: one-shot download URL for the materialised archive. */
  downloadUrl: z.string().optional(),
  expiresAt: z.string().optional(),
  manifest: manifestSummarySchema.optional(),
});

/** Directory below the data directory that holds materialised exports. */
const BACKUP_SUBDIR = 'backups';

function requireUser(ctx: ServiceContext): { id: string; email: string } {
  if (ctx.user === null) {
    throw new ValidationError([{ path: 'scope_type', message: 'authentication required' }]);
  }
  return { id: ctx.user.id, email: ctx.user.email };
}

function downloadHeaders(filename: string): Record<string, string> {
  return {
    'content-type': 'application/zip',
    // The generated name is pure ASCII (spec 11 section 2), so a plain
    // quoted attachment value is sufficient.
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'no-store',
  };
}

/**
 * The card names this service `create_backup`; that is its MCP tool name —
 * service names follow the repo-wide `domain.action` scheme (spec 06).
 */
export const backupCreateService = defineService({
  name: 'backup.create',
  description:
    'Export a backup archive (manifest, entity NDJSON files, attachments) for the given scope: instance, tenant, organization, project or book.',
  input: createInput,
  output: createOutput,
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/backup/export', stream: true },
  mcp: { tool: 'create_backup' },
  handler: async (ctx, input) => {
    const createdBy = requireUser(ctx);
    if (input.scope_type !== 'instance' && input.scope_id === undefined) {
      throw new ValidationError([
        { path: 'scope_id', message: 'scope_id is required for every scope type but instance' },
      ]);
    }
    const scope = await resolveBackupScope(ctx, input.scope_type, input.scope_id);
    const when = ctx.now();
    const filename = backupFileName(scope.type, scope.name, when);
    const archiveInput = {
      db: ctx.db,
      storage: ctx.runtime.storage,
      scope,
      createdBy,
      createdMs: when.getTime(),
    };
    if (ctx.source === 'mcp') {
      const filePath = join(ctx.runtime.dataDir, BACKUP_SUBDIR, filename);
      const manifest: BackupManifest = await writeBackupArchiveFile(filePath, archiveInput);
      const ticket = registerBackupDownload(filePath, createdBy.id, ctx.now().getTime());
      return {
        filename,
        downloadUrl: `${ctx.runtime.baseUrl}/api/backup/download/${ticket.token}`,
        expiresAt: new Date(ticket.expiresAt).toISOString(),
        manifest,
      };
    }
    return {
      filename,
      headers: downloadHeaders(filename),
      stream: backupArchiveStream(archiveInput),
    };
  },
});

const downloadInput = z.object({ token: z.string().regex(/^[0-9a-f]{64}$/) });

const downloadOutput = z.object({
  headers: z.record(z.string(), z.string()),
  stream: z.custom<Readable>(),
});

/**
 * Streams one materialised MCP export. Over MCP the archive bytes arrive
 * base64-embedded in the tool result (card D3 point 3); above the size cap
 * the call answers `file_too_large` with the archive size, and the one-shot
 * URL from `create_backup` remains the way to fetch it.
 */
export const backupDownloadService = defineService({
  name: 'backup.download',
  description:
    'Download a materialised backup archive by its one-shot token (consumes the token). Over MCP the archive arrives as a base64 resource; archives above MAX_UPLOAD_MB answer file_too_large with their size — fetch those through the download URL instead.',
  input: downloadInput,
  output: downloadOutput,
  permission: { action: 'authenticated' },
  http: { method: 'GET', path: '/api/backup/download/:token', stream: true },
  mcp: { tool: 'download_backup' },
  handler: async (ctx, input) => {
    if (ctx.user === null) {
      throw new ValidationError([{ path: 'token', message: 'authentication required' }]);
    }
    const ticket = claimBackupDownload(input.token, ctx.user.id, ctx.now().getTime());
    if (ticket === undefined) {
      // Unknown, expired, consumed or foreign tokens all answer 404 so the
      // endpoint cannot be used to probe for valid tokens.
      throw new NotFoundError('Backup download not found');
    }
    const size = await stat(ticket.path).catch(() => null);
    if (size === null) {
      throw new NotFoundError('Backup download not found');
    }
    const filename = ticket.path.slice(ticket.path.lastIndexOf('/') + 1);
    return {
      headers: { ...downloadHeaders(filename), 'content-length': String(size.size) },
      stream: createReadStream(ticket.path),
    };
  },
});

export const backupServices: readonly AnyServiceDefinition[] = [
  backupCreateService,
  backupDownloadService,
];
