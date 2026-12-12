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
