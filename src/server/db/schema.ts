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
export type PermissionObjectType = 'space' | 'project' | 'book' | 'vault';

/** Principal a permission grant can be given to. */
export type PrincipalType = 'user' | 'group';

/** Role granted on an space, project or book. */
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
  /** Personal interface language; NULL means "no own choice" (card E2) —
   * the UI then follows the instance default, the browser or English. */
  locale: Nullable<string>;
  is_instance_admin: Generated<boolean>;
  created_at: number;
  updated_at: number;
}

export interface TenantMembersTable extends CommonColumns {
  user_id: string;
  role: TenantRole;
}

/**
 * DB-backed sessions (docs/spec/03). `id` holds the SHA-256 hex digest
 * (64 characters) of the cookie secret, widened from the common varchar(36)
 * by migration 0003.
 */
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
  /** Id of the space, project or book; polymorphic, no foreign key. */
  object_id: string;
  principal_type: PrincipalType;
  /** Id of the user or group; polymorphic, no foreign key. */
  principal_id: string;
  role: ObjectRole;
}

/** Access level of an API token (card F4): `read` tokens can never change
 * data whatever the role of their owner; `full` tokens behave as before. */
export type ApiTokenAccess = 'read' | 'full';

export interface ApiTokensTable extends CommonColumns {
  user_id: string;
  name: string;
  /** SHA-256 hex hash of the token shown once at creation. */
  token_hash: string;
  last_used_at: Nullable<number>;
  expires_at: Nullable<number>;
  access: ApiTokenAccess;
}

/** Publication state of a page (docs/spec/02-data-model.md). */
export type PageStatus = 'draft' | 'published';

/** Where a page version originated from. */
export type PageVersionSource = 'ui' | 'mcp' | 'import';

/** Addon kind; `language` is the only type today. */
export type AddonType = 'language';

/** Column shared by content tables that support soft delete (trash). */
interface DeletedAtColumn {
  deleted_at: Nullable<number>;
}

export interface SpacesTable extends CommonColumns, DeletedAtColumn {
  key: string;
  name: string;
  description: Nullable<string>;
  /** Sibling order with gaps (step 1024, docs/spec/02-data-model.md). */
  position: number;
}

export interface ProjectsTable extends CommonColumns, DeletedAtColumn {
  space_id: string;
  key: string;
  name: string;
  description: Nullable<string>;
  position: number;
}

export interface BooksTable extends CommonColumns, DeletedAtColumn {
  project_id: string;
  name: string;
  description: Nullable<string>;
  /**
   * Attachment shown as cover. No foreign key by design: attachments cascade
   * from pages under this book, so an FK edge would close a cycle whose
   * CASCADE would delete unrelated books sharing the attachment. Application
   * code clears the id when the attachment row is gone.
   */
  cover_attachment_id: Nullable<string>;
  is_public: Generated<boolean>;
  position: number;
}

export interface ChaptersTable extends CommonColumns, DeletedAtColumn {
  book_id: string;
  title: string;
  description: Nullable<string>;
  position: number;
}

export interface PagesTable extends CommonColumns, DeletedAtColumn {
  book_id: string;
  /** Set when the page sits inside a chapter; null at book top level. */
  chapter_id: Nullable<string>;
  /** Set for sub-pages; `chapter_id` then equals the parent's. */
  parent_page_id: Nullable<string>;
  title: string;
  slug: string;
  /** Published content as JSON text; null until the first publish. */
  content_json: Nullable<string>;
  version: Generated<number>;
  status: PageStatus;
  position: number;
}

/**
 * Live collaborative state of a page. Not a common-columns table: `page_id`
 * is the primary key and only tenant_id/updated_at accompany it (card 05).
 */
export interface PageCollabStateTable {
  page_id: string;
  tenant_id: string;
  /** Encoded Yjs document (blob, dialect-specific byte type). */
  ydoc: Nullable<Uint8Array>;
  updated_at: number;
}

