# i18n and language add-ons

- English is the only language in the core (`locales/en/<namespace>.json`) and the fallback.
- No hard-coded user-visible strings (server messages, e-mails, web UI, default templates). `scripts/check-i18n` (part of `npm run gate`) checks: every key used in code exists in `locales/en`; no unused keys; language packs contain only known keys.
- Namespaces: `common`, `auth`, `tree`, `editor`, `search`, `admin`, `errors`, `mcp`, `templates`, `history`.
- Dates and numbers via `Intl` with the user locale.
- User language: user setting, else browser `Accept-Language`, else English.

## Product terms (binding, card S2, 28.12.2026)

- "Space"/"Spaces" and "Vault"/"Vaults" are product terms. They are NOT translated
  in any language (core `en` and all packs `de`, `es`, `fr`). Only the surrounding
  sentence is translated: de "Neuer Space", "Space löschen"; es "Nuevo space";
  fr "Nouveau space".
- The tree headings "SPACES" and "VAULTS" appear in this exact form in every language.

## Language packs
Layout of a pack:
- `addons/lang-de/manifest.json`: `{"type":"language","code":"de","name":"Deutsch","version":"1.0.0","moniki":">=0.1.0"}`
- `addons/lang-de/locales/<namespace>.json`
- `addons/lang-de/templates/*.json` (optional translated default templates)

Rules:
- Shipped in the repo for `de`, `es`, `fr`. German uses Swiss spelling: "ss", never "ß".
- Release workflow builds `moniki-lang-<code>-<version>.zip` per pack as release asset.
- Packs are copied into the image under `/app/addons` (inactive).
- Install paths: (1) `MONIKI_LANGUAGES=de,es,fr` activates bundled packs at start; (2) admin UI: install from the release assets of the running version, or upload a ZIP; (3) MCP tool `install_language`.
- Installed packs live in `/data/addons/<code>/`; table `addons` records code, version, enabled.
- Loader validates manifest, version compatibility and keys; invalid packs are rejected with a message.
- A pack can be disabled/removed without restart (i18next resources reloaded).
