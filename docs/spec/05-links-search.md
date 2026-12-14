# Links and search

## Internal links
- Stored as `link` mark with `targetType` (organization/project/book/chapter/page), `targetId`, optional `anchor` (heading `blockId`).
- Never store paths; titles and URLs are resolved at render time. Rename/move does not break links.
- Insert via `[[` or `@` (suggestions with search across all levels), link dialog (Cmd+K in editor), or dragging a tree node into the editor.
- Anchors: every heading has a stable `blockId`; link to `page#<blockId>`. Copy-link button next to headings.
- On publish the server extracts all internal links into `links` (replace per `from_page_id`).
- Backlinks: pages linking to a page or chapter ("Linked from"), right sidebar.
- Broken links (target deleted or anchor missing): rendered struck-through with warning; admin list per tenant.
- URLs: `/t/<tenant>/o/<orgKey>/p/<projectKey>/b/<bookId>/c/<chapterId>`, page `/t/<tenant>/page/<pageId>-<slug>`; old slugs redirect.

## Search
- Interface `SearchAdapter { index(doc), remove(id), query(q, filters, limit, offset) }` in `src/server/search/`.
- Implementations: PostgreSQL `tsvector` + GIN (config `simple`); designed but not covered by tests: SQLite FTS5, MySQL/MariaDB `FULLTEXT` (InnoDB). Created by migrations per dialect. Operation and tests: PostgreSQL.
- Indexed: titles and descriptions of all levels, page plain text (published state). Comments not indexed.
- Updated on publish, rename, move, delete/restore.
- Results only within the tenant and readable for the user (permission filter after query, over-fetch).
- Result: type, id, title, breadcrumb, snippet with highlight. Filters: organization, project, book, author, changed since.
- Quick search `Cmd+K`: titles only, instant, keyboard navigation.
