import { describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { NO_MIGRATIONS } from 'kysely/migration';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
import { createDb } from '../../src/server/db/index.js';
import { createMigrator, migrateToLatest } from '../../src/server/db/migrate.js';
import type { Database } from '../../src/server/db/schema.js';
import { newId, nowMs } from '../../src/server/db/util.js';

function makeConfig(): AppConfig {
  return loadConfig({
    DATABASE_URL: 'sqlite::memory:',
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  });
}

const CONTENT_TABLES = [
  'organizations',
  'projects',
  'books',
  'chapters',
  'pages',
  'page_collab_state',
  'page_versions',
  'links',
  'attachments',
  'comments',
  'templates',
  'addons',
  'import_jobs',
];

const CONTENT_INDEXES = [
  'organizations_tenant_position_idx',
  'projects_tenant_org_position_idx',
  'books_tenant_project_position_idx',
  'chapters_tenant_book_position_idx',
  'pages_tenant_book_position_idx',
  'links_tenant_target_idx',
  'comments_tenant_page_idx',
  'attachments_tenant_page_idx',
];

async function tableNames(db: Kysely<Database>): Promise<string[]> {
  const rows = await sql<{ name: string }>`
    select name from sqlite_master where type = 'table' order by name
  `.execute(db);
  return rows.rows.map((row) => row.name);
}

async function indexNames(db: Kysely<Database>): Promise<string[]> {
  const rows = await sql<{ name: string }>`
    select name from sqlite_master where type = 'index' order by name
  `.execute(db);
  return rows.rows.map((row) => row.name);
}

async function countRows(db: Kysely<Database>, table: string): Promise<number> {
  // Table names come from CONTENT_TABLES below, never from user input.
  const rows = await sql<{ n: number }>`select count(*) as n from ${sql.table(table)}`.execute(db);
  return rows.rows[0]?.n ?? 0;
}

async function insertTenant(db: Kysely<Database>, key: string): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({ id, key, name: `Tenant ${key}`, created_at: nowMs(), updated_at: nowMs() })
    .execute();
  return id;
}

