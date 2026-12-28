import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { bool, commonColumns, id, ts } from '../columns.js';
import type { Database } from '../schema.js';

/**
 * Card V3: the vault tables of docs/spec/13-vaults.md (LLM wiki).
 *
 * - `vaults` — top-level tenant areas next to the spaces (spec 03: tenant >
 *   vault > folder/file/attachment). `key` is unique per tenant and is used
 *   by the folder mirror path of spec 13 §9 (V3b); it is covered by the
 *   unique constraint even while soft-deleted, mirroring the `spaces.key`
 *   doctrine.
 * - `vault_nodes` — folders, `.md` files and attachments in one tree.
 *   `name_key` is the lower-cased `name` written by the application; the
 *   case-insensitive per-folder uniqueness of spec 13 §2 is checked against
 *   it inside the service transaction (a unique index cannot carry it
 *   portably: the vault root uses a NULL `parent_id` and partial indexes are
 *   not portable SQL). `content_hash` is the SHA-256 hex digest of the file
 *   content (card V3, spec 13 §5); `sha256`/`size`/`storage_key`/`mime`
 *   describe attachment bytes (spec 02) and stay NULL until V3b.
 * - `vault_file_versions` — every write version (spec 13 §4); `created_at`
 *   is the timestamp the 5-minute coalescing window is measured from.
 * - `vault_links` — `target_path` is the link text as written (card V3),
 *   `target_node_id` the resolved node or NULL while unresolved. Rows are
 *   written in V3b; the table exists now so the model is complete.
 *
 * Foreign keys cascade from `vaults`/`vault_nodes` like the content tables
 * (0002); `vault_links.target_node_id` sets NULL so a purged target leaves
 * an unresolved link row behind.
 */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('vaults')
    .$call(commonColumns)
    .addColumn('key', 'varchar(32)', (col) => col.notNull())
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .addColumn('position', 'integer', (col) => col.notNull())
    .addColumn('deleted_at', ts())
    .addUniqueConstraint('vaults_tenant_key_unique', ['tenant_id', 'key'])
    .execute();
  await db.schema
    .createIndex('vaults_tenant_position_idx')
    .on('vaults')
    .columns(['tenant_id', 'position'])
    .execute();

  await db.schema
    .createTable('vault_nodes')
    .$call(commonColumns)
    .addColumn('vault_id', id(), (col) => col.notNull().references('vaults.id').onDelete('cascade'))
    .addColumn('parent_id', id(), (col) => col.references('vault_nodes.id').onDelete('cascade'))
    .addColumn('kind', 'varchar(10)', (col) => col.notNull())
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .addColumn('name_key', 'varchar(200)', (col) => col.notNull())
    .addColumn('protected', bool(), (col) => col.notNull().defaultTo(false))
    .addColumn('content', 'text')
    .addColumn('content_hash', 'varchar(64)')
    .addColumn('version', 'integer', (col) => col.notNull().defaultTo(1))
    .addColumn('mime', 'varchar(100)')
    .addColumn('size', 'bigint')
    .addColumn('storage_key', 'varchar(200)')
    .addColumn('sha256', 'varchar(64)')
    .addColumn('position', 'integer', (col) => col.notNull())
    .addColumn('deleted_at', ts())
    .execute();
  await db.schema
    .createIndex('vault_nodes_tenant_vault_idx')
    .on('vault_nodes')
    .columns(['tenant_id', 'vault_id'])
    .execute();
  await db.schema
    .createIndex('vault_nodes_parent_name_key_idx')
    .on('vault_nodes')
    .columns(['vault_id', 'parent_id', 'name_key'])
    .execute();

  await db.schema
    .createTable('vault_file_versions')
    .$call(commonColumns)
    .addColumn('node_id', id(), (col) =>
      col.notNull().references('vault_nodes.id').onDelete('cascade'),
    )
    .addColumn('version', 'integer', (col) => col.notNull())
    .addColumn('content', 'text', (col) => col.notNull())
    .addColumn('author_id', id())
    .addColumn('source', 'varchar(10)', (col) => col.notNull())
    .addColumn('token_name', 'varchar(200)')
    .addUniqueConstraint('vault_file_versions_node_version_unique', ['node_id', 'version'])
    .execute();
  await db.schema
    .createIndex('vault_file_versions_tenant_node_idx')
    .on('vault_file_versions')
    .columns(['tenant_id', 'node_id'])
    .execute();

  await db.schema
    .createTable('vault_links')
    .$call(commonColumns)
    .addColumn('from_node_id', id(), (col) =>
      col.notNull().references('vault_nodes.id').onDelete('cascade'),
    )
    .addColumn('target_path', 'text', (col) => col.notNull())
    .addColumn('target_node_id', id(), (col) =>
      col.references('vault_nodes.id').onDelete('set null'),
    )
    .addColumn('anchor', 'text')
    .execute();
  await db.schema
    .createIndex('vault_links_tenant_from_idx')
    .on('vault_links')
    .columns(['tenant_id', 'from_node_id'])
    .execute();
}

async function down(db: Kysely<Database>): Promise<void> {
  // New tables only, so the rollback is a plain reverse-order drop; the
  // indexes go with their tables on all supported dialects.
  await db.schema.dropTable('vault_links').execute();
  await db.schema.dropTable('vault_file_versions').execute();
  await db.schema.dropTable('vault_nodes').execute();
  await db.schema.dropTable('vaults').execute();
}

export const migration: Migration = { up, down };
