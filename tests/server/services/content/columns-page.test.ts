import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import type { Database, TenantRole } from '../../../../src/server/db/schema.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import { newId, nowMs } from '../../../../src/server/db/util.js';
import { hashPassword } from '../../../../src/server/auth/password.js';
import { engineChecker } from '../../../../src/server/permissions/engine.js';
import {
  BACKUP_ENTITIES,
  deserializeRow,
  serializeRow,
} from '../../../../src/server/backup/entities.js';
import { pageServices } from '../../../../src/server/services/content/pages.js';
import type { AnyServiceDefinition } from '../../../../src/server/services/define.js';
import { createInvoker } from '../../../../src/server/services/invoke.js';
import { createRegistry } from '../../../../src/server/services/registry.js';
import type { ServiceContext } from '../../../../src/server/services/define.js';
import { makeContext, testUser } from '../helpers.js';
import { testDb } from '../../../db/helpers.js';
import {
  COLUMN_MARKER,
  COLUMNS_CLOSE_MARKER,
  docToMarkdown,
} from '../../../../src/shared/markdown/index.js';

/**
 * Card U3 on the server side: the MCP surface (same invoker the MCP gateway
 * uses — `pages.create` / `pages.get` / `pages.publish` ARE the `create_page`
 * / `get_page_meta` / `publish_page` tools) must carry the two columns block,
 * reading returns it with BOTH columns and writing may create and fill it.
 * The backup layer (spec 11) passes `pages.content_json` through as JSON —
 * pinned here at the serialization boundary so the block survives a backup
 * round trip byte-identically without any special casing.
 */

const PASSWORD = 'correct-' + 'horse-22';

function column(text: string): unknown {
  return {
    type: 'column',
    // An empty column holds a PARAGRAPH without content — an empty text
    // node is not valid editor JSON (same as an emptied column in the UI).
    content: [{ type: 'paragraph', ...(text === '' ? {} : { content: [{ type: 'text', text }] }) }],
  };
}

function columnsDoc(leftText: string, rightText: string): unknown {
  return {
    type: 'doc',
    content: [{ type: 'columns', content: [column(leftText), column(rightText)] }],
  };
}

let handle: DatabaseHandle;
let db: Kysely<Database>;
let invoke: ReturnType<typeof createInvoker>;
let ctx: ServiceContext;
let bookId: string;

