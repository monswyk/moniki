# Backup format — JSON Schemas

Binding JSON Schemas (draft 2020-12) for the Moniki backup format, per
[spec 11](../11-backup-restore.md). One schema per NDJSON entity line plus
`manifest.schema.json` for the archive manifest.

| File | Describes |
|---|---|
| `manifest.schema.json` | `manifest.json` of every backup ZIP |
| `tenants.schema.json` | one line of `data/tenants.ndjson` (instance scope) |
| `organizations.schema.json`, `projects.schema.json`, `books.schema.json`, `chapters.schema.json`, `pages.schema.json` | structure and pages (incl. drafts, incl. soft-deleted) |
| `page_versions.schema.json` | version history |
| `comments.schema.json` | page and inline comments |
| `attachments.schema.json` | attachment metadata (bytes: `attachments/<id>/<filename>`) |
| `users.schema.json`, `tenant_members.schema.json`, `groups.schema.json`, `group_members.schema.json` | users and groups (spec 11 section 5) |
| `permissions.schema.json` | permission grants |

Conventions:

- Column names are the JSON keys; common columns per `docs/spec/02-data-model.md`.
- Ids are UUIDv7 strings; timestamps are ISO 8601 UTC strings (DB stores epoch ms);
  `content_json` is the parsed JSON value.
- `additionalProperties: false` in version 1: an entity gaining a column needs a
  `format_version` bump; readers reject unknown fields of the current version only.
- Tests (BR1/BR2) validate every produced line against these schemas; the schemas are the
  single source of truth — the spec tables stay prose.
