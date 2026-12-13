# Moniki – Development log

One entry per card (rule p), newest last.

## 2026-12-12 — Moniki 01: Skeleton – package.json, TypeScript, oxlint, Prettier, Vitest, gate, /healthz

- Added npm project (`fastify`; dev: typescript, @types/node, vitest, oxlint, prettier, tsx), tsconfig base/server/root, Prettier, oxlint, editorconfig, gitignore, README, `eol=lf` in .gitattributes.
- Code: `src/server/version.ts` (package.json version + `MONIKI_COMMIT`), `app.ts` (`buildApp()` with `GET /healthz`), `main.ts` (PORT default 3000, host 0.0.0.0), test `tests/server/healthz.test.ts` via `fastify.inject`.
- `npm run gate` = format:check → lint → typecheck → test (stops at first failure); version stays 0.1.0 (card grants exception to rule o).
- Decisions: tsconfig.json is the noEmit check config for src+tests (no project references); `dist/server` is the compiled output root (contains `server/` tree); version.ts walks up to the moniki package.json so src and dist layouts both work; `.prettierignore` added, docs/ excluded from Prettier (specs are committed verbatim).
- Open: config module (card 02), web tsconfig, i18n gate check; npm may block esbuild postinstall via allowScripts (runtime works without it).

## 2026-12-12 — Moniki 02: Configuration module (env, Zod) and JSON logging (pino)

- Added `src/server/config.ts` (`loadConfig(env)` parses with Zod v4, returns typed frozen `AppConfig`; `ConfigError` carries one English line per problem, variable name + reason, never values), `.env.example`, `docs/admin/configuration.md`.
- Added `src/server/logger.ts` (pino JSON on stdout, level from config, redacts `req.headers.authorization`, `req.headers.cookie`, `*.password`, `*.token`); `buildApp(config)` passes it via `loggerInstance`; `main.ts` prints ConfigError lines to stderr and exits 1; listen port now comes from config.
- New dependencies: `zod@4.6.7` (MIT), `pino@10.4.0` (MIT, the version fastify already resolves). Version bumped to 0.1.1 (rule o).
- Tests: `config.test.ts` (33), `logger.test.ts` (3), `main.test.ts` (runs main.ts as child process: exit 1 + stderr lines, secret canaries absent); `healthz.test.ts` adapted to the new `buildApp(config)` signature (card-mandated change).
- Decisions: blank values count as unset; STORAGE/MCP_ENABLED/LOG_LEVEL values are case-folded; language codes lower-cased; `*.password`/`*.token` follow pino wildcard semantics (one nesting level); admin pair is all-or-nothing.
- Open: oxlint `--deny-warnings` (suggested in card 01 review) not applied — outside this card's scope.

## 2026-12-12 — Moniki 03: Database factory (PostgreSQL, MySQL/MariaDB, SQLite) and /readyz

- Added `src/server/db/`: `dialect.ts` (`parseDatabaseUrl` for `postgres(ql)://`, `mysql://`, `mariadb://`, `sqlite:<path>`, `sqlite::memory:`; errors name the scheme, never credentials), `index.ts` (`createDb(config)` → `{ db: Kysely<Database>, kind, destroy() }`, idempotent; pg Pool max 10, mysql2 max 10 `utf8mb4`/`timezone 'Z'`, better-sqlite3 pragmas WAL/`foreign_keys=ON`/`busy_timeout=5000`), `schema.ts` (empty `Database` until migrations), `util.ts` (`newId()` UUIDv7, `nowMs()`).
- `buildApp(config, deps?)` creates the DB or uses an injected `deps.db` (tests) and closes it on `onClose`; `GET /readyz` runs `select 1` via Kysely `sql` → 200 `{status:'ready'}` or 503 `{status:'unavailable'}` (error logged, never in the body).
- New dependencies: `kysely@0.29.9`, `pg@8.23.1`, `mysql2@3.26.6`, `better-sqlite3@13.2.0` (prebuilt binary loads — smoke-tested), `uuid@14.0.3`, dev `@types/pg` + `@types/better-sqlite3` — all MIT. Version bumped to 0.1.2 (rule o).
- Tests: `dialect.test.ts` (14: all URL forms + invalid schemes), `database.test.ts` (5: kinds, idempotent destroy, pragmas, UUIDv7 order, `nowMs`), `readyz.test.ts` (2: 200 on `sqlite::memory:`, 503 after `destroy()`, no details in body); gate green 59/59.
- Decisions: `mariadb://` is rewritten to `mysql://` (mysql2 only understands its own scheme); dialect connection providers refuse after `destroy()` so /readyz cannot resurrect a closed DB; SQLite files open lazily.
- Open: migration runner and tenant-scoped repository helpers (card 04).

