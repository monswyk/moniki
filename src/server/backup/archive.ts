/**
 * Backup archive assembly (card BR1, docs/spec/11-backup-restore.md sections
 * 2-4 and 8). The archive is produced as one async byte generator: every data
 * table is read through keyset pagination and turned into NDJSON lines on the
 * fly, attachment bytes are streamed from the storage adapter, and the
 * manifest is the last entry because its `files` list needs the digests of
 * everything before it. Nothing here materialises more than one batch of
 * rows or one deflate chunk at a time (spec 11 section 8).
 */
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import type { ExpressionBuilder, Kysely, SelectQueryBuilder } from 'kysely';
import type { Database } from '../db/schema.js';
import { scoped } from '../db/repositories/scoped.js';
import type { StorageAdapter } from '../storage/types.js';
import { NotFoundError, ValidationError } from '../services/errors.js';
import {
  parseStoredJson,
  tenantSettingsSchema,
  vaultsEnabledFor,
} from '../../shared/preferences/schema.js';
import { version as monikiVersion } from '../version.js';
import { BACKUP_ENTITIES, serializeRow } from './entities.js';
import {
  BACKUP_FORMAT_VERSION,
  isoUtc,
  type BackupFileEntry,
  type BackupManifest,
} from './format.js';
import type { ResolvedBackupScope } from './scope.js';
import { streamZip, type ZipEntryInfo, type ZipFileInput } from './zip-writer.js';

/** Rows fetched per keyset page; bounds the memory of the streaming export. */
const BATCH_SIZE = 200;

// Kysely's overloaded builder types cannot resolve against the table names
// this module passes around dynamically (the entity list is data, not code).
// One confined `any` alias (same pattern as repositories/scoped.ts) keeps the
// per-entity filters readable; each builder still only ever queries the table
// the caller picked, always through `scoped()` or the instance-level tables.
type AnyQb = SelectQueryBuilder<any, any, any>;
type AnyEb = ExpressionBuilder<any, any>;

export interface BackupArchiveInput {
  db: Kysely<Database>;
  storage: StorageAdapter;
  scope: ResolvedBackupScope;
  createdBy: { id: string; email: string };
  /** Export timestamp (epoch ms); fixes manifest time and entry mtimes. */
  createdMs: number;
}

/** One attachment whose bytes must follow the data files in the archive. */
interface AttachmentEntry {
  id: string;
  filename: string;
  storageKey: string;
}

/** Keyset-paginated row stream of one already-filtered builder. */
async function* pagedRows(makeQuery: () => AnyQb): AsyncGenerator<Record<string, unknown>> {
  let cursor = '';
  for (;;) {
    const rows = (await makeQuery()
      .selectAll()
      .where('id', '>', cursor)
      .orderBy('id', 'asc')
      .limit(BATCH_SIZE)
      .execute()) as Record<string, unknown>[];
    for (const row of rows) {
      yield row;
    }
    if (rows.length < BATCH_SIZE) {
      return;
    }
    cursor = String(rows[rows.length - 1]!.id);
  }
}

/** Subtree subqueries shared by the export scanner and the restore deleter
 * so the rows a restore removes are exactly the rows an export of the same
 * scope would contain (cards BR1/BR2, docs/spec/11 section 4). */
export interface ScopeSubtreeSubs {
  /** Books inside the scope subtree (spec 11 section 4) as a subquery. */
  bookIdSub: (eb: AnyEb) => AnyQb;
  /** Pages inside the scope subtree (subpages included: they hang off books). */
  pageIdSub: (eb: AnyEb) => AnyQb;
  /** Permission grants covering the scope node and its subtree. */
  grantObjectSubs: () => ((eb: AnyEb) => AnyQb)[];
}

