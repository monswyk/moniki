import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import type { Server } from '@hocuspocus/server';
import * as Y from 'yjs';
import { prosemirrorJSONToYDoc, yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import type { CollabContext } from '../../../../src/server/collab/server.js';
import { loadConfig } from '../../../../src/server/config.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { getEditorSchema } from '../../../../src/shared/editor/schema.js';
import { engineChecker } from '../../../../src/server/permissions/engine.js';
import { contentHash } from '../../../../src/server/services/content/live-write.js';
import { pageContentServices } from '../../../../src/server/services/content/page-content.js';
import { pageServices } from '../../../../src/server/services/content/pages.js';
import type {
  AnyServiceDefinition,
  ServiceContext,
} from '../../../../src/server/services/define.js';
import { ServiceError } from '../../../../src/server/services/errors.js';
import { createInvoker } from '../../../../src/server/services/invoke.js';
import { createRegistry } from '../../../../src/server/services/registry.js';
import { makeContext, testEnv, testUser } from '../helpers.js';
import { testDb } from '../../../db/helpers.js';

/**
 * Card D4 with a running collab server: the shared live-write helper applies
 * changes inside the live Yjs document in one transaction (so edits of other
 * connected clients survive), the guards answer `version_conflict` and the
 * publish rule follows docs/spec/12 — a new version (source `mcp`) only for
 * pages that were published and clean BEFORE the write.
 */

const TEXT = (value: string): JSONContent => ({ type: 'text', text: value });
const PARA = (id: string, value: string): JSONContent => ({
  type: 'paragraph',
  attrs: { blockId: id },
  content: [TEXT(value)],
});
const HEADING = (id: string, level: number, value: string): JSONContent => ({
  type: 'heading',
  attrs: { level, blockId: id },
  content: [TEXT(value)],
});
const BULLET = (items: [string, string][]): JSONContent => ({
  type: 'bulletList',
  content: items.map(([id, value]) => ({
    type: 'listItem',
    attrs: { blockId: id },
    content: [{ type: 'paragraph', attrs: { blockId: `${id}p` }, content: [TEXT(value)] }],
  })),
});

const ID = {
  h1: '019a1b2c-3d4e-7f01-8234-56789abcdef0',
  intro: '019a1b2c-3d4e-7f01-8234-56789abcdef1',
  li1: '019a1b2c-3d4e-7f01-8234-56789abcdef2',
  li2: '019a1b2c-3d4e-7f01-8234-56789abcdef3',
  h2: '019a1b2c-3d4e-7f01-8234-56789abcdef4',
  install: '019a1b2c-3d4e-7f01-8234-56789abcdef5',
} as const;

const DOC: JSONContent = {
  type: 'doc',
  content: [
    HEADING(ID.h1, 1, 'Guide'),
    PARA(ID.intro, 'Intro paragraph.'),
    BULLET([
      [ID.li1, 'first'],
      [ID.li2, 'second'],
    ]),
    HEADING(ID.h2, 1, 'Setup'),
    PARA(ID.install, 'Install it.'),
  ],
};

const SERVICES: AnyServiceDefinition[] = [...pageServices, ...pageContentServices];

const TENANT_ID = 'tenant-1';
const ORG_ID = 'org-1';
const PROJECT_ID = 'proj-1';
const BOOK_ID = 'book-1';

async function seed(db: Kysely<Database>) {
  await db
    .insertInto('tenants')
    .values({
      id: TENANT_ID,
      key: 'test',
      name: 'Test',
      status: 'active',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await db
    .insertInto('users')
    .values({
      id: 'u-1',
      email: 'test@example.com',
      name: 'Test User',
      password_hash: await hashPassword('secret123'),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(db, TENANT_ID)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: 'u-1',
      role: 'admin',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  // A second user with no object grants at all (the forbidden writer).
  await db
    .insertInto('users')
    .values({
      id: 'u-2',
      email: 'reader@example.com',
      name: 'Plain User',
      password_hash: await hashPassword('secret123'),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(db, TENANT_ID)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: 'u-2',
      role: 'user',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(db, TENANT_ID)
    .insertInto('organizations', {
      id: ORG_ID,
      key: 'org',
      name: 'Org',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(db, TENANT_ID)
    .insertInto('projects', {
      id: PROJECT_ID,
      organization_id: ORG_ID,
      key: 'proj',
      name: 'Proj',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  await scoped(db, TENANT_ID)
    .insertInto('books', {
      id: BOOK_ID,
      project_id: PROJECT_ID,
      name: 'Book',
      position: 1024,
      is_public: true,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return db;
}

let handle: DatabaseHandle;
let invoke: ReturnType<typeof createInvoker>;
let server: Server<CollabContext>;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  handle = await testDb();
  await seed(handle.db);
  const registry = createRegistry();
  for (const service of SERVICES) {
    registry.register(service);
  }
  invoke = createInvoker(registry, { checker: engineChecker });
  // A real collab server so writeLivePage takes the live-document path.
  const ref: { current?: Server<CollabContext> } = {};
  app = buildApp(loadConfig(testEnv()), {
    db: handle,
    migrate: false,
    collab: { ref },
  });
  await app.ready();
  const collabServer = ref.current;
  if (collabServer === undefined) {
    throw new Error('collab server was not bound during app startup');
  }
  server = collabServer;
});

afterAll(async () => {
  await app?.close();
  await handle?.destroy();
});

const adminCtx = (overrides: Partial<ServiceContext> = {}): ServiceContext =>
  makeContext({
    db: handle.db,
    source: 'mcp',
    tokenName: 'Agent',
    user: { ...testUser, id: 'u-1', email: 'test@example.com', tenantRole: 'admin' },
    ...overrides,
  });
const readerCtx = (): ServiceContext =>
  adminCtx({ user: { ...testUser, id: 'u-2', email: 'reader@example.com' } });

/** Creates a draft page with the given content through pages.create. */
async function createPage(title: string, content: JSONContent): Promise<string> {
  const created = (await invoke('pages.create', adminCtx(), {
    bookId: BOOK_ID,
    title,
    contentJson: content,
  })) as { id: string };
  return created.id;
}

/** Opens a connected client (direct connection) on the live document. */
async function connect(pageId: string) {
  const connection = await server.hocuspocus.openDirectConnection(`page:${pageId}`, {
    tenantId: TENANT_ID,
    pageId,
  });
  return connection;
}

/** Rewrites the text of one block (matched by blockId) from a client. */
async function clientEditBlockText(
  connection: Awaited<ReturnType<typeof connect>>,
  blockId: string,
  text: string,
): Promise<void> {
  await connection.transact(() => {
    const fragment = connection.document!.getXmlFragment('default');
    const doc = yXmlFragmentToProsemirrorJSON(fragment) as JSONContent;
    const next = replaceText(doc, blockId, text);
    const seeded = prosemirrorJSONToYDoc(getEditorSchema(), next, 'default');
    try {
      fragment.delete(0, fragment.length);
      Y.applyUpdate(connection.document!, Y.encodeStateAsUpdate(seeded));
    } finally {
      seeded.destroy();
    }
  });
}

function replaceText(node: unknown, blockId: string, text: string): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => replaceText(item, blockId, text));
  }
  if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    const attrs = record['attrs'] as Record<string, unknown> | undefined;
    const children = record['content'];
    if (attrs?.['blockId'] === blockId) {
      // Editing inside a list item means editing its inner paragraph —
      // putting text directly on the listItem would break the schema.
      if (Array.isArray(children)) {
        const paraIndex = children.findIndex(
          (child) => (child as Record<string, unknown> | null)?.['type'] === 'paragraph',
        );
        if (paraIndex >= 0) {
          const paragraph = children[paraIndex] as Record<string, unknown>;
          const replaced = { ...paragraph, content: [TEXT(text)] };
          return {
            ...record,
            content: children.map((child, index) => (index === paraIndex ? replaced : child)),
          };
        }
      }
      return { ...record, content: [TEXT(text)] };
    }
    const copy: Record<string, unknown> = { ...record };
    if (Array.isArray(children)) {
      copy['content'] = children.map((item) => replaceText(item, blockId, text));
    }
    return copy;
  }
  return node;
}

function flatText(node: unknown): string {
  if (node === null || typeof node !== 'object') {
    return '';
  }
  const record = node as Record<string, unknown>;
  if (record['type'] === 'text' && typeof record['text'] === 'string') {
    return `${record['text']}\n`;
  }
  const children = record['content'];
  return Array.isArray(children) ? children.map(flatText).join('') : '';
}

async function publishedContentOf(pageId: string): Promise<string | null> {
  const row = await scoped(handle.db, TENANT_ID)
    .selectFrom('pages')
    .select('content_json')
    .where('id', '=', pageId)
    .executeTakeFirst();
  return row?.content_json ?? null;
}

async function liveJson(pageId: string): Promise<JSONContent> {
  const connection = await connect(pageId);
  try {
    return yXmlFragmentToProsemirrorJSON(
      connection.document!.getXmlFragment('default'),
    ) as JSONContent;
  } finally {
    await connection.disconnect();
  }
}

describe('live page writes with connected editors (card D4)', () => {
  it('rejects a stale base_version with version_conflict and writes nothing', async () => {
    const pageId = await createPage('Guard', DOC);
    await invoke('pages.publish', adminCtx(), { id: pageId });
    const before = await publishedContentOf(pageId);
    const error = await invoke('pages.updateContent', adminCtx(), {
      id: pageId,
      markdown: '# overwritten\n',
      base_version: 99,
      base_hash: contentHash(DOC),
    }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ServiceError);
    const serviceError = error as ServiceError;
    expect(serviceError.code).toBe('version_conflict');
    expect(serviceError.statusCode).toBe(409);
    expect(serviceError.details).toEqual({ current_version: 1 });
    expect(await publishedContentOf(pageId)).toBe(before);
    expect(
      await scoped(handle.db, TENANT_ID)
        .selectFrom('page_versions')
        .select('version')
        .where('page_id', '=', pageId)
        .execute(),
    ).toHaveLength(1);
  });

  it('rejects a stale base_hash within the same version and writes nothing', async () => {
    const pageId = await createPage('Hash guard', DOC);
    await invoke('pages.publish', adminCtx(), { id: pageId });
    const read = (await invoke('pages.getContent', adminCtx(), {
      id: pageId,
    })) as {
      markdown: string;
      version: number;
      contentHash: string;
      status: string;
      hasUnpublishedChanges: boolean;
    };
    // Another client edits the live document; the version number does not move.
    const client = await connect(pageId);
    try {
      await clientEditBlockText(client, ID.intro, 'Foreign edit.');
    } finally {
      await client.disconnect();
    }
    const error = (await invoke('pages.updateContent', adminCtx(), {
      id: pageId,
      markdown: '# Guide\n\nAgent rewrite.\n',
      base_version: read.version,
      base_hash: read.contentHash,
    }).catch((err: unknown) => err)) as ServiceError;
    expect(error.code).toBe('version_conflict');
    expect(error.details).toEqual({ current_version: 1 });
    // The foreign edit is still there — the agent write touched nothing.
    const live = await liveJson(pageId);
    expect(flatText(live)).toContain('Foreign edit.');
    expect(flatText(live)).not.toContain('Agent rewrite.');
  });

  it('publishes a clean published page as a new version with source mcp', async () => {
    const pageId = await createPage('Clean publish', DOC);
    await invoke('pages.publish', adminCtx(), { id: pageId });
    const read = (await invoke('pages.getContent', adminCtx(), {
      id: pageId,
    })) as {
      markdown: string;
      version: number;
      contentHash: string;
      status: string;
      hasUnpublishedChanges: boolean;
    };
    const outcome = (await invoke('pages.updateContent', adminCtx(), {
      id: pageId,
      markdown: '# Guide\n\nRewritten intro.\n',
      base_version: read.version,
      base_hash: read.contentHash,
    })) as { version: number; published: boolean };
    expect(outcome).toEqual({ version: 2, published: true });
    const published = await publishedContentOf(pageId);
    expect(published).toContain('Rewritten intro.');
    const rows = await scoped(handle.db, TENANT_ID)
      .selectFrom('page_versions')
      .select(['version', 'source'])
      .where('page_id', '=', pageId)
      .orderBy('version', 'asc')
      .execute();
    expect(rows.map((r) => [r.version, r.source])).toEqual([
      [1, 'mcp'],
      [2, 'mcp'],
    ]);
  });

  it('keeps the write in the draft when the page had foreign pending changes', async () => {
    const pageId = await createPage('Foreign pending', DOC);
    await invoke('pages.publish', adminCtx(), { id: pageId });
    const publishedBefore = await publishedContentOf(pageId);
    const client = await connect(pageId);
    try {
      await clientEditBlockText(client, ID.intro, 'Foreign pending edit.');
    } finally {
      await client.disconnect();
    }
    // The agent reads the CURRENT live state (hash matches) and writes.
    const read = (await invoke('pages.getContent', adminCtx(), {
      id: pageId,
    })) as {
      markdown: string;
      version: number;
      contentHash: string;
      status: string;
      hasUnpublishedChanges: boolean;
    };
    const outcome = (await invoke('pages.updateContent', adminCtx(), {
      id: pageId,
      markdown: '# Guide\n\nRewritten intro.\n',
      base_version: read.version,
      base_hash: read.contentHash,
    })) as { version: number; published: boolean };
    expect(outcome).toEqual({ version: 1, published: false });
    // The published content is untouched; the live document carries both edits.
    expect(await publishedContentOf(pageId)).toBe(publishedBefore);
    const live = await liveJson(pageId);
    expect(flatText(live)).toContain('Rewritten intro.');
  });

  it('edit_section keeps concurrent edits of another connected client', async () => {
    const pageId = await createPage('Concurrent', DOC);
    // Two connected clients: agent flow and a human editing another block.
    const human = await connect(pageId);
    // Even if the assertions below fail, the connection must not outlive
    // the test — an open direct connection hangs app.close() and leaks the
    // test schema (rule u hygiene check).
    onTestFinished(() => human.disconnect());
    // The human edits inside the second list item (its inner paragraph) —
    // outside the Setup section the agent is about to replace.
    await clientEditBlockText(human, ID.li2, 'second, edited by a human');
    const outcome = (await invoke('pages.editSection', adminCtx(), {
      id: pageId,
      base_version: 0,
      target: 'Setup',
      mode: 'replace',
      markdown: 'Replaced install text.\n',
    })) as { version: number; published: boolean };
    expect(outcome).toEqual({ version: 0, published: false }); // draft page
    const live = yXmlFragmentToProsemirrorJSON(
      human.document!.getXmlFragment('default'),
    ) as JSONContent;
    const text = flatText(live);
    expect(text).toContain('Replaced install text.');
    expect(text).toContain('second, edited by a human');
    expect(text).not.toContain('Install it.');
    await human.disconnect();
    // The guide section and its block ids are untouched by the section write.
    const json = JSON.stringify(live);
    for (const id of [ID.h1, ID.intro, ID.li1, ID.li2, ID.h2]) {
      expect(json).toContain(id);
    }
    expect(json).not.toContain(ID.install);
  });

  it('update_page keeps the blockIds of unchanged blocks', async () => {
    const pageId = await createPage('Block ids', DOC);
    await invoke('pages.publish', adminCtx(), { id: pageId });
    const read = (await invoke('pages.getContent', adminCtx(), {
      id: pageId,
    })) as {
      markdown: string;
      version: number;
      contentHash: string;
      status: string;
      hasUnpublishedChanges: boolean;
    };
    // Feed the very same Markdown back: every block stays content-identical.
    const outcome = (await invoke('pages.updateContent', adminCtx(), {
      id: pageId,
      markdown: read.markdown,
      base_version: read.version,
      base_hash: read.contentHash,
    })) as { version: number; published: boolean };
    expect(outcome.published).toBe(true);
    const live = await liveJson(pageId);
    const json = JSON.stringify(live);
    for (const id of Object.values(ID)) {
      expect(json).toContain(id);
    }
  });

  it('edit_section replaces and appends sections and lists candidates on bad targets', async () => {
    const pageId = await createPage('Sections', DOC);
    const replaced = (await invoke('pages.editSection', adminCtx(), {
      id: pageId,
      base_version: 0,
      target: 'Guide',
      mode: 'replace',
      markdown: 'Body A.\n\n## Sub\n\nBody B.\n',
    })) as { version: number; published: boolean };
    expect(replaced).toEqual({ version: 0, published: false });
    let live = await liveJson(pageId);
    let text = flatText(live);
    expect(text).toContain('Body A.');
    expect(text).toContain('Body B.');
    expect(text).not.toContain('Intro paragraph.');
    expect(text).not.toContain('first');
    // The Setup section survived the Guide-section replacement.
    expect(text).toContain('Install it.');
    // A sub-heading stays INSIDE the replaced section: the next level-1
    // heading ends the section. Append below Setup now.
    const appended = (await invoke('pages.editSection', adminCtx(), {
      id: pageId,
      base_version: 0,
      target: ID.h2,
      mode: 'append',
      markdown: 'Appended under Setup.\n',
    })) as { version: number; published: boolean };
    expect(appended).toEqual({ version: 0, published: false });
    live = await liveJson(pageId);
    text = flatText(live);
    expect(text).toContain('Appended under Setup.');
    expect(text.indexOf('Install it.')).toBeLessThan(text.indexOf('Appended under Setup.'));

    const unknown = (await invoke('pages.editSection', adminCtx(), {
      id: pageId,
      base_version: 0,
      target: 'Nope',
      mode: 'append',
      markdown: 'x',
    }).catch((err: unknown) => err)) as ServiceError & { issues?: unknown; details?: unknown };
    expect(unknown.code).toBe('validation_error');
    // Candidates are listed WITH their block ids (card point 4).
    expect(JSON.stringify(unknown.details ?? unknown.issues ?? unknown.message)).toContain(ID.h1);

    // Ambiguous heading text names both candidates.
    const dupPage = await createPage('Duplicated', {
      type: 'doc',
      content: [
        HEADING('019a0000-0000-7000-8000-0000000000a1', 1, 'Dup'),
        PARA('019a0000-0000-7000-8000-0000000000b1', 'one'),
        HEADING('019a0000-0000-7000-8000-0000000000a2', 1, 'Dup'),
        PARA('019a0000-0000-7000-8000-0000000000b2', 'two'),
      ],
    });
    const ambiguous = (await invoke('pages.editSection', adminCtx(), {
      id: dupPage,
      base_version: 0,
      target: 'Dup',
      mode: 'append',
      markdown: 'x',
    }).catch((err: unknown) => err)) as ServiceError & { issues?: unknown; details?: unknown };
    expect(ambiguous.code).toBe('validation_error');
    const listed = JSON.stringify(ambiguous.details ?? ambiguous.issues ?? ambiguous.message);
    expect(listed).toContain('019a0000-0000-7000-8000-0000000000a1');
    expect(listed).toContain('019a0000-0000-7000-8000-0000000000a2');
  });

  it('readers get the published state and may never write', async () => {
    const pageId = await createPage('Reader view', DOC);
    await invoke('pages.publish', adminCtx(), { id: pageId });
    // A draft edit nobody published: readers keep seeing version 1 content.
    const client = await connect(pageId);
    onTestFinished(() => client.disconnect());
    await clientEditBlockText(client, ID.intro, 'Unpublished live text.');
    await client.disconnect();
    const read = (await invoke('pages.getContent', readerCtx(), {
      id: pageId,
    })) as {
      markdown: string;
      version: number;
      contentHash: string;
      hasUnpublishedChanges: boolean;
    };
    expect(read.markdown).toContain('Intro paragraph.');
    expect(read.markdown).not.toContain('Unpublished live text.');
    expect(read.hasUnpublishedChanges).toBe(true);

    const denied = (await invoke('pages.updateContent', readerCtx(), {
      id: pageId,
      markdown: 'nope\n',
      base_version: read.version,
      base_hash: read.contentHash,
    }).catch((err: unknown) => err)) as ServiceError;
    expect(denied.code).toBe('forbidden');
    const deniedSection = (await invoke('pages.editSection', readerCtx(), {
      id: pageId,
      base_version: read.version,
      target: 'Guide',
      mode: 'append',
      markdown: 'nope',
    }).catch((err: unknown) => err)) as ServiceError;
    expect(deniedSection.code).toBe('forbidden');
  });
});
