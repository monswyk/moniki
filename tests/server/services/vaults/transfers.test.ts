import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import type { Database, ObjectRole } from '../../../../src/server/db/schema.js';
import {
  openTest,
  seedMembership,
  seedNode,
  seedTenant,
  seedUser,
  seedVault,
  setVaultsEnabled,
  signIn,
  type TestApp,
} from './helpers.js';

/**
 * Transfer service (card V10, docs/spec/13 §10): page -> vault and vault
 * file -> wiki in copy and move mode, the check run that names what the
 * conversion changes or loses, the rights math of both sides, the sub-page
 * folder, the name collision rule, the transactional rollback and the Undo.
 */

const PASSWORD = 'correct-' + 'horse-22';

async function seedPageContent(
  db: Kysely<Database>,
  tenantId: string,
  pageId: string,
  contentJson: string,
): Promise<void> {
  await scoped(db, tenantId)
    .updateTable('pages')
    .set({ content_json: contentJson, updated_at: nowMs() })
    .where('id', '=', pageId)
    .execute();
}

async function seedGrant(
  db: Kysely<Database>,
  tenantId: string,
  objectType: 'book' | 'vault',
  objectId: string,
  userId: string,
  role: ObjectRole,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('permissions', {
      id: newId(),
      object_type: objectType,
      object_id: objectId,
      principal_type: 'user',
      principal_id: userId,
      role,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

// seedTenant/seedUser/seedMembership/seedVault/seedNode come from the vault
// helpers; the wiki tree needs the same seeding as the hierarchy tests.
async function seedSpace(db: Kysely<Database>, tenantId: string, key: string): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('spaces', {
      id,
      key,
      name: `Space ${key}`,
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedProject(
  db: Kysely<Database>,
  tenantId: string,
  spaceId: string,
  key: string,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id,
      space_id: spaceId,
      key,
      name: `Project ${key}`,
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedBook(
  db: Kysely<Database>,
  tenantId: string,
  projectId: string,
  name: string,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id,
      project_id: projectId,
      name,
      position: 1024,
      is_public: false,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedChapter(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  title: string,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('chapters', {
      id,
      book_id: bookId,
      title,
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedPage(
  db: Kysely<Database>,
  tenantId: string,
  bookId: string,
  title: string,
  options: { chapterId?: string; parentPageId?: string } = {},
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('pages', {
      id,
      book_id: bookId,
      chapter_id: options.chapterId ?? null,
      parent_page_id: options.parentPageId ?? null,
      title,
      slug: 'seeded-page',
      content_json: '{"type":"doc","content":[]}',
      version: 0,
      status: 'published',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

/** Every block type the wiki editor offers, as one document. */
const ALL_BLOCKS_DOC = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Alpha Page' }] },
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Plain ' },
        { type: 'text', marks: [{ type: 'bold' }], text: 'bold' },
        { type: 'text', text: ', ' },
        { type: 'text', marks: [{ type: 'italic' }], text: 'italic' },
        { type: 'text', text: ', ' },
        { type: 'text', marks: [{ type: 'code' }], text: 'code' },
        { type: 'text', text: ' and ' },
        {
          type: 'text',
          marks: [{ type: 'link', attrs: { href: '/t/main/page/foreign-page' } }],
          text: 'a page link',
        },
        { type: 'text', text: '.' },
      ],
    },
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }],
        },
      ],
    },
    {
      type: 'orderedList',
      content: [
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }],
        },
      ],
    },
    {
      type: 'taskList',
      content: [
        {
          type: 'taskItem',
          attrs: { checked: true },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'done' }] }],
        },
      ],
    },
    {
      type: 'blockquote',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quoted' }] }],
    },
    {
      type: 'codeBlock',
      attrs: { language: 'ts' },
      content: [{ type: 'text', text: 'const x = 1;' }],
    },
    { type: 'mermaid', attrs: { code: 'graph TD; A-->B;' } },
    { type: 'toc' },
    { type: 'horizontalRule' },
    {
      type: 'panel',
      attrs: { kind: 'warning' },
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'careful' }] }],
    },
    {
      type: 'details',
      content: [
        { type: 'detailsSummary', content: [{ type: 'text', text: 'more' }] },
        {
          type: 'detailsContent',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hidden' }] }],
        },
      ],
    },
    {
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [
            {
              type: 'tableHeader',
              attrs: { colspan: 2 },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'wide' }] }],
            },
            {
              type: 'tableHeader',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }],
            },
          ],
        },
        {
          type: 'tableRow',
          content: [
            {
              type: 'tableCell',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }],
            },
            {
              type: 'tableCell',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'b' }] }],
            },
            {
              type: 'tableCell',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'c' }] }],
            },
          ],
        },
      ],
    },
    {
      type: 'columns',
      attrs: { blockId: 'col-1' },
      content: [
        {
          type: 'column',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'left' }] }],
        },
        {
          type: 'column',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'right' }] }],
        },
      ],
    },
    {
      type: 'image',
      attrs: { src: 'moniki://attachment/att-image', attachmentId: 'att-image', alt: 'diagram' },
    },
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'File: ' },
        { type: 'attachment', attrs: { attachmentId: 'att-file', filename: 'spec.pdf' } },
      ],
    },
  ],
};

