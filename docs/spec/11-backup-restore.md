# Backup and restore (binding, 21.12.2026, card BR0)

Backup and restore are **part of the app**. This replaces the earlier state where backup
was an operator task only; the operator route (database dump + copy of `/data`, see
`docs/admin/installation.md`) stays valid and additionally covers sessions, API tokens and
invitation links, which an app backup never contains.

## 1. Decisions (Torsten, 21.12.2026)

- Backup and restore become part of the app.
- Scope freely selectable: **instance, tenant, space, project, book**. The `vault` scope
  (card V11) covers one vault with its nodes, file versions, links and attachment data;
  vault semantics in `13-vaults.md`.
- Content: structure and pages (incl. drafts), versions, comments (incl. inline),
  attachments/images, users, groups, permission grants.
  **Never**: sessions, API tokens, invitation links, Yjs live state — the backup carries
  the published state (`pages.content_json`) and the version history only.
- Restore mode: **REPLACE**. The target (the same scope node, matched by id) is emptied
  and fully replaced by the backup content. If the node no longer exists it is recreated
  at its original parent; if that parent is missing: abort with a clear error.
- Trigger: manually in the settings (download `.zip`, restore by upload). Service
  functions go through the service layer as usual (REST/MCP generated per spec 06).

## 2. Archive format

Open, documented format. File name:

```
moniki-backup-<scope>-<name>-<UTC timestamp>.zip
moniki-backup-book-release-handbook-20261221T101500Z.zip
```

- `<scope>`: `instance` | `tenant` | `vault` | `space` | `project` | `book`
- `<name>`: slug of the scope node's name (ASCII lowercase, hyphens, max 40 chars;
  instance scope uses `instance`)
- `<UTC timestamp>`: `YYYYMMDDTHHMMSSZ` (creation time)

ZIP layout (ZIP64 allowed; entries are stored with deflate):

```
manifest.json
data/<entity>.ndjson          one file per entity, see section 3
attachments/<attachment-id>/<original filename>
```

- Every data file is **NDJSON**: one JSON object per line, UTF-8, LF line endings, no
  trailing newline requirement. Decision 21.12.2026: one uniform NDJSON format for **all**
  entity files (not only large ones) — single parser/writer, constant memory for the
  streaming requirement of section 8. The file extension is `.ndjson`; readers must take
  the file list from `manifest.json`, never from directory listings.
- `attachments/` holds one directory per attachment id, avoiding filename collisions.
  Paths are sanitized: no `..`, no absolute paths; a violating entry aborts the restore.
- Entity files always exist (0 lines when empty); `attachments/` may be absent when no
  attachment is in scope.

### 2.1 `manifest.json`

```json
{
  "format_version": 1,
  "moniki_version": "0.1.67",
  "created_at": "2026-12-21T10:15:00Z",
  "created_by": { "id": "<user-id>", "email": "<email>" },
  "scope": {
    "type": "book",
    "id": "<node-id or null for instance>",
    "name": "Release Handbook",
    "path": [
      { "type": "tenant", "id": "…", "name": "default" },
      { "type": "space", "id": "…", "name": "Engineering" },
      { "type": "project", "id": "…", "name": "moniki" }
    ]
  },
  "entities": { "pages": 120, "page_versions": 843 },
  "files": [
    { "path": "data/pages.ndjson", "sha256": "…", "bytes": 123456, "records": 120 },
    { "path": "attachments/<id>/diagram.png", "sha256": "…", "bytes": 4096, "records": null }
  ]
}
```

- `format_version`: integer starting at 1 (section 9).
- `path`: ancestors root→parent; empty for instance scope.
- `entities`: row count per entity file (the authoritative counts; files with
  `records: null` are attachment binaries).
- `files`: sha256 over the raw entry bytes for every entry except `manifest.json` itself;
  `bytes` is the uncompressed size.
