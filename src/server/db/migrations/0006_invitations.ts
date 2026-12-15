import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { id, ts } from '../columns.js';
import type { Database } from '../schema.js';

/**
 * One-time invitation links (card U11): Moniki sends no e-mails, the link the
 * create response returns once is passed on manually by the inviting admin.
 * The row stores only the SHA-256 hex hash of the token (same scheme as
 * sessions and API tokens), so a stolen table never yields a usable link.
 * `expires_at` enforces the 7-day validity, `accepted_at` marks the single
 * use. `email` follows the `users` doctrine: stored lower-case.
 *
 * `invited_by` has no foreign key on purpose (same doctrine as
 * `custom_fonts.owner_user_id`): the row outlives its inviter. There is no
 * `updated_at`: a row is inserted, deleted (revoked) or has exactly one
 * column flipped to mark it accepted — never edited otherwise.
 */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('invitations')
    .addColumn('id', id(), (col) => col.primaryKey())
    .addColumn('tenant_id', id(), (col) =>
      col.notNull().references('tenants.id').onDelete('cascade'),
    )
    .addColumn('email', 'varchar(255)', (col) => col.notNull())
    .addColumn('role', 'varchar(10)', (col) => col.notNull())
    .addColumn('token_hash', 'varchar(64)', (col) => col.notNull())
    .addColumn('invited_by', id(), (col) => col.notNull())
    .addColumn('expires_at', ts(), (col) => col.notNull())
    .addColumn('accepted_at', ts())
    .addColumn('created_at', ts(), (col) => col.notNull())
    .addUniqueConstraint('invitations_token_hash_unique', ['token_hash'])
    .execute();
  await db.schema
    .createIndex('invitations_tenant_idx')
    .on('invitations')
    .column('tenant_id')
    .execute();
}

/** Drops the table and its index. */
async function down(db: Kysely<Database>): Promise<void> {
  await db.schema.dropTable('invitations').execute();
}

export const migration: Migration = { up, down };
