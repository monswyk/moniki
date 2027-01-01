# Moniki – AI-centric Lightweight Wiki System

Moniki is a self-hosted wiki that behaves like Confluence: a WYSIWYG editor for
every page, a strict hierarchy (`tenant → space → project → book → chapter → page`),
multi-user and multi-tenant operation on a single instance, and a built-in MCP server
that exposes every function to AI agents. Moniki speaks product-independent standard
SQL (it is operated and tested with PostgreSQL) and runs as one small Node process —
the target footprint is under 250 MB RSS.

Spaces hold the human wiki. Vaults (if enabled) hold the files for AI agents.

**Status: under active development.** Everything below marked _implemented_ is usable
today; items marked _planned_ are specified in [`docs/spec/`](docs/spec/00-overview.md)
and being built card by card.

## Features

Implemented:

- Full hierarchy with services for spaces, projects, books, chapters and pages
  (create, read, list, update, rename, move, reorder, soft-delete, tree endpoint).
- Authentication: Argon2id passwords, database-backed sessions, login/logout with
  tenant choice, API tokens with `Bearer` authentication, initial-admin bootstrap.
- Permissions: effective-role engine with inheritance, user groups, explicit grants,
  public books.
- REST API generated from the service layer — every service is one HTTP route and
  one registered MCP tool definition.
- Web app (React SPA served by the same process): login and tenant choice,
  three-column layout, light/dark theme, responsive.
- Navigation tree: create dialogs, drag & drop, context menu, inline rename, move
  dialog, keyboard moves, undo toast.
- WYSIWYG editor (TipTap/ProseMirror): core blocks, slash menu, markdown shortcuts,
  bubble toolbar, code blocks with highlighting, task lists, highlights, tables
  (floating menu, column resize, merged cells), images and files (paste/drop upload,
  resize, alignment, caption), attachment blocks; publish flow.
- Attachments: upload, list, download, delete; filesystem storage under `DATA_DIR`
  with an upload cap (`MAX_UPLOAD_MB`, default 50).
- Real-time collaboration server: Hocuspocus (CRDT) on `/collab`, same HTTP port,
  authenticated via session cookie or token, editor/admin read-write, reader
  read-only, page state persisted to the database with debounced writes.
- i18n core: every user-visible string is a locale key (`locales/en`).
- Automatic database creation on first start and forward-only migrations.
- MCP server endpoint for AI agents at `/mcp` (`docs/spec/06-mcp.md`): Streamable HTTP,
  one tool per registered service (input schema from the service Zod schema), authenticated
  by API token (`Authorization: Bearer mk_…`); tools run the same permission checks as REST.
- Agents and vaults: while vaults are enabled, agents work path-based like in a folder —
  list, read, write, exact-text edit, append, mkdir, move, delete/restore, search, backlinks
  and versions (`docs/spec/13-vaults.md` §11); every write names the content hash it is based
  on and files are also readable as `moniki://vault/<vault id>/<path>`.