- JSON Schema: `docs/spec/backup-schema/manifest.schema.json`; per-entity schemas
  `docs/spec/backup-schema/<entity>.schema.json` (see the README there).

### 2.2 Data conventions

- Column names are the JSON keys. Common columns (`id`, `tenant_id`, `created_at`,
  `updated_at`, `created_by`, `updated_by`) are exported as stored.
- Ids stay the stored UUIDv7 strings. Timestamps (epoch ms in the DB) are serialized as
  **ISO 8601 UTC** (`2026-12-21T10:15:00Z`, ms precision appended when non-zero).
- `content_json` is exported as the parsed JSON value (not a string); `null` stays `null`.
- Soft-deleted rows (trash, `deleted_at`) are part of the backup and are restored as
  deleted.
- `attachments.storage_key` is exported as stored but **ignored on restore**: the storage
  adapter assigns a new key; integrity is verified via `sha256`.

## 3. Entity files

| File | Table | In scopes |
|---|---|---|
| `data/tenants.ndjson` | `tenants` | instance |
| `data/spaces.ndjson` | `spaces` | tenant and below (subtree) |
| `data/projects.ndjson` | `projects` | tenant and below (subtree) |
| `data/books.ndjson` | `books` | tenant and below (subtree) |
| `data/chapters.ndjson` | `chapters` | tenant and below (subtree) |
| `data/pages.ndjson` | `pages` (incl. drafts) | tenant and below (subtree) |
| `data/page_versions.ndjson` | `page_versions` | tenant and below (subtree) |
| `data/comments.ndjson` | `comments` (page + inline) | tenant and below (subtree) |
| `data/attachments.ndjson` | `attachments` | tenant and below (subtree) |
| `data/vaults.ndjson` | `vaults` | tenant and below (subtree); vault scope (V11, 13) |
| `data/vault_nodes.ndjson` | `vault_nodes` | tenant and below (subtree); vault scope (V11, 13) |
| `data/vault_file_versions.ndjson` | `vault_file_versions` | tenant and below (subtree); vault scope (V11, 13) |
| `data/vault_links.ndjson` | `vault_links` | tenant and below (subtree); vault scope (V11, 13) |
| `data/vault_settings.ndjson` | projected `tenant_settings.vaultsEnabled` (`{tenant_id, vaults_enabled, updated_at}`) | instance (every tenant) and tenant scope (its tenant); empty below (V11, 13) |
| `vault-files/<tenant-id>/<vault key>/…` | readable Markdown mirror of live vault files (section 3.1) | wherever the vault rows are exported (V11, 13) |
| `data/users.ndjson` | `users` | section 5 |
| `data/tenant_members.ndjson` | `tenant_members` | section 5 |
| `data/groups.ndjson` | `groups` | section 5 |
| `data/group_members.ndjson` | `group_members` | section 5 |
| `data/permissions.ndjson` | `permissions` (grants) | scope node + subtree |

### 3.1 Readable vault mirror (format version 2, card V11)