## 2026-12-13 — Moniki 04: Migration runner, migration 0001 (identity tables), tenant-scoped repository helper

- Added `src/server/db/migrate.ts`: Kysely `Migrator` over a static, imported migration list (no file-system scan, so it works in the compiled `dist/server` image); `migrateToLatest(db, opts)` logs each applied migration and throws `migration "<name>" failed: ...` on error; `buildApp` runs it in an `onReady` hook (covers `listen()` and `inject()` alike), skippable via `deps.migrate === false`.
- Added `src/server/db/columns.ts` (`id` varchar(36), `ts` bigint, `bool` boolean, dialect-aware `blob` → bytea/longblob/blob, `commonColumns` for the six common columns). The dialect reaches the helpers through a module-level `setColumnDialect(kind)` set by `migrateToLatest` before running — Kysely 0.29 exposes no runtime dialect name on a `Kysely` handle, and the setter is the simplest channel that keeps signatures clean.
- Added migration `0001_identity` (schema.ts typed accordingly): `tenants`, `users`, `tenant_members`, `sessions`, `groups`, `group_members`, `permissions`, `api_tokens` per spec 02; unique on `tenants.key`, `users.email`, `(tenant_id,user_id)`, `(tenant_id,group_id,user_id)`, `api_tokens.token_hash`; separate `createIndex` statements for the tenant_id+parent indexes (inline `addIndex` emits invalid SQL on SQLite); cascade FKs where the child cannot exist alone; `down` drops in reverse order.
- Added `src/server/db/repositories/scoped.ts`: `scoped(db, tenantId)` with `selectFrom`/`insertInto`/`updateTable`/`deleteFrom` hard-wired to `tenant_id`; a foreign `tenant_id` on insert throws before touching the database.
- Tests: `migrations.test.ts` (6), `scoped.test.ts` (4), `columns.test.ts` (3); `readyz.test.ts` and `healthz.test.ts` adapted to `migrate: false` (card-mandated). Version bumped to 0.1.3 (rule o); gate green 72/72.
- Decisions: `permissions.object_id`/`principal_id` are polymorphic refs and stay free of foreign keys (application-level consistency); `users`/`tenants` are instance-level and excluded from `TenantScopedTable`; Kysely types are imported from `kysely/migration` (main-export migrator API is deprecated).
- Open: none from this card; oxlint `--deny-warnings` still open from card 01.

## 2026-12-13 — Moniki 05: Migration 0002 – content tables (hierarchy, pages, versions, links, attachments, comments, …)

- Added migration `0002_content` to the static provider: `organizations`, `projects`, `books`, `chapters`, `pages`, `page_collab_state`, `page_versions`, `links`, `attachments`, `comments`, `templates`, `addons`, `import_jobs` per spec 02 (oauth_*/search tables stay out); `schema.ts` typed with 13 new table interfaces.
- Constraints: unique `(tenant_id,key)` on organizations, `(tenant_id,organization_id,key)` on projects, `(page_id,version)` on page_versions, `(code)` on addons; `page_collab_state.page_id` is the PK with only `tenant_id`/`updated_at` alongside; all parent FKs ON DELETE CASCADE (`pages.chapter_id` cascades instead of SET NULL, `parent_page_id` cascades); indexes (tenant_id,<parent>_id,position) per hierarchy table plus the card's links/comments/attachments indexes.
- Types: `content_json`/`log`/`description`/`quote`/`body` as text, `version` integer default 0, `status` varchar(16), `is_public`/`resolved`/`enabled` boolean default false; varchar lengths follow the 0001 conventions (key 50, name/title 200, type/source 20).
- Decisions: `books.cover_attachment_id` carries no FK — an edge would close a book→attachment→page→book cycle whose CASCADE could delete other books sharing the cover attachment (application clears the id); `author_id` and polymorphic `target_id`s stay FK-free like 0001's `object_id`/`created_by`; only the card-listed indexes were created.
- Tests: `content-migrations.test.ts` (4: up/down/re-apply with indexes, full chain with defaults and parent_page_id cascade, book-delete cascade with untouched sibling book, unique constraints); `migrations.test.ts` and `app-migrations.test.ts` adapted to the two-migration state (card-mandated). Version bumped to 0.1.4 (rule o); gate green.
- Open: none from this card.


