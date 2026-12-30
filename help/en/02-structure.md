# Structure and the tree

## The levels

Moniki structures content in fixed levels: tenant, space, project, book, chapter, page and page-within-page. Books can also sit directly under a tenant. Every level appears in the navigation tree, so you always see the whole structure of your tenant.

Spaces hold the human wiki. Vaults (if enabled) hold the files for AI agents.

## The SPACES and VAULTS areas

When vaults are enabled for your tenant, the tree splits into two collapsible areas with a line between them: SPACES on top, VAULTS below. The area names stay English in every language. Each area header has a `+`: a new space, or a new vault for tenant admins. Without vaults the tree looks exactly as before. In vaults, folders sit above files and both are sorted by name; Markdown files are shown without their `.md` extension. Clicking a vault file opens it as a wiki-like page you can edit when you have write access (see the help entry on vault files in Editing); readers and protected folders open it read-only. Images open in a viewer, other attachments download.

## The navigation tree

The tree is visible on every page of your tenant. Rows expand and collapse, and the tree remembers which rows you had open. The row you are on is highlighted and scrolled into view.

## Creating something

Hover a row and click the `+` that appears. When several types are allowed, a small popover offers them as icons. A new row appears in place with the name ready to edit: press Enter (or click away) to save, Esc to discard. The header of the tree has a `+` for a new space. Names are the only thing you enter; addresses are generated from them.

## Renaming

Double-click a label in the tree, or select the row and press F2. Enter saves, Esc cancels.

## Moving things by drag & drop

Drag a row and drop it where you want it:

- A dashed outline marks every valid target row.
- A solid outline with a tinted background means: drop inside that row.
- A short line between two rows means: drop before or after it.
- Rows where the drop is not allowed fade out. A collapsed node opens itself when you hover it for a moment, and the tree scrolls along near its edges.

## Deleting

Open the row menu (right-click or the `...` on the row), choose Delete and confirm. Deleting a row deletes everything below it.

## Overview pages

Opening an space, project, book or chapter shows its contents as a list or tiles. These overviews are navigation only — you create and move things in the tree, not in the overview.
