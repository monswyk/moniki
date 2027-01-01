# Contributing to Moniki

Moniki is built card by card against the binding specification in
[`docs/spec/`](docs/spec/00-overview.md). The development log lives in
[`docs/development.md`](docs/development.md).

## Development setup

Requires Node.js ≥ 24.

```bash
npm ci
npm run dev       # server on PORT (default 3000), reload on change
npm run dev:web   # Vite dev server for the React SPA
npm run gate      # format check, lint, i18n check, license check, typecheck, tests
```

`npm run gate` loads no environment itself, and the database tests need a real
PostgreSQL: export `DATABASE_URL` pointing to a throwaway database before running
it. Tests only create and drop `test_*` schemas inside that database and never
touch anything else on the server.

Tests are Vitest; Playwright e2e files run through vitest as well
(`npx vitest run tests/e2e/<file>.test.ts`).

## Conventions

- Every user-visible string is an i18n key in `locales/en/*.json` — no hard-coded UI text.
- TypeScript strict; database access only through Kysely in `src/server/db/` with
  portable SQL and tenant filtering via the repository helpers.
- New dependencies must be compatible with AGPL-3.0 (`npm run check-licenses` enforces
  the list). See [`NOTICE.md`](NOTICE.md) and the license note in the README.
- Docs cards: changes to installation or usage update the README and the in-app help in
  the same commit.

## Releases

One commit per card, conventional commit messages, on `main`. Cards that change code
bump the patch version in `package.json` and `package-lock.json`; docs-only cards do not.

Pushing a tag `v*.*.*` triggers [`.github/workflows/images.yml`](.github/workflows/images.yml),
which builds the Dockerfile and pushes `ghcr.io/monswyk/moniki:<version>`. Tags are
created only from release-ready `main`.