export function buildScopeSubtreeSubs(scope: ResolvedBackupScope): ScopeSubtreeSubs {
  const scopeId = scope.id;

  const bookIdSub = (eb: AnyEb): AnyQb => {
    let query = eb
      .selectFrom('books')
      .select('books.id')
      .where('books.tenant_id', '=', scope.tenantId);
    if (scope.type === 'space') {
      query = query
        .innerJoin('projects', 'projects.id', 'books.project_id')
        .where('projects.space_id', '=', scopeId);
    } else if (scope.type === 'project') {
      query = query.where('books.project_id', '=', scopeId);
    } else if (scope.type === 'book') {
      query = query.where('books.id', '=', scopeId);
    }
    return query;
  };

  const pageIdSub = (eb: AnyEb): AnyQb =>
    eb
      .selectFrom('pages')
      .select('pages.id')
      .where('pages.tenant_id', '=', scope.tenantId)
      .where('pages.book_id', 'in', bookIdSub);

  const grantObjectSubs = (): ((eb: AnyEb) => AnyQb)[] => {
    const subs: ((eb: AnyEb) => AnyQb)[] = [];
    if (scope.type === 'space') {
      subs.push((eb) =>
        eb
          .selectFrom('spaces')
          .select('spaces.id')
          .where('spaces.tenant_id', '=', scope.tenantId)
          .where('spaces.id', '=', scopeId),
      );
      subs.push((eb) =>
        eb
          .selectFrom('projects')
          .select('projects.id')
          .where('projects.tenant_id', '=', scope.tenantId)
          .where('projects.space_id', '=', scopeId),
      );
    }
    if (scope.type === 'project') {
      subs.push((eb) =>
        eb
          .selectFrom('projects')
          .select('projects.id')
          .where('projects.tenant_id', '=', scope.tenantId)
          .where('projects.id', '=', scopeId),
      );
    }
    subs.push(bookIdSub);
    return subs;
  };

  return { bookIdSub, pageIdSub, grantObjectSubs };
}

/**
 * Produces the byte generator and (for the MCP branch) writes the archive to
 * a file under the data directory. Both share the same generator, so an HTTP
 * download and a materialised MCP file are byte-identical.
 */