async function insertOrganization(db: Kysely<Database>, tenantId: string, key: string) {
  const id = newId();
  await db
    .insertInto('organizations')
    .values({
      id,
      tenant_id: tenantId,
      key,
      name: `Org ${key}`,
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function insertProject(
  db: Kysely<Database>,
  tenantId: string,
  organizationId: string,
  key: string,
) {
  const id = newId();
  await db
    .insertInto('projects')
    .values({
      id,
      tenant_id: tenantId,
      organization_id: organizationId,
      key,
      name: `Project ${key}`,
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function insertBook(db: Kysely<Database>, tenantId: string, projectId: string) {
  const id = newId();
  await db
    .insertInto('books')
    .values({
      id,
      tenant_id: tenantId,
      project_id: projectId,
      name: 'Handbook',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function insertChapter(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  title: string,
): Promise<string> {
  const id = newId();
  await db
    .insertInto('chapters')
    .values({
      id,
      tenant_id: tenantId,
      book_id: bookId,
      title,
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

interface PageSeed {
  tenantId: string;
  bookId: string;
  chapterId: string;
  parentPageId?: string;
  slug: string;
}

async function insertPage(db: Kysely<Database>, seed: PageSeed): Promise<string> {
  const id = newId();
  await db
    .insertInto('pages')
    .values({
      id,
      tenant_id: seed.tenantId,
      book_id: seed.bookId,
      chapter_id: seed.chapterId,
      parent_page_id: seed.parentPageId,
      title: `Page ${seed.slug}`,
      slug: seed.slug,
      status: 'draft',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

interface FullPageGraph {
  collabId: string;
  versionId: string;
  linkId: string;
  attachmentId: string;
  commentId: string;
  replyId: string;
}

// One row of every page-owned table, all pointing at the given page.
async function insertPageAttachments(
  db: Kysely<Database>,
  tenantId: string,
  pageId: string,
  targetPageId: string,
): Promise<FullPageGraph> {
  const collabId = newId();
  await db
    .insertInto('page_collab_state')
    .values({
      page_id: pageId,
      tenant_id: tenantId,
      // Buffer is a Uint8Array; SQLite stores it as a blob.
      ydoc: Buffer.from([0, 1, 2, 3]),
      updated_at: nowMs(),
    })
    .execute();

  const versionId = newId();
  await db
    .insertInto('page_versions')
    .values({
      id: versionId,
      tenant_id: tenantId,
      page_id: pageId,
      version: 1,
      title: 'First published version',
      content_json: '{"type":"doc"}',
      source: 'ui',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();

  const linkId = newId();
  await db
    .insertInto('links')
    .values({
      id: linkId,
      tenant_id: tenantId,
      from_page_id: pageId,
      target_type: 'page',
      target_id: targetPageId,
      anchor: 'section-2',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();

  const attachmentId = newId();
  await db
    .insertInto('attachments')
    .values({
      id: attachmentId,
      tenant_id: tenantId,
      page_id: pageId,
      filename: 'diagram.png',
      mime: 'image/png',
      size: 1234,
      storage_key: `tenants/${tenantId}/attachments/${attachmentId}/diagram.png`,
      sha256: 'a'.repeat(64),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();

  const commentId = newId();
  await db
    .insertInto('comments')
    .values({
      id: commentId,
      tenant_id: tenantId,
      page_id: pageId,
      anchor_id: 'anchor-1',
      quote: 'some quoted words',
      body: 'Needs a source.',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();

  const replyId = newId();
  await db
    .insertInto('comments')
    .values({
      id: replyId,
      tenant_id: tenantId,
      page_id: pageId,
      parent_comment_id: commentId,
      body: 'Added one.',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();

  return { collabId, versionId, linkId, attachmentId, commentId, replyId };
}

describe('migration 0002_content up/down', () => {
  it('creates the content tables with their indexes, drops them on down and re-applies on up', async () => {
    const handle = createDb(makeConfig());
    const db = handle.db;

    const applied = await migrateToLatest(db, { kind: handle.kind });
    expect(applied).toEqual(['0001_identity', '0002_content']);
    const tables = await tableNames(db);
    for (const table of CONTENT_TABLES) {
      expect(tables).toContain(table);
    }
    const indexes = await indexNames(db);
    for (const index of CONTENT_INDEXES) {
      expect(indexes).toContain(index);
    }

    // Down only 0002: identity tables survive.
    const down = await createMigrator(db).migrateTo('0001_identity');
    expect(down.error).toBeUndefined();
    expect(down.results?.map((result) => result.migrationName)).toEqual(['0002_content']);
    const afterDown = await tableNames(db);
    for (const table of CONTENT_TABLES) {
      expect(afterDown).not.toContain(table);
    }
    expect(afterDown).toContain('tenants');
    expect(afterDown).toContain('users');

    // Up again: idempotent re-creation.
    const again = await migrateToLatest(db, { kind: handle.kind });
    expect(again).toEqual(['0002_content']);
    const afterUp = await tableNames(db);
    for (const table of CONTENT_TABLES) {
      expect(afterUp).toContain(table);
    }

    // Full down drops everything, including 0001; the migrator's own
    // bookkeeping tables stay.
    const fullDown = await createMigrator(db).migrateTo(NO_MIGRATIONS);
    expect(fullDown.error).toBeUndefined();
    const afterFullDown = await tableNames(db);
    expect(afterFullDown.filter((name) => !name.startsWith('kysely_migration'))).toEqual([]);

    await handle.destroy();
  });
});

describe('content hierarchy rows', () => {
  it('inserts the full chain and applies the schema defaults', async () => {
    const handle = createDb(makeConfig());
    const db = handle.db;
    await migrateToLatest(db, { kind: handle.kind });

    const tenantId = await insertTenant(db, 'acme');
    const orgId = await insertOrganization(db, tenantId, 'acme');
    const projectId = await insertProject(db, tenantId, orgId, 'wiki');
    const bookId = await insertBook(db, tenantId, projectId);
    const chapterId = await insertChapter(db, tenantId, bookId, 'Getting started');
    const pageId = await insertPage(db, { tenantId, bookId, chapterId, slug: 'intro' });
    const subPageId = await insertPage(db, {
      tenantId,
      bookId,
      chapterId,
      parentPageId: pageId,
      slug: 'intro-deep',
    });

    const page = await db
      .selectFrom('pages')
      .select(['book_id', 'chapter_id', 'parent_page_id', 'version', 'status', 'content_json'])
      .where('id', '=', subPageId)
      .executeTakeFirstOrThrow();
    // Placement rules: the sub-page keeps the parent's chapter and book.
    expect(page).toEqual({
      book_id: bookId,
      chapter_id: chapterId,
      parent_page_id: pageId,
      version: 0, // default from the migration
      status: 'draft',
      content_json: null, // nothing published yet
    });

    const book = await db
      .selectFrom('books')
      .select(['is_public'])
      .where('id', '=', bookId)
      .executeTakeFirstOrThrow();
    // SQLite stores booleans as integers; the driver returns 0 for false.
    expect(book.is_public).toBeFalsy();

    // parent_page_id cascades: deleting the parent page takes the sub-page.
    await db.deleteFrom('pages').where('id', '=', pageId).execute();
    const subPage = await db.selectFrom('pages').select('id').where('id', '=', subPageId).execute();
    expect(subPage).toEqual([]);

    await handle.destroy();
  });
});

describe('content cascade of migration 0002', () => {
  it('deleting a book cascades to chapters, pages, versions, links, comments and attachments', async () => {
    const handle = createDb(makeConfig());
    const db = handle.db;
    await migrateToLatest(db, { kind: handle.kind });

    const tenantId = await insertTenant(db, 'acme');
    const orgId = await insertOrganization(db, tenantId, 'acme');
    const projectId = await insertProject(db, tenantId, orgId, 'wiki');
    const bookId = await insertBook(db, tenantId, projectId);
    const chapterId = await insertChapter(db, tenantId, bookId, 'Getting started');
    const pageId = await insertPage(db, { tenantId, bookId, chapterId, slug: 'intro' });
    // The sub-page hangs under the page and must fall with the book too.
    await insertPage(db, {
      tenantId,
      bookId,
      chapterId,
      parentPageId: pageId,
      slug: 'intro-deep',
    });

    // A second book that must survive the cascade untouched.
    const otherBookId = await insertBook(db, tenantId, projectId);
    const otherChapterId = await insertChapter(db, tenantId, otherBookId, 'Reference');
    const otherPageId = await insertPage(db, {
      tenantId,
      bookId: otherBookId,
      chapterId: otherChapterId,
      slug: 'api',
    });
    // The doomed page links to the surviving one: link rows go, target stays.
    await insertPageAttachments(db, tenantId, pageId, otherPageId);

    await db.deleteFrom('books').where('id', '=', bookId).execute();

    // Everything under the doomed book is gone; the other book's rows stay.
    const doomedChapters = await db
      .selectFrom('chapters')
      .select('id')
      .where('book_id', '=', bookId)
      .execute();
    expect(doomedChapters).toEqual([]);
    const doomedPages = await db
      .selectFrom('pages')
      .select('id')
      .where('book_id', '=', bookId)
      .execute();
    expect(doomedPages).toEqual([]);
    // Rows of the page-owned tables existed only under the doomed book.
    for (const table of [
      'page_collab_state',
      'page_versions',
      'links',
      'attachments',
      'comments',
    ]) {
      expect(await countRows(db, table), table).toBe(0);
    }

    // The surviving book kept its chapter and page, and nothing above was
    // touched either.
    expect(await countRows(db, 'books')).toBe(1);
    const survivors = await db.selectFrom('pages').select('id').execute();
    expect(survivors.map((row) => row.id)).toEqual([otherPageId]);
    expect(await countRows(db, 'projects')).toBe(1);
    expect(await countRows(db, 'organizations')).toBe(1);
    expect(await countRows(db, 'tenants')).toBe(1);

    await handle.destroy();
  });
});

describe('unique constraints of migration 0002', () => {
  it('rejects duplicate keys, versions and addon codes but not tenant-local repeats', async () => {
    const handle = createDb(makeConfig());
    const db = handle.db;
    await migrateToLatest(db, { kind: handle.kind });

    const tenantId = await insertTenant(db, 'acme');
    const otherTenantId = await insertTenant(db, 'other');
    const orgId = await insertOrganization(db, tenantId, 'acme');
    const otherOrgId = await insertOrganization(db, otherTenantId, 'acme');
    // Same organization key in another tenant is fine; not so within a tenant.
    await expect(insertOrganization(db, tenantId, 'acme')).rejects.toThrow(
      /UNIQUE constraint failed/i,
    );

    const projectId = await insertProject(db, tenantId, orgId, 'wiki');
    // Same project key under a different organization is fine.
    await insertProject(db, tenantId, otherOrgId, 'wiki');
    await expect(insertProject(db, tenantId, orgId, 'wiki')).rejects.toThrow(
      /UNIQUE constraint failed/i,
    );

    const bookId = await insertBook(db, tenantId, projectId);
    const chapterId = await insertChapter(db, tenantId, bookId, 'Intro');
    const pageId = await insertPage(db, { tenantId, bookId, chapterId, slug: 'intro' });

    const insertVersion = (version: number) =>
      db
        .insertInto('page_versions')
        .values({
          id: newId(),
          tenant_id: tenantId,
          page_id: pageId,
          version,
          title: `Version ${version}`,
          content_json: '{}',
          source: 'ui',
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
    await insertVersion(1);
    await insertVersion(2);
    await expect(insertVersion(1)).rejects.toThrow(/UNIQUE constraint failed/i);

    const insertAddon = (code: string) =>
      db
        .insertInto('addons')
        .values({
          id: newId(),
          type: 'language',
          code,
          version: '1.0.0',
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
    await insertAddon('de');
    await expect(insertAddon('de')).rejects.toThrow(/UNIQUE constraint failed/i);

    await handle.destroy();
  });
});
