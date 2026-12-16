# UI design

The binding visual reference is `docs/spec/design/README.md` (approved 14.12.2026) with the screens in `docs/spec/design/screens/`. Colours, themes and accent usage, fonts and typography, layout and sizes and the footer are defined there; this spec does not restate them. Where a screen and this file disagree, the screen wins.

- Design tokens as CSS custom properties in `src/web/styles/tokens.css` (colors, spacing, radius, shadows, typography). Components use tokens only; the theme values come from `docs/spec/design/README.md`.
- Overview pages for organization, project, book: tiles or list (user choice, remembered).
- Header (card U13): the avatar initials button opens a popover menu with «Einstellungen» (routes to `/settings`, default sub-page Darstellung) and «Abmelden» (logout, then login page).
- Footer: version only — `Moniki <version>`; the commit SHA is not shown in the UI (`/healthz` and MCP `serverInfo` keep it).
- Responsive down to 375 px (tree as drawer).
- Accessibility: keyboard navigation for tree and menus, visible focus, contrast WCAG AA.
- Page load < 300 ms in the LAN; editor and mermaid code-split.