export async function* generateBackupArchive(
  input: BackupArchiveInput,
): AsyncGenerator<Buffer, BackupManifest> {
  const { db, storage, scope, createdBy, createdMs } = input;
  const scopeId = scope.id;
  const nodeScoped = scope.type === 'space' || scope.type === 'project' || scope.type === 'book';
  const vaultScoped = scope.type === 'vault';
  const tenantIds = scope.type === 'instance' ? await listTenantIds(db) : [scope.tenantId ?? ''];

  const { bookIdSub, pageIdSub, grantObjectSubs } = buildScopeSubtreeSubs(scope);

  // For node and vault scopes the users/groups to export are the referenced
  // ones (grants, authors, comment authors — spec 11 section 4). The id sets
  // are bounded by distinct principals, never by content volume.
  const refs =
    nodeScoped || vaultScoped ? await collectReferencedIds(db, scope, tenantIds[0]!) : null;

  /** Nodes of one vault as a subquery (vault scope, card V11). */
  const vaultNodeIdSub = (eb: AnyEb): AnyQb =>
    eb
      .selectFrom('vault_nodes')
      .select('vault_nodes.id')
      .where('vault_nodes.tenant_id', '=', scope.tenantId)
      .where('vault_nodes.vault_id', '=', scopeId);

  /** Filtered row source for one tenant table, or null when out of scope. */
  const tableSource = (table: string, tenantId: string): (() => AnyQb) | null => {
    const s = scoped(db, tenantId);
    const all = (): AnyQb => s.selectFrom(table as never);
    if (vaultScoped) {
      // Vault scope (spec 11 section 4, card V11): the vault plus everything
      // hanging under it — folders, files, versions, attachments, links,
      // grants on the vault — and the referenced principals only. No page
      // tables, no tenant membership rows.
      switch (table) {
        case 'vaults':
          return () => s.selectFrom('vaults').where('id', '=', scopeId);
        case 'vault_nodes':
          return () => s.selectFrom('vault_nodes').where('vault_id', '=', scopeId);
        case 'vault_file_versions':
          return () => s.selectFrom('vault_file_versions').where('node_id', 'in', vaultNodeIdSub);
        case 'vault_links':
          return () => s.selectFrom('vault_links').where('from_node_id', 'in', vaultNodeIdSub);
        case 'permissions':
          return () =>
            s
              .selectFrom('permissions')
              .where('object_type', '=', 'vault')
              .where('object_id', '=', scopeId);
        case 'groups':
          return refs && refs.groupIds.length > 0
            ? () => s.selectFrom('groups').where('id', 'in', refs.groupIds)
            : null;
        case 'group_members':
          return refs && refs.groupIds.length > 0
            ? () => s.selectFrom('group_members').where('group_id', 'in', refs.groupIds)
            : null;
        default:
          return null;
      }
    }
    switch (table) {
      case 'spaces':
        if (scope.type === 'instance' || scope.type === 'tenant') return all;
        if (scope.type === 'space') {
          return () => s.selectFrom('spaces').where('id', '=', scopeId);
        }
        return null;
      case 'projects':
        if (scope.type === 'instance' || scope.type === 'tenant') return all;
        if (scope.type === 'space') {
          return () => s.selectFrom('projects').where('space_id', '=', scopeId);
        }
        if (scope.type === 'project') {
          return () => s.selectFrom('projects').where('id', '=', scopeId);
        }
        return null;
      case 'books':
        if (scope.type === 'instance' || scope.type === 'tenant') return all;
        return () => s.selectFrom('books').where('id', 'in', bookIdSub);
      case 'chapters':
      case 'pages':
        if (scope.type === 'instance' || scope.type === 'tenant') return all;
        return () => s.selectFrom(table as 'chapters').where('book_id', 'in', bookIdSub);
      case 'page_versions':
      case 'comments':
      case 'attachments':
        if (scope.type === 'instance' || scope.type === 'tenant') return all;
        return () => s.selectFrom(table as 'comments').where('page_id', 'in', pageIdSub);
      case 'tenant_members':
        return scope.type === 'instance' || scope.type === 'tenant' ? all : null;
      // Vault tables (card V11): instance and tenant scopes carry every vault
      // of the tenant; node scopes deliberately do not — a vault is a
      // tenant-level root (spec 13 §1), not part of the page subtree.
      case 'vaults':
      case 'vault_nodes':
      case 'vault_file_versions':
      case 'vault_links':
        return scope.type === 'instance' || scope.type === 'tenant' ? all : null;
      case 'groups':
        if (scope.type === 'instance' || scope.type === 'tenant') return all;
        return refs && refs.groupIds.length > 0
          ? () => s.selectFrom('groups').where('id', 'in', refs.groupIds)
          : null;
      case 'group_members':
        if (scope.type === 'instance' || scope.type === 'tenant') return all;
        return refs && refs.groupIds.length > 0
          ? () => s.selectFrom('group_members').where('group_id', 'in', refs.groupIds)
          : null;
      case 'permissions':
        if (scope.type === 'instance' || scope.type === 'tenant') return all;
        return () =>
          s
            .selectFrom('permissions')
            .where((eb: AnyEb) =>
              eb.or(grantObjectSubs().map((sub) => eb('permissions.object_id', 'in', sub))),
            );
      default:
        return null;
    }
  };

  /** Row stream of one entity across all tenants the scope touches. */
  const entityRows = async function* (table: string): AsyncGenerator<Record<string, unknown>> {
    if (table === 'tenants') {
      // Instance-level table (rule g exempts it from `scoped`). The instance
      // scope exports all tenants; a tenant scope includes its own tenant
      // row (spec 11 section 4).
      if (scope.type === 'instance') {
        yield* pagedRows(() => db.selectFrom('tenants') as AnyQb);
      } else if (scope.type === 'tenant' && scope.tenantId !== null) {
        const tenantId = scope.tenantId;
        yield* pagedRows(() => db.selectFrom('tenants').where('id', '=', tenantId) as AnyQb);
      }
      return;
    }
    if (table === 'users') {
      // Instance-level table (rule g exemption). Tenant scope: users with a
      // membership row; instance scope: everyone; node scope: referenced only.
      if (scope.type === 'instance') {
        yield* pagedRows(() => db.selectFrom('users') as AnyQb);
      } else if (scope.type === 'tenant' && scope.tenantId !== null) {
        const tenantId = scope.tenantId;
        yield* pagedRows(
          () =>
            db
              .selectFrom('users')
              .where('id', 'in', (eb: AnyEb) =>
                eb.selectFrom('tenant_members').select('user_id').where('tenant_id', '=', tenantId),
              ) as AnyQb,
        );
      } else if (refs && refs.userIds.length > 0) {
        const userIds = refs.userIds;
        yield* pagedRows(() => db.selectFrom('users').where('id', 'in', userIds) as AnyQb);
      }
      return;
    }
    if (table === 'tenant_settings') {
      // Projected entity `vault_settings` (card V11 task 5): one derived row
      // per tenant carrying the `vaultsEnabled` switch out of the settings
      // blob. Tenant level only — a node or vault archive leaves the file
      // empty. Export reads the database directly, so it works while vaults
      // are switched off.
      if (scope.type === 'instance' || scope.type === 'tenant') {
        for (const tenantId of tenantIds) {
          const row = await scoped(db, tenantId)
            .selectFrom('tenant_settings')
            .select(['settings', 'updated_at'])
            .executeTakeFirst();
          const settings = parseStoredJson(tenantSettingsSchema, row?.settings ?? null);
          yield {
            tenant_id: tenantId,
            vaults_enabled: vaultsEnabledFor(settings),
            updated_at: row?.updated_at ?? null,
          };
        }
      }
      return;
    }
    for (const tenantId of tenantIds) {
      const make = tableSource(table, tenantId);
      if (make === null) {
        continue;
      }
      yield* pagedRows(() => make());
    }
  };

  const attachments: AttachmentEntry[] = [];
  const vaultMirrors: { tenantId: string; vaultId: string; key: string }[] = [];
  const infos: ZipEntryInfo[] = [];
  const records = new Map<string, number>();
  const pendingCounts: (() => void)[] = [];
  let manifest: BackupManifest | null = null;

  const files: AsyncIterable<ZipFileInput> = {
    async *[Symbol.asyncIterator]() {
      for (const entity of BACKUP_ENTITIES) {
        let count = 0;
        const key = entity.key;
        pendingCounts.push(() => records.set(key, count));
        yield {
          name: `data/${entity.key}.ndjson`,
          source: (async function* () {
            for await (const row of entityRows(entity.table)) {
              count += 1;
              if (entity.table === 'attachments') {
                attachments.push({
                  id: String(row.id),
                  filename: String(row.filename),
                  storageKey: String(row.storage_key),
                });
              }
              // Vault attachment bytes travel in the same `attachments/`
              // namespace as page attachments (card V11): the id directory is
              // the node id, a UUIDv7 and unique across tables.
              if (
                entity.table === 'vault_nodes' &&
                row.kind === 'attachment' &&
                row.storage_key !== null &&
                row.storage_key !== undefined
              ) {
                attachments.push({
                  id: String(row.id),
                  filename: String(row.name),
                  storageKey: String(row.storage_key),
                });
              }
              // Live, non-deleted vault rows earn a readable copy in the
              // `vault-files/` tree; soft-deleted (trash) rows exist in the
              // NDJSON only (spec 13 §8).
              if (entity.table === 'vaults' && (row.deleted_at ?? null) === null) {
                vaultMirrors.push({
                  tenantId: String(row.tenant_id),
                  vaultId: String(row.id),
                  key: String(row.key),
                });
              }
              yield Buffer.from(`${JSON.stringify(serializeRow(entity, row))}\n`, 'utf8');
            }
          })(),
        };
      }
      for (const attachment of attachments) {
        if (!(await storage.exists(attachment.storageKey))) {
          throw new NotFoundError(
            `Attachment "${attachment.id}" has no stored bytes under "${attachment.storageKey}"`,
          );
        }
        yield {
          name: `attachments/${attachment.id}/${attachment.filename}`,
          source: storage.get(attachment.storageKey),
        };
      }
      for (const mirror of vaultMirrors) {
        yield* readableVaultEntries(db, mirror);
      }
      // The manifest closes the archive: every earlier entry's digest is
      // known now (spec 11 section 2). It is not listed in `files` itself.
      const fileEntries: BackupFileEntry[] = infos.map((info) => {
        const dataMatch = /^data\/(.+)\.ndjson$/.exec(info.name);
        return {
          path: info.name,
          sha256: info.sha256,
          bytes: info.bytes,
          records: dataMatch ? (records.get(dataMatch[1]!) ?? 0) : null,
        };
      });
      manifest = {
        format_version: BACKUP_FORMAT_VERSION,
        moniki_version: monikiVersion,
        created_at: isoUtc(createdMs),
        created_by: createdBy,
        scope: { type: scope.type, id: scope.id, name: scope.name, path: scope.path },
        entities: Object.fromEntries(BACKUP_ENTITIES.map((e) => [e.key, records.get(e.key) ?? 0])),
        files: fileEntries,
      };
      yield {
        name: 'manifest.json',
        source: oneShot(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')),
      };
    },
  };

  yield* streamZip(files, createdMs, (info) => {
    infos.push(info);
    pendingCounts.shift()?.();
  });
  if (manifest === null) {
    throw new Error('backup manifest was not built');
  }
  return manifest;
}

/** The archive as a Node stream for the HTTP reply. */
export function backupArchiveStream(input: BackupArchiveInput): Readable {
  return Readable.from(generateBackupArchive(input));
}

/**
 * Materialises the archive under the data directory (spec 11 section 10: MCP
 * cannot stream a binary, so the file is written and offered through the
 * one-shot download service). A failure removes the partial file.
 */
export async function writeBackupArchiveFile(
  filePath: string,
  input: BackupArchiveInput,
): Promise<BackupManifest> {
  await mkdir(dirname(filePath), { recursive: true });
  const out = createWriteStream(filePath);
  // A destroyed write stream emits 'error'; with no listener that lands as an
  // uncaught exception instead of letting the catch below finish its close
  // await (card V11 review round 1: the first test with a failing export
  // deadlocked the call). The generator's own error is the one rethrown.
  out.on('error', () => {});
  const failWrites = (err: unknown): void => {
    if (!out.destroyed) {
      out.destroy(err as Error);
    }
  };
  try {
    const gen = generateBackupArchive(input);
    let step = await gen.next();
    while (!step.done) {
      if (!out.write(step.value)) {
        await once(out, 'drain');
      }
      step = await gen.next();
    }
    return step.value;
  } catch (err) {
    failWrites(err);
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

/** All tenant ids (instance scope iteration); instance-level table. */
async function listTenantIds(db: Kysely<Database>): Promise<string[]> {
  const ids: string[] = [];
  let cursor = '';
  for (;;) {
    const rows = await db
      .selectFrom('tenants')
      .select('id')
      .where('id', '>', cursor)
      .orderBy('id', 'asc')
      .limit(BATCH_SIZE)
      .execute();
    for (const row of rows) {
      ids.push(row.id);
    }
    if (rows.length < BATCH_SIZE) {
      return ids;
    }
    cursor = ids[ids.length - 1]!;
  }
}

export const AUTHOR_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['spaces', 'created_by'],
  ['spaces', 'updated_by'],
  ['projects', 'created_by'],
  ['projects', 'updated_by'],
  ['books', 'created_by'],
  ['books', 'updated_by'],
  ['chapters', 'created_by'],
  ['chapters', 'updated_by'],
  ['pages', 'created_by'],
  ['pages', 'updated_by'],
  ['page_versions', 'created_by'],
  ['page_versions', 'updated_by'],
  ['page_versions', 'author_id'],
  ['comments', 'created_by'],
  ['comments', 'updated_by'],
  ['comments', 'author_id'],
  ['attachments', 'created_by'],
  ['attachments', 'updated_by'],
  ['vaults', 'created_by'],
  ['vaults', 'updated_by'],
  ['vault_nodes', 'created_by'],
  ['vault_nodes', 'updated_by'],
  ['vault_file_versions', 'created_by'],
  ['vault_file_versions', 'updated_by'],
  ['vault_file_versions', 'author_id'],
  ['vault_links', 'created_by'],
  ['vault_links', 'updated_by'],
];

/** Directory prefix of the readable mirror of one vault (spec 11 section 2.3,
 * card V11). The tenant id keeps the directory unique across tenants inside
 * an instance archive; the vault key keeps it recognizable. */
export function vaultFilesPrefix(tenantId: string, key: string): string {
  return `vault-files/${tenantId}/${key}/`;
}

const MIRROR_BATCH = 200;

/** SQLite integer-or-boolean robustness (raw driver values, spec 13 §7). */
function mirrorBoolean(value: unknown): boolean {
  return value === true || value === 1;
}

/** C0 controls and DEL — forbidden in node names by spec 13 §2. Written as a
 * code-point scan so no control-character regex literal enters the source. */
function hasControlCharacter(name: string): boolean {
  for (const char of name) {
    const code = char.codePointAt(0)!;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function mirrorSegment(name: string): string {
  // Spec 13 §2 forbids empty names, dot-names, '/', '\' and control
  // characters outright — a violating row is corruption and must not smuggle
  // a traversal or unloadable path into the ZIP. Spec 11 section 3.1: such a
  // name fails the export; the mirror never silently drops a file.
  if (
    name === '' ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    hasControlCharacter(name)
  ) {
    throw new ValidationError([
      {
        path: 'vault.name',
        // JSON.stringify keeps control characters escaped in the message.
        message: `Vault node name ${JSON.stringify(name)} cannot be mirrored into the ZIP`,
      },
    ]);
  }
  return name;
}

/**
 * The readable copy of one live vault (spec 11 section 2.3, card V11 task 2):
 * every live Markdown file as `.md` inside its folder structure, one `.json`
 * sidecar per file (ids, protection, versions), `.vault.json` at the root
 * (vault identity, folders with their protection, roles). The NDJSON under
 * `data/` stays the machine-readable truth; this tree is a convenience view
 * and is never read back on restore. Trash rows are excluded.
 */
async function* readableVaultEntries(
  db: Kysely<Database>,
  mirror: { tenantId: string; vaultId: string; key: string },
): AsyncGenerator<ZipFileInput> {
  const dbScoped = scoped(db, mirror.tenantId);
  const prefix = vaultFilesPrefix(mirror.tenantId, mirror.key);
  const used = new Set<string>();
  const emit = (name: string, payload: string | Buffer): ZipFileInput => {
    if (used.has(name)) {
      throw new ValidationError([
        {
          path: 'vault.name',
          message: `Readable vault entry "${prefix}${name}" would be written twice`,
        },
      ]);
    }
    used.add(name);
    return {
      name: prefix + name,
      source: oneShot(typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload),
    };
  };

  const vaultRow = await dbScoped
    .selectFrom('vaults')
    .selectAll()
    .where('id', '=', mirror.vaultId)
    .executeTakeFirstOrThrow();
  const folders = await dbScoped
    .selectFrom('vault_nodes')
    .select([
      'id',
      'parent_id',
      'name',
      'protected',
      'created_at',
      'updated_at',
      'created_by',
      'updated_by',
    ])
    .where('vault_id', '=', mirror.vaultId)
    .where('kind', '=', 'folder')
    .where('deleted_at', 'is', null)
    .orderBy('name_key')
    .execute();
  const folderById = new Map(folders.map((f) => [f.id, f]));
  /** Ancestor names ending with the folder itself. */
  const folderChain = (folderId: string): string[] => {
    const names: string[] = [];
    let current = folderById.get(folderId);
    let guard = 0;
    while (current !== undefined) {
      names.unshift(mirrorSegment(current.name));
      if (current.parent_id === null) break;
      current = folderById.get(current.parent_id);
      if (++guard > 100) {
        throw new ValidationError([
          { path: 'vault.folder', message: `Vault folder "${folderId}" has a parent cycle` },
        ]);
      }
    }
    return names;
  };

  const grants = await dbScoped
    .selectFrom('permissions')
    .select(['id', 'principal_type', 'principal_id', 'role'])
    .where('object_type', '=', 'vault')
    .where('object_id', '=', mirror.vaultId)
    .orderBy('principal_type')
    .orderBy('principal_id')
    .execute();
  const rootMeta = {
    id: vaultRow.id,
    key: vaultRow.key,
    name: vaultRow.name,
    created_at: isoUtc(Number(vaultRow.created_at)),
    updated_at: isoUtc(Number(vaultRow.updated_at)),
    folders: folders.map((f) => ({
      path: folderChain(f.id).join('/'),
      id: f.id,
      protected: mirrorBoolean(f.protected),
      created_at: isoUtc(Number(f.created_at)),
      updated_at: isoUtc(Number(f.updated_at)),
      created_by: f.created_by,
      updated_by: f.updated_by,
    })),
    roles: grants.map((g) => ({
      id: g.id,
      principal_type: g.principal_type,
      principal_id: g.principal_id,
      role: g.role,
    })),
  };
  yield emit('.vault.json', `${JSON.stringify(rootMeta, null, 2)}\n`);

  let lastId = '';
  for (;;) {
    const rows = await dbScoped
      .selectFrom('vault_nodes')
      .selectAll()
      .where('vault_id', '=', mirror.vaultId)
      .where('kind', 'in', ['file', 'attachment'])
      .where('deleted_at', 'is', null)
      .where('id', '>', lastId)
      .orderBy('id')
      .limit(MIRROR_BATCH)
      .execute();
    if (rows.length === 0) break;
    lastId = rows[rows.length - 1]!.id;
    for (const row of rows) {
      // Attachment bytes live under `attachments/<node id>/` already; only
      // Markdown files get the readable copy (spec 11 section 2.3).
      if (row.kind !== 'file' || row.content === null) continue;
      const path = [
        ...(row.parent_id === null ? [] : folderChain(row.parent_id)),
        mirrorSegment(row.name),
      ].join('/');
      yield emit(path, Buffer.from(row.content, 'utf8'));
      const versions = await dbScoped
        .selectFrom('vault_file_versions')
        .select(['version', 'created_at', 'author_id', 'source', 'token_name'])
        .where('node_id', '=', row.id)
        .orderBy('version')
        .execute();
      const sidecar = {
        id: row.id,
        kind: row.kind,
        path,
        protected: mirrorBoolean(row.protected),
        version: row.version,
        content_hash: row.content_hash,
        mime: row.mime,
        size: row.size,
        created_at: isoUtc(Number(row.created_at)),
        updated_at: isoUtc(Number(row.updated_at)),
        created_by: row.created_by,
        updated_by: row.updated_by,
        versions: versions.map((v) => ({
          version: v.version,
          created_at: isoUtc(Number(v.created_at)),
          author_id: v.author_id,
          source: v.source,
          token_name: v.token_name,
        })),
      };
      yield emit(`${path}.json`, `${JSON.stringify(sidecar, null, 2)}\n`);
    }
  }
}

/**
 * Users and groups referenced by a node-scope subtree (spec 11 section 4):
 * grant principals, authors of exported rows, comment authors. Each lookup is
 * a DISTINCT column scan over the scope-filtered table, so only the distinct
 * principals end up in memory.
 */
async function collectReferencedIds(
  db: Kysely<Database>,
  scope: ResolvedBackupScope,
  tenantId: string,
): Promise<{ userIds: string[]; groupIds: string[] }> {
  const userIds = new Set<string>();
  const groupIds = new Set<string>();
  for (const [table, column] of AUTHOR_COLUMNS) {
    const rows = (await tableRefFilter(db, scope, tenantId, table)
      ?.select(column as never)
      .distinct()
      .execute()) as Record<string, string | null>[] | undefined;
    for (const row of rows ?? []) {
      const value = row[column];
      if (value !== null && value !== undefined) {
        userIds.add(value);
      }
    }
  }
  const s = scoped(db, tenantId);
  const principals = (await s
    .selectFrom('permissions')
    .select(['principal_type', 'principal_id'])
    .distinct()
    .where((eb: AnyEb) =>
      eb.or(nodeGrantSubs(scope, tenantId).map((sub) => eb('permissions.object_id', 'in', sub))),
    )
    .execute()) as { principal_type: string; principal_id: string }[];
  for (const grant of principals) {
    if (grant.principal_type === 'user') {
      userIds.add(grant.principal_id);
    } else if (grant.principal_type === 'group') {
      groupIds.add(grant.principal_id);
    }
  }
  return { userIds: [...userIds].sort(), groupIds: [...groupIds].sort() };
}

/** The same subtree filters as tableSource, for the DISTINCT ref scans. */
function tableRefFilter(
  db: Kysely<Database>,
  scope: ResolvedBackupScope,
  tenantId: string,
  table: string,
): AnyQb | null {
  const scopeId = scope.id;
  const s = scoped(db, tenantId);
  const bookIdSub = (eb: AnyEb): AnyQb => {
    let query = eb.selectFrom('books').select('books.id').where('books.tenant_id', '=', tenantId);
    if (scope.type === 'space') {
      query = query
        .innerJoin('projects', 'projects.id', 'books.project_id')
        .where('projects.space_id', '=', scopeId);
    } else if (scope.type === 'project') {
      query = query.where('books.project_id', '=', scopeId);
    } else if (scope.type === 'book') {
      query = query.where('books.id', '=', scopeId);
    }
    return query;
  };
  const pageIdSub = (eb: AnyEb): AnyQb =>
    eb
      .selectFrom('pages')
      .select('pages.id')
      .where('pages.tenant_id', '=', tenantId)
      .where('pages.book_id', 'in', bookIdSub);
  switch (table) {
    case 'spaces':
      return scope.type === 'space'
        ? (s.selectFrom('spaces') as AnyQb).where('id', '=', scopeId)
        : null;
    case 'projects':
      if (scope.type === 'space') {
        return (s.selectFrom('projects') as AnyQb).where('space_id', '=', scopeId);
      }
      return scope.type === 'project'
        ? (s.selectFrom('projects') as AnyQb).where('id', '=', scopeId)
        : null;
    case 'books':
      return (s.selectFrom('books') as AnyQb).where('id', 'in', bookIdSub);
    case 'chapters':
    case 'pages':
      return (s.selectFrom(table as 'chapters') as AnyQb).where('book_id', 'in', bookIdSub);
    case 'page_versions':
    case 'comments':
    case 'attachments':
      return (s.selectFrom(table as 'comments') as AnyQb).where('page_id', 'in', pageIdSub);
    case 'vaults':
      return scope.type === 'vault'
        ? (s.selectFrom('vaults') as AnyQb).where('id', '=', scopeId)
        : null;
    case 'vault_nodes':
      return scope.type === 'vault'
        ? (s.selectFrom('vault_nodes') as AnyQb).where('vault_id', '=', scopeId)
        : null;
    case 'vault_file_versions':
    case 'vault_links': {
      if (scope.type !== 'vault') {
        return null;
      }
      const vaultNodeSub = (eb: AnyEb): AnyQb =>
        eb
          .selectFrom('vault_nodes')
          .select('vault_nodes.id')
          .where('vault_nodes.tenant_id', '=', tenantId)
          .where('vault_nodes.vault_id', '=', scopeId);
      const column = table === 'vault_file_versions' ? 'node_id' : 'from_node_id';
      return (s.selectFrom(table as 'vault_file_versions') as AnyQb).where(
        column,
        'in',
        vaultNodeSub,
      );
    }
    default:
      return null;
  }
}

function nodeGrantSubs(scope: ResolvedBackupScope, tenantId: string): ((eb: AnyEb) => AnyQb)[] {
  const subs: ((eb: AnyEb) => AnyQb)[] = [];
  if (scope.type === 'space') {
    subs.push((eb) =>
      eb
        .selectFrom('spaces')
        .select('spaces.id')
        .where('spaces.tenant_id', '=', tenantId)
        .where('spaces.id', '=', scope.id),
    );
    subs.push((eb) =>
      eb
        .selectFrom('projects')
        .select('projects.id')
        .where('projects.tenant_id', '=', tenantId)
        .where('projects.space_id', '=', scopeIdOf(scope)),
    );
  }
  if (scope.type === 'project') {
    subs.push((eb) =>
      eb
        .selectFrom('projects')
        .select('projects.id')
        .where('projects.tenant_id', '=', tenantId)
        .where('projects.id', '=', scopeIdOf(scope)),
    );
  }
  if (scope.type === 'vault') {
    // Vault grants hang on the vault row itself (spec 13 §6, card V11).
    subs.push((eb) =>
      eb
        .selectFrom('vaults')
        .select('vaults.id')
        .where('vaults.tenant_id', '=', tenantId)
        .where('vaults.id', '=', scopeIdOf(scope)),
    );
  }
  if (scope.type !== 'vault') {
    // A vault scope has no page subtree — without this guard the unfiltered
    // book sub below would pull every book grant of the tenant.
    subs.push((eb) => {
      let query = eb.selectFrom('books').select('books.id').where('books.tenant_id', '=', tenantId);
      if (scope.type === 'space') {
        query = query
          .innerJoin('projects', 'projects.id', 'books.project_id')
          .where('projects.space_id', '=', scopeIdOf(scope));
      } else if (scope.type === 'project') {
        query = query.where('books.project_id', '=', scopeIdOf(scope));
      } else if (scope.type === 'book') {
        query = query.where('books.id', '=', scopeIdOf(scope));
      }
      return query;
    });
  }
  return subs;
}

function scopeIdOf(scope: ResolvedBackupScope): string {
  if (scope.id === null) {
    throw new Error('node-scope helpers require a scope id');
  }
  return scope.id;
}

async function* oneShot(buffer: Buffer): AsyncGenerator<Buffer> {
  yield buffer;
}
