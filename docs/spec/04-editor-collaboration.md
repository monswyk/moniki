# Editor, drag & drop, collaboration, versions, comments

## Editor schema
The ProseMirror schema lives in `src/shared/editor/` and is used by the web editor, the server (collaboration, markdown conversion, MCP) and tests. Each block node has a stable `blockId` attribute (UUIDv7) created once.

Blocks: paragraph, heading (1–4), bulletList, orderedList, taskList, table (header row, column widths, add/remove rows/columns, merged cells allowed), image (attachment, width, caption, alignment), codeBlock (language, highlighting via lowlight), blockquote, horizontalRule, panel (info/note/warning/success), details (collapsible), toc, status (inline badge with color), attachment (inline file link), mermaid (code rendered as diagram), columns (exactly two columns holding any blocks except another columns block).
Marks: bold, italic, underline, strike, code, link (internal/external, see 05), highlight, commentAnchor.

## Editing UX
- Read mode with instant switch to edit (button or `E`), no page reload.
- Slash menu (`/`) for all blocks; markdown shortcuts while typing (`#`, `-`, `1.`, `[]`, `>`, three backticks, `---`).
- Floating toolbar on selection; shortcuts as in Confluence (Cmd+B/I/U/K, Cmd+Alt+1..4).
- Paste: HTML from browsers, Confluence and Word is cleaned to the schema (unknown nodes become paragraphs, styles dropped). Clipboard images are uploaded as attachments.

## Drag & drop
| Action | Result |
|---|---|
| Drag tree node | move/reorder to valid target (03); invalid targets are not offered |
| Drag tree node into editor | insert internal link to that node |
| Drop file/image on editor | upload; image embedded, other file as attachment block |
| Drop file on tree node | upload as attachment to that page; `.md`/`.zip` on chapter/book → import |
| Block handle | move block within the page |
| Image/column edge | resize |
| Right-click tree node | context menu: new, rename, copy, move, export, delete |
Every move shows a toast with "Undo". Every drag action has a keyboard alternative.

## Two columns block (card U3)
Inserted from the slash menu (category Blocks). Exactly two columns at a fixed 50/50 split — no resizing (the resize row above concerns table column widths, not this block); gap and styling come from the design tokens in light and dark theme. Nesting another columns block inside a column is impossible at schema level. An empty column shows a placeholder and accepts typing and `/`. Tile interaction (10 §5) applies at both levels: single objects move into a column, out of it and between the two columns, slot bands are drawn inside each column, and the whole block lifts as one tile. The block's context action offers delete-as-a-whole and unwrap (contents stay, left column first, then right). Below 720 px content width the columns stack (left above right) in both read and edit view.

## Collaboration
- Hocuspocus server at `/collab`, document name `page:<pageId>`. Auth with session cookie or API token; requires `edit` (read-only connection for `read`).
- Persistence: Yjs state in `page_collab_state.ydoc` (debounced, 2 s). Documents unload 60 s after the last client leaves.
- Presence: cursor, selection and avatar of other editors.
- Offline: client keeps local changes and merges on reconnect.
- Server-side changes (MCP, restore, import) are applied as a Yjs transaction on the live document so open editors see them immediately.

## Publish and versions
- The live Yjs state is the working state. Readers see the published state (`pages.content_json`).
- "Publish" converts the Yjs state to ProseMirror JSON, writes `pages.content_json`, increments `pages.version`, inserts `page_versions` (source ui/mcp/import).
- New pages start as draft until first publish; drafts are visible to editors only.
- The page header carries ONE toggle button (card U1): it shows "Publish" while the page is a draft or the live Yjs state differs from the published `content_json`, and "Unpublish" when the page is published and live and published content are equal. A published page with pending changes must therefore be published before it can be unpublished — intended.
- "Unpublish" (route `POST /api/pages/:id/unpublish`, MCP `unpublish_page`, editors/admins only) sets `pages.status` back to `draft` and changes nothing else: no new version, `content_json`, `version` and `page_versions` stay untouched. The page then behaves exactly like a never-published draft: invisible to viewers in tree, overview, direct URL, search results and internal link resolution; visible to editors. Re-publishing works as before and creates the next version. The status badge and the toggle update immediately for the acting editor and for all other connected editors.
- History: list, view, diff (block level with inline text changes), restore (restore = new version).

## Comments
- Page comments: thread at the end of the page, replies, resolve/reopen.
- Inline comments: select text → comment. The selection gets a `commentAnchor` mark with `anchor_id`; the thread shows in the right margin. Anchors survive edits. Resolving removes the highlight; deleting the anchored text detaches the thread (list "detached comments").
- In-house implementation (TipTap comment extensions are paid; not used).
