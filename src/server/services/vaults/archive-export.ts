/**
 * Vault ZIP export (card V5, docs/spec/13 sections 2-5): take a vault — or
 * one folder of it — out again exactly as an import brought it in: one ZIP
 * holding every Markdown file byte-for-byte, every attachment under its
 * stored name and every empty folder as a directory entry, so the archive
 * re-imports into the same shape.
 *
 * The archive is materialised under `<dataDir>/backups/` and handed out
 * through the existing `backup.download` one-shot ticket mechanism (card
 * BR1), which also gives the MCP client the archive as base64.
 */
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { z } from 'zod';
import { streamZip, type ZipFileInput } from '../../backup/zip-writer.js';
import { registerBackupDownload } from '../../backup/download-store.js';
import { scoped } from '../../db/repositories/scoped.js';
import { newId } from '../../db/util.js';
import { defineService, type AnyServiceDefinition } from '../define.js';
import { NotFoundError, ValidationError } from '../errors.js';
import { requireTenantContext } from '../hierarchy/spaces.js';
import { liveVaultRow, requireVaultRole, requireVaultsEnabled, type VaultDb } from './guard.js';
import { importMatchKey } from './archive-import.js';

interface ExportRow {
  id: string;
  parent_id: string | null;
  kind: 'folder' | 'file' | 'attachment';
  name: string;
  storage_key: string | null;
  updated_at: number;
}

/** `yyyyMMdd-HHmm` in UTC, the backup file-name stamp convention. */
function fileStamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

async function writeZipFile(
  filePath: string,
  files: AsyncIterable<ZipFileInput>,
  stampMs: number,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const out = createWriteStream(filePath);
  try {
    for await (const chunk of streamZip(files, stampMs)) {
      if (!out.write(chunk)) {
        await once(out, 'drain');
      }
    }
  } catch (err) {
    if (!out.destroyed) {
      out.destroy(err as Error);
    }
    await new Promise<void>((resolve) => out.once('close', () => resolve()));
    const { unlink } = await import('node:fs/promises');
    await unlink(filePath).catch(() => undefined);
    throw err;
  } finally {
    if (!out.destroyed) {
      out.end();
      await once(out, 'close');
    }
  }
}

const exportInput = z.object({
  /** Vault id, key or name. */
  vault: z.string().min(1).max(64),
  /** Folder to export; '' exports the whole vault. */
  folderPath: z.string().max(1000).default(''),
});

const exportOutput = z.object({
  filename: z.string(),
  bytes: z.number().int(),
  files: z.number().int(),
  folders: z.number().int(),
  attachments: z.number().int(),
  /** Nodes without a readable byte source (data anomalies) — never in the
   * archive, reported instead. */
  skipped: z.number().int(),
  downloadUrl: z.string(),
  /** When the one-shot download ticket stops being claimable. */
  expiresAt: z.number().int(),
});