export interface PageVersionsTable extends CommonColumns {
  page_id: string;
  version: number;
  title: string;
  content_json: string;
  /** No FK: authored versions outlive their author's user row. */
  author_id: Nullable<string>;
  source: PageVersionSource;
}

export interface LinksTable extends CommonColumns {
  from_page_id: string;
  /** Target kind, e.g. `page` or `book`; validated in code. */
  target_type: string;
  /** Polymorphic target id, like permissions.object_id: no foreign key. */
  target_id: string;
  anchor: Nullable<string>;
}

export interface AttachmentsTable extends CommonColumns {
  page_id: string;
  filename: string;
  mime: string;
  /** File size in bytes. */
  size: number;
  storage_key: string;
  /** SHA-256 hex digest of the stored bytes. */
  sha256: string;
}

export interface CommentsTable extends CommonColumns {
  page_id: string;
  /** Set for replies; null for a top-level comment. */
  parent_comment_id: Nullable<string>;
  /** Anchor inside content_json; null means a page comment. */
  anchor_id: Nullable<string>;
  quote: Nullable<string>;
  /** No FK: comments outlive their author's user row. */
  author_id: Nullable<string>;
  body: string;
  resolved: Generated<boolean>;
}

export interface TemplatesTable extends CommonColumns {
  /** Null for a tenant-wide template. */
  project_id: Nullable<string>;
  name: string;
  content_json: string;
}

/** Instance-wide like tenants/users: no tenant_id, no common columns. */
export interface AddonsTable {
  id: string;
  type: AddonType;
  /** Addon code, unique instance-wide (e.g. a language code). */
  code: string;
  /** Addon's own version string, not a row counter. */
  version: string;
  enabled: Generated<boolean>;
  created_at: number;
  updated_at: number;
}

export interface ImportJobsTable extends CommonColumns {
  source: 'markdown' | 'confluence' | 'wikijs';
  /** Target kind (book/project); validated in code. */
  target_type: string;
  /** Polymorphic target id, like permissions.object_id: no foreign key. */
  target_id: string;
  /** Job lifecycle state, e.g. pending/running/completed/failed. */
  status: string;
  /** Human-readable progress/error log as text. */
  log: Nullable<string>;
}

/**
 * Restore job bookkeeping (card BR2, docs/spec/11 section 7). Shaped after
 * `import_jobs`; `tenant_id` and `target_id` are NULL for an instance-scope
 * restore, `stage` tracks the progress within a running job (validating,
 * backing_up, replacing, finalizing), and `counts_json` carries per-entity
 * insert counts as JSON text.
 */
export interface RestoreJobsTable {
  id: string;
  tenant_id: Nullable<string>;
  /** Scope type of the restore target; validated in code. */
  target_type: string;
  /** Polymorphic target id, like permissions.object_id: no foreign key. */
  target_id: Nullable<string>;
  /** Job lifecycle state: queued/running/succeeded/failed. */
  status: string;
  /** Current phase within a running job (docs/spec/11 section 7 order). */
  stage: string;
  /** Human-readable progress/error log as text. */
  log: Nullable<string>;
  /** JSON text: per-entity insert counts plus created users/groups. */
  counts_json: Nullable<string>;
  /** File name of the automatic pre-restore export, if one was taken. */
  pre_restore_backup: Nullable<string>;
  created_by: Nullable<string>;
  created_at: number;
  updated_at: number;
}

/**
 * Personal preferences (card U3). Not a common-columns table: `user_id` is
 * the primary key and preferences follow the user across tenants.
 * `tenant_id` is provenance only (the tenant the row was last written from),
 * nullable and set to null when that tenant is deleted.
 */
export interface UserPreferencesTable {
  user_id: string;
  tenant_id: Nullable<string>;
  /** `Preferences` JSON as text (parsed in code, docs/spec/02). */
  prefs: string;
  updated_at: number;
}

/**
 * Tenant-level defaults (card U3). `tenant_id` is both primary key and the
 * tenant boundary, so this table is tenant-scoped for `scoped()` purposes.
 */
