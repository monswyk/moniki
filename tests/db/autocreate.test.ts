/**
 * Auto-create proof (cards 08d, FIX-DB): ensurePostgresDatabase() creates the
 * database named in a PostgreSQL URL when it does not exist yet, is
 * idempotent, tolerates concurrent creators (42P04 / 23505) and names the
 * missing CREATEDB privilege on 42501.
 *
 * Schema isolation (rule u): NO real database or schema is ever created here.
 * The `pg` module is replaced by a fake pool, so these tests assert exactly
 * which SQL the production function issues and how it reacts to driver
 * errors — without ever opening a socket. The production code of
 * ensurePostgresDatabase is unchanged by this card.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

interface FakeResponse {
  rows?: Record<string, unknown>[];
  /** Driver-shaped error: a plain Error carrying `code`. */
  error?: { code: string };
}

const state = vi.hoisted(() => ({
  issued: [] as { text: string; params: unknown[]; database: string }[],
  script: [] as FakeResponse[],
}));

vi.mock('pg', () => ({
  Pool: class FakePool {
    private readonly connectionString: string;

    constructor(config: { connectionString: string }) {
      this.connectionString = config.connectionString;
    }

    async query(
      text: string,
      params: unknown[] = [],
    ): Promise<{ rows: unknown[]; rowCount: number }> {
      state.issued.push({
        text,
        params,
        // Which database this connection was opened against.
        database: new URL(this.connectionString).pathname.replace(/^\/+/, ''),
      });
      const next = state.script.shift();
      if (next === undefined) {
        throw new Error(`fake pool received an unexpected query: ${text}`);
      }
      if (next.error !== undefined) {
        throw Object.assign(new Error(`fake driver error ${next.error.code}`), next.error);
      }
      const rows = next.rows ?? [];
      return { rows, rowCount: rows.length };
    }

    async end(): Promise<void> {
      // No socket was ever opened; nothing to close.
    }
  },
  types: { setTypeParser: () => undefined },
}));

const { ensurePostgresDatabase } = await import('../../src/server/db/index.js');

/** A URL that is never dialed — `pg` is fake in this file. */
const MISSING_URL = 'postgres://moniki:***@example.invalid/ghostdb';

afterEach(() => {
  state.issued.length = 0;
  state.script.length = 0;
});

describe('ensurePostgresDatabase (mocked driver, rule u: nothing is created)', () => {
  it('checks pg_database on the maintenance database and quotes the CREATE DATABASE', async () => {
    state.script = [{ rows: [] }, { rows: [] }];
    const lines: string[] = [];

    await ensurePostgresDatabase(MISSING_URL, { info: (line) => lines.push(line) });

    expect(state.issued.map((q) => q.text)).toEqual([
      'select 1 from pg_database where datname = $1',
      'create database "ghostdb" with owner "moniki"',
    ]);
    expect(state.issued[0]?.params).toEqual(['ghostdb']);
    // The lookup and the creation both run on the maintenance connection.
    expect(state.issued.map((q) => q.database)).toEqual(['postgres', 'postgres']);
    expect(lines).toEqual([
      'database "ghostdb" does not exist, creating it',
      'created database "ghostdb"',
    ]);
  });

  it('doubles embedded quotes in database and owner names', async () => {
    state.script = [{ rows: [] }, { rows: [] }];

    await ensurePostgresDatabase('postgres://ro%22le:***@example.invalid/da%22ta');

    expect(state.issued[1]?.text).toBe('create database "da""ta" with owner "ro""le"');
  });

  it('is idempotent: an existing database issues no DDL and logs nothing', async () => {
    state.script = [{ rows: [{ one: 1 }] }];
    const lines: string[] = [];

    await ensurePostgresDatabase(MISSING_URL, { info: (line) => lines.push(line) });

    expect(state.issued.map((q) => q.text)).toEqual([
      'select 1 from pg_database where datname = $1',
    ]);
    expect(lines).toEqual([]);
  });

  it('rejects a URL that names no database', async () => {
    await expect(ensurePostgresDatabase('postgres://moniki:***@example.invalid/')).rejects.toThrow(
      /names no database/,
    );
    expect(state.issued).toEqual([]);
  });

  it.each(['42P04', '23505'])(
    'treats a concurrent creator winning the race (%s) as success',
    async (code) => {
      state.script = [{ rows: [] }, { error: { code } }, { rows: [{ one: 1 }] }];
      const lines: string[] = [];

      await ensurePostgresDatabase(MISSING_URL, { info: (line) => lines.push(line) });

      expect(lines).toEqual([
        'database "ghostdb" does not exist, creating it',
        'database "ghostdb" was created concurrently',
      ]);
    },
  );

  it('turns 42501 into an error naming the missing CREATEDB privilege', async () => {
    state.script = [{ rows: [] }, { error: { code: '42501' } }, { rows: [] }];

    const failure = await ensurePostgresDatabase(MISSING_URL).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain('cannot create database "ghostdb"');
    expect(message).toContain('the connecting role "moniki" lacks CREATEDB');
    expect((failure as { cause?: { code?: string } }).cause?.code).toBe('42501');
  });
});