export const vaultsExportService = defineService({
  name: 'vaults.export',
  description:
    'Export a vault (or one folder of it) as a ZIP archive: Markdown files byte-for-byte, ' +
    'attachments under their stored names, folder structure preserved, node change dates as ' +
    'archive dates — the archive re-imports into the same shape via vault_import. Materialises ' +
    'the archive and returns a one-shot downloadUrl; over MCP fetch the bytes with ' +
    'download_backup { token } from that URL. Requires at least reader on the vault. ' +
    'Example: {"vault":"team-notes","folderPath":"archive/2026"}',
  input: exportInput,
  output: exportOutput,
  permission: { action: 'authenticated' },
  // exports read vault data without changing it — same class as
  // vaults.import_check, allowed with read-only API tokens (review note)
  readOnly: true,
  http: { method: 'POST', path: '/api/vaults/export' },
  mcp: { tool: 'vault_export' },
  handler: async (ctx, input) => {
    if (ctx.user === null) {
      throw new ValidationError([{ path: 'vault', message: 'authentication required' }]);
    }
    const { tenantId } = requireTenantContext(ctx, 'Vaults');
    await requireVaultsEnabled(ctx, tenantId);
    const db = scoped(ctx.db, tenantId);
    const vault =
      (await liveVaultRow(db, input.vault)) ?? (await resolveVaultByNameOrKey(db, input.vault));
    await requireVaultRole(ctx, vault.id, 'reader');

    const rows = (await db
      .selectFrom('vault_nodes')
      .select(['id', 'parent_id', 'kind', 'name', 'storage_key', 'updated_at'])
      .where('vault_id', '=', vault.id)
      .where('deleted_at', 'is', null)
      .execute()) as ExportRow[];
    const byId = new Map(rows.map((row) => [row.id, row]));
    const pathOf = new Map<string, string>();
    for (const row of rows) {
      const parts: string[] = [row.name];
      let parent = row.parent_id === null ? undefined : byId.get(row.parent_id);
      while (parent !== undefined) {
        parts.unshift(parent.name);
        parent = parent.parent_id === null ? undefined : byId.get(parent.parent_id);
      }
      pathOf.set(row.id, parts.join('/'));
    }

    // Target folder must exist (case/NFC-insensitive), '' means the root.
    let subtree: ExportRow[];
    let folderSuffix = '';
    if (input.folderPath === '') {
      subtree = rows;
    } else {
      const wanted = importMatchKey(input.folderPath);
      const folder = rows.find(
        (row) => row.kind === 'folder' && importMatchKey(pathOf.get(row.id) ?? '') === wanted,
      );
      if (folder === undefined) {
        throw new NotFoundError(`Folder "${input.folderPath}" not found`);
      }
      subtree = rows.filter((row) =>
        importMatchKey(pathOf.get(row.id) ?? '').startsWith(wanted + '/'),
      );
      subtree.unshift(folder);
      folderSuffix = '-' + input.folderPath.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-40);
    }

    const childCount = new Map<string, number>();
    for (const row of subtree) {
      if (row.parent_id !== null) {
        childCount.set(row.parent_id, (childCount.get(row.parent_id) ?? 0) + 1);
      }
    }

    let files = 0;
    let folders = 0;
    let attachments = 0;
    let skipped = 0;
    const order = [...subtree].sort((a, b) =>
      (pathOf.get(a.id) ?? '').localeCompare(pathOf.get(b.id) ?? ''),
    );
    async function* entries(): AsyncGenerator<ZipFileInput> {
      for (const row of order) {
        const path = pathOf.get(row.id) ?? '';
        if (row.kind === 'folder') {
          if ((childCount.get(row.id) ?? 0) > 0) {
            folders += 1; // structure is implied by the child paths
            continue;
          }
          folders += 1;
          yield { name: `${path}/`, source: emptySource(), mtimeMs: Number(row.updated_at) };
          continue;
        }
        if (row.kind === 'file') {
          const fileId = row.id;
          yield {
            name: path,
            source: fileSource(db, fileId),
            mtimeMs: Number(row.updated_at),
          };
          files += 1;
          continue;
        }
        if (row.storage_key === null) {
          skipped += 1;
          continue;
        }
        const key = row.storage_key;
        yield { name: path, source: ctx.runtime.storage.get(key), mtimeMs: Number(row.updated_at) };
        attachments += 1;
      }
    }

    // The minute stamp alone would let a second export in the same minute
    // overwrite an archive whose one-shot ticket is still live (review
    // round 1 note) — the id suffix keeps every materialised ZIP distinct.
    const filename = `vault-${vault.key}${folderSuffix}-${fileStamp(ctx.now().getTime())}-${newId().replace(/-/g, '').slice(-8)}.zip`;
    const backupsDir = join(ctx.runtime.dataDir, 'backups');
    await sweepStaleExportArchives(backupsDir, ctx.now().getTime());
    const filePath = join(backupsDir, filename);
    await writeZipFile(filePath, entries(), ctx.now().getTime());
    const { size } = await stat(filePath);
    const ticket = registerBackupDownload(filePath, ctx.user.id, ctx.now().getTime());
    return {
      filename,
      bytes: size,
      files,
      folders,
      attachments,
      skipped,
      downloadUrl: `${ctx.runtime.baseUrl}/api/backup/download/${ticket.token}`,
      expiresAt: ticket.expiresAt,
    };
  },
});

/** Vault export archives are handed out once through a one-hour ticket; a
 * day without a download means nobody is coming back for the file. Sweep
 * best-effort — the export must not fail because of housekeeping. */
async function sweepStaleExportArchives(backupsDir: string, nowMs: number): Promise<void> {
  const STALE_MS = 24 * 60 * 60 * 1000;
  let names: string[];
  try {
    names = await readdir(backupsDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith('vault-') || !name.endsWith('.zip')) {
      continue;
    }
    const path = join(backupsDir, name);
    try {
      const info = await stat(path);
      if (info.isFile() && nowMs - info.mtimeMs > STALE_MS) {
        await unlink(path);
      }
    } catch {
      // raced with another cleanup — nothing to do
    }
  }
}

async function* emptySource(): AsyncGenerator<Buffer> {
  // A directory entry carries no bytes.
}

async function* fileSource(db: VaultDb, fileId: string): AsyncGenerator<Buffer> {
  const row = await db
    .selectFrom('vault_nodes')
    .select('content')
    .where('id', '=', fileId)
    .executeTakeFirst();
  yield Buffer.from(row?.content ?? '', 'utf8');
}

/** Vault by key or name (id was already tried by liveVaultRow). */
async function resolveVaultByNameOrKey(
  db: VaultDb,
  ref: string,
): Promise<{ id: string; key: string; name: string; position: number }> {
  const wanted = importMatchKey(ref);
  const rows = await db
    .selectFrom('vaults')
    .select(['id', 'key', 'name', 'position'])
    .where('deleted_at', 'is', null)
    .execute();
  const sameKey = rows.filter((row) => importMatchKey(row.key) === wanted);
  const matches =
    sameKey.length > 0 ? sameKey : rows.filter((row) => importMatchKey(row.name) === wanted);
  if (matches.length !== 1) {
    throw new NotFoundError(`Vault "${ref}" not found`);
  }
  return matches[0]!;
}

export const vaultArchiveExportServices: readonly AnyServiceDefinition[] = [vaultsExportService];