async function seedTenant(db: Kysely<Database>): Promise<string> {
  const id = newId();
  await db
    .insertInto('tenants')
    .values({
      id,
      key: 'u3-cols',
      name: 'U3 columns',
      status: 'active',
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

async function seedUser(db: Kysely<Database>): Promise<string> {
  const id = newId();
  await db
    .insertInto('users')
    .values({
      id,
      email: 'admin@u3.example',
      name: 'Admin',
      password_hash: await hashPassword(PASSWORD),
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  return id;
}

beforeAll(async () => {
  handle = await testDb();
  db = handle.db;
  const tenantId = await seedTenant(db);
  const userId = await seedUser(db);
  await scoped(db, tenantId)
    .insertInto('tenant_members', {
      id: newId(),
      user_id: userId,
      role: 'admin' as TenantRole,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  const orgId = newId();
  await scoped(db, tenantId)
    .insertInto('organizations', {
      id: orgId,
      key: 'u3-org',
      name: 'Org',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  const projectId = newId();
  await scoped(db, tenantId)
    .insertInto('projects', {
      id: projectId,
      organization_id: orgId,
      key: 'u3-proj',
      name: 'Project',
      position: 1024,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();
  bookId = newId();
  await scoped(db, tenantId)
    .insertInto('books', {
      id: bookId,
      project_id: projectId,
      name: 'Book',
      position: 1024,
      is_public: false,
      created_at: nowMs(),
      updated_at: nowMs(),
    })
    .execute();

  const registry = createRegistry();
  for (const service of pageServices as unknown as AnyServiceDefinition[]) {
    registry.register(service);
  }
  invoke = createInvoker(registry, { checker: engineChecker });
  // source: 'mcp' — the exact context shape the MCP gateway builds.
  ctx = makeContext({
    db,
    source: 'mcp',
    user: { ...testUser, id: userId, email: 'admin@u3.example', tenantRole: 'admin' },
    tenantId,
  });
});

afterAll(async () => {
  await handle?.destroy();
});

function collectTypes(json: unknown, name: string): number {
  const node = json as { content?: unknown[]; type?: string };
  let count = 0;
  const walk = (value: { content?: unknown[]; type?: string }): void => {
    if (value.type === name) {
      count += 1;
    }
    for (const child of value.content ?? []) {
      walk(child as { content?: unknown[]; type?: string });
    }
  };
  walk(node);
  return count;
}

describe('MCP tools carry the two columns block (card U3)', () => {
  it('create_page stores the block and get_page_meta returns it with both columns', async () => {
    const created = (await invoke('pages.create', ctx, {
      bookId,
      title: 'Layout page',
      contentJson: columnsDoc('Linke Spalte', 'Rechte Spalte'),
    })) as { id: string };
    const fetched = (await invoke('pages.get', ctx, { id: created.id })) as {
      contentJson: string | null;
    };
    // The output schema hands the stored JSON over as text (pages.ts).
    const content = JSON.parse(fetched.contentJson as string) as Record<string, unknown>;
    expect(collectTypes(content, 'columns')).toBe(1);
    expect(collectTypes(content, 'column')).toBe(2);
    expect(JSON.stringify(content)).toContain('Linke Spalte');
    expect(JSON.stringify(content)).toContain('Rechte Spalte');
    // The Markdown exchange format (spec 06/08) sees the markers too.
    const markdown = docToMarkdown(content as never);
    expect(markdown).toContain(COLUMN_MARKER);
    expect(markdown).toContain(COLUMNS_CLOSE_MARKER);
  });

  it('writing can fill the block: publish_page applies a filled two column document', async () => {
    const created = (await invoke('pages.create', ctx, {
      bookId,
      title: 'Fill page',
      contentJson: columnsDoc('', ''),
    })) as { id: string };
    await invoke('pages.publish', ctx, {
      id: created.id,
      contentJson: columnsDoc('Gefüllt links', 'Gefüllt rechts'),
    });
    const fetched = (await invoke('pages.get', ctx, { id: created.id })) as {
      contentJson: string | null;
    };
    const raw = fetched.contentJson as string;
    const contentJson = JSON.parse(raw) as unknown;
    expect(collectTypes(contentJson, 'columns')).toBe(1);
    expect(raw).toContain('Gefüllt links');
    expect(raw).toContain('Gefüllt rechts');
  });

  it('a nested columns document is rejected by the write path', async () => {
    const nested = {
      type: 'doc',
      content: [
        {
          type: 'columns',
          content: [
            {
              type: 'column',
              content: [
                {
                  type: 'columns',
                  content: [
                    { type: 'column', content: [{ type: 'paragraph' }] },
                    { type: 'column', content: [{ type: 'paragraph' }] },
                  ],
                },
              ],
            },
            { type: 'column', content: [{ type: 'paragraph' }] },
          ],
        },
      ],
    };
    await expect(
      invoke('pages.create', ctx, { bookId, title: 'Nested', contentJson: nested }),
    ).rejects.toThrow();
  });
});

describe('backup passes the block through unchanged (card U3, spec 11)', () => {
  it('serializeRow/deserializeRow keep pages.content_json byte-identical', () => {
    const pagesEntity = BACKUP_ENTITIES.find((entity) => entity.key === 'pages');
    expect(pagesEntity).toBeDefined();
    const entity = pagesEntity as NonNullable<typeof pagesEntity>;
    const json = columnsDoc('Backup links', 'Backup rechts');
    const stored = JSON.stringify(json); // TEXT column, as PostgreSQL hands it over
    const archiveRow = serializeRow(entity, {
      id: 'p-1',
      tenant_id: 't-1',
      content_json: stored,
    });
    // In the archive the block is real JSON with both columns (not a string).
    const archiveContent = archiveRow['content_json'] as Record<string, unknown>;
    expect(collectTypes(archiveContent, 'columns')).toBe(1);
    expect(collectTypes(archiveContent, 'column')).toBe(2);
    // And restoring re-emits the exact stored text — no schema knowledge of
    // the new block is anywhere in the backup layer.
    const restored = deserializeRow(entity, archiveRow);
    expect(restored['content_json']).toBe(stored);
  });
});