export interface TenantSettingsTable {
  tenant_id: string;
  /** `TenantSettings` JSON as text (parsed in code, docs/spec/02). */
  settings: string;
  updated_at: number;
}

/**
 * Tenant settings table above; custom font combinations (card U10): one row
 * per uploaded or imported heading/body pair. `owner_user_id` has no FK (the
 * row outlives its author); file columns name the files under `fonts/<id>/`
 * and family columns the generated CSS family names of the @font-face rules.
 */
export interface CustomFontsTable {
  id: string;
  tenant_id: string;
  owner_user_id: Nullable<string>;
  name: string;
  shared: Generated<boolean>;
  heading_file: string;
  body_file: string;
  code_file: Nullable<string>;
  heading_family: string;
  body_family: string;
  code_family: Nullable<string>;
  created_at: number;
}

/**
 * One-time invitation links (card U11). `token_hash` is the SHA-256 hex hash
 * of the 32-byte base64url token that only ever exists in the create
 * response; `accepted_at` marks the single use, `expires_at` the 7-day
 * validity. `invited_by` has no FK (the row outlives its inviter, same
 * doctrine as `custom_fonts.owner_user_id`).
 */
export interface InvitationsTable {
  id: string;
  tenant_id: string;
  /** Always stored lower-case, like `users.email`. */
  email: string;
  role: TenantRole;
  /** SHA-256 hex hash of the raw invitation token. */
  token_hash: string;
  /** User id of the inviting tenant admin; no FK by design. */
  invited_by: string;
  expires_at: number;
  accepted_at: Nullable<number>;
  created_at: number;
}

/**
 * Instance settings (card E1). Instance-wide like `addons`: one key/value
 * row per setting, no `tenant_id` by design — `key` is the primary key and
 * the values apply to the whole instance (e.g. `uiLanguage`).
 */
export interface InstanceSettingsTable {
  key: string;
  value: string;
  created_at: number;
  updated_at: number;
}

/** A vault of docs/spec/13 — top-level tenant area next to the spaces. */
export interface VaultsTable extends CommonColumns, DeletedAtColumn {
  /** Unique per tenant; names the folder-mirror directory (spec 13 §9). */
  key: string;
  name: string;
  /** Sibling order with gaps (step 1024, docs/spec/02-data-model.md). */
  position: number;
}

/** Switch and visible state of the folder mirror of one vault (card V12).
 * A missing row means "never configured" — the switch is off (task 2). */
export interface VaultMirrorStateTable {
  vault_id: string;
  enabled: boolean;
  /** 'ok' | 'error' | 'unreachable' — shown next to the switch (task 5). */
  status: string;
  /** Epoch millis of the last successful sync; null until the first. */
  last_copy_at: Nullable<number>;
  /** Machine-readable English line of the last failure; null when healthy. */
  last_error: Nullable<string>;
  /** Foreign folder changes the repair overwrote (task 5), ever-increasing. */
  foreign_changes: number;
  /** Failed sync attempts in a row; drives the growing retry distance. */
  consecutive_failures: number;
  /** JSON list `[{ path, mirrored }]` of replaced names (task 6); null = none. */
  replaced_json: Nullable<string>;
  /** Mirror folder currently in use, relative to `VAULT_MIRROR_DIR`. */
  folder_rel: Nullable<string>;
  /** Epoch millis of the next retry after an unreachable share; null = none. */
  next_retry_at: Nullable<number>;
  /** Epoch millis of the last start/hourly full hash comparison. */
  last_full_compare_at: Nullable<number>;
  updated_at: number;
}

/** One file the mirror wrote (card V12 task 4): the delete whitelist. Rows
 * cascade with the vault; the purge and the hourly repair keep them exact. */
export interface VaultMirrorFilesTable {
  vault_id: string;
  /** Path relative to the mirror folder, '/' separators, already sanitized. */
  rel_path: string;
  /** SHA-256 hex digest of the mirrored bytes. */
  sha256: string;
}

