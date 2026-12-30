import type { PageVersionSource } from '../../db/schema.js';
import { newId } from '../../db/util.js';
import type { VaultDb, VaultNodeRow } from './guard.js';

/**
 * Version helpers and the shared node summary of the vault services
 * (card V3, docs/spec/13 §4). `write_file` and `versions.restore` create
 * version rows through `insertFileVersion` inside their own transaction;
 * the coalescing decision itself stays in `write_file` because only it
 * knows the author and source of the current write.
 */

/** One stored version of a vault file as the version services expose it. */
export interface VaultFileVersionRow {
  id: string;
  version: number;
  content: string;
  author_id: string | null;
  source: PageVersionSource;
  token_name: string | null;
  created_at: number;
  updated_at: number;
}

const VERSION_COLUMNS = [
  'id',
  'version',
  'content',
  'author_id',
  'source',
  'token_name',
  'created_at',
  'updated_at',
] as const;

/** Newest stored version of a file, or undefined when none exists yet. */
export async function latestFileVersionRow(
  db: VaultDb,
  nodeId: string,
): Promise<VaultFileVersionRow | undefined> {
  return await db
    .selectFrom('vault_file_versions')
    .select(VERSION_COLUMNS)
    .where('node_id', '=', nodeId)
    .orderBy('version', 'desc')
    .limit(1)
    .executeTakeFirst();
}

/** A single stored version by number, or undefined when it does not exist. */
export async function fileVersionRow(
  db: VaultDb,
  nodeId: string,
  version: number,
): Promise<VaultFileVersionRow | undefined> {
  return await db
    .selectFrom('vault_file_versions')
    .select(VERSION_COLUMNS)
    .where('node_id', '=', nodeId)
    .where('version', '=', version)
    .executeTakeFirst();
}

/** All stored versions of a file, newest first, content excluded. */
export async function listFileVersionRows(
  db: VaultDb,
  nodeId: string,
): Promise<Omit<VaultFileVersionRow, 'content'>[]> {
  return await db
    .selectFrom('vault_file_versions')
    .select(VERSION_COLUMNS.filter((column) => column !== 'content'))
    .where('node_id', '=', nodeId)
    .orderBy('version', 'desc')
    .execute();
}

/** Writes one version row for the current caller (spec 13 §4: author,
 * source and token name travel with every version). */
export async function insertFileVersion(
  db: VaultDb,
  values: {
    nodeId: string;
    version: number;
    content: string;
    authorId: string | null;
    source: PageVersionSource;
    tokenName: string | null;
    now: number;
  },
): Promise<void> {
  await db
    .insertInto('vault_file_versions', {
      id: newId(),
      node_id: values.nodeId,
      version: values.version,
      content: values.content,
      author_id: values.authorId,
      source: values.source,
      token_name: values.tokenName,
      created_at: values.now,
      updated_at: values.now,
    })
    .execute();
}

/** The node payload every node write service returns. The `protected`
 * coercion is deliberate: better-sqlite3 returns 0/1 numbers for boolean
 * columns (the PostgreSQL gate hides this), and the zod output schema —
 * like every other output with a boolean column — would reject them
 * (card t_11b727d5, precedent content/books.ts). */
export interface NodeSummary {
  id: string;
  parentId: string | null;
  kind: 'folder' | 'file' | 'attachment';
  name: string;
  path: string;
  protected: boolean;
  version: number;
  contentHash: string | null;
  updatedAt: number;
}

export function nodeSummary(node: VaultNodeRow, path: string, updatedAt: number): NodeSummary {
  return {
    id: node.id,
    parentId: node.parent_id,
    kind: node.kind,
    name: node.name,
    path,
    protected: Boolean(node.protected),
    version: node.version,
    contentHash: node.content_hash,
    updatedAt,
  };
}
