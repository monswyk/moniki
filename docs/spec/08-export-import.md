# Export and import

## Markdown conversion (`src/shared/markdown/`)
- ProseMirror JSON ↔ GitHub-flavored Markdown, one implementation used by export, import and MCP.
- Mapping of non-GFM blocks: panel → `> [!NOTE]` / `> [!TIP]` / `> [!WARNING]` / `> [!IMPORTANT]` callouts; details → `<details><summary>`; status → inline code `[STATUS: text]`; toc → line `[[_TOC_]]`; mermaid → fenced code block `mermaid`; tables with merged cells → HTML table; image → `![caption](attachments/<file>)`; task list → `- [ ]`.
- Two columns block: written as `<!-- moniki:columns id=<blockId> -->`, one `<!-- moniki:column -->` per column, closed by `<!-- /moniki:columns -->`; the columns' contents follow one after another in reading order, so a plain Markdown reader still sees every block. Import recognises the markers and rebuilds the block (including its `blockId`); unknown or stray markers degrade to plain comment text.
- Round-trip test: JSON → MD → JSON equal for all blocks except documented losses (status color, column widths). The columns block round-trips losslessly.

## Export
- Page → `.md`; chapter/book/project → ZIP with one folder per level, one `.md` per page, sub-pages as folder with `index.md`, `attachments/` per page.
- Front matter per file: `title`, `id`, `version`, `updated`, `path`.
- Internal links → relative `.md` paths (anchors as `#heading-slug`); links outside the export → absolute URL.
- PDF: print stylesheet only (browser print).

## Import (background job, table `import_jobs`, log: imported, adjusted, skipped)
- Markdown/ZIP: same structure as export. Obsidian vault: `[[wikilinks]]`, `![[embeds]]`, front matter; folders → chapters/pages.
- Confluence: HTML space export ZIP (index.html, pages, attachments); hierarchy, internal links, attachments; macros info/note/warning/code/expand/toc/status mapped; unknown macros → paragraph with notice. Two-column section layouts (`table.layout` / `div.layout-section` with exactly two `.layout-cell`) become the two columns block; other layouts fall back to the generic table rules. Target: new book.
- Wiki.js: Markdown from Git storage or file export; folder structure → pages/sub-pages; front matter title.