## 2026-12-13 — Moniki 06: CI workflow — gate and database matrix (PostgreSQL 15/17, MySQL 8.4, MariaDB 11, SQLite)

- Added `tests/db/helpers.ts`: `testDb()` harness — uses `TEST_DATABASE_URL` when set (postgres/mysql/mariadb schemes), otherwise `sqlite::memory:`; runs the migrations; on servers it creates a fresh `moniki_test_<hex>` schema (postgres) or database (mysql) per test file and drops it in `afterAll`; `foreignKeyViolation`/`uniqueViolation` map driver error codes for portable constraint tests.
- Moved `migrations.test.ts`, `content-migrations.test.ts` and `scoped.test.ts` from `tests/server/` to `tests/db/` on `testDb()`; assertions and test counts unchanged (7/4/4) — the `tenant_members` FK-violation check in `migrations.test.ts` dates back to card 04 and was not added by this card.
- Added script `test:db` (`vitest run tests/db`). `npm run gate` is unchanged and hermetic: without `TEST_DATABASE_URL` every DB test runs on SQLite.
- Added `.github/workflows/ci.yml`: job `gate` (`npm ci && npm run gate`) and job `db` with matrix postgres:15, postgres:17, mysql:8.4, mariadb:11, sqlite — GitHub-hosted ubuntu-latest only; service containers with health checks (the sqlite entry sets image `''`, which starts no container); `TEST_DATABASE_URL` comes only from the matrix; the service password is a throwaway value for the ephemeral CI container (not a secret); actions pinned to `@v4`; Node from `engines` via `node-version-file`; npm cache; concurrency group per ref with cancel-in-progress; `permissions: contents: read`. Validated locally: js-yaml parse clean, `@action-validator/cli` exit 0.
- README: CI badge line. Version bumped to 0.1.5 (rule o); gate green 79/79, `test:db` green 15/15 on SQLite.
- Open: only the SQLite path was verified locally (no database server reachable in this container) — the real matrix runs on GitHub for the first time; the Hermes GITHUB_PAT cannot read Actions results, so run status needs a human glance.

## 2026-12-13 — Moniki 07: i18n core (server, i18next, locales/en) and check-i18n in the gate

- Added `locales/en/` with all nine spec namespaces (`common`, `errors` carry the keys in use, the rest `{}`) and `src/server/i18n.ts`: i18next without HTTP backend, resources loaded synchronously from `<packageRoot>/locales`, `getT(locale)`, and `resolveLocale(userLocale?, acceptLanguage?)` per spec (user setting → q-ordered Accept-Language → `en`; only loaded languages; exact tag, then primary subtag).
- Fastify wiring in `registerI18n`: `request.t` resolved in an `onRequest` hook; 404 handler returns `{error:{code,message}}` with `errors:notFound`; the default error handler takes the status from `error.statusCode` (else 500) and the message from the status (`errors:validation|unauthorized|forbidden|notFound|internal`), never leaking internal details; ≥500 is logged.
- Added `scripts/check-i18n.ts` (tsx) to `npm run gate` after lint: fails on used-but-missing keys, unused keys in `locales/en`, and `addons/*/locales` keys unknown to `en`; it scans `t('ns:key')`/`t("ns:key")`/`i18nKey="ns:key"` string literals, resolves namespace-less keys to `common`, and allows dynamic keys only via `// i18n-keys: ns:a ns:b` comment lines.
- Decisions: envelope `code` values are machine strings (`validation_error`, `unauthorized`, `forbidden`, `not_found`, `internal_error`); the locales root is found by walking up to the moniki `package.json` (same pattern as `version.ts`); the card-named `common:appName` first surfaces in the operator-facing startup line of `main.ts` — UI use arrives with the web/auth cards.
- New dependency: i18next (MIT).
- Tests: `tests/server/i18n.test.ts` (9), `tests/server/i18n-http.test.ts` (5), `tests/scripts/check-i18n.test.ts` (5) with fixtures under `tests/fixtures/i18n/` (fixtures excluded from tsc, prettier and oxlint); version bumped to 0.1.6.
- Open: `resolveLocale` gets the real user setting once auth exists; language-pack loading and the `de/es/fr` packs (spec 07, "Language packs") are follow-up cards.

