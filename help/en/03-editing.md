# Writing pages

## Editing directly

As an editor or admin you can write in every page immediately: click into the text and type. There is no edit mode and no Done button; your changes are saved and shared with your colleagues automatically. Viewers read only.

## The slash menu

On an empty line press `/`. A grid of all block types opens; typing filters it, Enter inserts the highlighted block. The same menu offers formatting commands for the selection.

## Block types

The editor offers, among others: headings in four levels, paragraphs, bullet lists, numbered lists and checklists, quotes, code blocks, tables, images, file attachments, info panels in four kinds, collapsible sections, status badges, a table-of-contents block, dividers, two-column blocks, Mermaid flowcharts and BPMN process diagrams.

## Two columns

The two-column block splits the page into two halves, left and right, in a fixed 50/50 split. Each half holds its own blocks, and both follow the same editing rules as the rest of the page.

## Titles

The page title stands above the content and is edited in place like the text below it.

## Vault files

A Markdown file in a vault opens like a wiki page: the editor shows the text as blocks and keeps the file itself as Markdown. If the file starts with a top-level heading, that heading is the title; otherwise the file name shows as the title and is never written into the file. Changes save automatically about a second and a half after the last keystroke and again when you leave the page; opening and closing a file alone changes nothing. "View Markdown" shows the stored text verbatim in a mono font, with Copy; clicking again returns to the editor. Frontmatter at the top of the file shows as a properties row: simple values (text, number, date, list) appear as chips in the spelling written in the file, a click edits one, `+` adds one and the chip's menu removes it — saving rewrites only that property's line, every other byte of the file stays as it was. YAML that is too complex for a chip shows as text and is edited as text. Without frontmatter the row is hidden; the slash menu entry "Properties" creates one. Wiki links such as `[[topic]]` and embedded images appear in the text and survive editing around them; a click opens the target file. Typing `[[` suggests files of the vault by name and path (arrow keys or mouse) and writes the shortest form that stays unique; a link whose target is gone is marked, and clicking it offers to create the file. Pasting or dropping an image stores it as an attachment next to the current file and writes `![[name]]` — on a name clash the upload simply takes a free name; other files are inserted as a link. The page bar's "Versions" button counts the stored versions: the panel lists them with author and source, shows the line diff between two selected versions, and "Restore" writes an older version back as a new version — nothing is lost. At the end of the document a collapsed "Backlinks" section lists the files that link here, only when there are any. Readers and files in protected folders open read-only, without the toolbar. If someone else saved in the meantime, nothing is lost: you can reload the current text or copy your own before deciding. Vaults are live: when someone else (or an agent) changes the file while you have it open, the change appears at once — the new text loads, changed blocks flash briefly and the page bar names the new author, and the tree gains, renames, moves and removes entries without a reload. With your own unsaved change, Moniki merges block by block: blocks you did not touch merge and save on their own; when both changed the same block, the stored text stays and yours shows above it as a marked block with "Use mine" and "Discard". If the file was deleted while open, the message offers "Restore" (when allowed) and "Copy my text".
