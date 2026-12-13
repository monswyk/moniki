import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type DatabaseHandle } from '../../src/server/db/index.js';
import {
  blob,
  bool,
  commonColumns,
  getColumnDialect,
  id,
  setColumnDialect,
  ts,
} from '../../src/server/db/columns.js';
import { type AppConfig, loadConfig } from '../../src/server/config.js';

function makeConfig(): AppConfig {
  return loadConfig({
    DATABASE_URL: 'sqlite::memory:',
    BASE_URL: 'https://wiki.example.com',
    SECRET_KEY: 'a'.repeat(32),
    LOG_LEVEL: 'fatal',
  });
}

let handle: DatabaseHandle;

beforeAll(() => {
  // Only used to compile DDL; no query ever runs against this handle.
  handle = createDb(makeConfig());
});

afterAll(async () => {
  await handle.destroy();
});

afterEach(() => {
  setColumnDialect('sqlite');
});

function probeSql(): string {
  return handle.db.schema
    .createTable('probe')
    .addColumn('id', id(), (col) => col.primaryKey())
    .addColumn('created_at', ts(), (col) => col.notNull())
    .addColumn('enabled', bool(), (col) => col.notNull())
    .addColumn('payload', blob())
    .compile().sql;
}

describe('column helpers', () => {
  it('blob() picks the type of the dialect in the migration context', () => {
    setColumnDialect('postgres');
    expect(probeSql()).toContain('bytea');
    setColumnDialect('mysql');
    expect(probeSql()).toContain('longblob');
    setColumnDialect('sqlite');
    expect(probeSql()).toMatch(/"payload"\s+blob\b/);
  });

  it('id(), ts() and bool() map to the portable types of spec 02', () => {
    const sql = probeSql();
    expect(sql).toMatch(/varchar\s*\(\s*36\s*\)/);
    expect(sql).toMatch(/\bbigint\b/);
    expect(sql).toMatch(/\bboolean\b/);
    expect(getColumnDialect()).toBe('sqlite');
  });

  it('commonColumns() adds exactly the six common columns', () => {
    const sql = handle.db.schema.createTable('scoped_probe').$call(commonColumns).compile().sql;
    for (const column of [
      'id',
      'tenant_id',
      'created_at',
      'updated_at',
      'created_by',
      'updated_by',
    ]) {
      expect(sql).toMatch(new RegExp(`"${column}"`));
    }
    expect(sql).toContain('primary key');
    expect(sql).toMatch(/"tenant_id".*references\s+"tenants"/i);
  });
});