## 2026-12-13 — Moniki 08: Dockerfile, compose.yaml, Unraid template, release workflow, admin docs

- Added multi-stage `Dockerfile` (node:24-bookworm-slim; build: `npm ci` + `build:server`; runtime: `npm ci --omit=dev` + `dist/`/`locales/`/`package.json`; `NODE_ENV=production DATA_DIR=/data`, `VOLUME /data`, `EXPOSE 3000`, uid-1000 non-root, Node-`fetch` `HEALTHCHECK` on `/healthz`, OCI labels, build args `MONIKI_COMMIT`/`MONIKI_VERSION`) and `.dockerignore`; the web build is added by card 15.
- Added `compose.yaml` (`ghcr.io/monswyk/moniki:${MONIKI_VERSION:-latest}`, `postgres:15` with `pg_isready` healthcheck, `depends_on` healthy, `MONIKI_PORT/DATA/PG_DATA` mappings from `.env`), compose variable section in `.env.example` and a "Docker Compose variables" table in `docs/admin/configuration.md`.
- Added `unraid/moniki.xml` (bridge network, WebUI `[IP]:[PORT:3000]`, port 3000, `/data`→`/mnt/user/appdata/moniki`, 7 env Variables, `SECRET_KEY`/`MONIKI_ADMIN_PASSWORD` masked); deliberately no `<Icon>` element yet — no logo exists.
- Added `.github/workflows/release.yml` (tag `v*` must equal `package.json` version or the job fails; buildx multi-arch amd64+arm64 via QEMU; pushes `ghcr.io/monswyk/moniki:<version>` and `:latest` with `MONIKI_COMMIT` short SHA; `gh release create --generate-notes`); language-pack assets come with a later card.
- Added `docs/admin/installation.md`: compose quick start, Unraid template install, reverse-proxy note (WebSockets for `/collab`), backup = database dump + `/data` copy.
- Decisions: `POSTGRES_USER`/`POSTGRES_DB` default `moniki`, `POSTGRES_PASSWORD` enforced via `${...:?}`; Unraid `DATABASE_URL` defaults to `sqlite:/data/moniki.db`; healthcheck uses exec form + loopback literal (only way to self-probe without curl; hadolint DL3025/DL3066 clean). Verified without a docker daemon: compiled entry `dist/server/server/main.js` served `/healthz` 200 and the exact healthcheck JS exited 0; hadolint 2.16.1 exit 0, action-validator exit 0, XML and YAML parses clean. Version bumped to 0.1.7; gate green 98/98.

## 2026-12-13 — Moniki 09: Service layer – defineService, registry, REST generation, error mapping, MCP coverage test

- Added `src/server/services/`: `define.ts` (`defineService` with input/output inference from Zod, `ServiceContext` with `tenantId/user/db/logger/t/now()/source`), `errors.ts` (ValidationError 400 with field issues, UnauthorizedError 401, ForbiddenError 403, NotFoundError 404, ConflictError 409 with `details`, others 500), `registry.ts` (register/get/list; duplicate name, MCP tool or method+path throws at startup), `invoke.ts` (pipeline input → permission → handler → output; injectable `PermissionChecker`, interim `basicChecker`: public/authenticated/tenantAdmin/instanceAdmin per user flags, `read|comment|edit/manage` deny until the card 11 engine), `system.ts` (sample `system.info`, GET `/api/system/info`, MCP tool `system_info`).
- Added `src/server/http/routes.ts`: one Fastify route per service with `http`; input merged from params+query+body; `buildContext(request)` hook (user/tenant null until card 10); errors map to `{error:{code,message,details?}}` with messages from `errors:*` keys; added the `errors:conflict` key.
- Wired into `buildApp`; `AppDeps` gained `extraServices`, `permissionChecker`, `buildContext` (test injection points).
- Decisions: 401 fires before the checker whenever a non-public service has no user (an allow-all test checker cannot mask missing auth); `ServiceDefinition` uses method syntax so precisely-typed services erase into the registry map without per-call casts; a handler output that violates its own schema is logged and answered as generic 500 `internal_error` — the message never reaches the client.
- Tests: `tests/server/services/` registry (6), invoke (11), routes (9), mcp-coverage (4); gate green 128/128 in 19 files; version bumped to 0.1.8.
- Open: real permission engine (card 11) and user/tenant in `buildContext` (card 10); the MCP server will consume the `mcp.tool` registrations.

