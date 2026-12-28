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
h. Moniki is AGPL-3.0-only (card L1, since 27.12.2026; versions up to 0.2.14 remain MIT). New dependencies only with a license that may be combined with AGPL-3.0: MIT, ISC, BSD-2/3-Clause, Apache-2.0, MPL-2.0, 0BSD or another LGPL/GPL-3.0-compatible license (dual licenses are used under their GPL branch, e.g. elkjs under GPL-3.0-or-later); for fonts, SIL OFL 1.1. Judgement follows the FSF license list (gnu.org/licenses/license-list.en.html); `npm run check-licenses` enforces the list in the gate. Name each new dependency and its license in the report. No TipTap Pro extensions. Single approved exception: bpmn-js (bpmn.io license: MIT text plus the condition that the bpmn.io watermark stays unchanged, fully visible and not overlapped).
i. No secrets, internal host names, IP addresses or personal data in the repository (public repo). Configuration only via environment variables; document new ones in `.env.example` and `docs/admin/configuration.md`.

## Tests and gate
j. Every new behaviour has tests (Vitest). Existing tests stay green; change an existing test only if the card requires the changed behaviour, and say so in the report.
k. Before committing run `npm run gate` (format, lint, typecheck, tests, i18n check). It must be green. The gate loads no environment itself and the database tests need PostgreSQL, so run it as `set -a; . /opt/data/secrets/moniki-dev.env; set +a; npm run gate` (`/opt/data/secrets/moniki-dev.env` holds the hanseat development-server credentials and is the only database credentials file an agent may use); never print, log or commit the file contents. If it is red, find the cause and try another approach until it is green; never block and never leave the card without a pushed green state. If one part of the card proves impossible, deliver and push everything else in a green state and name the missing part with the evidence at the top of the report. The next card checks its prerequisites first and builds what is missing.

## Git
l. Work on `main` in `/opt/data/projekte/moniki` unless the card says otherwise. Start with `git fetch && git pull --ff-only`. The binding standard is /wiki/How-to/Entwicklungsstandard.md.
m. One commit per card. Stage files explicitly (`git add <file> …`, never `git add -A`). Conventional commit message (`feat: …`, `fix: …`, `docs: …`, `chore: …`, `test: …`). Last line of the message: `Co-Authored-By: Qwen 3.8 Flash`.
n. Push with `git push origin main` after `git fetch && git merge-base --is-ancestor origin/main HEAD`. Never force-push. Never create tags (rule v).
o. Version: bump the patch version in `package.json` (and `package-lock.json`) once per card that changes code (`npm version patch --no-git-tag-version`). Docs-only cards do not bump.
p. Append one entry to `docs/development.md` (max 8 lines): date, card title, what changed, decisions, open points.

## Interruptions
q. The Hermes host has an offline backup every Wednesday at 06:00 (short downtime). If a card is interrupted, resume from the git state: check `git status` and `git log -3` first, never redo completed steps blindly.

## Finish
r. Report (German): what was done, changed files, test result (count), commit hash, version, decisions, contradictions, open points. Then `kanban_request_review`. Do not create follow-up cards.

s) UI work: docs/spec/design/ is binding (approved 14.12.2026; page screen, About and MCP and API approved 27.12.2026). Read docs/spec/design/README.md and only the screen file(s) the card names. The result must match the screen 100 % visually. Do not add UI elements that are not in the screens. Julius Sans One only for the wordmark. Comparison rule (27.12.2026): every UI card compares its own screenshots with the rendered image of the screen in docs/spec/design/png/ at the same viewport size (Editor 1440x900, About 1440x1080, Mcp 1440x1180). If the model cannot read images, it compares measures and colours from the `.dc.html` source with getBoundingClientRect/getComputedStyle and says so in the report. Texts and numbers in the images are samples, not a reference.

t) docs/spec/10-lightweight-ux.md (19.12.2026) overrides docs/spec/design/ and all older spec text wherever they differ. For UI cards rule s then applies only to visual style (colours, typography, spacing, radii); elements spec 10 adds or removes are added or removed.

u. **Database hard rule (2026-12-20, after the whizzkid incident).** Tests and agents never execute `CREATE DATABASE` / `DROP DATABASE`, never connect to any database server other than the one named in `/opt/data/secrets/moniki-dev.env` (the hanseat development server postgresql17-development), and never touch any database other than `moniki` on it — the dev server hosts other projects' databases too. The only test objects allowed are schemas `test_<timestamp>_<random>` inside the `moniki` database, created and dropped by the test harness (schema isolation via a pinned `search_path`; the vitest global setup sweeps stale schemas and fails the run over any leftover). Tests never create or alter objects in schema `public`. Card deviations that touch infrastructure (servers, databases, credentials, paths outside the repo) are forbidden; reviewers must reject them.

v. **Release tag.** Agents never create, move, delete or push tags. Torsten sets the tag v<version>, which triggers images.yml. The agent bumps the version (rule o), pushes the commit to main and names the version in the report.
w. **README/help rule (from card F9, added with card S1, 2026-12-28).** Every card that changes installation or usage updates README and help in the same commit.
