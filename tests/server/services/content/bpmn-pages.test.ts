import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import type { Kysely } from 'kysely';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database } from '../../../../src/server/db/schema.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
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
import { engineChecker } from '../../../../src/server/permissions/engine.js';
import { makeContext, testUser } from '../helpers.js';
import { testDb } from '../../../db/helpers.js';

/**
 * Card D5 (docs/spec/12): every server path that accepts a page document
 * runs `normaliseBpmn` over the bpmn blocks and stores the normalised source
 * — `pages.create` (contentJson and markdown), `pages.publish` (contentJson
 * AND the live-document path), and the D4 live write helper behind
 * `pages.updateContent`. An invalid diagram answers `invalid_diagram` and
 * nothing is stored; an empty source is allowed (freshly inserted block).
 */

const TENANT_ID = 'tenant-1';
const ORG_ID = 'org-1';
const PROJECT_ID = 'proj-1';
const BOOK_ID = 'book-1';

const MODELS =
  'xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" ' +
  'xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" ' +
  'xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"';

const SIMPLE =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  `<bpmn:definitions ${MODELS} id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn">` +
  '<bpmn:process id="Process_1" isExecutable="false">' +
  '<bpmn:startEvent id="Start_1"><bpmn:outgoing>Flow_1</bpmn:outgoing></bpmn:startEvent>' +
  '<bpmn:task id="Task_1" name="Do it"><bpmn:incoming>Flow_1</bpmn:incoming><bpmn:outgoing>Flow_2</bpmn:outgoing></bpmn:task>' +
  '<bpmn:endEvent id="End_1"><bpmn:incoming>Flow_2</bpmn:incoming></bpmn:endEvent>' +
  '<bpmn:sequenceFlow id="Flow_1" sourceRef="Start_1" targetRef="Task_1"/>' +
  '<bpmn:sequenceFlow id="Flow_2" sourceRef="Task_1" targetRef="End_1"/>' +
  '</bpmn:process></bpmn:definitions>';

const TWO_POOLS =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  `<bpmn:definitions ${MODELS} id="Definitions_2" targetNamespace="http://bpmn.io/schema/bpmn">` +
  '<bpmn:collaboration id="Collab_1">' +
  '<bpmn:participant id="Pool_A" processRef="Process_A"/>' +
  '<bpmn:participant id="Pool_B" processRef="Process_B"/>' +
  '</bpmn:collaboration>' +
  '<bpmn:process id="Process_A">' +
  '<bpmn:task id="Task_A"/>' +
  '<bpmn:textAnnotation id="Note_1"><bpmn:text>n</bpmn:text></bpmn:textAnnotation>' +
  '</bpmn:process>' +
  '<bpmn:process id="Process_B"><bpmn:task id="Task_B"/></bpmn:process>' +
  '</bpmn:definitions>';

const bpmnDoc = (xml: string): JSONContent => ({
  type: 'doc',
  content: [{ type: 'bpmn', attrs: { xml } }],
});

const SERVICES: AnyServiceDefinition[] = [...pageServices, ...pageContentServices];

async function seed(db: Kysely<Database>): Promise<void> {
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
}

let handle: DatabaseHandle;
let invoke: ReturnType<typeof createInvoker>;

beforeAll(async () => {
  handle = await testDb();
  await seed(handle.db);
  const registry = createRegistry();
  for (const service of SERVICES) {
    registry.register(service);
  }
  invoke = createInvoker(registry, { checker: engineChecker });
});

afterAll(async () => {
  await handle?.destroy();
});

const adminCtx = (): ServiceContext =>
  makeContext({
    db: handle.db,
    source: 'mcp',
    tokenName: 'Agent',
    user: { ...testUser, id: 'u-1', email: 'test@example.com', tenantRole: 'admin' },
  });

