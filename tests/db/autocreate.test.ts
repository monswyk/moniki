/**
 * Auto-create proof (card 08d): ensurePostgresDatabase() creates the database
 * named in a PostgreSQL URL when it does not exist yet, is idempotent, and
 * the created database belongs to the connecting role and accepts the first
 * step of the first start (a schema, standing in for the migrations).
 * A throwaway `moniki_autocreate_<random>` database keeps the productive
 * database untouched; it is dropped at the end of the test.
 */
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { Pool } from 'pg';
import { ensurePostgresDatabase } from '../../src/server/db/index.js';
import { requiredDatabaseUrl } from './helpers.js';

/** hex-only suffix: a valid, collision-safe database identifier. */
const dbName = `moniki_autocreate_${Date.now()}_${randomBytes(3).toString('hex')}`;

function urlWithDatabase(database: string): string {
  const url = new URL(requiredDatabaseUrl());
  url.pathname = `/${database}`;
  return url.toString();
}

it('creates a missing database, is idempotent and leaves the role as owner', async () => {
  const url = urlWithDatabase(dbName);
  const probe = new Pool({ connectionString: urlWithDatabase('postgres'), max: 1 });

  const lookup = async (): Promise<{ datname: string; owner: string } | undefined> => {
    const res = await probe.query(
      'select datname, pg_get_userbyid(datdba) as owner from pg_database where datname = $1',
      [dbName],
    );
    return res.rows[0];
  };

  try {
    expect(await lookup()).toBeUndefined();

    const firstRun: string[] = [];
    await ensurePostgresDatabase(url, { info: (line) => firstRun.push(line) });

    const created = await lookup();
    expect(created?.datname).toBe(dbName);
    // Owner is the connecting role itself.
    const who = await probe.query('select current_user as me');
    expect(created?.owner).toBe(who.rows[0]?.me);
    expect(firstRun.join('\n')).toMatch(/does not exist, creating it/);

    // Idempotent: a second call neither creates nor logs anything.
    const secondRun: string[] = [];
    await ensurePostgresDatabase(url, { info: (line) => secondRun.push(line) });
    expect(secondRun).toEqual([]);
    expect((await lookup())?.datname).toBe(dbName);

    // The new database accepts connections — the first start now continues
    // with migrations; a plain schema creation proves the same connection.
    const fresh = new Pool({ connectionString: url, max: 1 });
    try {
      await fresh.query('create schema autocreate_probe');
      const check = await fresh.query(
        'select 1 from information_schema.schemata where schema_name = $1',
        ['autocreate_probe'],
      );
      expect(check.rowCount).toBe(1);
    } finally {
      await fresh.end();
    }
  } finally {
    // Leave the server exactly as it was found.
    await probe.query(`drop database if exists "${dbName.replaceAll('"', '""')}"`);
    await probe.end();
  }
});
