import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import { bool, commonColumns, id, ts } from '../columns.js';
import type { Database } from '../schema.js';

/**
 * Identity tables per docs/spec/02-data-model.md:
 * tenants, users, tenant_members, sessions, groups, group_members,
 * permissions, api_tokens.
 *
 * `tenants` and `users` are instance-wide and carry no tenant_id. Every other
 * table uses the common columns (tenant_id included). Foreign keys use ON
 * DELETE CASCADE wherever the child row cannot exist alone (membership,
 * sessions, tokens, group membership, and the implicit tenant link of every
 * scoped row). `permissions.object_id`/`principal_id` are polymorphic
 * (organization/project/book, user/group) and therefore cannot carry foreign
 * keys; consistency is the application's job.
 */
async function up(db: Kysely<Database>): Promise<void> {
  await db.schema
    .createTable('tenants')
    .addColumn('id', id(), (col) => col.primaryKey())
    .addColumn('key', 'varchar(50)', (col) => col.notNull())
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .addColumn('status', 'varchar(20)', (col) => col.notNull().defaultTo('active'))
    .addColumn('accent_color', 'varchar(20)')
    .addColumn('created_at', ts(), (col) => col.notNull())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .addUniqueConstraint('tenants_key_unique', ['key'])
    .execute();

  await db.schema
    .createTable('users')
    .addColumn('id', id(), (col) => col.primaryKey())
    // Emails are unique on their lower-case form; writers must store them
    // lower-cased (docs/spec/03-hierarchy-permissions.md, Authentication).
    .addColumn('email', 'varchar(255)', (col) => col.notNull())
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .addColumn('password_hash', 'text', (col) => col.notNull())
    .addColumn('locale', 'varchar(10)', (col) => col.notNull().defaultTo('en'))
    .addColumn('is_instance_admin', bool(), (col) => col.notNull().defaultTo(false))
    .addColumn('created_at', ts(), (col) => col.notNull())
    .addColumn('updated_at', ts(), (col) => col.notNull())
    .addUniqueConstraint('users_email_unique', ['email'])
    .execute();

  await db.schema
    .createTable('tenant_members')
    .$call(commonColumns)
    .addColumn('user_id', id(), (col) => col.notNull().references('users.id').onDelete('cascade'))
    .addColumn('role', 'varchar(10)', (col) => col.notNull())
    .addUniqueConstraint('tenant_members_tenant_user_unique', ['tenant_id', 'user_id'])
    .execute();

  await db.schema
    .createTable('sessions')
    .$call(commonColumns)
    .addColumn('user_id', id(), (col) => col.notNull().references('users.id').onDelete('cascade'))
    .addColumn('expires_at', ts(), (col) => col.notNull())
    .addColumn('data', 'text', (col) => col.notNull())
    .execute();
  await db.schema
    .createIndex('sessions_tenant_user_idx')
    .on('sessions')
    .columns(['tenant_id', 'user_id'])
    .execute();

  await db.schema
    .createTable('groups')
    .$call(commonColumns)
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .execute();
  await db.schema.createIndex('groups_tenant_id_idx').on('groups').columns(['tenant_id']).execute();

  await db.schema
    .createTable('group_members')
    .$call(commonColumns)
    .addColumn('group_id', id(), (col) => col.notNull().references('groups.id').onDelete('cascade'))
    .addColumn('user_id', id(), (col) => col.notNull().references('users.id').onDelete('cascade'))
    .addUniqueConstraint('group_members_tenant_group_user_unique', [
      'tenant_id',
      'group_id',
      'user_id',
    ])
    .execute();

  await db.schema
    .createTable('permissions')
    .$call(commonColumns)
    .addColumn('object_type', 'varchar(20)', (col) => col.notNull())
    .addColumn('object_id', id(), (col) => col.notNull())
    .addColumn('principal_type', 'varchar(10)', (col) => col.notNull())
    .addColumn('principal_id', id(), (col) => col.notNull())
    .addColumn('role', 'varchar(10)', (col) => col.notNull())
    .execute();
  await db.schema
    .createIndex('permissions_tenant_object_idx')
    .on('permissions')
    .columns(['tenant_id', 'object_type', 'object_id'])
    .execute();

  await db.schema
    .createTable('api_tokens')
    .$call(commonColumns)
    .addColumn('user_id', id(), (col) => col.notNull().references('users.id').onDelete('cascade'))
    .addColumn('name', 'varchar(200)', (col) => col.notNull())
    .addColumn('token_hash', 'varchar(64)', (col) => col.notNull())
    .addColumn('last_used_at', ts())
    .addColumn('expires_at', ts())
    .addUniqueConstraint('api_tokens_token_hash_unique', ['token_hash'])
    .execute();
  await db.schema
    .createIndex('api_tokens_tenant_user_idx')
    .on('api_tokens')
    .columns(['tenant_id', 'user_id'])
    .execute();
}

const DROP_ORDER = [
  'api_tokens',
  'permissions',
  'group_members',
  'groups',
  'sessions',
  'tenant_members',
  'users',
  'tenants',
] as const;

/** Drops the tables in reverse creation order. */
async function down(db: Kysely<Database>): Promise<void> {
  for (const table of DROP_ORDER) {
    await db.schema.dropTable(table).execute();
  }
}

export const migration: Migration = { up, down };