async function pageRow(
  id: string,
): Promise<{ content_json: string | null; version: number; status: string }> {
  return scoped(handle.db, TENANT_ID)
    .selectFrom('pages')
    .select('content_json')
    .select('version')
    .select('status')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

async function createPage(title: string, content: JSONContent): Promise<string> {
  const created = (await invoke('pages.create', adminCtx(), {
    bookId: BOOK_ID,
    title,
    contentJson: content,
  })) as { id: string };
  return created.id;
}

async function failure(promise: Promise<unknown>): Promise<ServiceError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ServiceError);
  return error as ServiceError;
}

describe('pages.create with BPMN blocks (card D5)', () => {
  it('stores the laid-out source for a simple process without DI', async () => {
    const pageId = await createPage('Flow', bpmnDoc(SIMPLE));
    const row = await pageRow(pageId);
    const stored = JSON.parse(row.content_json ?? '{}') as JSONContent;
    const xml = String(
      (stored.content?.[0] as { attrs?: Record<string, unknown> })?.attrs?.['xml'],
    );
    expect(xml).not.toBe(SIMPLE);
    expect(xml).toContain('bpmndi:BPMNShape');
    expect(xml).toContain('bpmndi:BPMNEdge');
    // The block keeps its semantic ids.
    expect(xml).toContain('targetRef="End_1"');
  });

  it('stores an empty diagram source untouched (freshly inserted block)', async () => {
    const pageId = await createPage('Empty diagram', bpmnDoc(''));
    const stored = JSON.parse((await pageRow(pageId)).content_json ?? '{}') as JSONContent;
    expect((stored.content?.[0] as { attrs?: Record<string, unknown> })?.attrs?.['xml']).toBe('');
  });

  it('rejects an unpicklable diagram and stores nothing', async () => {
    const before = await scoped(handle.db, TENANT_ID).selectFrom('pages').select('id').execute();
    const err = await failure(createPage('Too big to lay out', bpmnDoc(TWO_POOLS)));
    expect(err.code).toBe('invalid_diagram');
    expect(err.statusCode).toBe(400);
    const after = await scoped(handle.db, TENANT_ID).selectFrom('pages').select('id').execute();
    expect(after.length).toBe(before.length);
  });

  it('normalises bpmn blocks arriving through the markdown channel', async () => {
    const created = (await invoke('pages.create', adminCtx(), {
      bookId: BOOK_ID,
      title: 'From markdown',
      markdown: '# Diagramm\n\n```bpmn\n' + SIMPLE + '\n```\n',
    })) as { id: string };
    const stored = JSON.parse((await pageRow(created.id)).content_json ?? '{}') as JSONContent;
    const bpmn = (stored.content ?? []).find((block) => block.type === 'bpmn');
    expect(bpmn).toBeDefined();
    const xml = String((bpmn?.attrs as Record<string, unknown>)?.['xml']);
    expect(xml).toContain('bpmndi:BPMNShape');
  });
});