- Vaults in the tree: when vaults are enabled, the left tree shows the collapsible areas SPACES and VAULTS (names untranslated); vault folders and files are created, renamed, moved and deleted inline, and a file opens at `/t/<tenant>/v/<vault id>/<node id>` as an editable wiki-style page (`docs/spec/13-vaults.md`): the file stays Markdown, untouched text keeps its bytes, changes autosave 1.5 s after the last keystroke, "View Markdown" shows the stored source verbatim, and readers or protected folders open read-only. The frontmatter shows as a properties row (chips for simple values, text for complex YAML; an edit rewrites only that property's line), typing `[[` suggests the vault's files and writes the shortest unique form, broken links offer to create their target, pasted or dropped images become attachments in the same folder (`![[name]]`, a free name on a clash), the page bar's "Versions" panel lists stored versions with author and source, diffs two of them and restores one as a new version, and a collapsed backlinks section closes the document when files link here. Documents and the tree stay live: an event stream (server-sent events, access re-checked for every event, never file content) pushes created, renamed, moved, deleted and changed notes to everyone who may read the vault; a clean editor adopts the foreign text (changed blocks flash, the page bar names the new author), a dirty editor merges per block — different blocks merge and save on their own, a block both changed keeps the stored text with the own text marked above it offering "Use mine" and "Discard" — and a file deleted underneath an open document offers "Restore" and "Copy my text"; the MCP tools keep the strict rule that a conflict writes nothing.
- Transfers across the divider: drag a page, chapter or book onto a vault row, or a vault file onto a space, project, book or chapter row (vault folders do not go into the wiki); valid targets show the dashed outline, the hovered row highlights, and a chip with icon and name follows the pointer. Dropping opens a dialog with Copy (preselected, Enter) and Move — Move only when you may delete the source — plus a short list of what the transfer does not carry over (e.g. inline comments, two-column blocks, merged table cells). A vault file becomes a draft wiki page (title from its first heading, else its file name), a page becomes a `.md` file in the vault, and an optional sub-page tree goes into a folder named after the page. The new object opens selected and a toast offers Undo for 10 s; without a mouse, the row menu's "Copy or move to …" opens a target picker with the same dialog.
- Vaults in Settings (`Settings > Vaults`, tenant admins only): a switch turns vaults on and off
  for the tenant — off keeps all files and only takes away agent access. While on: create and
  rename vaults, grant users and groups admin, editor or reader per vault, import a ZIP or a
  browser-picked folder through a check pass with skip/replace/keep-both choice, export a vault
  as ZIP, and restore or purge from the vault trash.
- Backup and restore (`docs/spec/11-backup-restore.md`, `help/*/08-backup.md`): Settings
  offers downloading an archive of every administered scope — instance, tenant, space,
  project, book or a single vault — and restoring one through an upload with replacement
  preview, typed confirmation and an automatic pre-restore backup. Since format version 2
  archives carry vaults completely (folders, files, versions, attachments, roles and trash)
  and store Markdown files human-readable as `.md` at their real folder paths with adjacent
  JSON metadata; an archive without vault data never deletes existing vaults, and the
  tenant's vault switch travels inside tenant archives so it survives a restore.
- Delivery: Docker image, [`compose.yaml`](compose.yaml), Unraid template, admin docs.

Planned (specified, not implemented yet):

- Live collaboration in the editor UI (the server side is implemented).
- Links between all hierarchy levels and to headings, stable through rename/move,
  backlinks; full-text search and quick search (`docs/spec/05-links-search.md`).
- Page comments and inline comments; version history (`docs/spec/04-editor-collaboration.md`).
- Markdown export (ZIP with attachments) and Markdown/Obsidian, Confluence and
  Wiki.js import (`docs/spec/08-export-import.md`).
- Bundled language packs for German, Spanish and French (`docs/spec/07-i18n-addons.md`).
- S3 attachment storage (`STORAGE=s3` is recognised but aborts startup).

## Quick start (Docker)

The image is `ghcr.io/monswyk/moniki:<version>`, where `<version>` is a release
version such as `0.1.30` (tags `v*.*.*` publish `<version>`). Moniki needs an
existing PostgreSQL (≥ 15). A minimal compose file against your own database:

```yaml
services:
  moniki:
    image: ghcr.io/monswyk/moniki:0.1.30
    restart: unless-stopped
    environment:
      DATABASE_URL: postgres://moniki:***@dbhost:5432/moniki
      BASE_URL: https://wiki.example.com
      SECRET_KEY: <at least 32 characters, e.g. openssl rand -hex 32>
      MONIKI_ADMIN_EMAIL: admin@example.com
      MONIKI_ADMIN_PASSWORD: <at least 12 characters>
    ports:
      - '3000:3000'
    volumes:
      - ./data:/data
```

Notes:

- The container runs as UID 1000. The host directory mounted as `/data` must be
  writable by UID 1000 before the first start, e.g. `chown -R 1000:1000 ./data`.
- On first start Moniki creates the database if it does not exist (the connecting
  role needs `LOGIN CREATEDB`) and then runs migrations.
- `MONIKI_ADMIN_EMAIL` and `MONIKI_ADMIN_PASSWORD` are set only together and only
  while the database is empty; they create the first admin. Remove them afterwards.
- Open `http://localhost:3000` (or your `BASE_URL`) and log in.

The repository's [`compose.yaml`](compose.yaml) is the full reference: it starts
Moniki together with a `postgres:15` service and is configured through
[`.env.example`](.env.example). The step-by-step guide for admins is
[`docs/admin/installation.md`](docs/admin/installation.md).

## Unraid

[`unraid/moniki.xml`](unraid/moniki.xml) is a ready-made app template. It maps the
web port and `/data`, and asks for `BASE_URL`, `SECRET_KEY` and optionally the
initial admin. With its default `DATABASE_URL=sqlite:/data/moniki.db` everything
lives on the mapped share; set `DATABASE_URL` to `postgres://…` to use an external
database (recommended — PostgreSQL is the operated and tested dialect). Live
collaboration uses WebSockets under `/collab` on the same port; a reverse proxy
must forward them.

## Configuration

All configuration is environment variables. Required:

| Variable       | Description                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL` | Database connection string, e.g. `postgres://user:***@host:5432/moniki` (`postgresql://` accepted too). |
| `BASE_URL`     | Public URL of this instance, e.g. `https://wiki.example.com`.                                           |
| `SECRET_KEY`   | Signing secret for sessions and tokens, at least 32 characters (`openssl rand -hex 32`).                |

Every other variable — `PORT`, `LOG_LEVEL`, `DATA_DIR`, `STORAGE`, `MAX_UPLOAD_MB`,
`MCP_ENABLED`, `MONIKI_LANGUAGES`, the admin bootstrap pair and the compose-only
variables — is documented one-per-block in [`.env.example`](.env.example) and
explained in [`docs/admin/configuration.md`](docs/admin/configuration.md).

## Health endpoints

- `GET /healthz` — liveness; answers `{ "status": "ok", "version": …, "commit": … }`.
- `GET /readyz` — readiness; executes a `select 1` against the database and returns
  `503` if it fails.

## Languages

The UI core is English (`locales/en`, enforced by an i18n check in the gate).
Language packs for German, Spanish and French are specified as installable add-ons
and are activated at start with `MONIKI_LANGUAGES=de,es,fr`; the pack bundles
themselves are _planned_ (see `docs/spec/07-i18n-addons.md`).

## Voice-to-text

With `STT_URL`/`STT_MODEL` configured (see `docs/admin/configuration.md`), the
editor toolbar shows a microphone button: click to start, click to stop (or
wait for the `STT_MAX_SECONDS` cap), press Esc to discard. The recording goes
to the configured OpenAI-compatible endpoint and the transcript is inserted at
the cursor as a single undoable plain-text edit. The button only appears on
pages the user can edit. The browser hands out microphone access only over
HTTPS or on localhost — a plain-HTTP deployment simply never shows the
button.

## Development

Requires Node.js >= 24.

```bash
npm ci
npm run dev       # server on PORT (default 3000), reload on change
npm run dev:web   # Vite dev server for the React SPA
npm run gate      # format check, lint, i18n check, license check, typecheck, tests
```

`npm run gate` loads no environment itself, and the database tests need a real
PostgreSQL: export `DATABASE_URL` pointing to a throwaway database before running it.
The binding specification lives in [`docs/spec/`](docs/spec/00-overview.md);
the development log in [`docs/development.md`](docs/development.md).

Releases: pushing a tag `v*.*.*` triggers [`.github/workflows/images.yml`](.github/workflows/images.yml),
which builds the Dockerfile and pushes `ghcr.io/monswyk/moniki:<version>`. Tags are
created only from release-ready `main`.

## License

Moniki is licensed under the [AGPL-3.0-only](LICENSE) (GNU Affero General
Public License, version 3 only). You may use, study, share and change it —
and you must offer the source of a modified version to the users who interact
with it over a network (section 13). The footer link of every instance points
at its source; operators of modified versions set it with `SOURCE_URL`.
Versions up to and including 0.2.14 were published under MIT; see
[NOTICE.md](NOTICE.md).

BPMN rendering uses bpmn-js, provided under the bpmn.io license (MIT text
plus one condition): the bpmn.io watermark and link shown inside rendered
diagrams stay unchanged, fully visible and not overlapped — no Moniki style
may hide or restyle it in any theme or width (see the `LICENSE` file of the
bpmn-js package). NOTICE.md grants the matching additional permission under
section 7 of the AGPL. The license texts of all production dependencies are
generated into `dist/web/licenses.txt` and served at `/licenses.txt`.
