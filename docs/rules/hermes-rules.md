# Moniki – Rules for Hermes cards

These rules apply to every Kanban card of profile `project-moniki`. A card may add rules; it never removes one.

## Scope
a. Do only the task on the card. No refactoring, renaming or "improvements" outside it. Ideas for other work go into the report, never into code.
b. Read only what the task needs: this file, the spec files named on the card, and the code you change. Read large files in parts (line ranges). Keep the session small (target < 50k tokens); never paste whole files or long logs into the context (`| tail -50`).
c. The spec in `docs/spec/` is binding. If the spec and the card contradict each other, follow the card and name the contradiction in the report. If the spec is silent, choose the simplest solution and name it under "decisions".

## Language
d. Everything in the repository is English: code, identifiers, comments, commit messages, docs, UI source strings. Reports and Kanban comments to the product owner are German (Swiss spelling, "ss" instead of "ß").
e. No hard-coded UI text. Every user-visible string is an i18n key in `locales/en/*.json`.

## Code
f. TypeScript strict. No `any` without a comment explaining why. No TODO/FIXME or placeholder code in delivered code.
g. Database access only through Kysely in `src/server/db/`. Only portable SQL (see `docs/spec/02-data-model.md`). Every query on tenant data filters by `tenant_id` through the repository helpers.
h. New dependencies only with an OSI license (MIT, Apache-2.0, BSD, ISC, MPL-2.0) or, for fonts, SIL OFL 1.1. Name each new dependency and its license in the report. No TipTap Pro extensions.
i. No secrets, internal host names, IP addresses or personal data in the repository (public repo). Configuration only via environment variables; document new ones in `.env.example` and `docs/admin/configuration.md`.

## Tests and gate
j. Every new behaviour has tests (Vitest). Existing tests stay green; change an existing test only if the card requires the changed behaviour, and say so in the report.
k. Before committing run `npm run gate` (format, lint, typecheck, tests, i18n check). It must be green. The gate loads no environment itself and the database tests need PostgreSQL, so run it as `set -a; . /opt/data/secrets/moniki-dev.env; set +a; npm run gate` (`/opt/data/secrets/moniki-dev.env` holds the hanseat development-server credentials and is the only database credentials file an agent may use); never print, log or commit the file contents. If it is red after three correction rounds: commit nothing, comment the failing output (shortened) and request review.

## Git
l. Work on `main` in `/opt/data/projekte/moniki` unless the card says otherwise. Start with `git fetch && git pull --ff-only`.
m. One commit per card. Stage files explicitly (`git add <file> …`, never `git add -A`). Conventional commit message (`feat: …`, `fix: …`, `docs: …`, `chore: …`, `test: …`). Last line of the message: `Co-Authored-By: Qwen 3.8 Flash`.
n. Push with `git push origin main` after `git fetch && git merge-base --is-ancestor origin/main HEAD`. Never force-push. Create tags only as rule v allows.
o. Version: bump the patch version in `package.json` (and `package-lock.json`) once per card that changes code (`npm version patch --no-git-tag-version`). Docs-only cards do not bump.
p. Append one entry to `docs/development.md` (max 8 lines): date, card title, what changed, decisions, open points.

## Interruptions
q. The Hermes host has an offline backup every Wednesday at 06:00 (short downtime). If a card is interrupted, resume from the git state: check `git status` and `git log -3` first, never redo completed steps blindly.

## Finish
r. Report (German): what was done, changed files, test result (count), commit hash, version, decisions, contradictions, open points. Then `kanban_request_review`. Do not create follow-up cards.

s) UI work: docs/spec/design/ is binding (approved 14.12.2026). Read docs/spec/design/README.md and only the screen file(s) the card names. The result must match the screen 100 % visually. Do not add UI elements that are not in the screens. Julius Sans One only for the wordmark.

t) docs/spec/10-lightweight-ux.md (19.12.2026) overrides docs/spec/design/ and all older spec text wherever they differ. For UI cards rule s then applies only to visual style (colours, typography, spacing, radii); elements spec 10 adds or removes are added or removed.

u. **Database hard rule (2026-12-20, after the whizzkid incident).** Tests and agents never execute `CREATE DATABASE` / `DROP DATABASE`, never connect to any database server other than the one named in `/opt/data/secrets/moniki-dev.env` (the hanseat development server postgresql17-development), and never touch any database other than `moniki` on it — the dev server hosts other projects' databases too. The only test objects allowed are schemas `test_<timestamp>_<random>` inside the `moniki` database, created and dropped by the test harness (schema isolation via a pinned `search_path`; the vitest global setup sweeps stale schemas and fails the run over any leftover). Tests never create or alter objects in schema `public`. Card deviations that touch infrastructure (servers, databases, credentials, paths outside the repo) are forbidden; reviewers must reject them.

v. **Release tag (2026-12-20, replaces the old "tags are set by Torsten only").** After the card's gate is green and its commit is pushed to `main`, the agent creates an annotated tag `v<version>` (the new `package.json` version, which must match the `push.tags: ['v*.*.*']` trigger in `.github/workflows/images.yml`) on that exact pushed commit and pushes it: `git tag -a v<version> -m "release v<version>" && git push origin v<version>`. The tag triggers the image build on ghcr.io; the run must be watched to a successful conclusion and the image verified to exist. Never move, delete or re-use an existing tag. If a tagged build fails, fix it with a follow-up commit, a new patch bump and a new tag. Docs-only cards without a version bump do not tag. Deploying or updating the running container stays Torsten's job.