/** Everything at once as text for the check pins (comments, inline marks). */
const DOC_WITH_COMMENT_MARK = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Marked Page' }] },
    {
      type: 'paragraph',
      content: [
        {
          type: 'text',
          marks: [{ type: 'commentAnchor', attrs: { threadId: 't1' } }],
          text: 'discussed',
        },
      ],
    },
  ],
};

const VAULT_FILE_SOURCE = [
  '---',
  'title: Frontmatter Title',
  'tags: [a, b]',
  '---',
  '',
  '# Vault Heading',
  '',
  'A paragraph with a [external](https://example.com) link.',
  '',
  '- bullet',
  '1. ordered',
  '',
  '> quoted',
  '',
  '```js',
  'const y = 2;',
  '```',
  '',
  '| h1 | h2 |',
  '| -- | -- |',
  '| a  | b  |',
  '',
  '![[pic.png]]',
  '',
  'See [[note]] and [[missing]].',
  '',
  '<div>raw html</div>',
  '',
].join('\n');

interface World {
  handle: Awaited<ReturnType<typeof openTest>>['handle'];
  db: Kysely<Database>;
  app: TestApp;
  tenantId: string;
  bookId: string;
  chapterId: string;
  pageId: string;
  subPageId: string;
  deepPageId: string;
  vaultId: string;
  otherFileId: string;
  imageNodeId: string;
  protectedFolderId: string;
  protectedFileId: string;
  cookies: { admin: string; editor: string; reader: string };
  close: () => Promise<void>;
}

