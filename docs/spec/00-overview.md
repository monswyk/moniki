# Moniki – Overview

Moniki is a self-hosted wiki that behaves like Confluence. Repository `monswyk/moniki` (public, AGPL-3.0-only license; versions up to 0.2.14 were MIT).

## Terminology
Spaces = human wiki (tree above the divider); Vaults = LLM wiki (below the divider, spec 13). The human hierarchy is Tenant → Space → Project → Book → Chapter → Page. "Space" replaced the former level name "Organization" (card S1); the tenant is the organization.

## Requirements
| # | Requirement |
|---|---|
| R1 | WYSIWYG editor (TipTap/ProseMirror), tables, images from clipboard, slash menu |
| R2 | Good look and feel: typography, reading width, light/dark, edit without page change |
| R3 | Links between all levels and to headings; stable through rename/move; backlinks |
| R4 | Simple mouse use: drag & drop in tree, editor, tree → editor, file drop |
| R5 | Full-text search across all levels, filters, quick search `Cmd+K` |
| R6 | Structure: Tenant → Space → Project → Book → Chapter → Page; pages in a chapter or directly in a book; sub-pages of any depth |
| R7 | Product-independent standard SQL (portable SQL rules in 02-data-model). Operation and tests: PostgreSQL ≥ 15. Further databases via additional dialect adapters |
| R8 | Built-in MCP server exposing every function |
| R9 | One Node process, target < 250 MB RSS, limit 512 MB under load (20 open editor sessions) |
| R10 | Markdown export (page … project, ZIP with attachments) |
| R11 | Project language English (code, commits, docs) |
| R12 | UI in English; translations are add-ons; DE, ES, FR shipped in the repo, installable separately |
| R13 | Multi-user, multi-tenant in one instance, data strictly separated |
| R14 | Delivery: Docker image, `compose.yaml`, Unraid template |
| R15 | Real-time collaboration (several users in one page) |
| R16 | Page comments and inline comments |
| R17 | Imports: Markdown/Obsidian, Confluence (HTML space export), Wiki.js |
| R18 | Backup and restore in the app: selectable scope, open ZIP format, REPLACE restore (spec 11) |
| R19 | Diagrams from text: Mermaid and BPMN 2.0, creatable and editable via MCP (spec 12) |
| R20 | Voice-to-text in the editor through a self-hosted speech endpoint (spec 12) |

## Out of scope
Office document editing, free-form drawing and whiteboards (diagrams generated from text are in scope, spec 12), Notion-like databases, AI features inside the UI (AI comes via MCP), native mobile apps, translation of page content.

## Spec files
| File | Content |
|---|---|
| 01-architecture.md | stack, repo layout, service layer, config, delivery, versioning |
| 02-data-model.md | tables, portable SQL rules, migrations |
| 03-hierarchy-permissions.md | tenants, hierarchy, roles, auth |
| 04-editor-collaboration.md | editor blocks, drag & drop, collaboration, versions, comments |
| 05-links-search.md | links, anchors, backlinks, search |
| 06-mcp.md | MCP server, auth, tools |
| 07-i18n-addons.md | i18n, language add-ons |
| 08-export-import.md | Markdown export/import, Confluence/Wiki.js import |
| 09-ui-design.md | layout, typography, design tokens |
| 10-lightweight-ux.md | lightweight mouse-first UX (binding, overrides design/ where they differ) |
| 11-backup-restore.md | backup and restore in the app: scopes, ZIP format, REPLACE restore |
| 12-diagrams-voice.md | diagrams from text (Mermaid, BPMN 2.0) via MCP, MCP write semantics, voice-to-text |
| 13-vaults.md | Vaults (LLM wiki): area below the spaces, tenant switch, naming, versions, permissions, links, vault⇄space copy/move, folder mirror, MCP tools |
| backup-schema/ | JSON Schemas for the backup format (spec 11) |
| design/README.md | binding UI design (approved 14.12.2026): brand, themes, fonts, layout, screens, assets |