## 2026-12-13 — Moniki 10: Authentication – Argon2id, DB sessions, login/logout, tenant choice, first admin

- Added `src/server/auth/`: `password.ts` (argon2id hash/verify, malformed hashes verify as false), `sessions.ts` (32-byte base64url token, only its SHA-256 hash stored in `sessions`, 14-day sliding expiry, `moniki_session` cookie httpOnly/SameSite=Lax/Path=/, Secure when `BASE_URL` is https, hourly cleanup timer stopped on app close), `bootstrap.ts` (first start creates tenant `default` + instance admin from `MONIKI_ADMIN_EMAIL`/`MONIKI_ADMIN_PASSWORD`, idempotent, warns when no users and no env), `context.ts` (session cookie → user/tenantId/tenantRole; disabled tenant or expired session → no tenant/401, expired rows deleted on access), `rate-limit.ts` (10 login failures per IP per fixed 15-minute window, cap 10 000 IPs), `services.ts` (`auth.login`/`auth.logout`/`auth.me`/`auth.selectTenant`, all `mcp: false` "session management").
- Added migration `0003_session_token`: `sessions.id` becomes varchar(64) for the SHA-256 hex token (pg via `setDataType`, mysql via raw `MODIFY`; SQLite ignores varchar length).
- Wiring: `buildApp` runs the bootstrap after migrations and starts the cleanup timer (close hook registered after the db destroy hook); `routes.ts` builds the context from the session by default, and the REST layer sets cookies through a context sink on success and error paths.
- Decisions: unknown email and wrong password answer a byte-identical generic 401 `invalid_credentials`, and a user without any active tenant gets the same generic error (a session row requires a tenant); exactly one membership is auto-selected; unselected or disabled tenants run without a tenant until `auth.selectTenant`; rate limit answers 429 `errors:tooManyAttempts`; a SQLite-only Kysely plugin converts booleans to 0/1 because better-sqlite3 cannot bind booleans.
- New dependency: `argon2@0.45.3` (MIT, napi prebuilds for the supported platforms).
- Tests: `tests/server/auth/` password (4), rate-limit (7), sessions (11), bootstrap (5), HTTP flow (11) covering all eight card-8 cases; gate green 166/166 in 24 files; version bumped to 0.1.9.

## 2026-12-13 — Moniki 10b: API tokens – create/list/revoke, Bearer authentication

- Added `src/server/auth/tokens.ts`: API tokens are the `mk` prefix plus 32 random bytes as base64url; only their SHA-256 hash goes into `api_tokens` (user + current tenant, name, optional expiry), `last_used_at` is written at most once per minute, deletes are owner+tenant bound.
- Added `src/server/auth/token-services.ts`: `tokens.create` (POST `/api/tokens`, token shown once, session-only — `mcp: false` "tokens must not create tokens"), `tokens.list` (GET `/api/tokens`, MCP `list_api_tokens`, safe fields only, never the hash), `tokens.revoke` (DELETE `/api/tokens/:id`, MCP `revoke_api_token`, foreign/another-tenant/already-gone ids all 404).
- `buildContext` honours `Authorization: Bearer`: the token fixes user and tenant for the request (not changeable per request), bearer wins when a cookie is present too, and unknown/revoked/expired/disabled-tenant tokens all answer one identical 401; `ctx.tokenName` feeds the later version source "mcp". Routes build the context inside the mapped error path so context rejections get the standard envelope.
- New error codes `invalid_token` (401) and `session_required` (403) with `auth:invalidToken` and `auth:sessionRequired` keys; no new dependencies.
- Decisions: bearer values go through the token lookup without a prefix gate; expired token rows stay for auditing (cleanup not asked for); list/revoke require a selected tenant (403 otherwise); timestamps leave the API as ISO-8601.
- Tests: `tests/server/auth/tokens.test.ts` (6) and `tokens-http.test.ts` (10) cover all eight card cases; gate green 182/182 in 26 files; version bumped to 0.1.10.

