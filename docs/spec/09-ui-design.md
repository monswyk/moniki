# UI design

- Font: Inter for UI and body text, self-hosted (no external font requests); code: JetBrains Mono, self-hosted.
- Type scale (rem): 0.8125 / 0.875 / 1 (body, line-height 1.65) / 1.25 / 1.5 / 1.875 / 2.25; vertical rhythm on a 4 px grid.
- Reading width max 72ch; per page toggle "full width".
- Layout: left navigation tree (collapsible, resizable 220–480 px), center content with breadcrumb and page header (title, meta, actions), right sidebar (page TOC, backlinks, comments); all sidebars collapsible.
- Overview pages for organization, project, book: tiles or list (user choice, remembered).
- Light/dark following the system, manual switch; accent color per tenant (CSS variable).
- Design tokens as CSS custom properties in `src/web/styles/tokens.css` (colors, spacing, radius, shadows, typography). Components use tokens only.
- Footer: version and commit.
- Responsive down to 375 px (tree as drawer).
- Accessibility: keyboard navigation for tree and menus, visible focus, contrast WCAG AA.
- Page load < 300 ms in the LAN; editor and mermaid code-split.
