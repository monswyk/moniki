# Moniki

Moniki is a self-hosted lightweight wiki for **people and AI agents together**. It gives
every page a WYSIWYG editor, keeps a strict hierarchy, runs multi-user and multi-tenant on
one instance, and ships a built-in MCP server so AI agents can read and write the same
content through a documented API. It runs as a single small Node process and is operated
and tested with PostgreSQL. Moniki is free software under the AGPL-3.0 license.

**The core idea: one system, two audiences.** Spaces hold the human wiki — a navigation
tree of `Space → Project → Book → Chapter → Page`. Vaults hold Markdown files for AI
agents: documentation, memory, rules. People see and edit those files as normal pages,
agents work on them path-based like in a folder, and every change stays visible on both
sides. A tenant is one organization; one instance serves many tenants.

![The page screen: navigation tree on the left, the editor in the middle, page bar on top](docs/images/page-screen.png)

## Contents

- [1. Install Moniki](#1-install-moniki) — requirements, Docker Compose, Unraid, first
  admin, reverse proxy, configuration, update, backup, health, start problems
- [2. Use Moniki](#2-use-moniki) — the first day: sign in, structure, writing, publishing,
  versions, collaboration, diagrams, permissions, vaults, appearance, API and MCP, backup,
  shortcuts
- [Planned features](#planned-features) · [Contributing](#contributing) ·
  [License](#license)

# 1. Install Moniki

## Requirements

- A Linux host with Docker and Docker Compose (or an Unraid server), or any host with
  Node.js ≥ 24 if you run the source directly.
- PostgreSQL ≥ 15, reachable from the container. On first start Moniki creates its
  database when it does not exist (the connecting role needs `LOGIN CREATEDB`) and then
  runs all migrations — forward-only, never down.
- A public URL for the instance (HTTPS through a reverse proxy is strongly recommended;
  the browser only grants microphone access over HTTPS).

## Docker Compose, step by step

1. Create a deployment folder and put `compose.yaml` and `.env` in it:
   `mkdir moniki && cd moniki`

2. Create `compose.yaml`. This is the complete, working example (it also starts the
   database container):

   ```yaml
   name: moniki

   services:
     moniki:
       image: ghcr.io/monswyk/moniki:<version>
       restart: unless-stopped
       env_file: .env
       ports:
         - '3000:3000'
       volumes:
         - ./data:/data
         # Optional read-only folder copy of vaults (spec 13 §9): map a share and
         # set VAULT_MIRROR_DIR=/vault-mirror in .env — see docs/admin/configuration.md
         # - ./vault-mirror:/vault-mirror
       depends_on:
         postgres:
           condition: service_healthy

     postgres:
       image: postgres:15
       restart: unless-stopped
       environment:
         POSTGRES_USER: moniki
         POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required in .env}
         POSTGRES_DB: moniki
       volumes:
         - ./pgdata:/var/lib/postgresql/data
       healthcheck:
         test: ['CMD-SHELL', 'pg_isready -U moniki -d moniki']
         interval: 5s
         timeout: 3s
         retries: 12
   ```

   `<version>` is a release version such as `0.2.40`; see the
   [releases page](https://github.com/monswyk/moniki/releases) for the current one. Every
   `v*.*.*` tag publishes the matching image.

3. Create `.env` with the required values:

   ```bash
   POSTGRES_PASSWORD=<database password>
   DATABASE_URL=postgres://moniki:***@postgres:5432/moniki
   BASE_URL=https://wiki.example.com
   SECRET_KEY=<at least 32 characters, e.g. openssl rand -hex 32>
   MONIKI_ADMIN_EMAIL=admin@example.com
   MONIKI_ADMIN_PASSWORD=<at least 12 characters>
   ```

   The full variable list with defaults is in [`.env.example`](.env.example).

4. Create the data directory with the ownership the container needs **before** the first
   start. The image runs as uid 1000; Docker would create a missing `./data` as `root`
   and the container would crash-loop with `unable to open database file` (as root):

   ```bash
   install -d -o 1000 -g 1000 data
   ```

5. Start it and check:

   ```bash
   docker compose up -d
   curl http://localhost:3000/healthz   # -> {"status":"ok", ...}
   ```

6. Open `http://localhost:3000` (or your `BASE_URL`) and sign in with the admin pair from
   step 3. Remove `MONIKI_ADMIN_EMAIL` and `MONIKI_ADMIN_PASSWORD` from `.env` afterwards
   and restart — they are read only while the database is still empty.

The repository's [`compose.yaml`](compose.yaml) is the reference deployment (same file as
the example, image tag via `MONIKI_VERSION`); the admin guide with the same steps is
[`docs/admin/installation.md`](docs/admin/installation.md).

## Unraid

[`unraid/moniki.xml`](unraid/moniki.xml) is a ready-made app template. Copy it to
`/boot/config/plugins/dockerMan/templates-user/`, then Docker → Add New Container → pick
_Moniki_. Keep the `/data` mapping (the mapped folder must be writable by uid 1000:
`chown -R 1000:1000 /mnt/user/appdata/moniki`), fill in `BASE_URL` and `SECRET_KEY`, and
optionally the admin pair. The template defaults to `sqlite:/data/moniki.db` so one
container holds everything; point `DATABASE_URL` at a PostgreSQL server for real
operation — only PostgreSQL is tested. Details:
[`docs/admin/installation.md`](docs/admin/installation.md#unraid-template).

## First start and first admin

On first start Moniki creates the database, runs the migrations and — while the database
is empty and `MONIKI_ADMIN_EMAIL` plus `MONIKI_ADMIN_PASSWORD` are set together — creates
the first instance admin. That account signs in at the web UI, creates a tenant (or uses
the seeded one) and invites further users. Remove the admin pair after the first login.

## Reverse proxy

Terminate TLS in front of Moniki and set `BASE_URL` to the public URL. The proxy **must
forward WebSockets for `/collab`** (live collaboration and vault updates run on the same
port as the web UI), and long-lived connections need a generous read timeout. An nginx
example and the exact headers:
[`docs/admin/installation.md`](docs/admin/installation.md#reverse-proxy).

## Required settings

Everything is configured through environment variables. Only three are required:

| Variable       | Description                                                     |
| -------------- | --------------------------------------------------------------- |
| `DATABASE_URL` | Connection string, e.g. `postgres://user:***@host:5432/moniki`. |
| `BASE_URL`     | Public URL of this instance, e.g. `https://wiki.example.com`.   |
| `SECRET_KEY`   | Signing secret for sessions and tokens, at least 32 characters. |

Everything else is optional and documented one-per-line in
[`.env.example`](.env.example) and explained in
[`docs/admin/configuration.md`](docs/admin/configuration.md) — including
`VAULT_MIRROR_DIR`, which turns on the read-only folder copy of vaults (a plain `.md`
mirror of selected vaults on a mounted share), `STT_URL` for voice-to-text and `MONIKI_LANGUAGES`.

## Update to a new version

Set the image to the new release version and recreate the container; migrations run
automatically on start and are forward-only:

```bash
docker compose pull
docker compose up -d
```

If you pinned the version in `.env` (`MONIKI_VERSION`), edit it first. There are no
downgrade migrations — restore a backup instead.

## Backup

Settings → **Backup** downloads a ZIP archive of every scope you administer (instance,
tenant, space, project, book or a single vault) and restores one through an upload with a
replacement preview, a typed confirmation and an automatic pre-restore backup. Archives
from version 0.2.42 on carry vaults completely (files, versions, attachments, roles). How
archives are structured and what they never contain:
[`docs/admin/installation.md`](docs/admin/installation.md#backup) and the in-app help
[`help/en/08-backup.md`](help/en/08-backup.md). Also back up the database itself with
`pg_dump` if your policy needs point-in-time recovery.

## Health endpoints

- `GET /healthz` — liveness; answers `{ "status": "ok", "version": …, "commit": … }`.
- `GET /readyz` — readiness; runs a `select 1` against the database and returns `503` if
  it fails.

## Typical start problems

| Symptom                                        | Cause and fix                                                                                               |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Crash loop with `unable to open database file` | `/data` not writable by uid 1000 — create it: `install -d -o 1000 -g 1000 data`.                            |
| Startup aborts mentioning `SECRET_KEY`         | `SECRET_KEY` missing or shorter than 32 characters — `openssl rand -hex 32`.                                |
| Admin bootstrap refused                        | `MONIKI_ADMIN_EMAIL`/`MONIKI_ADMIN_PASSWORD` must be set **together** and only while the database is empty. |
| `readyz` returns 503                           | `DATABASE_URL` wrong or the database unreachable from the container.                                        |
| Login works, but the editor never syncs        | The reverse proxy does not forward WebSockets for `/collab` — see the proxy section.                        |
| `Folder copy` switch missing or erroring       | `VAULT_MIRROR_DIR` unset, not absolute, or the mounted folder is not writable by uid 1000.                  |

# 2. Use Moniki

This walkthrough follows your first day: sign in, build the structure, write and publish
your first page, then open the vaults for AI agents. Each section points to the in-app
help page (also on GitHub under [`help/en/`](help/en)) with the full details.

## Sign in and choose a tenant

Open the web UI and sign in with your account. After the first sign-in you land on
**Select a tenant** — pick the organization you want to work in; the top bar switches
between tenants at any time. If you are the instance admin from the install step and no
tenant exists yet: create one in Settings → **Tenants** and invite your colleagues.
Details: [`help/en/01-getting-started.md`](help/en/01-getting-started.md).

## Spaces and Vaults

The left tree has two areas. **Spaces** is the human wiki: spaces, projects, books,
chapters and pages. **Vaults** (if enabled) holds the Markdown files that AI agents work
on; every file opens as a normal page for people, and every page edit is a plain Markdown
write for agents. Both areas live side by side behind one divider — you can move content
across it.

![The tree with the Spaces area above and the Vaults area below the divider](docs/images/tree-spaces-vaults.png)

Details: [`help/en/02-structure.md`](help/en/02-structure.md) and
[`docs/spec/13-vaults.md`](docs/spec/13-vaults.md).

## Build the structure in the tree

Create a space, then nest projects, books, chapters and pages with the **+** buttons of
each row or the context menu. Rows rename inline (double-click), move by drag & drop and
offer **Move** with a target picker in the context menu; a mistaken move shows **Undo** in
the toast for 10 seconds.

## Write a page

Click a page and start typing in the editor. The floating toolbar formats the selection;
the slash menu opens when you type `/` on an empty line and offers the block types:
headings, bullet and task lists, quotes, tables (with column resize and merged cells),
code blocks with syntax highlighting, images and files (paste or drop, with resize and
caption) and diagrams. Markdown shortcuts (`#`, `-`, `[]`, `` ` ``) work as you type.

![The slash menu on an empty line, listing the insertable block types](docs/images/slash-menu.png)

Details: [`help/en/03-editing.md`](help/en/03-editing.md).

## Move blocks

Every block shows a grip handle on hover. Drag it to the new position; on touch, press
and hold a block for 3 seconds to grab it as a tile. With the keyboard, `Alt`+`Shift`+`Up`
or `Down` moves the current top-level block. Undo with `Ctrl`/`Cmd`+`Z` heals any mistake.
Details: [`help/en/04-moving-objects.md`](help/en/04-moving-objects.md).

## Publish and unpublish

Edits stay a **Draft** until you publish them — readers with read-only access see only
the published version. Use the publish control in the page bar (it reads **Draft**, then
**Published**); after a change it becomes **Publish changes**. Clicking the
**Published** switch again hides the page from readers. Details: [`help/en/06-versions-publish.md`](help/en/06-versions-publish.md).

## Versions

Every publish stores a version. **Versions** in the page bar lists them with author and
time, diffs any two and restores one as a new version ("**Restore this version**") —
nothing is ever overwritten.

![The Versions panel listing stored versions with author and time, with diff and restore](docs/images/versions.png)

Details: [`help/en/06-versions-publish.md`](help/en/06-versions-publish.md).

## Work together

Open the same page twice and watch it sync live: remote cursors, per-block presence and
immediate updates over the `/collab` WebSocket. Readers open published pages read-only,
even while others edit. A second account is the fastest way to see it — invite a test
user in Settings → Users. Details: [`help/en/07-collaboration.md`](help/en/07-collaboration.md).

## Diagrams and voice-to-text

Insert **Mermaid** or **BPMN** diagrams from the slash menu; they render inline and stay
editable as source. With `STT_URL` configured (see
[`docs/admin/configuration.md`](docs/admin/configuration.md)), a microphone button appears
in the toolbar: click to start, click to stop, `Esc` to discard; the transcript lands at
the cursor as one undoable edit. The button needs HTTPS (or localhost).
Details: [`help/en/05-diagrams-voice.md`](help/en/05-diagrams-voice.md).

## Users, groups and permissions

Settings → **Users and groups**: the **Users** tab invites people (**Invite user**, as
**Member** or **Tenant admin**), the **Groups** tab collects them in groups (**Create
group**). Object roles (reader, editor, admin): in the web UI you grant them on vaults via
**Manage access** (Settings → Vaults); grants for spaces, projects and books (chapters and
pages inherit from their book) go through the API or the MCP tools `list_permissions`,
`set_permission` and `remove_permission`. The effective role of a node is the most specific
grant on its path. Marking a book public (`is_public`, books API) lets signed-out visitors
read its published pages. Details: [`help/en/10-api-mcp.md`](help/en/10-api-mcp.md).

## Vaults: the wiki for your AI agents

Turn vaults on per tenant in **Settings → Vaults** (tenant admins only). From there:

- **New vault** creates an empty vault; **Import folder** fills one from a ZIP export or
  a browser-picked folder (an Obsidian vault works directly). A check pass first lists
  name clashes and broken links; you then choose what happens to existing files —
  **Keep both**, **Replace them** or **Keep the existing ones** — and the import runs as
  a job with progress. **Export** writes the vault back to a ZIP.
- **Edit files like pages**: click a file in the VAULTS area and write; autosave keeps
  the Markdown byte-identical where you changed nothing. **View Markdown** shows the
  stored source. Frontmatter shows as properties, `[[` links suggest files, pasted images
  become attachments in the same folder, and the page bar's **Versions** panel works the
  same as on wiki pages.

  ![A vault document: properties from frontmatter, wiki links and the Markdown-backed editor](docs/images/vault-document.png)

- **Protected folders**: mark a folder protected and everyone except vault admins reads
  it without writing.
- **Agent users and rights**: agents are users too — create an own user for every agent,
  give it a token under **MCP and API**, and grant it reader, editor or admin on single
  vaults in **Manage access**.
- **Move content across the divider**: drag a wiki page (or chapter or book) onto a vault
  row, or a vault file onto a space row. The dialog asks **Copy** (preselected) or
  **Move** and lists what is not carried over; **Undo** appears in the toast. Without a
  mouse use the row menu's **Copy or move to …**.
- **Folder copy** (instance level): with `VAULT_MIRROR_DIR` set, an instance admin can
  switch on a read-only mirror per vault — Moniki writes every file as plain `.md` into
  `<VAULT_MIRROR_DIR>/<tenant key>/<vault name>/` on a mounted share, one direction only,
  database to folder.

Agents get path-based MCP tools — list, read, write, exact-text edit, append, mkdir,
move, delete/restore, search, backlinks and versions — and conflict-safe writes: a write
must name the content hash it is based on, otherwise nothing is written.
Details: [`docs/spec/13-vaults.md`](docs/spec/13-vaults.md).

## Themes, fonts and language

Settings → **Appearance** switches between the dark and light theme (or follows the
system), **Fonts** picks the type pairing, **Language** chooses the UI language. The UI
core is English; German, Spanish and French ship as installable language add-ons
(`addons/`) that an operator activates at start with `MONIKI_LANGUAGES`
([`docs/admin/configuration.md`](docs/admin/configuration.md)).

![The page screen in the light theme](docs/images/page-screen-light.png)

Details: [`help/en/09-account-appearance.md`](help/en/09-account-appearance.md).

## API tokens and AI clients

Settings → **MCP and API** is the one place for machine access:

- **Create token** issues an API token (shown once) that authenticates both the REST API
  and the MCP endpoint `POST /mcp` as its owner; a tenant switch limits MCP for everyone
  in that tenant.
- **Claude Desktop**: the page offers the ready-made desktop extension as a download —
  install it, paste your token, done.
- **Claude Code and every other MCP client**: add the URL
  `https://your-instance/mcp` with header `Authorization: Bearer <token>` as a remote
  (Streamable HTTP) MCP server.
- The MCP tools cover the whole service layer — hierarchy, pages, attachments — plus
  the vault file tools listed above.

![Settings → MCP and API: the MCP switch, token list and client setup downloads](docs/images/mcp-and-api.png)

Details: [`docs/admin/configuration.md`](docs/admin/configuration.md#connect-an-mcp-client)
and [`help/en/10-api-mcp.md`](help/en/10-api-mcp.md).

## Backup and restore from inside the app

Settings → **Backup** exports the scope you pick (instance, tenant, space, project, book,
vault) as a ZIP and restores an archive with replacement preview, typed confirmation and
an automatic pre-restore backup. Details: the [install part's backup
section](#backup) and [`help/en/08-backup.md`](help/en/08-backup.md).

## Keyboard shortcuts

Editing, tree navigation and the dialog shortcuts are listed in
[`help/en/11-shortcuts.md`](help/en/11-shortcuts.md) — the essentials: `/` opens the block
menu on an empty line, `?` opens the help, `F2` renames the selected tree row,
`Alt`+`Shift`+`Up`/`Down` moves a block, `Ctrl`/`Cmd`+`Z` undoes, `Esc` cancels, and the
moon button in the top bar switches light and dark.

# Planned features

Specified in [`docs/spec/`](docs/spec/00-overview.md), not built yet:

- Full-text search UI and quick search ([`docs/spec/05-links-search.md`](docs/spec/05-links-search.md)).
- Page comments and inline comments ([`docs/spec/04-editor-collaboration.md`](docs/spec/04-editor-collaboration.md)).
- Markdown export (ZIP with attachments) and Confluence and Wiki.js import
  ([`docs/spec/08-export-import.md`](docs/spec/08-export-import.md)).
- Bundled language pack builds for German, Spanish and French
  ([`docs/spec/07-i18n-addons.md`](docs/spec/07-i18n-addons.md)).
- S3 attachment storage (`STORAGE=s3` is recognised but aborts startup).

# Contributing

Set up, gate and release workflow: [`CONTRIBUTING.md`](CONTRIBUTING.md). The binding
specification lives in [`docs/spec/`](docs/spec/00-overview.md), the development log in
[`docs/development.md`](docs/development.md).

# License

Moniki is licensed under the [AGPL-3.0-only](LICENSE) (GNU Affero General Public
License, version 3 only). You may use, study, share and change it — and you must offer
the source of a modified version to the users who interact with it over a network
(section 13). The footer link of every instance points at its source; operators of
modified versions set it with `SOURCE_URL`. Versions up to and including 0.2.14 were
published under MIT; see [`NOTICE.md`](NOTICE.md).

BPMN rendering uses bpmn-js, provided under the bpmn.io license (MIT text plus one
condition): the bpmn.io watermark and link shown inside rendered diagrams stay unchanged,
fully visible and not overlapped — no Moniki style may hide or restyle it in any theme or
width. [`NOTICE.md`](NOTICE.md) grants the matching additional permission under section 7
of the AGPL. The license texts of all production dependencies are generated into
`dist/web/licenses.txt` and served at `/licenses.txt`.