describe('pages.publish with BPMN blocks (card D5)', () => {
  it('rejects an invalid contentJson without publishing', async () => {
    const pageId = await createPage('Publish guard', {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }],
    });
    const before = await pageRow(pageId);
    const err = await failure(
      invoke('pages.publish', adminCtx(), { id: pageId, contentJson: bpmnDoc(TWO_POOLS) }),
    );
    expect(err.code).toBe('invalid_diagram');
    const row = await pageRow(pageId);
    expect(row.status).toBe('draft');
    expect(row.version).toBe(before.version);
    expect(row.content_json).toBe(before.content_json);
  });

  it('validates the live document path and publishes the normalised source', async () => {
    // A page whose (live/draft-less) content carries an unlaied-out diagram —
    // seeded directly because every service path would already normalise it.
    const pageId = newId();
    await scoped(handle.db, TENANT_ID)
      .insertInto('pages', {
        id: pageId,
        book_id: BOOK_ID,
        title: 'Raw live',
        slug: 'raw-live',
        content_json: JSON.stringify(bpmnDoc(SIMPLE)),
        version: 1,
        status: 'draft',
        position: 1024,
        created_at: nowMs(),
        updated_at: nowMs(),
        created_by: 'u-1',
      })
      .execute();
    const published = (await invoke('pages.publish', adminCtx(), { id: pageId })) as {
      version: number;
    };
    expect(published.version).toBe(2);
    const stored = JSON.parse((await pageRow(pageId)).content_json ?? '{}') as JSONContent;
    const xml = String(
      (stored.content?.[0] as { attrs?: Record<string, unknown> })?.attrs?.['xml'],
    );
    expect(xml).toContain('bpmndi:BPMNShape');
    const version = await scoped(handle.db, TENANT_ID)
      .selectFrom('page_versions')
      .select('content_json')
      .where('page_id', '=', pageId)
      .where('version', '=', 2)
      .executeTakeFirstOrThrow();
    expect(version.content_json).toContain('bpmndi:BPMNShape');
  });

  it('rejects an invalid live document and leaves the page untouched', async () => {
    const pageId = newId();
    await scoped(handle.db, TENANT_ID)
      .insertInto('pages', {
        id: pageId,
        book_id: BOOK_ID,
        title: 'Raw invalid',
        slug: 'raw-invalid',
        content_json: JSON.stringify(bpmnDoc(TWO_POOLS)),
        version: 4,
        status: 'draft',
        position: 2048,
        created_at: nowMs(),
        updated_at: nowMs(),
        created_by: 'u-1',
      })
      .execute();
    const err = await failure(invoke('pages.publish', adminCtx(), { id: pageId }));
    expect(err.code).toBe('invalid_diagram');
    const row = await pageRow(pageId);
    expect(row.version).toBe(4);
    expect(row.status).toBe('draft');
  });
});

describe('pages.updateContent (D4 helper) with BPMN blocks (card D5)', () => {
  it('stores the normalised diagram written through the markdown channel', async () => {
    const pageId = await createPage('Live write', {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'before' }] }],
    });
    const read = (await invoke('pages.getContent', adminCtx(), { id: pageId })) as {
      version: number;
      contentHash: string;
    };
    const updated = (await invoke('pages.updateContent', adminCtx(), {
      id: pageId,
      markdown: '```bpmn\n' + SIMPLE + '\n```\n',
      base_version: read.version,
      base_hash: read.contentHash,
    })) as { version: number };
    // A draft that was never published keeps its version; only the live
    // document changes (D4 semantics) — the cascade read shows it.
    expect(updated.version).toBe(read.version);
    const after = (await invoke('pages.getContent', adminCtx(), { id: pageId })) as {
      markdown: string;
    };
    expect(after.markdown).toContain('```bpmn');
    expect(after.markdown).toContain('bpmndi:BPMNShape');
    expect(after.markdown).toContain('bpmndi:BPMNEdge');
  });

  it('rejects an invalid diagram through the helper and writes nothing', async () => {
    const pageId = await createPage('Live reject', {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'keep' }] }],
    });
    const row = await pageRow(pageId);
    const before = (await invoke('pages.getContent', adminCtx(), { id: pageId })) as {
      contentHash: string;
    };
    const err = await failure(
      invoke('pages.updateContent', adminCtx(), {
        id: pageId,
        markdown: '```bpmn\n' + TWO_POOLS + '\n```\n',
        base_version: row.version,
        base_hash: contentHash(JSON.parse(row.content_json ?? '{}')),
      }),
    );
    expect(err.code).toBe('invalid_diagram');
    expect(err.statusCode).toBe(400);
    const afterRow = await pageRow(pageId);
    expect(afterRow.content_json).toBe(row.content_json);
    expect(afterRow.version).toBe(row.version);
    const after = (await invoke('pages.getContent', adminCtx(), { id: pageId })) as {
      contentHash: string;
    };
    expect(after.contentHash).toBe(before.contentHash);
  });
});
