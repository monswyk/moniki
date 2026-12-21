/** i18n-ignore */
/**
 * BR1 bounded-memory test (card point 5): a 2 000-page book exports through
 * the streaming writer without the heap growing anywhere near the archive
 * size; keyset pagination plus per-entry streams must keep the peak small.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import type { DatabaseHandle } from '../../../../src/server/db/index.js';
import { newId } from '../../../../src/server/db/util.js';
import { scoped } from '../../../../src/server/db/repositories/scoped.js';
import { generateBackupArchive } from '../../../../src/server/backup/archive.js';
import { resolveBackupScope } from '../../../../src/server/backup/scope.js';
import { makeContext, testUser } from '../helpers.js';
import { testDb } from '../../../db/helpers.js';
import { createBackupWorld, T0, type BackupWorld } from './fixtures.js';

const PAGE_COUNT = 2000;
/** ~1.5 kB of high-entropy payload per page so deflate cannot collapse it. */
function filler(): string {
  const words: string[] = [];
  for (let i = 0; i < 90; i += 1) {
    words.push(Math.random().toString(36).slice(2, 10));
  }
  return words.join(' ');
}

let handle: DatabaseHandle;
let world: BackupWorld;
let bigBook: string;

beforeAll(async () => {
  handle = await testDb();
  world = await createBackupWorld(handle.db);
  bigBook = newId();
  await scoped(handle.db, world.t1)
    .insertInto('books', {
      id: bigBook,
      project_id: world.proj1,
      name: 'Big Book',
      is_public: false,
      position: 1,
      created_at: T0,
      updated_at: T0,
      created_by: world.u1,
      deleted_at: null,
    })
    .execute();
  const rows = Array.from({ length: PAGE_COUNT }, (_, i) => ({
    tenant_id: world.t1,
    id: newId(),
    book_id: bigBook,
    chapter_id: null,
    parent_page_id: null,
    title: `Page ${i}`,
    slug: `page-${i}`,
    content_json: JSON.stringify({ type: 'doc', content: [{ type: 'p', text: filler() }] }),
    version: 1,
    status: (i % 3 === 0 ? 'published' : 'draft') as 'published' | 'draft',
    position: i,
    created_at: T0,
    updated_at: T0,
    created_by: world.u1,
    deleted_at: null,
  }));
  // One bulk statement (2 000 value tuples). Test data only: the scoped()
  // helper stamps one row per statement, so the seed writes directly through
  // Kysely with an explicit tenant_id on every row. The export path itself
  // still goes through the production queries.
  await handle.db.insertInto('pages').values(rows).execute();
});

afterAll(async () => {
  await handle?.destroy();
});

describe('backup export bounded memory', () => {
  it('streams a 2000-page book with a small heap footprint', async () => {
    const ctx = makeContext({
      db: handle.db,
      user: { ...testUser, id: world.u1, email: 'admin@acme.example', tenantRole: 'admin' },
      tenantId: world.t1,
    });
    const scope = await resolveBackupScope(ctx, 'book', bigBook);
    if (global.gc !== undefined) {
      global.gc();
    }
    const heapBefore = process.memoryUsage().heapUsed;
    let totalBytes = 0;
    let chunks = 0;
    let maxHeap = heapBefore;
    const parts: Buffer[] = [];
    for await (const chunk of generateBackupArchive({
      db: handle.db,
      storage: world.storage,
      scope,
      createdBy: { id: world.u1, email: 'admin@acme.example' },
      createdMs: T0,
    })) {
      totalBytes += chunk.length;
      chunks += 1;
      if (chunks % 128 === 0) {
        maxHeap = Math.max(maxHeap, process.memoryUsage().heapUsed);
      }
      parts.push(chunk);
    }
    const heapGrowth = maxHeap - heapBefore;
    // The raw archive is several MB of JSON; a non-streaming writer would
    // hold all rows plus the whole archive in memory at once.
    expect(totalBytes).toBeGreaterThan(1_000_000);
    expect(heapGrowth).toBeLessThan(64 * 1024 * 1024);
    // Authoritative cross-check after the fact (heap bound already sampled).
    const files = unzipSync(new Uint8Array(Buffer.concat(parts)));
    const manifest = JSON.parse(Buffer.from(files['manifest.json']!).toString('utf8')) as {
      entities: Record<string, number>;
    };
    const pagesText = Buffer.from(files['data/pages.ndjson']!).toString('utf8');
    const pageLines = pagesText.split('\n').filter((line) => line.length > 0);
    expect(pageLines).toHaveLength(PAGE_COUNT);
    expect(manifest.entities['pages']).toBe(PAGE_COUNT);
  });
});
