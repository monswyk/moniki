# Moniki – binding UI design (approved 14.12.2026; Editor, About, MCP and API approved 27.12.2026)

This folder is the **binding visual reference** for every UI card. Build the UI so that it matches these screens 100 % visually (layout, spacing, sizes, colours, typography, states). Where a screen and the text spec disagree, the screen wins. Do not invent extra UI elements.

## Files

| File | Screen |
|---|---|
| `screens/Main.dc.html` | Brand: logo mark, wordmark light/dark, app icon, favicon, fonts |
| `screens/Login.dc.html` | Login |
| `screens/Overview.dc.html` | Project overview: books as tiles (tiles/list toggle) |
| `screens/Page.dc.html` | Superseded for the page layout by `Editor.dc.html`; still valid for content block styles. Read a page: header, navigation tree, content, right sidebar (TOC, backlinks, comments) – theme "Moniki hell" |
| `screens/Editor.dc.html`, `screens/EditorLight.dc.html` | **Page screen (27.12.2026)**, dark and light; the light one shows the tenant menu open. Replaces the page layout of `Page.dc.html` |
| `screens/About.dc.html`, `screens/AboutLight.dc.html` | Settings › About: version, running instance, tech stack (27.12.2026) |
| `screens/Mcp.dc.html`, `screens/McpLight.dc.html` | Settings › MCP and API: tenant switch, tokens, client connection (27.12.2026); replaces "API tokens" |
| `screens/Versions.dc.html` | Version list and block diff, restore |
| `screens/Admin.dc.html` | Settings › Benutzer und Gruppen |
| `screens/Themes.dc.html` | Settings › Darstellung: 8 themes, follow system |
| `screens/Fonts.dc.html` | Settings › Schriften: 10 font combinations, custom upload, Google Fonts import |
| `screens/Tenants.dc.html` | Settings › Instanz › Mandanten: tenant list and "Mandant anlegen" dialog (instance admins only) |
| `screens/VaultDoc.dc.html`, `VaultDrag.dc.html`, `VaultDrop.dc.html`, `VaultSettings.dc.html` | Vaults (approved 27.12.2026, in the repo since card V1): document, dragging across the divider, copy or move, settings. Wording note: they label the upper tree area "WIKI" and carry "organization" samples; binding are "Spaces" (area) and "Space" (level) per 00/03, and the "+ Vaults" button is not built until spec 05 exists (13 §12) |
| `png/*.png` | Rendered images of the screens of 27.12.2026 at 1440 px width (scale 1), for visual comparison. For exact measures and colours the `.dc.html` source wins |
| `assets/logo-mark.svg` | Logo mark (app icon source, 512 px) |
| `assets/favicon-32.svg`, `assets/favicon-16.svg` | Favicons (16 px is simplified on purpose) |
| `assets/cooper-hewitt-*.woff2` | Cooper Hewitt (OFL-1.1) for the "Technisch" combination |

The `.dc.html` files are design mockups: plain HTML with inline styles. `{{…}}`, `<sc-for>`, `<sc-if>` and the `<script type="text/x-dc">` block are mockup templating only; read the data in `renderVals()` to see what is rendered. Do not copy the templating into the app.

## Brand

- Logo mark: rounded square (radius 24 of 100) in **Lizard Green `#7AC943`**, two open pages forming an "M" in **Ink `#0F1B2D`** (right page at 62 % opacity). Same in every theme.
- Wordmark: `MONIKI` in **Julius Sans One**, uppercase, letter-spacing 0.12em. Tagline `LIGHTWEIGHT WIKI SYSTEM` in Inter 500, uppercase, letter-spacing 0.16em. Both centred; the wordmark is exactly as wide as the tagline (light: 38.4 px over 10 px; dark: 34.6 px over 9 px). Compensate the trailing letter-spacing (`margin-right: -0.12em` / `-0.16em`). The mark dominates (mark ≥ 2.5× the wordmark cap height).
- Header wordmark: mark 28 px + `MONIKI` 14 px (16 px on login), Julius Sans One, 0.12em.
- Julius Sans One is used **only** for the wordmark. All UI text uses the selected font combination (default Inter). Code: JetBrains Mono.
- Icons: favicon 16/32 from the SVGs, `icon-512.png` and `apple-touch-icon.png` (180) rendered from `logo-mark.svg`, served under `/public/`; the Unraid template `Icon` points to `/public/icon-512.png`.

## Themes (user setting, tenant default)

Eight themes with identical roles. Dark first in every picker. Default light: `monikihell`, default dark: `moniki`. "Dem System folgen" switches between the last chosen light and dark theme.

