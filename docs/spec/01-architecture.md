# Architecture

## Stack
| Layer | Choice |
|---|---|
| Language | TypeScript strict everywhere, ES modules |
| Runtime | Node.js LTS (≥ 24), one process |
| HTTP | Fastify; `@fastify/static`, `@fastify/cookie`, `@fastify/websocket` |
| Validation | Zod (schemas shared by REST, MCP and web) |
| DB | Kysely; product-independent standard SQL. Operation and tests: PostgreSQL (see Database below) |
| Collaboration | Yjs + Hocuspocus server (MIT), mounted at `/collab` in the same process |
| Web | React + Vite SPA, served by Fastify from `dist/web` |
| Editor | TipTap (MIT core and MIT extensions only) on ProseMirror |
| Drag & drop | dnd-kit (tree, lists); ProseMirror drag handles (blocks) |
| i18n | i18next (server and web) |
| Tests | Vitest; Playwright for a few end-to-end smoke tests |
| Lint/format | oxlint, Prettier |
| Logging | pino, JSON to stdout |

## Database
- Product-independent standard SQL (portable SQL rules in `02-data-model.md`). Operation and tests: PostgreSQL. Further databases via additional dialect adapters (currently shipped: `pg`, `mysql2`, `better-sqlite3`).
- On first start Moniki creates the database if it does not exist (role needs LOGIN CREATEDB), then runs migrations.

## Repository layout
- `src/server/` Fastify app: `app.ts` (build app, used by tests), `main.ts` (start), `config.ts` (env, Zod), `version.ts` (version + commit), `db/` (dialect factory, `migrations/`, `repositories/`), `services/` (one folder per domain), `http/` (REST routes generated from services, auth middleware), `auth/`, `collab/`, `mcp/`, `search/` (adapters per dialect), `storage/` (fs, s3), `addons/` (language pack loader)
- `src/web/` React app (pages, components, editor, i18n)
- `src/shared/` code used by server and web: editor schema, markdown converter, zod schemas, types
- `locales/en/` English source strings (core)
- `addons/lang-de|es|fr/` language packs
- `tests/` tests mirroring `src/`; `scripts/` gate helpers (check-i18n, …)
- `docs/` spec/, rules/, admin/, user/, development.md
- `unraid/moniki.xml`, `compose.yaml`, `Dockerfile`, `.env.example`

## Service layer
Every business function is a service definition:
```ts
defineService({
  name: 'pages.create',
  description: 'Create a page …',   // English, also the MCP tool description
  input: z.object({ /* … */ }),
  output: z.object({ /* … */ }),
  permission: { action: 'edit', object: (input) => ({ type: 'chapter', id: input.chapterId }) },
  http: { method: 'POST', path: '/api/pages' },
  mcp: { tool: 'create_page' },
  handler: async (ctx, input) => { /* ctx: tenantId, user, db, logger, t() */ },
})
```
- REST routes and MCP tools are generated from the same registry. A test fails if a service has `http` but no `mcp`, except services marked `mcp: false` with a reason (e.g. login).
- Handlers never read the request directly; they get a context with `tenantId` and `user`.

## Configuration (environment)
| Variable | Purpose |
|---|---|
| `DATABASE_URL` | `postgres://…` (operation and tests); `mysql://…`, `sqlite:/data/moniki.db` via their dialect adapters |
| `BASE_URL` | public URL |
| `SECRET_KEY` | ≥ 32 chars, signs sessions/tokens |
| `STORAGE` | `fs` (default, `/data/files`) or `s3` (+ `S3_*` variables) |
| `MCP_ENABLED` | `true`/`false` |
| `MONIKI_LANGUAGES` | e.g. `de,es,fr` – activate bundled language packs at start |
| `MONIKI_ADMIN_EMAIL`, `MONIKI_ADMIN_PASSWORD` | first instance admin (only if no user exists) |
| `PORT` | default 3000 |
| `LOG_LEVEL` | default `info` |
Missing required values: start aborts with a clear English message.

## Endpoints (infrastructure)
- `GET /healthz` → `{status, version, commit}`
- `GET /readyz` → 200 if DB reachable, else 503

## About
- The settings page "About" (screens `About.dc.html` / `AboutLight.dc.html`, approved 27.12.2026): version and stack are visible to every signed-in user.
- Instance values — Node.js version, database, memory, uptime — and the MCP state tile are shown to instance admins only.
- Stack versions are collected at build time (like `src/server/version.ts`), never typed by hand.

## Delivery
- Docker image `ghcr.io/monswyk/moniki:<version>` and `latest`, multi-stage, non-root, Node slim, amd64 + arm64, < 250 MB.
- `compose.yaml`: service `moniki` + `postgres:15`, volume for `/data`, values from `.env`.
- `unraid/moniki.xml`: Unraid template (port, `/data` path, env variables, icon).
- Build: `.github/workflows/images.yml` on tag `v*.*.*`, self-hosted runner hanseat, image `ghcr.io/monswyk/moniki:<version>`; no GitHub-hosted CI. Tests run locally via `npm run gate`.
- Reverse proxy must forward WebSockets for `/collab`.

## Versioning
- SemVer in `package.json`, start `0.1.0`. Each code card bumps the patch version (rule o).
- Tag `v<version>` on `main` after a card chain; only Torsten sets tags.
- Version and short commit SHA are embedded at build (`src/server/version.ts`, env `MONIKI_COMMIT` in the image build). The UI footer shows the version only (`Moniki <version>`, card U13); the commit SHA appears in `/healthz` and MCP `serverInfo`.

## Resource targets
Target < 250 MB RSS; acceptance ≤ 512 MB with 20 open editor sessions. Unload idle Yjs documents. No in-memory caches without a size limit.
