# MCP server

- Built in, Streamable HTTP at `/mcp` (official TypeScript SDK `@modelcontextprotocol/sdk`). Enabled by `MCP_ENABLED`, can be disabled per tenant.
- `serverInfo`: name `moniki`, version + commit.
- Every service with `mcp` in its definition becomes a tool: input schema = service Zod schema as JSON Schema, description = service description.
- Tool calls run with user and tenant of the token; same permission checks as REST.

## Authentication
- API token (Bearer) for local agents (Hermes, Claude Code).
- OAuth 2.1 (phase 4) for Claude.ai custom connectors: authorization server metadata (RFC 8414), protected resource metadata (RFC 9728), dynamic client registration (RFC 7591), authorization code + PKCE (S256), consent page, access + refresh tokens. Static headers are not compatible with Claude connectors.

## Content format
- AI exchange format is GitHub-flavored Markdown, converted with the same code as export/import (`src/shared/markdown/`).
- Internal links in Markdown: `moniki://page/<id>#<anchor>`, `moniki://chapter/<id>` etc.; converted to link marks on write.
- `get_page` returns markdown, title, version, path. `update_page` requires `base_version`; mismatch → error `version_conflict` with current version.
- `edit_section`: replace or append under a heading (heading text or blockId) without sending the full page.
- Writes go to the live Yjs document (04) and are published as a new version with source `mcp` and the token name.
- The two columns block (04) round-trips through MCP unchanged: `get_page_meta` returns it inside `contentJson` with both columns, and `create_page`/`publish_page` accept a document containing it (validated by the same `validateDoc` as the web editor). In Markdown it appears between the `<!-- moniki:columns -->` markers of 08, so an agent can read and fill it with plain text.
- Resources: `moniki://<type>/<id>`.

## Tools (minimum set)
| Group | Tools |
|---|---|
| Navigation | list_organizations, list_projects, list_books, get_tree |
| Read | get_page, get_chapter, get_book, get_backlinks, get_history, get_version |
| Search | search, find_by_title |
| Write | create_organization, create_project, create_book, create_chapter, create_page, update_page, edit_section, rename, move, copy, reorder |
| Links | insert_link, list_broken_links |
| Attachments | upload_attachment, list_attachments, get_attachment |
| Comments | add_comment, add_inline_comment, list_comments, resolve_comment |
| Versions | restore_version, publish_page, unpublish_page |
| Trash | delete, restore, purge |
| Export/Import | export_markdown, import_markdown, import_confluence, import_wikijs, get_import_status |
| Templates | list_templates, create_from_template |
| Admin | list_users, invite_user, set_permission, list_groups, manage_group, list_languages, install_language |