/** One node of a vault tree: folder, Markdown file or attachment (spec 13). */
export interface VaultNodesTable extends CommonColumns, DeletedAtColumn {
  vault_id: string;
  /** Null for a node at the vault root. */
  parent_id: Nullable<string>;
  kind: 'folder' | 'file' | 'attachment';
  /** Display name as written by the user or agent. */
  name: string;
  /** `name.toLowerCase()` written by the application; the case-insensitive
   * per-folder uniqueness of spec 13 §2 is checked against this column. */
  name_key: string;
  /** Folder flag: below a protected folder only vault admins may write. */
  protected: Generated<boolean>;
  /** Markdown text (UTF-8, line endings kept); only kind `file`. */
  content: Nullable<string>;
  /** SHA-256 hex digest of `content`; only kind `file` (spec 13 §5). */
  content_hash: Nullable<string>;
  /** Current version number; every new version row bumps it by one. */
  version: Generated<number>;
  /** Attachment metadata (spec 02); NULL for folders and files. */
  mime: Nullable<string>;
  size: Nullable<number>;
  storage_key: Nullable<string>;
  sha256: Nullable<string>;
  position: number;
}

/** One stored version of a vault file (spec 13 §4). `created_at` is the
 * timestamp the 5-minute coalescing window is measured from. */
export interface VaultFileVersionsTable extends CommonColumns {
  node_id: string;
  version: number;
  content: string;
  /** No FK: versions outlive their author's user row (page_versions doctrine). */
  author_id: Nullable<string>;
  source: PageVersionSource;
  /** Name of the API token that wrote the version; null for sessions. */
  token_name: Nullable<string>;
}

/** One `[[…]]` link of a vault file (spec 13 §7, rows arrive in V3b). */
export interface VaultLinksTable extends CommonColumns {
  from_node_id: string;
  /** Link target exactly as written into the file (card V3). */
  target_path: string;
  /** Resolved node; null while the target does not resolve. */
  target_node_id: Nullable<string>;
  /** `#Heading` part of the link; null when the link has none. */
  anchor: Nullable<string>;
}

/** Background vault import job (card V5): status, stage, progress counters
 * and the written-path report as JSON text. */
export interface VaultImportJobsTable extends CommonColumns {
  /** Target vault; null only in the first moments of a new-vault import. */
  vault_id: Nullable<string>;
  /** Job lifecycle state: queued/running/succeeded/failed. */
  status: string;
  /** Current phase within a running job (unpacking/importing/finalizing). */
  stage: string;
  /** Failure message; null while healthy. */
  log: Nullable<string>;
  /** JSON text: counters plus the written-path report (card V5 task 5). */
  counts_json: Nullable<string>;
}

/**
 * Kysely table map for the whole application.
 *
 * Identity tables arrive with migration 0001, content tables with migration
 * 0002 (docs/spec/02-data-model.md); `oauth_*` and the search tables follow
 * in later migrations and extend this interface.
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
  spaces: SpacesTable;
  projects: ProjectsTable;
  books: BooksTable;
  chapters: ChaptersTable;
  pages: PagesTable;
  page_collab_state: PageCollabStateTable;
  page_versions: PageVersionsTable;
  links: LinksTable;
  attachments: AttachmentsTable;
  comments: CommentsTable;
  templates: TemplatesTable;
  addons: AddonsTable;
  import_jobs: ImportJobsTable;
  restore_jobs: RestoreJobsTable;
  user_preferences: UserPreferencesTable;
  tenant_settings: TenantSettingsTable;
  custom_fonts: CustomFontsTable;
  invitations: InvitationsTable;
  instance_settings: InstanceSettingsTable;
  vaults: VaultsTable;
  vault_nodes: VaultNodesTable;
  vault_file_versions: VaultFileVersionsTable;
  vault_links: VaultLinksTable;
  vault_import_jobs: VaultImportJobsTable;
  vault_mirror_state: VaultMirrorStateTable;
  vault_mirror_files: VaultMirrorFilesTable;
}