Every exported vault additionally gets a human-readable copy under
`vault-files/<tenant-id>/<vault key>/`: each live (not trashed) Markdown file at
its real folder path (`docs/notes.md`), the bytes byte-for-byte as stored
(CRLF included), plus a JSON sidecar per file (`docs/notes.md.json`) carrying
row id, protection flag, current version, content hash and the version list,
and one `.vault.json` per vault with the folder tree and the vault's role
grants. The mirror is declared and checksummed in `files[]` like every other
entry but is **never read back**: restore uses the NDJSON files exclusively.
Node names that cannot be mirrored safely (empty names, `.` or `..`, the
path separators `/` and `\`, control characters) make the export fail — the
mirror never silently drops a file.

**Never exported** (and never deleted by a restore): `sessions`, `api_tokens`,
`oauth_*`, `invitations`, `page_collab_state` (Yjs live state), `import_jobs`,
`restore_jobs`. Not part of the format in version 1 (documented, deliberate):
`templates`, `addons`, `custom_fonts`, `tenant_settings`, `user_preferences`, `links`
(links are derived from `content_json` and rebuilt, like the search index, per
spec 05). Consequence of the "no Yjs live state" decision: unpublished draft edits that
exist only in the live Yjs document are lost; a restored draft shows its last published
content.

## 4. Scope resolution

- **instance**: every tenant and all their content, all users, all groups and
  memberships, all permission grants.
- **tenant**: everything with that `tenant_id`; users = every user with a
  `tenant_members` row in that tenant; groups/group_members of that tenant.
- **space / project / book**: the subtree of that node (space → projects →
  books → chapters → pages incl. sub-pages) plus **only** the users and groups referenced
  by grants, authors (`created_by`/`updated_by` of exported rows, `page_versions.author_id`,
  `comments.author_id`) and comment threads of that subtree.

## 5. Users and groups

- Scopes **below tenant**: users/groups arrive as described in section 4. On restore they
  are matched by **e-mail (users)** and **name (groups)** — both compared case-insensitive.
  - Missing user → created with all exported fields **including the password hash** (the
    person can log in immediately). Missing group → created.
  - An existing user or group is **not changed** (no name/locale/admin-flag overwrite).
  - Restored rows that reference such a user/group id get the id of the matched local row
    (restore keeps an id-remap map for users and groups; every row keeps its own id,
    only inbound references are remapped).
  - A created user additionally gets a `tenant_members` row (role `user`) in the target's
    tenant if it has none.
  - `is_instance_admin` is never taken from the archive below instance scope (BR2 review
    refinement, section 13): a created user gets `false`, and a matched user keeps the flag
    stored in this instance. Instance-scope restore — the only restore an instance admin
    reaches — still writes the exported value.
- **instance/tenant scope**: users, groups and the memberships of that scope are
  **replaced** (emptied and re-inserted with the exported ids; instance scope replaces all
  users/groups/memberships globally).
- Security note: the backup contains Argon2id password hashes. Backup files are sensitive
  data; the UI states this once next to the download.

## 6. Permissions

| Scope | Required role |
|---|---|
| instance | instance admin |
| tenant | tenant admin |
| space / project / book | `admin` role on that node (effective role, spec 03) |

Export and restore use the same checks, enforced in the service layer.

## 7. Restore

Order of operations; **on any failure nothing changes**:

1. **Upload** to a staging directory `/data/backups/incoming/<upload-id>/` (outside the
   database, overwritten on reuse, cleaned after completion or after 24 h).
2. **Validate before touching anything**: readable zip; `manifest.json` passes its schema;
   `format_version` supported (section 9); every `files[]` entry exists in the archive
   with matching sha256 and size; no unknown or unsafe paths; uncompressed stream guard
   aborts over `manifest.bytes` + 1 % (zip bomb); scope type matches the chosen target.
   **Tenant boundary** (BR2 review round 1): below instance scope every row that carries a
   `tenant_id` must name the archive's own tenant (tenant scope: the scope id; node scopes:
   the tenant of `scope.path`); below tenant scope `tenants.ndjson` carries no rows (a
   tenant archive carries only its own scope tenant, section 3) and `tenant_members.ndjson`
   carries none. An archive that plants foreign-tenant content is rejected here — the write
   layer never binds to a row's `tenant_id` unverified.
   **Manifest identity** (BR2 review round 2): the tenant the manifest claims is verified
   against the database before staging or the job — below instance scope the resolved target
   (permission gate of section 6) must agree with `scope.path` on the tenant and on the
   `[type, id]` sequence (length and every item). Node names are not compared: renaming an
   ancestor after the export stays legitimate, the confirmation phrase remains manifest-based.
   **Object closure** (BR2 review round 2): below instance scope every object reference of a
   row (`permissions.object_id`; `chapters.book_id`; `pages.book_id/chapter_id/parent_page_id`;
   `page_versions.page_id`; `comments.page_id/parent_comment_id`; `attachments.page_id`;
   `projects.space_id`; `books.project_id`) must point to an object id the archive
   itself carries, except the parent references of the manifest target's own root row (those
   may name the existing ancestor, section 7 point 5). Legitimate exports satisfy this by
   construction: section 4's traversal never leaves the subtree.
3. **Manifest summary to the user** (section 11) — explicit confirmation by typing the
   target node's name.
4. **Pre-restore backup**: an automatic export of the current target scope to
   `/data/backups/pre-restore/` with the normal file name; the **last 5** files are kept,
   older ones deleted. A failing pre-restore backup aborts the restore.
5. **Database in one transaction**: delete the rows of all format entities within the
   target scope (plus users/groups/memberships per section 5); then insert the backup
   rows in FK-safe order (tenants → users → tenant_members → groups → group_members →
   spaces → projects → books → chapters → pages → page_versions → comments →
   attachments → permissions), applying the id remap. Rows of the target exist again under
   their original ids; the scope node itself is matched by id — if it is gone it is
   recreated at the parent of `scope.path`; if that parent does not exist: abort with a
   clear i18n error (`errors:` namespace) and roll back.
6. **Attachments**: written to the storage adapter during staging (temp keys); the
   database rows reference them only in the transaction above; after **commit** the
   staged keys are made final. A rollback leaves the storage untouched (garbage from
   failed attempts is swept by the staging cleanup).
7. **Afterwards**: unload the Yjs documents of all affected pages, rebuild the search
   index for the scope (spec 05), invalidate caches.

Restore runs as a background job (new table `restore_jobs`, shaped after `import_jobs`:
status, log, counts; `tenant_id` nullable for instance scope) so the UI can poll
progress; only one restore runs per instance at a time (a second request gets a busy
error).

## 8. Streaming and size limits

- Export streams the ZIP: entries are written one by one (cursor over the entity queries,
  file stream per attachment). The archive is never held in memory; memory stays bounded
  regardless of backup size.
- Restore reads entries streamed and verifies checksums while reading.
- Upload limit `MONIKI_RESTORE_MAX_MB` (default **2048**): request body and total
  uncompressed bytes are capped by it; exceeding → clear error. Documented in
  `.env.example` and `docs/admin/configuration.md` when BR2 implements it (rule i).

## 9. Format versioning and compatibility

- The current format version is **2** (card V11): the five vault entities, the projected
  `vault_settings` entity and the readable vault mirror (section 3.1) joined the format;
  exports always write the current version.
- Restore accepts every `format_version` ≥ 1 and ≤ current. Older formats are migrated in
  code (`src/server/backup/migrations/`, pure functions over the entity objects, run
  before insertion); each Moniki release documents which versions it can read.
- **An archive without vault data never deletes vaults** (V11 rule): when the manifest
  carries no vault rows (`vaults` + `vault_nodes` counts are absent or zero — every
  version 1 archive, any crafted version 2 archive), the restore leaves the target's
  vaults, their nodes, versions, links, attachment bytes and grants untouched — they are
  neither replaced nor deleted, vault grants inside such an archive are skipped, and the
  closure gate exempts references to vaults the archive does not contain.
- The tenant's `vaultsEnabled` switch travels inside tenant and instance archives via the
  projected `vault_settings` entity and is applied per tenant row on restore; backup and
  restore work while the switch is off (the switch gates the feature, never the data).

## 10. Services (spec 06)

| Service | HTTP | MCP | Notes |
|---|---|---|---|
| `backup.create` | `GET /api/backup/export?scope_type=…&scope_id=…` — streams the ZIP with `Content-Disposition` per section 2 | `create_backup` | MCP cannot stream binary: the tool materializes the archive under `/data/backups/` and returns file name, manifest summary and a scoped one-shot download URL |
| `backup.validate_restore` | `POST /api/backup/validate` (multipart upload) | `mcp: false` — binary upload | returns `upload_id` + manifest summary + replacement preview |
| `backup.restore` | `POST /api/backup/restore` (`upload_id`, target scope, confirmation name) | `mcp: false` — binary-based job | starts the job, returns `job_id` |
| `backup.restore_status` | `GET /api/backup/restore/:jobId` | `get_restore_status` | status, progress counts, result or error |

Permission checks run in the services per section 6.

## 11. UI

New menu item in the settings (tenant group): source string **"Backup"**
(`settings:backup`), German add-on "Sicherung". Route `/settings/backup`. Texts via i18n
(en core, de/es/fr add-ons, spec 07).

1. **Scope picker**: the tenant tree (spaces → projects → books, selectable at any
   level); instance admins additionally get an "Entire instance" entry.
2. **Export**: button "Download backup" → browser download of the ZIP. Note next to it
   that the file contains password hashes.
3. **Restore**: file picker → validation → summary card: scope type + path, created_at,
   Moniki version + format_version, counts per entity, and a line stating exactly what
   will be replaced ("Everything under *Engineering › moniki › Release Handbook* will be
   deleted and replaced.").
4. **Confirmation**: type the target node's name; the button stays disabled until it
   matches exactly. Instance scope requires typing `instance`.
5. **Progress** (polled job) → **result**: counts applied and the name of the
   pre-restore backup for recovery.

The design follows the existing settings screens; BR3 keeps rule s/t in mind (spec 10
overrides where they differ).

## 12. Card plan

- **BR1 — export**: scope resolution, entity writers, manifest, streamed ZIP, REST
  download, MCP tool, tests.
- **BR2 — restore**: upload/validate, pre-restore backup, transactional replace with id
  remap, attachment staging/swap, post-processing (Yjs, search, caches), jobs, tests.
- **BR3 — UI + end-to-end round trip**: settings page per section 11, i18n, export → wipe
  → restore round trip test proving content equality (ids, timestamps, content_json) and
  attachment integrity.

## 13. Decisions and open points (BR0)

- Uniform NDJSON incl. `.ndjson` extension (section 2) — the card allowed NDJSON for
  large entities and asked for a decision; one format beats two.
- Entity files listed via manifest, never via directory scan; empty files included.
- Soft-deleted (trash) rows are exported and restored as deleted.
- Excluded beyond the card's "never" list: `templates`, `addons`, `custom_fonts`,
  `tenant_settings`, `user_preferences`, `links` (section 3). Restore deletes **only**
  rows of exported entities, so none of these is lost by a restore; including them later
  only needs a format_version bump.
- `tenant_settings`/`user_preferences`/templates therefore survive a REPLACE inside their
  scope — deliberate in v1; revisit when a card wants them included.
- The old statement "Backup: not part of the app" never existed verbatim in the repo; the
  places carrying that meaning (`docs/admin/installation.md` § Backup, overview) were
  updated instead.
- MCP export cannot stream a binary; deviation documented in section 10 (BR1 card).
- Security refinements (BR2 review round 1, 21.12.2026): the tenant boundary gate of
  section 7 point 2 and the `is_instance_admin` rule of section 5 close the review's
  reproductions in which a crafted node archive planted a foreign tenant's membership,
  a foreign grant row, or a new instance-admin user. Legitimate BR1 archives are
  unaffected — their content is read exclusively through `scoped(db, scopeTenant)`.
- Security refinements (BR2 review round 2, 21.12.2026): the manifest-identity and
  object-closure gates of section 7 point 2 close the next two doors of the same class —
  a node archive whose `scope.path` forgedly claimed a foreign tenant (the row gate only
  enforced internal consistency with that claim), and rows referencing sibling objects of
  the archive's own tenant. Legitimate exports satisfy both gates by construction:
  `resolveBackupScope` builds the path from the database and the section 4 traversal never
  leaves the subtree.
