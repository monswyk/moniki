import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type AppConfig, loadConfig } from '../../src/server/config.js';
import { createDb, openSqliteConnection } from '../../src/server/db/index.js';
import { newId, nowMs } from '../../src/server/db/util.js';

function makeConfig(databaseUrl: string): AppConfig {
  return loadConfig({
    DATABASE_URL: databaseUrl,
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  });
}

const tempFiles: string[] = [];

function tempDbPath(): string {
  const path = join(tmpdir(), `moniki-test-${newId()}.db`);
  tempFiles.push(path);
  return path;
}

afterAll(() => {
  for (const path of tempFiles) {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        unlinkSync(path + suffix);
      } catch {
        // already removed
      }
    }
  }
});

describe('createDb', () => {
  it('reports the sqlite kind and destroys idempotently', async () => {
    const handle = createDb(makeConfig('sqlite::memory:'));
    expect(handle.kind).toBe('sqlite');
    expect(handle.ensureDatabase).toBeUndefined();

    await handle.destroy();
    await handle.destroy();
  });

  it('builds postgres and mysql handles lazily', async () => {
    const postgres = createDb(makeConfig('postgres://user:password@localhost:1/none'));
    expect(postgres.kind).toBe('postgres');
    // Card 08d: only the PostgreSQL handle offers the first-start hook;
    // nothing is connected by createDb itself, so the URL stays untouched.
    expect(typeof postgres.ensureDatabase).toBe('function');
    // Rule u (FIX-DB): a plain URL has no pinned schema — production always.
    expect(postgres.migrationSchema).toBeUndefined();
    await postgres.destroy();

    const mysql = createDb(makeConfig('mariadb://user:password@localhost:1/none'));
    expect(mysql.kind).toBe('mysql');
    expect(mysql.ensureDatabase).toBeUndefined();
    await mysql.destroy();
  });

  it('reports the schema pinned through the URL options (schema isolation)', () => {
    const handle = createDb(
      makeConfig(
        'postgres://user:password@localhost:1/moniki?options=-csearch_path%3Dtest_1_ab12cd',
      ),
    );
    try {
      expect(handle.migrationSchema).toBe('test_1_ab12cd');
    } finally {
      void handle.destroy();
    }
  });
});

describe('openSqliteConnection', () => {
  it('applies the pragmas required by the data model spec', () => {
    const connection = openSqliteConnection(tempDbPath());
    try {
      expect(connection.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(connection.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(connection.pragma('busy_timeout', { simple: true })).toBe(5000);
    } finally {
      connection.close();
    }
  });
});

describe('db helpers', () => {
  it('newId produces RFC 9562 UUIDv7 strings, monotonically ordered', () => {
    const first = newId();
    const second = newId();

    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first < second).toBe(true);
  });

  it('nowMs returns the current epoch time in milliseconds', () => {
    const value = nowMs();
    expect(value).toBeGreaterThan(Date.now() - 5000);
    expect(value).toBeLessThanOrEqual(Date.now());
  });
});
