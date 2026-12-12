# Moniki – Development log

One entry per card (rule p), newest last.

## 2026-12-12 — Moniki 01: Skeleton – package.json, TypeScript, oxlint, Prettier, Vitest, gate, /healthz

- Added npm project (`fastify`; dev: typescript, @types/node, vitest, oxlint, prettier, tsx), tsconfig base/server/root, Prettier, oxlint, editorconfig, gitignore, README, `eol=lf` in .gitattributes.
- Code: `src/server/version.ts` (package.json version + `MONIKI_COMMIT`), `app.ts` (`buildApp()` with `GET /healthz`), `main.ts` (PORT default 3000, host 0.0.0.0), test `tests/server/healthz.test.ts` via `fastify.inject`.
- `npm run gate` = format:check → lint → typecheck → test (stops at first failure); version stays 0.1.0 (card grants exception to rule o).
- Decisions: tsconfig.json is the noEmit check config for src+tests (no project references); `dist/server` is the compiled output root (contains `server/` tree); version.ts walks up to the moniki package.json so src and dist layouts both work; `.prettierignore` added, docs/ excluded from Prettier (specs are committed verbatim).
- Open: config module (card 02), web tsconfig, i18n gate check; npm may block esbuild postinstall via allowScripts (runtime works without it).