| id | Name | bg | side | panel | card | border | text | muted | accent | soft |
|---|---|---|---|---|---|---|---|---|---|---|
| `moniki` | Moniki dunkel | #0b1526 | #0f1b2d | #13223a | #1a2c48 | #253a5c | #f4f6fa | #9fb0c8 | #4f7cff | #1f3352 |
| `fjord` | Fjord | #0a141c | #0f1c27 | #13222f | #1b2d3c | #22384a | #e3edf5 | #9fb4c6 | #4fb3d9 | #1d3446 |
| `mitternacht` | Mitternacht | #090a18 | #101227 | #14172d | #1e2240 | #272c4c | #e6e8f5 | #a5aacb | #8b93ff | #232850 |
| `kupfer` | Kupfer | #120e0c | #1b1512 | #211a16 | #2d241e | #372c25 | #f0e8e2 | #b9aa9d | #e08a4f | #33271f |
| `monikihell` | Moniki hell | #e9edf4 | #f4f6fa | #ffffff | #eef2f8 | #dce2ec | #0f1b2d | #4a5a72 | #4f7cff | #e3eaf8 |
| `salbei` | Salbei | #e8ece5 | #f2f5f0 | #fbfcfa | #eef2eb | #dbe2d6 | #1b2119 | #56614f | #3f7a4a | #e3eae0 |
| `sand` | Sand | #efe8dd | #f6f1e9 | #fdfbf7 | #f4eee4 | #e5dacb | #24201a | #6a5f50 | #b0582a | #efe5d8 |
| `lavendel` | Lavendel | #ebe8f4 | #f4f2fa | #fcfbff | #f1eef9 | #e0dbee | #1f1b2b | #5d5770 | #6a4fc7 | #e9e4f7 |

Role usage: `bg` window ground, `side` navigation tree and settings menu, `panel` main content, `card` inputs/tiles/popovers, `soft` active row, `border` hairlines, `text`, `muted` secondary text (≥ 4.5:1), `accent` markers only (selection ring, active TOC item, focus ring, caret) – never small text on light themes.

Fixed colours (all themes): success badge bg `#e6f4ea` / text `#1f6b3a`; removed `#fdecec` / `#a3262a`; warning badge `#fdf3e2` / `#8a5a12`; links on light themes `#2F5BEA`, on dark themes `#6aa1ff`.

Primary buttons are **inverted**: fill = `text`, label = `panel` (light: Ink button with white label; dark: light button with dark label). Secondary buttons: `panel` fill, 1 px `border`.

## Font combinations (user setting, tenant default)

| id | Name | Heading | Body | Notes |
|---|---|---|---|---|
| `moniki` | Moniki (default) | Inter 700 | Inter 400 | |
| `klassisch` | Klassisch | League Spartan 700 | Libre Baskerville 400 | |
| `editorial` | Editorial | Playfair Display 700 | Source Sans 3 400 | |
| `source` | Source | Source Sans 3 600 | Source Serif 4 400 | |
| `buch` | Buch | Lora 700 | Lora 400 | |
| `zeitung` | Zeitung | Merriweather 700 | Merriweather 400 | |
| `kraeftig` | Kräftig | Oswald 600 | Montserrat 400 | |
| `plakativ` | Plakativ | Bebas Neue 400 | Montserrat 400 | headings uppercase |
| `feierlich` | Feierlich | Cinzel 700 | Lora 400 | headings uppercase |
| `technisch` | Technisch | Cooper Hewitt 700 | Cooper Hewitt 400 | files in `assets/` |

All fonts are self-hosted (OFL or Apache licence; npm `@fontsource/*` packages); the app never requests fonts from external hosts at runtime. Custom combinations: upload `.woff2/.woff/.ttf` for heading, body, optional code (with the embedding-rights checkbox), or enter Google Fonts family names – the server downloads the files once and serves them itself. Admins can make a custom combination available to the whole tenant.

## Page screen (27.12.2026, overrides older page layout rules)

- App header, left to right: navigation toggle, wordmark; right-aligned: search 320 px, tenant selector, theme toggle (moon icon, 36 px, unchanged behaviour), avatar. The tenant selector opens a dropdown menu (248 px, right-aligned to the button) and never navigates to a separate page. The current tenant is marked with a check.
- Page bar directly below the app header (min 52 px, `panel`, bottom hairline, 24 px side padding): breadcrumb left; right: connection dot with state, "Last changed <when> by <name>", Versions with number, publish switch. When space is short the right group wraps to a second row.
- Toolbar docked directly below the page bar (`panel`, bottom hairline, 6 px / 24 px padding), left-aligned with the breadcrumb, sticky while scrolling. Hidden for viewers.
- Document: rounded surface (`panel`, radius 16, 1 px `border`, soft shadow) on `bg`, 24 px distance on all sides, no max width, inner padding 56 px top, 64 px sides, 80 px bottom; fills the height on short pages.
- Title 36/700 without a frame; no status, version or author line inside the document.
- Block hover: soft background, "+" and drag grip left of the block, inside the document surface.

## Layout and sizes

- Header 56 px, bottom hairline; content pages: navigation tree 272 px, main content max 72ch centred, right sidebar 260 px; settings menu 240 px.
- Radii: tiles/panels 12–14 px, buttons/inputs 8–10 px, badges pill.
- Type scale (Inter default): page title 36/700 (read), 28/600 (settings), h2 24/700, body 16/1.65, small 13–14, section labels 11/600 uppercase 0.06em.
- Settings menu groups: personal (Mein Konto, Darstellung, Schriften, Sprache, API-Tokens), MANDANT (Benutzer und Gruppen, Standard-Theme und -Schrift; tenant admins), INSTANZ (Mandanten; instance admins).
- Dialogs: top-aligned (120 px from top) on scrim `rgba(5,6,8,0.45)`, width 480 px, radius 14.
- Footer: `Moniki <version> · <commit>`.
- Responsive to 375 px: side areas wrap below the content.
