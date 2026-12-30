import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Kysely } from 'kysely';
import { buildApp } from '../../../../src/server/app.js';
import { resetLoginRateLimiter } from '../../../../src/server/auth/services.js';
import { loadConfig } from '../../../../src/server/config.js';
import { createDb, type DatabaseHandle } from '../../../../src/server/db/index.js';
import { migrateToLatest } from '../../../../src/server/db/migrate.js';
import type { Database } from '../../../../src/server/db/schema.js';
import { testEnv } from '../helpers.js';
import { errorCode, hashOf, seedWorld, signIn, type TestApp } from './helpers.js';

/**
 * Conflict regression on the SQLite dialect (card V8, review round 1).
 *
 * The deployment mode 1 SQLite dialect runs every query — root handle and
 * open transactions alike — over ONE shared connection. The stale-base-hash
 * conflict path used to look the winner's name up over `ctx.db` INSIDE the
 * write transaction: that read waits for the connection the transaction
 * itself holds, so the request hangs forever and wedges the whole server.
 * The name is resolved after the transaction now. The PostgreSQL gate never
 * saw the bug (its pool hands out a second connection), so this file drives
 * the full HTTP path over the production SQLite factory — the shape where
 * the old code hangs — and asserts the 409 with the winner's name.
 */

/** Rejects with a deadlock-naming error when the request never answers. */
async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`DEADLOCK: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let handle: DatabaseHandle;
let db: Kysely<Database>;
let app: TestApp;
let world: Awaited<ReturnType<typeof seedWorld>>;
let cookies: Record<string, string>;

interface ErrorBody {
  error: { code: string; details?: { current_version?: number; changed_by?: string } };
}

beforeAll(async () => {
  resetLoginRateLimiter();
  const dataDir = await mkdtemp(join(tmpdir(), 'moniki-vault-sqlite-'));
  // production mode-1 shape: an sqlite URL through createDb, migrations with
  // the sqlite column types, the app running over that very same handle
  const config = loadConfig({
    ...testEnv(),
    LOG_LEVEL: 'warn',
    DATABASE_URL: `sqlite:${join(dataDir, 'moniki.db')}`,
    DATA_DIR: dataDir,
  });
  handle = createDb(config);
  db = handle.db;
  await migrateToLatest(db, { kind: 'sqlite' });
  app = buildApp(config, { db: handle, migrate: false });
  world = await seedWorld(db);
  cookies = {
    editor: await signIn(app, 'editor@example.com'),
    vaultAdmin: await signIn(app, 'vaultadmin@example.com'),
  };
}, 120_000);

afterAll(async () => {
  await handle.destroy();
});

describe('vault write conflict on the shared SQLite connection', () => {
  it('answers 409 with the winner name instead of deadlocking', { timeout: 90_000 }, async () => {
    const base = hashOf('alpha one\n');
    const winner = await within(
      app.inject({
        method: 'POST',
        url: `/api/vaults/${world.vaultId}/files`,
        headers: { cookie: cookies.vaultAdmin },
        payload: {
          parentId: world.notesId,
          name: 'alpha.md',
          content: 'winner text\n',
          baseHash: base,
        },
      }),
      15_000,
      'the winning write did not answer on SQLite',
    );
    expect(winner.statusCode).toBe(200);

    // The losing write carries the stale base hash. Before the fix the
    // winner-name lookup ran inside the open transaction and this request
    // never answered — the deadline names that failure class.
    const loser = await within(
      app.inject({
        method: 'POST',
        url: `/api/vaults/${world.vaultId}/files`,
        headers: { cookie: cookies.editor },
        payload: {
          parentId: world.notesId,
          name: 'alpha.md',
          content: 'loser text\n',
          baseHash: base,
        },
      }),
      15_000,
      'the 409 conflict path hung on the SQLite connection held by its own transaction',
    );
    expect(loser.statusCode).toBe(409);
    expect(errorCode(loser)).toBe('version_conflict');
    expect((loser.json() as ErrorBody).error.details).toEqual({
      current_version: 2,
      changed_by: 'Vault Admin',
    });

    // Nothing was written by the loser: the row still carries the winner's
    // text (raw handle read — a plain select, no zod output validation, so
    // the separate SQLite boolean-coercion gap of the read service cannot
    // mask this assertion; follow-up card t_11b727d5).
    const row = await db
      .selectFrom('vault_nodes')
      .select(['content', 'updated_by'])
      .where('id', '=', world.alphaId)
      .executeTakeFirstOrThrow();
    expect(row.content).toBe('winner text\n');
    expect(row.updated_by).toBe(world.vaultAdminId);

    // The server is alive after the conflict: a fresh write on the same
    // shared connection answers 200.
    const recovery = await within(
      app.inject({
        method: 'POST',
        url: `/api/vaults/${world.vaultId}/files`,
        headers: { cookie: cookies.editor },
        payload: {
          parentId: world.notesId,
          name: 'alpha.md',
          content: 'recovered text\n',
          baseHash: hashOf('winner text\n'),
        },
      }),
      15_000,
      'the write after the conflict hung — the connection stayed wedged',
    );
    expect(recovery.statusCode).toBe(200);
  });
});
