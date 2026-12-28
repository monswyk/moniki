# Data model

## Portable SQL rules
- Product-independent standard SQL (portable SQL rules below). Operation and tests: PostgreSQL. Further databases via additional dialect adapters.
- On first start Moniki creates the database if it does not exist (role needs LOGIN CREATEDB), then runs migrations.
- Types only: `varchar(n)`, `text`, `integer`, `bigint`, `boolean`, `blob` (`bytea` on PostgreSQL, `longblob` on MySQL).
- IDs: UUIDv7 as `varchar(36)`. Time: epoch milliseconds as `bigint`. JSON: `text` (parse in code).
- No DB-specific features in core code (no JSONB operators, arrays, enums, triggers, stored procedures). Exceptions only inside `src/server/search/` adapters.
- Hierarchy queries use recursive CTEs (`WITH RECURSIVE`).
- Order: `position` integer with gaps (step 1024); renumber a sibling list when gaps run out.
- Migrations: own Kysely migrations in `src/server/db/migrations/NNNN_name.ts`, run at start, idempotent.

## Common columns
All tenant data tables: `id`, `tenant_id`, `created_at`, `updated_at`, `created_by`, `updated_by`. Index on `tenant_id` plus the parent column.

## Tables
| Table | Columns (besides common) |
|---|---|
| `tenants` | `key` (unique), `name`, `status` (active/disabled), `accent_color` |
| `users` | `email` (unique), `name`, `password_hash` (Argon2id), `locale`, `is_instance_admin` – not tenant-scoped |
| `tenant_members` | `user_id`, `role` (admin/user) |
| `sessions` | `id`, `user_id`, `tenant_id`, `expires_at`, `data` |
| `groups` | `name` |
| `group_members` | `group_id`, `user_id` |
| `permissions` | `object_type` (space/project/book/vault), `object_id`, `principal_type` (user/group), `principal_id`, `role` (admin/editor/reader/none) |
| `api_tokens` | `user_id`, `name`, `token_hash`, `last_used_at`, `expires_at`, `access` (read/full) |
| `oauth_clients`, `oauth_codes`, `oauth_tokens` | MCP OAuth (phase 4) |
| `spaces` | `key`, `name`, `description`, `position`, `deleted_at` |
| `projects` | `space_id`, `key`, `name`, `description`, `position`, `deleted_at` |
| `books` | `project_id`, `name`, `description`, `cover_attachment_id`, `is_public`, `position`, `deleted_at` |
| `chapters` | `book_id`, `title`, `description`, `position`, `deleted_at` |
| `pages` | `book_id`, `chapter_id` (null), `parent_page_id` (null), `title`, `slug`, `content_json` (published), `version`, `status` (draft/published), `position`, `deleted_at` |
| `page_collab_state` | `page_id` (PK), `ydoc` (blob), `updated_at` |
| `page_versions` | `page_id`, `version`, `title`, `content_json`, `author_id`, `source` (ui/mcp/import) |
| `links` | `from_page_id`, `target_type`, `target_id`, `anchor` (null) |
| `attachments` | `page_id`, `filename`, `mime`, `size`, `storage_key`, `sha256` |
| `comments` | `page_id`, `parent_comment_id` (null), `anchor_id` (null = page comment), `quote`, `author_id`, `body`, `resolved` |
| `templates` | `project_id` (null = tenant-wide), `name`, `content_json` |
| `addons` | `type` (language), `code`, `version`, `enabled` – instance-wide |
| `import_jobs` | `source` (markdown/confluence/wikijs), `target_type`, `target_id`, `status`, `log` |
| `vaults` | `key` (unique per tenant; used in mirror paths), `name`, `position`, `deleted_at` |
| `vault_nodes` | `vault_id`, `parent_id` (null = vault root), `kind` (folder/file/attachment), `name`, `content` (text; only kind file), `mime`, `size`, `storage_key`, `sha256` (only kind attachment), `version`, `protected` (folder flag), `position`, `deleted_at` |
| `vault_file_versions` | `node_id`, `version`, `content`, `author_id`, `source` (ui/mcp/import), `token_name` (null) |
| `vault_links` | `from_node_id`, `target_node_id` (null = unresolved), `anchor` (null) |

Vault tables: naming, versioning, link and permission semantics are in `13-vaults.md`.

## Placement rules for pages
- A page belongs to exactly one book (`book_id`).
- Top level in a book: `chapter_id` null and `parent_page_id` null.
- In a chapter: `chapter_id` set, `parent_page_id` null.
- Sub-page: `parent_page_id` set; `chapter_id` equals the parent's `chapter_id`.
- Moving a page moves its sub-pages.

## Deletion
Soft delete via `deleted_at` (trash). Purge removes rows, versions, collab state, attachments (files) and links.