## 2026-12-13 — Moniki 11: Permission engine – effective role, inheritance, groups, public books

- Added `src/server/permissions/engine.ts`: `effectiveRole(ctx, object)` resolves the path (page → book_id; chapter → book; book → project → organization, one tenant-scoped query per level), reads grants of user and groups from `permissions`, scores them — most specific level with any grant wins (book > project > organization), highest role on the same level, `none` restricts — tenant admins get `admin`, instance admins no rights by themselves, a public book gives everyone at least `reader` (book, chapters, pages, anonymous included).
- Deleted handling: a target or any soft-deleted ancestor is `NotFoundError`, except the `manage` path (`allowDeleted`), which stays open for the later restore services; `engineChecker` maps read/comment → reader, edit → editor, manage → admin and keeps the non-object semantics of `basicChecker`.
- Per-request cache: `ServiceContext` gained an optional `roleCache` Map the engine fills lazily; key includes `allowDeleted` so a cached manage lookup never weakens the strict read path; no global cache.
- `listReadableBookIds(ctx)` for search/tree filtering: fixed query set (books, projects, organizations, group ids, grants) regardless of book count — no N+1; deleted books and books under deleted projects/organizations are hidden, tenant admins see every live book, anonymous callers only public ones.
- Wiring: `buildApp` now defaults to `engineChecker` (tests can still inject); `basicChecker` remains the fallback for direct `registerServiceRoutes` test wiring.
- Decisions: pages inherit via their book only (chapter not in the chain, spec 03: no own grants); public overrides a `none` on the book; unknown object types or missing object on object-actions deny instead of throwing; a null-tenant context sees every object as not found.
- Tests: `tests/server/permissions/engine.test.ts` (46) covering all nine card cases; gate green 228/228 in 27 files; version bumped to 0.1.11.

## 2026-12-13 — Moniki 11b: Admin services – users and tenant members, own account

- Added `src/server/services/admin/users.ts`: `users.list` (GET `/api/admin/users`, MCP `list_users`, members as id/email/name/role/locale ordered by email), `users.invite` (POST `/api/admin/users`, MCP `invite_user`, email stored lower-case, new accounts get an argon2 hash of the 12-char-minimum `initialPassword`, an existing email only gains the membership with `initialPassword` ignored, duplicate membership 409 `already_member`), `users.setRole` (PUT `/api/admin/users/:id/role`, MCP `set_user_role`), `users.remove` (DELETE `/api/admin/users/:id`, MCP `remove_user_from_tenant`, membership only) — all `tenantAdmin`-gated, memberships via `scoped()`, foreign-tenant and unknown ids answer 404.
- Last-admin protection: demoting or removing a tenant's only `admin` member is refused with 409 `last_admin`.
- Added `src/server/services/account/account.ts`: `account.changePassword` (POST `/api/account/password`, `mcp: false` "credentials", wrong `current` is 400 `password_mismatch`, every other session of the user is invalidated across tenants while the caller's own session survives, API-token callers are refused with 403 `session_required`), `account.update` (PUT `/api/account`, MCP `update_account`, name and locale validated against the loaded languages).
- Support: `invalidateUserSessions()` in `sessions.ts` (raw like `findSession` — the user identity is the boundary, sessions span tenants); error classes `PasswordMismatchError`/`LastAdminError`/`AlreadyMemberError` with i18n keys `auth:passwordMismatch`, `admin:lastAdmin`, `admin:alreadyMember`; both groups registered in `coreServices`.
- Decisions: users stay instance-wide identities (email lookup/creation touches `users` outside `scoped()`, documented in code); wrong current password answers 400 not 401 because the caller is already authenticated; sessions and API tokens of a removed member stay valid (card does not ask for a cascade — open point).
- Tests: `tests/server/services/admin/users.test.ts` (7) and `tests/server/services/account/account.test.ts` (4) covering all six card cases; gate green 239/239 in 29 files; version bumped to 0.1.12.
