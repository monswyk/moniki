import { sql, type Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { getColumnDialect } from '../columns.js';
import type { Database } from '../schema.js';

/**
 * Session tokens (docs/spec/03, card 10): `sessions.id` stores the SHA-256 hex
 * digest (64 characters) of the cookie secret. The common id column arrives as
 * varchar(36) from 0001, which is too short on dialects that enforce string
 * lengths. SQLite ignores varchar lengths entirely, so widening there would
 * rewrite the DDL without changing behaviour and is skipped.
 */
async function setSessionIdLength(db: Kysely<Database>, chars: 36 | 64): Promise<void> {
  const kind = getColumnDialect();
  if (kind === 'sqlite') {
    return;
  }
  if (kind === 'postgres') {
    await db.schema
      .alterTable('sessions')
      .alterColumn('id', (col) => col.setDataType(`varchar(${chars})`))
      .execute();
    return;
  }
  // MySQL needs MODIFY to keep the NOT NULL from 0001; DDL takes no bind
  // parameters, and `chars` is a literal chosen in this file.
  await sql
    .raw(`alter table \`sessions\` modify column \`id\` varchar(${chars}) not null`)
    .execute(db);
}

async function up(db: Kysely<Database>): Promise<void> {
  await setSessionIdLength(db, 64);
}

async function down(db: Kysely<Database>): Promise<void> {
  await setSessionIdLength(db, 36);
}

export const migration: Migration = { up, down };
