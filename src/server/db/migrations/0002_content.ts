import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { blob, bool, commonColumns, id, ts } from '../columns.js';
import type { Database } from '../schema.js';

/**
 * Content tables per docs/spec/02-data-model.md: organizations, projects,
 * books, chapters, pages, page_collab_state, page_versions, links,
 * attachments, comments, templates, addons, import_jobs.
 * (`oauth_*` and the search tables arrive in later cards.)
 *
 * Foreign keys follow card 05: every parent FK uses ON DELETE CASCADE —
 * including `pages.chapter_id` (a page inside a chapter is deleted with it)
 * and `pages.parent_page_id` (moving/deleting a page takes its sub-pages).
 * `page_collab_state` is the exception to the common columns: `page_id` is
 * its primary key and it carries only `tenant_id` and `updated_at` on top.
 *
 * Polymorphic references (`links.target_id`, `import_jobs.target_id`) and
 * user references kept for history (`page_versions.author_id`,
 * `comments.author_id`) carry no foreign keys, exactly like
 * `permissions.object_id`/`created_by` in 0001. `books.cover_attachment_id`
 * also has no foreign key: attachments already cascade from pages under
 * this book, so a CASCADE edge here would reach back into the hierarchy and
 * deleting one book would delete every other book sharing the attachment as
 * its cover; application code clears the field when the attachment is gone.
 */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('organizations')
    .$call(commonColumns)
    .addColumn('key', 'varchar(50)', (col) => col.notNull())
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .addColumn('description', 'text')
    .addColumn('position', 'integer', (col) => col.notNull())
    .addColumn('deleted_at', ts())
    .addUniqueConstraint('organizations_tenant_key_unique', ['tenant_id', 'key'])
    .execute();
  await db.schema
    .createIndex('organizations_tenant_position_idx')
    .on('organizations')
    .columns(['tenant_id', 'position'])
    .execute();

  await db.schema
    .createTable('projects')
    .$call(commonColumns)
    .addColumn('organization_id', id(), (col) =>
      col.notNull().references('organizations.id').onDelete('cascade'),
    )
    .addColumn('key', 'varchar(50)', (col) => col.notNull())
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .addColumn('description', 'text')
    .addColumn('position', 'integer', (col) => col.notNull())
    .addColumn('deleted_at', ts())
    .addUniqueConstraint('projects_tenant_org_key_unique', ['tenant_id', 'organization_id', 'key'])
    .execute();
  await db.schema
    .createIndex('projects_tenant_org_position_idx')
    .on('projects')
    .columns(['tenant_id', 'organization_id', 'position'])
    .execute();

  await db.schema
    .createTable('books')
    .$call(commonColumns)
    .addColumn('project_id', id(), (col) =>
      col.notNull().references('projects.id').onDelete('cascade'),
    )
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .addColumn('description', 'text')
    .addColumn('cover_attachment_id', id())
    .addColumn('is_public', bool(), (col) => col.notNull().defaultTo(false))
    .addColumn('position', 'integer', (col) => col.notNull())
    .addColumn('deleted_at', ts())
    .execute();
  await db.schema
    .createIndex('books_tenant_project_position_idx')
    .on('books')
    .columns(['tenant_id', 'project_id', 'position'])
    .execute();

  await db.schema
    .createTable('chapters')
    .$call(commonColumns)
    .addColumn('book_id', id(), (col) => col.notNull().references('books.id').onDelete('cascade'))
    .addColumn('title', 'varchar(200)', (col) => col.notNull())
    .addColumn('description', 'text')
    .addColumn('position', 'integer', (col) => col.notNull())
    .addColumn('deleted_at', ts())
    .execute();
  await db.schema
    .createIndex('chapters_tenant_book_position_idx')
    .on('chapters')
    .columns(['tenant_id', 'book_id', 'position'])
    .execute();

  await db.schema
    .createTable('pages')
    .$call(commonColumns)
    .addColumn('book_id', id(), (col) => col.notNull().references('books.id').onDelete('cascade'))
    .addColumn('chapter_id', id(), (col) => col.references('chapters.id').onDelete('cascade'))
    .addColumn('parent_page_id', id(), (col) => col.references('pages.id').onDelete('cascade'))
    .addColumn('title', 'varchar(200)', (col) => col.notNull())
    .addColumn('slug', 'varchar(200)', (col) => col.notNull())
    // Published content as JSON text; null until the first publish (the
    // working copy lives in page_collab_state.ydoc).
    .addColumn('content_json', 'text')
    .addColumn('version', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('status', 'varchar(16)', (col) => col.notNull())
    .addColumn('position', 'integer', (col) => col.notNull())
    .addColumn('deleted_at', ts())
    .execute();
  await db.schema
    .createIndex('pages_tenant_book_position_idx')
    .on('pages')
    .columns(['tenant_id', 'book_id', 'position'])
    .execute();

  // Not a common-columns table: the page id is the primary key, and only
  // tenant_id and updated_at accompany it (card 05).
  await db.schema
    .createTable('page_collab_state')
    .addColumn('page_id', id(), (col) =>
      col.primaryKey().references('pages.id').onDelete('cascade'),
    )
    .addColumn('tenant_id', id(), (col) =>
      col.notNull().references('tenants.id').onDelete('cascade'),
    )
    .addColumn('ydoc', blob())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .execute();

  await db.schema
    .createTable('page_versions')
    .$call(commonColumns)
    .addColumn('page_id', id(), (col) => col.notNull().references('pages.id').onDelete('cascade'))
    .addColumn('version', 'integer', (col) => col.notNull())
    .addColumn('title', 'varchar(200)', (col) => col.notNull())
    .addColumn('content_json', 'text', (col) => col.notNull())
    // No FK: deleting a user must not delete the versions they authored
    // (same rule as created_by/updated_by in the common columns).
    .addColumn('author_id', id())
    .addColumn('source', 'varchar(10)', (col) => col.notNull())
    .addUniqueConstraint('page_versions_page_version_unique', ['page_id', 'version'])
    .execute();

  await db.schema
    .createTable('links')
    .$call(commonColumns)
    .addColumn('from_page_id', id(), (col) =>
      col.notNull().references('pages.id').onDelete('cascade'),
    )
    .addColumn('target_type', 'varchar(20)', (col) => col.notNull())
    // Polymorphic target (page/book/project), like permissions.object_id.
    .addColumn('target_id', id(), (col) => col.notNull())
    .addColumn('anchor', 'varchar(200)')
    .execute();
  await db.schema
    .createIndex('links_tenant_target_idx')
    .on('links')
    .columns(['tenant_id', 'target_type', 'target_id'])
    .execute();

  await db.schema
    .createTable('attachments')
    .$call(commonColumns)
    .addColumn('page_id', id(), (col) => col.notNull().references('pages.id').onDelete('cascade'))
    .addColumn('filename', 'varchar(255)', (col) => col.notNull())
    .addColumn('mime', 'varchar(100)', (col) => col.notNull())
    .addColumn('size', 'bigint', (col) => col.notNull())
    .addColumn('storage_key', 'varchar(500)', (col) => col.notNull())
    .addColumn('sha256', 'varchar(64)', (col) => col.notNull())
    .execute();
  await db.schema
    .createIndex('attachments_tenant_page_idx')
    .on('attachments')
    .columns(['tenant_id', 'page_id'])
    .execute();

  await db.schema
    .createTable('comments')
    .$call(commonColumns)
    .addColumn('page_id', id(), (col) => col.notNull().references('pages.id').onDelete('cascade'))
    .addColumn('parent_comment_id', id(), (col) =>
      col.references('comments.id').onDelete('cascade'),
    )
    // Null means a page comment; otherwise the anchor id inside content_json,
    // so no foreign key applies.
    .addColumn('anchor_id', 'varchar(64)')
    .addColumn('quote', 'text')
    // No FK: deleting a user must not delete their comments.
    .addColumn('author_id', id())
    .addColumn('body', 'text', (col) => col.notNull())
    .addColumn('resolved', bool(), (col) => col.notNull().defaultTo(false))
    .execute();
  await db.schema
    .createIndex('comments_tenant_page_idx')
    .on('comments')
    .columns(['tenant_id', 'page_id'])
    .execute();

  await db.schema
    .createTable('templates')
    .$call(commonColumns)
    // Null project = tenant-wide template.
    .addColumn('project_id', id(), (col) => col.references('projects.id').onDelete('cascade'))
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .addColumn('content_json', 'text', (col) => col.notNull())
    .execute();

  // Instance-wide like tenants/users: no tenant_id, no common columns.
  await db.schema
    .createTable('addons')
    .addColumn('id', id(), (col) => col.primaryKey())
    .addColumn('type', 'varchar(20)', (col) => col.notNull())
    .addColumn('code', 'varchar(50)', (col) => col.notNull())
    .addColumn('version', 'varchar(20)', (col) => col.notNull())
    .addColumn('enabled', bool(), (col) => col.notNull().defaultTo(false))
    .addColumn('created_at', ts(), (col) => col.notNull())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .addUniqueConstraint('addons_code_unique', ['code'])
    .execute();

  await db.schema
    .createTable('import_jobs')
    .$call(commonColumns)
    .addColumn('source', 'varchar(20)', (col) => col.notNull())
    .addColumn('target_type', 'varchar(20)', (col) => col.notNull())
    // Polymorphic target (book/project), like permissions.object_id.
    .addColumn('target_id', id(), (col) => col.notNull())
    .addColumn('status', 'varchar(16)', (col) => col.notNull())
    .addColumn('log', 'text')
    .execute();
}

const DROP_ORDER = [
  'import_jobs',
  'addons',
  'templates',
  'comments',
  'attachments',
  'links',
  'page_versions',
  'page_collab_state',
  'pages',
  'chapters',
  'books',
  'projects',
  'organizations',
] as const;

/** Drops the tables in reverse creation order. */
async function down(db: Kysely<Database>): Promise<void> {
  for (const table of DROP_ORDER) {
    await db.schema.dropTable(table).execute();
  }
}

export const migration: Migration = { up, down };