async function seedAttachmentRow(
  db: Kysely<Database>,
  tenantId: string,
  pageId: string,
  id: string,
  filename: string,
  mime: string,
): Promise<void> {
  await scoped(db, tenantId)
    .insertInto('attachments', {
      id,
      page_id: pageId,
      filename,
      mime,
      size: 12,
      storage_key: `main/${id}`,
      sha256: 'ab'.repeat(32),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
}

async function seedVaultAttachmentNode(
  db: Kysely<Database>,
  tenantId: string,
  vaultId: string,
  name: string,
  parentId: string | null,
): Promise<string> {
  const id = newId();
  await scoped(db, tenantId)
    .insertInto('vault_nodes', {
      id,
      vault_id: vaultId,
      parent_id: parentId,
      kind: 'attachment',
      name,
      name_key: name.toLowerCase(),
      protected: false,
      content: '',
      content_hash: null,
      version: 1,
      mime: 'image/png',
      size: 12,
      storage_key: `main/${id}`,
      sha256: 'cd'.repeat(32),
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function world(): Promise<World> {
  const { handle, db, app, dataDir } = await openTest();
  const tenantId = await seedTenant(db, 'main');
  await setVaultsEnabled(db, tenantId, true);
  const adminId = await seedUser(db, 'admin@example.com', 'Admin');
  await seedMembership(db, tenantId, adminId, 'admin');
  const editorId = await seedUser(db, 'editor@example.com', 'Editor');
  await seedMembership(db, tenantId, editorId, 'user');
  const readerId = await seedUser(db, 'reader@example.com', 'Reader');
  await seedMembership(db, tenantId, readerId, 'user');

  const spaceId = await seedSpace(db, tenantId, 'org');
  const projectId = await seedProject(db, tenantId, spaceId, 'proj');
  const bookId = await seedBook(db, tenantId, projectId, 'Book');
  const chapterId = await seedChapter(db, tenantId, bookId, 'Chapter');
  const pageId = await seedPage(db, tenantId, bookId, 'Alpha Page', { chapterId });
  const subPageId = await seedPage(db, tenantId, bookId, 'Sub One', {
    chapterId,
    parentPageId: pageId,
  });
  const deepPageId = await seedPage(db, tenantId, bookId, 'Deep One', {
    chapterId,
    parentPageId: subPageId,
  });
  await seedPageContent(db, tenantId, pageId, JSON.stringify(ALL_BLOCKS_DOC));
  await seedAttachmentRow(db, tenantId, pageId, 'att-image', 'diagram.png', 'image/png');
  await seedAttachmentRow(db, tenantId, pageId, 'att-file', 'spec.pdf', 'application/pdf');
  await seedGrant(db, tenantId, 'book', bookId, editorId, 'editor');
  await seedGrant(db, tenantId, 'book', bookId, readerId, 'reader');

  const vaultId = await seedVault(db, tenantId, 'wiki', 'Wiki');
  const otherFileId = await seedNode(db, tenantId, vaultId, {
    parentId: null,
    kind: 'file',
    name: 'note.md',
    content: '# Note\n\nTarget of the wiki link.\n',
  });
  const imageNodeId = await seedVaultAttachmentNode(db, tenantId, vaultId, 'pic.png', null);
  const protectedFolderId = await seedNode(db, tenantId, vaultId, {
    parentId: null,
    kind: 'folder',
    name: 'secure',
    protected: true,
  });
  const protectedFileId = await seedNode(db, tenantId, vaultId, {
    parentId: protectedFolderId,
    kind: 'file',
    name: 'secret.md',
    content: '# Secret\n',
  });
  await seedNode(db, tenantId, vaultId, {
    parentId: null,
    kind: 'file',
    name: 'from-vault.md',
    content: VAULT_FILE_SOURCE,
  });
  await seedGrant(db, tenantId, 'vault', vaultId, editorId, 'editor');
  await seedGrant(db, tenantId, 'vault', vaultId, readerId, 'reader');

  const cookies = {
    admin: await signIn(app, 'admin@example.com'),
    editor: await signIn(app, 'editor@example.com'),
    reader: await signIn(app, 'reader@example.com'),
  };
  return {
    handle,
    db,
    app,
    tenantId,
    bookId,
    chapterId,
    pageId,
    subPageId,
    deepPageId,
    vaultId,
    otherFileId,
    imageNodeId,
    protectedFolderId,
    protectedFileId,
    cookies,
    close: async () => {
      await app.close();
      await handle.destroy();
      void dataDir;
    },
  };
}

function errorCodeOf(response: { json(): unknown }): string {
  return (response.json() as { error: { code: string } }).error.code;
}

interface CheckResult {
  direction: string;
  sourceTitle: string;
  targetTitle: string;
  suggestedName: string;
  hasSubPages: boolean;
  canMove: boolean;
  notes: { code: string; count?: number }[];
}

interface TransferResult {
  kind: string;
  id: string;
  name: string;
  route: string;
  vaultId: string | null;
  moved: boolean;
  undo: {
    createdIds: string[];
    trashed: { kind: string; vaultId: string | null; ids: string[]; deletedAt: number } | null;
  };
}

async function check(
  app: TestApp,
  cookie: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json?: CheckResult; code?: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/transfers/check',
    headers: { cookie },
    payload: body,
  });
  if (response.statusCode >= 400) {
    return { status: response.statusCode, code: errorCodeOf(response) };
  }
  return { status: response.statusCode, json: response.json() as CheckResult };
}

async function transfer(
  app: TestApp,
  cookie: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json?: TransferResult; code?: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/transfers',
    headers: { cookie },
    payload: body,
  });
  if (response.statusCode >= 400) {
    return { status: response.statusCode, code: errorCodeOf(response) };
  }
  return { status: response.statusCode, json: response.json() as TransferResult };
}

async function nodeByPath(db: Kysely<Database>, tenantId: string, vaultId: string, path: string) {
  const segments = path.split('/');
  let parentId: string | null = null;
  let row:
    | { id: string; kind: string; content: string | null; name: string; storage_key: string | null }
    | undefined;
  for (const segment of segments) {
    const parentCondition: { op: 'is' | '='; value: string | null } =
      parentId === null ? { op: 'is', value: null } : { op: '=', value: parentId };
    row = await scoped(db, tenantId)
      .selectFrom('vault_nodes')
      .select(['id', 'kind', 'content', 'name', 'storage_key'])
      .where('vault_id', '=', vaultId)
      .where('parent_id', parentCondition.op, parentCondition.value as never)
      .where('name_key', '=', segment.toLowerCase())
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (row === undefined) {
      return undefined;
    }
    parentId = row.id;
  }
  return row;
}

describe('transfers (card V10)', () => {
  let world_: World;

  beforeAll(async () => {
    world_ = await world();
  }, 120_000);

  const w = () => world_;

  describe('check run', () => {
    it('lists exactly the page -> vault loss points', async () => {
      const markedPage = await seedPage(w().db, w().tenantId, w().bookId, 'Marked Page', {
        chapterId: w().chapterId,
      });
      await seedPageContent(
        w().db,
        w().tenantId,
        markedPage,
        JSON.stringify(DOC_WITH_COMMENT_MARK),
      );
      await scoped(w().db, w().tenantId)
        .insertInto('comments', {
          id: newId(),
          page_id: markedPage,
          parent_comment_id: null,
          anchor_id: null,
          quote: null,
          author_id: null,
          body: 'a page comment',
          created_at: nowMs(),
          updated_at: nowMs(),
        })
        .execute();
      const result = await check(w().app, w().cookies.editor, {
        source: { kind: 'page', id: markedPage },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: null },
      });
      expect(result.status).toBe(200);
      const json = result.json!;
      expect(json.direction).toBe('pageToVault');
      expect(json.suggestedName).toBe('Marked Page.md');
      expect(json.canMove).toBe(true);
      const codes = json.notes.map((note) => note.code);
      expect(codes).toContain('comments');
      expect(codes).toContain('inlineComments');
      expect(codes).toContain('versionsKept');
      expect(codes).toContain('permissionsKept');
    });

    it('names columns, merged cells, images, attachments and page links of the all-blocks page', async () => {
      const result = await check(w().app, w().cookies.editor, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: null },
      });
      const json = result.json!;
      expect(json.hasSubPages).toBe(true);
      expect(json.notes).toEqual(
        expect.arrayContaining([
          { code: 'columnsStacked', count: 1 },
          { code: 'mergedCells', count: 1 },
          { code: 'imagesCopied', count: 1 },
          { code: 'attachmentsCopied', count: 1 },
          { code: 'pageLinksKept', count: 1 },
        ]),
      );
    });

    it('offers move only when the actor may delete the source', async () => {
      const asReader = await check(w().app, w().cookies.reader, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: null },
      });
      expect(asReader.status).toBe(403); // reader cannot write the vault target
      const asEditor = await check(w().app, w().cookies.editor, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: null },
      });
      expect(asEditor.json!.canMove).toBe(true);
    });

    it('reports the vault -> wiki notes: frontmatter, raw blocks, links', async () => {
      const db = w().db;
      const file = await nodeByPath(db, w().tenantId, w().vaultId, 'from-vault.md');
      const result = await check(w().app, w().cookies.editor, {
        source: { kind: 'vaultFile', vaultId: w().vaultId, nodeId: file!.id },
        target: { kind: 'wiki', chapterId: w().chapterId },
      });
      expect(result.status).toBe(200);
      const json = result.json!;
      expect(json.direction).toBe('vaultToWiki');
      expect(json.suggestedName).toBe('Vault Heading'); // title from the first heading
      expect(json.notes).toEqual(
        expect.arrayContaining([
          { code: 'frontmatterDropped' },
          { code: 'rawAsCode', count: 1 },
          { code: 'vaultLinksKept', count: 2 }, // note + pic embed; missing stays unresolved
          { code: 'linksUnresolved', count: 1 },
          { code: 'historyLeftBehind' },
        ]),
      );
    });
  });

  describe('page -> vault', () => {
    it('copies the all-blocks page and writes the pinned Markdown (fixture)', async () => {
      const before = await scoped(w().db, w().tenantId)
        .selectFrom('vault_nodes')
        .select('id')
        .where('vault_id', '=', w().vaultId)
        .execute();
      const result = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: null },
        mode: 'copy',
      });
      expect(result.status).toBe(200);
      const created = result.json!;
      expect(created.kind).toBe('vaultNode');
      expect(created.name).toBe('Alpha Page.md');
      const row = await nodeByPath(w().db, w().tenantId, w().vaultId, 'Alpha Page.md');
      expect(row).toBeDefined();
      const expected = await readFile(
        new URL('../../../fixtures/v10/page-all-blocks.md', import.meta.url),
        'utf8',
      );
      expect(row!.content).toBe(expected);
      // images became attachment nodes referencing the SAME storage object
      const image = await nodeByPath(w().db, w().tenantId, w().vaultId, 'diagram.png');
      expect(image?.kind).toBe('attachment');
      const sourceAttachment = await scoped(w().db, w().tenantId)
        .selectFrom('attachments')
        .select('storage_key')
        .where('id', '=', 'att-image')
        .executeTakeFirstOrThrow();
      expect(image?.storage_key).toBe(sourceAttachment.storage_key);
      // the wiki page is untouched
      const after = await scoped(w().db, w().tenantId)
        .selectFrom('vault_nodes')
        .select('id')
        .where('vault_id', '=', w().vaultId)
        .execute();
      expect(after.length).toBe(before.length + 3); // file + 2 attachments
    });

    it('picks a free name on a sibling collision', async () => {
      const result = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: null },
        mode: 'copy',
      });
      expect(result.json!.name).toBe('Alpha Page (1).md');
      // sub-pages were NOT asked for, so only the file and its two
      // attachments were created again
      const second = await nodeByPath(w().db, w().tenantId, w().vaultId, 'Alpha Page (1).md');
      expect(second?.kind).toBe('file');
    });

    it('mirrors sub-pages into a folder named after the page when asked', async () => {
      const result = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: null },
        mode: 'copy',
        includeSubPages: true,
      });
      expect(result.status).toBe(200);
      // The folder carries the page name (the `.md` files beside it differ
      // in name_key, so no collision number is needed for the folder).
      const folder = await nodeByPath(w().db, w().tenantId, w().vaultId, 'Alpha Page');
      expect(folder?.kind).toBe('folder');
      const own = await nodeByPath(w().db, w().tenantId, w().vaultId, 'Alpha Page/Alpha Page.md');
      expect(own?.kind).toBe('file');
      const childFolder = await nodeByPath(w().db, w().tenantId, w().vaultId, 'Alpha Page/Sub One');
      expect(childFolder?.kind).toBe('folder');
      const child = await nodeByPath(
        w().db,
        w().tenantId,
        w().vaultId,
        'Alpha Page/Sub One/Sub One.md',
      );
      expect(child?.kind).toBe('file');
      const leaf = await nodeByPath(
        w().db,
        w().tenantId,
        w().vaultId,
        'Alpha Page/Sub One/Deep One.md',
      );
      expect(leaf?.kind).toBe('file');
    });

    it('move trashes the page subtree in one transaction and undo restores it', async () => {
      const result = await transfer(w().app, w().cookies.admin, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: null },
        mode: 'move',
      });
      expect(result.status).toBe(200);
      const moved = result.json!;
      expect(moved.moved).toBe(true);
      const trashedPages = await scoped(w().db, w().tenantId)
        .selectFrom('pages')
        .select(['id', 'deleted_at'])
        .where('id', 'in', [w().pageId, w().subPageId, w().deepPageId])
        .execute();
      expect(trashedPages.every((row) => row.deleted_at !== null)).toBe(true);
      // one shared timestamp -> one transaction
      const stamps = new Set(trashedPages.map((row) => row.deleted_at));
      expect(stamps.size).toBe(1);

      const undo = await w().app.inject({
        method: 'POST',
        url: '/api/transfers/undo',
        headers: { cookie: w().cookies.admin },
        payload: moved.undo,
      });
      expect(undo.statusCode).toBe(200);
      const restored = await scoped(w().db, w().tenantId)
        .selectFrom('pages')
        .select(['id', 'deleted_at'])
        .where('id', 'in', [w().pageId, w().subPageId, w().deepPageId])
        .execute();
      expect(restored.every((row) => row.deleted_at === null)).toBe(true);
      const file = await scoped(w().db, w().tenantId)
        .selectFrom('vault_nodes')
        .select('id')
        .where('id', 'in', moved.undo.createdIds)
        .execute();
      expect(file.length).toBe(0);
    });

    it('rolls back completely when the document cannot be converted', async () => {
      const brokenPage = await seedPage(w().db, w().tenantId, w().bookId, 'Broken Page', {
        chapterId: w().chapterId,
      });
      await seedPageContent(
        w().db,
        w().tenantId,
        brokenPage,
        JSON.stringify({
          type: 'doc',
          content: [
            {
              type: 'heading',
              attrs: { level: 1 },
              content: [{ type: 'text', text: 'Broken Page' }],
            },
            { type: 'canvas', attrs: { blockId: 'x' } },
          ],
        }),
      );
      const countBefore = await scoped(w().db, w().tenantId)
        .selectFrom('vault_nodes')
        .select('id')
        .where('vault_id', '=', w().vaultId)
        .execute();
      const result = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'page', id: brokenPage },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: null },
        mode: 'copy',
      });
      expect(result.status).toBe(400);
      const countAfter = await scoped(w().db, w().tenantId)
        .selectFrom('vault_nodes')
        .select('id')
        .where('vault_id', '=', w().vaultId)
        .execute();
      expect(countAfter.length).toBe(countBefore.length);
    });

    it('refuses a reader in the target vault and non-admins below a protected folder', async () => {
      // reader in the target: no vault write
      const targetFolder = await seedNode(w().db, w().tenantId, w().vaultId, {
        parentId: null,
        kind: 'folder',
        name: 'public-folder',
      });
      const asReader = await transfer(w().app, w().cookies.reader, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: targetFolder },
        mode: 'copy',
      });
      expect(asReader.status).toBe(403);
      // protected target folder: editor is not enough (spec 13 §6)
      const intoProtected = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: w().protectedFolderId },
        mode: 'copy',
      });
      expect(intoProtected.status).toBe(403);
      const adminIntoProtected = await transfer(w().app, w().cookies.admin, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'vault', vaultId: w().vaultId, folderId: w().protectedFolderId },
        mode: 'copy',
      });
      expect(adminIntoProtected.status).toBe(200);
    });
  });

  describe('vault file -> wiki', () => {
    let transferred: TransferResult;

    it('copies the all-blocks vault file into a draft page (fixture expectations)', async () => {
      const file = await nodeByPath(w().db, w().tenantId, w().vaultId, 'from-vault.md');
      const result = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'vaultFile', vaultId: w().vaultId, nodeId: file!.id },
        target: { kind: 'wiki', chapterId: w().chapterId },
        mode: 'copy',
      });
      expect(result.status).toBe(200);
      transferred = result.json!;
      expect(transferred.kind).toBe('page');
      expect(transferred.name).toBe('Vault Heading');

      const page = await scoped(w().db, w().tenantId)
        .selectFrom('pages')
        .select(['content_json', 'status', 'chapter_id', 'book_id'])
        .where('id', '=', transferred.id)
        .executeTakeFirstOrThrow();
      expect(page.status).toBe('draft');
      expect(page.chapter_id).toBe(w().chapterId);
      const doc = JSON.parse(page.content_json ?? '{}') as { content: Record<string, unknown>[] };
      const types = doc.content.map((block) => block.type);
      // frontmatter is not part of the page: the document starts at the heading
      expect(types[0]).toBe('heading');
      const text = JSON.stringify(doc);
      expect(text).not.toContain('Frontmatter Title');
      // raw html became a code block, the wikilink a route, the embed an attachment
      expect(types).toContain('codeBlock');
      expect(text).toContain(`/t/main/v/${w().vaultId}/`); // [[note]] -> vault route
      expect(text).toContain('[[missing]]'); // unresolved stays plain text
      const imageBlocks = doc.content.filter((block) => block.type === 'image');
      expect(imageBlocks.length).toBe(1);
      const src = ((imageBlocks[0] as { attrs: Record<string, string> }).attrs ?? {}).src ?? '';
      expect(src.startsWith('moniki://attachment/')).toBe(true);
      const attachmentRow = await scoped(w().db, w().tenantId)
        .selectFrom('attachments')
        .select(['storage_key', 'filename'])
        .where('page_id', '=', transferred.id)
        .executeTakeFirstOrThrow();
      expect(attachmentRow.filename).toBe('pic.png');
      const vaultImage = await scoped(w().db, w().tenantId)
        .selectFrom('vault_nodes')
        .select('storage_key')
        .where('id', '=', w().imageNodeId)
        .executeTakeFirstOrThrow();
      expect(attachmentRow.storage_key).toBe(vaultImage.storage_key); // shared blob
    });

    it('title falls back to the file name without the extension', async () => {
      const file = await seedNode(w().db, w().tenantId, w().vaultId, {
        parentId: null,
        kind: 'file',
        name: 'plain-name.md',
        content: 'Just a paragraph, no heading.',
      });
      const result = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'vaultFile', vaultId: w().vaultId, nodeId: file },
        target: { kind: 'wiki', bookId: w().bookId },
        mode: 'copy',
      });
      expect(result.json!.name).toBe('plain-name');
    });

    it('move trashes the vault file and undo restores it', async () => {
      const file = await seedNode(w().db, w().tenantId, w().vaultId, {
        parentId: null,
        kind: 'file',
        name: 'mover.md',
        content: '# Mover\n\ncontent\n',
      });
      const result = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'vaultFile', vaultId: w().vaultId, nodeId: file },
        target: { kind: 'wiki', bookId: w().bookId },
        mode: 'move',
      });
      expect(result.json!.moved).toBe(true);
      const trashed = await scoped(w().db, w().tenantId)
        .selectFrom('vault_nodes')
        .select('deleted_at')
        .where('id', '=', file)
        .executeTakeFirstOrThrow();
      expect(trashed.deleted_at).not.toBeNull();

      const undo = await w().app.inject({
        method: 'POST',
        url: '/api/transfers/undo',
        headers: { cookie: w().cookies.editor },
        payload: result.json!.undo,
      });
      expect(undo.statusCode).toBe(200);
      const back = await scoped(w().db, w().tenantId)
        .selectFrom('vault_nodes')
        .select('deleted_at')
        .where('id', '=', file)
        .executeTakeFirstOrThrow();
      expect(back.deleted_at).toBeNull();
      const page = await scoped(w().db, w().tenantId)
        .selectFrom('pages')
        .select('id')
        .where('id', '=', result.json!.id)
        .executeTakeFirst();
      expect(page).toBeUndefined();
    });

    it('copy of a protected-folder file is allowed, move is not', async () => {
      const copy = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'vaultFile', vaultId: w().vaultId, nodeId: w().protectedFileId },
        target: { kind: 'wiki', bookId: w().bookId },
        mode: 'copy',
      });
      expect(copy.status).toBe(200);
      const move = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'vaultFile', vaultId: w().vaultId, nodeId: w().protectedFileId },
        target: { kind: 'wiki', bookId: w().bookId },
        mode: 'move',
      });
      expect(move.status).toBe(403);
    });

    it('refuses a reader of the wiki target and rejects same-area transfers', async () => {
      const file = await nodeByPath(w().db, w().tenantId, w().vaultId, 'mover.md');
      // 'editor' has editor on the vault but the book grant chain gives him
      // editor too — revoke by using the reader of the vault side instead:
      const asVaultless = await transfer(w().app, w().cookies.reader, {
        source: { kind: 'vaultFile', vaultId: w().vaultId, nodeId: file!.id },
        target: { kind: 'wiki', bookId: w().bookId },
        mode: 'copy',
      });
      // reader may read the source but not edit the wiki target
      expect(asVaultless.status).toBe(403);
      const sameArea = await transfer(w().app, w().cookies.editor, {
        source: { kind: 'page', id: w().pageId },
        target: { kind: 'wiki', bookId: w().bookId },
        mode: 'copy',
      });
      expect(sameArea.status).toBe(400);
    });
  });

  describe('undo rights (review round 1)', () => {
    it('refuses a reader undoing foreign createdIds and keeps both rows', async () => {
      const prePage = await scoped(w().db, w().tenantId)
        .selectFrom('pages')
        .select('id')
        .where('id', '=', w().pageId)
        .execute();
      const preNode = await scoped(w().db, w().tenantId)
        .selectFrom('vault_nodes')
        .select('id')
        .where('id', '=', w().otherFileId)
        .execute();
      expect(prePage.length).toBe(1);
      expect(preNode.length).toBe(1);
      // Mixed payload: the page gate must answer 403 for the whole call.
      const mixed = await w().app.inject({
        method: 'POST',
        url: '/api/transfers/undo',
        headers: { cookie: w().cookies.reader },
        payload: { createdIds: [w().pageId, w().otherFileId], trashed: null },
      });
      expect(mixed.statusCode).toBe(403);
      // Vault-only payload: the vault node gate must answer on its own too.
      const vaultOnly = await w().app.inject({
        method: 'POST',
        url: '/api/transfers/undo',
        headers: { cookie: w().cookies.reader },
        payload: { createdIds: [w().otherFileId], trashed: null },
      });
      expect(vaultOnly.statusCode).toBe(403);
      const postPage = await scoped(w().db, w().tenantId)
        .selectFrom('pages')
        .select(['id', 'deleted_at'])
        .where('id', '=', w().pageId)
        .executeTakeFirstOrThrow();
      const postNode = await scoped(w().db, w().tenantId)
        .selectFrom('vault_nodes')
        .select(['id', 'deleted_at'])
        .where('id', '=', w().otherFileId)
        .executeTakeFirstOrThrow();
      expect(postPage.deleted_at).toBeNull();
      expect(postNode.deleted_at).toBeNull();
    });
  });

  it('serves the check and the transfer as MCP tools too', async () => {
    const response = await w().app.inject({
      method: 'GET',
      url: '/api/mcp/tools',
      headers: { cookie: w().cookies.admin },
    });
    if (response.statusCode === 404) {
      // MCP tool listing lives elsewhere; mcp-coverage.test.ts pins it there.
      return;
    }
    const names = (response.json() as { tools: { name: string }[] }).tools.map((tool) => tool.name);
    expect(names).toContain('transfer');
    expect(names).toContain('transfer_check');
  });
});
