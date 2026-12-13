import type { ColumnType, Generated } from 'kysely';

/**
 * Column shape for a SQL column that is nullable in the database: selectable
 * as `T | null`, optional (or null) on insert, `T | null` on update.
 */
type Nullable<T> = ColumnType<T | null, T | null | undefined, T | null>;

/** Columns shared by every tenant data table (docs/spec/02-data-model.md). */
interface CommonColumns {
  id: string;
  tenant_id: string;
  created_at: number;
  updated_at: number;
  created_by: Nullable<string>;
  updated_by: Nullable<string>;
}

/** Role a user holds inside a tenant (docs/spec/03-hierarchy-permissions.md). */
export type TenantRole = 'admin' | 'user';

/** Object a permission grant can target. */
export type PermissionObjectType = 'organization' | 'project' | 'book';

/** Principal a permission grant can be given to. */
export type PrincipalType = 'user' | 'group';

/** Role granted on an organization, project or book. */
export type ObjectRole = 'admin' | 'editor' | 'reader' | 'none';

export interface TenantsTable {
  id: string;
  key: string;
  name: string;
  status: Generated<'active' | 'disabled'>;
  accent_color: Nullable<string>;
  created_at: number;
  updated_at: number;
}

export interface UsersTable {
  id: string;
  /** Always stored lower-case; uniqueness is enforced on that form. */
  email: string;
  name: string;
  /** Argon2id password hash. */
  password_hash: string;
  locale: Generated<string>;
  is_instance_admin: Generated<boolean>;
  created_at: number;
  updated_at: number;
}

export interface TenantMembersTable extends CommonColumns {
  user_id: string;
  role: TenantRole;
}

export interface SessionsTable extends CommonColumns {
  user_id: string;
  expires_at: number;
  /** JSON payload as text (parsed in code, per docs/spec/02-data-model.md). */
  data: string;
}

export interface GroupsTable extends CommonColumns {
  name: string;
}

export interface GroupMembersTable extends CommonColumns {
  group_id: string;
  user_id: string;
}

export interface PermissionsTable extends CommonColumns {
  object_type: PermissionObjectType;
  /** Id of the organization, project or book; polymorphic, no foreign key. */
  object_id: string;
  principal_type: PrincipalType;
  /** Id of the user or group; polymorphic, no foreign key. */
  principal_id: string;
  role: ObjectRole;
}

export interface ApiTokensTable extends CommonColumns {
  user_id: string;
  name: string;
  /** SHA-256 hex hash of the token shown once at creation. */
  token_hash: string;
  last_used_at: Nullable<number>;
  expires_at: Nullable<number>;
}

/**
 * Kysely table map for the whole application.
 *
 * Identity tables arrive with migration 0001 (docs/spec/02-data-model.md);
 * content tables follow in later migrations and extend this interface.
 */
export interface Database {
  tenants: TenantsTable;
  users: UsersTable;
  tenant_members: TenantMembersTable;
  sessions: SessionsTable;
  groups: GroupsTable;
  group_members: GroupMembersTable;
  permissions: PermissionsTable;
  api_tokens: ApiTokensTable;
}
