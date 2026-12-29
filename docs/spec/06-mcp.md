# MCP server

- Built in, Streamable HTTP at `/mcp` (official TypeScript SDK `@modelcontextprotocol/sdk`). Enabled by `MCP_ENABLED`, can be disabled per tenant (tenant setting `mcpEnabled`, default true; while off `/mcp` answers 403 for that tenant's tokens).
- Runs stateless: no session ids, JSON responses instead of SSE streams. POST is served; GET and DELETE answer 405 (with `Allow: POST`); with `MCP_ENABLED=false` every method on `/mcp` answers 404.
- `serverInfo`: name `moniki`, version + commit (as semver build metadata `<version>+<commit>`).
- Every service with `mcp` in its definition becomes a tool: input schema = service Zod schema as JSON Schema, description = service description. The input schema's top level is always `type: object` (also for refined or union inputs); annotations mark read-only tools (`readOnlyHint`, HTTP GET) and deleting tools (`destructiveHint`, HTTP DELETE), always explicit because the MCP default for `destructiveHint` is true.
- Tool calls run with user and tenant of the token; same permission checks as REST. Services whose REST result is a byte stream (`http.stream`) return the file over MCP as an embedded resource (base64 blob, `mimeType`, filename) up to `runtime.maxUploadBytes`; larger files answer `file_too_large` naming both sizes. Services with multipart input accept `{ filename, mimeType, dataBase64 }` (backup archives may instead name a file under `DATA_DIR/backups`); the cap is enforced on the encoded length before decoding and temporary files are always deleted.
- Tool errors ride as `isError` results with the JSON `{ code, message, issues? }` — the same machine codes as the REST envelope; unexpected failures answer the generic `internal_error` and log details server-side only (never tokens, never tool arguments).

## Authentication
- API token (Bearer) for local agents (Hermes, Claude Code).
- Only the bearer token authenticates `/mcp`: a session cookie alone is rejected (CSRF), missing or invalid tokens answer 401 with `WWW-Authenticate: Bearer`, and an `Origin` header must match the origin of `BASE_URL` (otherwise 403).
- OAuth 2.1 (phase 4) for Claude.ai custom connectors: authorization server metadata (RFC 8414), protected resource metadata (RFC 9728), dynamic client registration (RFC 7591), authorization code + PKCE (S256), consent page, access + refresh tokens. Static headers are not compatible with Claude connectors.

## Token access
- Every API token carries an access level: `read` | `full`. The level is chosen when the token is created (`access` field of `tokens.create`, omitted means `full` for API compatibility); existing tokens are `full`.
- Whether a service changes data is classified centrally: HTTP GET reads, anything else — including services without an HTTP binding — changes. Services that only read although their method is not GET or they have no HTTP binding at all are marked read-only explicitly: `diagrams.validate`, `backup.validate_restore`, `speech.transcribe`, and the MCP-only readers `pages.getContent`, `diagrams.listOnPage`, `diagrams.getOnPage`; a GET that writes is a bug the registry audit reports.
- A `read` token can invoke only services that do not change data — enforced once in the invoker, whatever roles the token's owner holds. A write attempt on REST or `/mcp` answers 403 with machine code `token_read_only` and nothing is executed. On `/collab` a connection made with a `read` token is always read-only on the server side.
- `tools/list` shows a `read` token only the reading tools; a directly called changing tool still answers `token_read_only`.

## Settings page
- The settings page "MCP and API" (screens `Mcp.dc.html` / `McpLight.dc.html`, approved 27.12.2026) replaces the former "API tokens" page; it shows the tenant switch, the tokens and the client connection.
- The tenant switch `mcpEnabled` is shown to tenant admins only.

## Content format
- AI exchange format is GitHub-flavored Markdown, converted with the same code as export/import (`src/shared/markdown/`).
- Internal links in Markdown: `moniki://page/<id>#<anchor>`, `moniki://chapter/<id>` etc.; converted to link marks on write.
- `get_page` returns markdown, title, version, status, hasUnpublishedChanges, path (breadcrumb) and `contentHash`: the sha-256 hex digest of the canonical live document JSON. Editors read the live working state, readers the published state; drafts stay invisible to readers exactly like in `get_page_meta`.
- `update_page` requires `base_version` and `base_hash` (the `contentHash` of the read). Either one differing from the current value → error `version_conflict` (HTTP 409) carrying the current version; nothing is written. A full replacement whose blocks are unchanged keeps their blockIds.
- `edit_section`: replace or append under a heading (heading text or blockId) without sending the full page. The section reaches to the next heading of the same or a higher level; the heading itself stays. Unknown or ambiguous heading text answers a validation error listing the candidates with their blockIds.
- Writes go to the live Yjs document (04) in one transaction, so concurrent edits in other blocks survive. They are published as a new version with source `mcp` and the token name only when the page was published and had no pending changes before the write; otherwise the write stays in the draft (12).
- The two columns block (04) round-trips through MCP unchanged: `get_page_meta` returns it inside `contentJson` with both columns, and `create_page`/`publish_page` accept a document containing it (validated by the same `validateDoc` as the web editor). In Markdown it appears between the `<!-- moniki:columns -->` markers of 08, so an agent can read and fill it with plain text.
- Resources: `moniki://<type>/<id>`. Readable resource templates `moniki://page/<id>`, `moniki://chapter/<id>` and `moniki://book/<id>` serve content through the same read services and permission checks as REST; the page template answers GitHub-flavoured Markdown (`text/markdown`, card D4), chapters and books serve content JSON.

## Tools (minimum set)
| Group | Tools |
|---|---|
| Navigation | list_spaces, list_projects, list_books, get_tree |
| Read | get_page, get_chapter, get_book, get_backlinks, get_history, get_version |
| Search | search, find_by_title |
| Write | create_space, create_project, create_book, create_chapter, create_page, update_page, edit_section, rename, move, copy, reorder |
| Links | insert_link, list_broken_links |
| Diagrams | list_diagrams, get_diagram, create_diagram, update_diagram, validate_diagram |
| Attachments | upload_attachment, list_attachments, get_attachment |
| Vaults (card V4, spec 13) | list_vaults, vault_list, vault_read, vault_write, vault_edit, vault_append, vault_mkdir, vault_move, vault_delete, vault_restore, vault_purge, vault_search, vault_backlinks, vault_history, vault_read_version, vault_set_role, vault_protect |
| Vault archive (card V5, spec 13) | vault_import_check, vault_import, vault_import_status, vault_export |
| Comments | add_comment, add_inline_comment, list_comments, resolve_comment |
| Versions | restore_version, publish_page, unpublish_page |
| Trash | delete, restore, purge |
| Export/Import | export_markdown, import_markdown, import_confluence, import_wikijs, get_import_status |
| Templates | list_templates, create_from_template |
| Admin | list_users, invite_user, set_permission, list_groups, manage_group, list_languages, install_language |

Vault tools (spec 13, card V4): while the tenant setting `vaultsEnabled` is off every vault tool answers `vaults_disabled` (403); every write names the content hash it is based on, a stale hash answers `version_conflict` (409); a `read` token never sees a changing vault tool. Semantics in 13-vaults.md.

## Desktop extension

- `desktop-extension/` holds the Claude Desktop extension (MCPB: `*.mcpb` = zip with `manifest.json` at its root, the bundled bridge and a PNG icon). `manifest_version` 0.3, server type `node`; Claude Desktop runs the bridge with its own Node.js. The extension contains no Moniki logic.
- The bridge is a transparent relay: every JSON-RPC message received over stdio is POSTed unchanged to `<address>/mcp` (Streamable HTTP, JSON responses) and the instance's answer goes back to stdout unchanged — `tools/list`, `tools/call`, `resources/templates/list`, `resources/read`, annotations and errors stay exactly as the instance serves them, and `serverInfo` comes from the instance. New Moniki tools appear without a new extension.
- User configuration: address (required, with or without `/mcp`, http and https), token (required, `sensitive`), CA certificate file (optional, for internal certificates). Certificate checks are never switched off; the token never appears in logs or messages and stdout carries protocol only.
- `npm run build` bundles the bridge (esbuild, one file, no `node_modules`) and packs `dist/web/downloads/moniki.mcpb` with the version of `package.json`; the static route serves it with `content-disposition: attachment; filename="moniki.mcpb"`.
