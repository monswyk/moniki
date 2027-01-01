# Vaults (LLM wiki)

Concept approved in the wiki ("30 Moniki – Vaults", 27.12.2026); mockups approved 27.12.2026 (`design/screens/VaultDoc.dc.html`, `VaultDrag.dc.html`, `VaultDrop.dc.html`, `VaultSettings.dc.html`, rendered images in `design/png/`). A vault is a work area for AI agents: agents work with Markdown files, humans see normal pages. Everything lives in the database. The goal is to replace Obsidian.

Terminology (00): Spaces = human wiki (tree above the divider), Vaults = LLM wiki (below the divider). Neither word is translated in any language. The screens still label the upper tree area "WIKI" and carry "organization" sample text; binding are the terms "Spaces" (area) and "Space" (level) from 00 and 03 — where a screen differs in wording, this spec wins.

## 1 What a vault is

- A vault is a top-level area of a tenant. A tenant can have any number of vaults (`VaultSettings.dc.html` lists them with name, file count, agents with access and last change). Vaults appear in the left tree below the spaces, separated from them by a horizontal line. There is no separate tenant type.
- Vaults are optional per tenant: tenant setting `vaultsEnabled` (stored in `tenant_settings` like `mcpEnabled`), default `false`. While it is off: no vault UI is shown, every vault endpoint on REST and every vault tool on MCP answer the machine code `vaults_disabled` (HTTP 403), the folder mirror (section 9) stops, and all vault data stays untouched.

## 2 Content and naming

- A vault holds free folders, `.md` files and attachments (images and any other files).
- A path is the node names joined by `/` (no leading slash).
- Names are unique per folder, compared case-insensitively. Forbidden names: empty, `.`, `..`, anything containing `/`, `\` or control characters. Maximum 200 characters per name, 1000 characters per path.

## 3 Markdown is the only truth

- The Markdown text of a file is the content (UTF-8). Line endings are kept exactly as stored. Moniki never rewrites a file as a whole — no normalising, no reformatting.
- The web editor is the same editor as in spaces (04). On save only the edited blocks are written back; every other byte of the file stays identical (card V2). Markdown Moniki does not understand stays untouched as a source block (V-E6).
- Attachments are binary blobs, not text; they are addressed by their vault path.

## 4 Versions, no publishing

- There is no publishing in a vault (V-E7). Every write is live immediately and creates a version: number, author, source (`ui` | `mcp` | `import`) and the token name when the source used a token.
- Coalescing: a write by the same author with the same source within 5 minutes of the newest version updates that version instead of adding a new one — unless another author wrote in between, in which case a new version is created.

## 5 Write conflicts

- Every write names the content hash it is based on (sha-256 hex digest of the file content the writer last read). If the current hash differs, the answer is `version_conflict` (HTTP 409) and nothing is written. This applies identically to the web editor, REST and MCP, so an agent never overwrites foreign changes (write semantics of 06/12 applied to files).

## 6 Permissions

- New object type `vault` in `permissions` (03) with roles admin, editor, reader. A grant on the vault covers all its nodes; no tenant member has any vault access automatically except tenant admins (admins have admin on everything in their tenant, 03).
- A folder can be marked protected. Below a protected folder (that folder and its whole subtree) only vault admins may write; reading follows the normal roles. This is how guidance documents are shielded from agents (V-E8).
- Read tokens (06 "Token access") can never write, whatever the roles of their owner.

## 7 Links and embeds

- Link syntax as in Obsidian: `[[Name]]`, `[[path/Name]]`, `[[Name|Alias]]`, `[[Name#Heading]]`; embeds `![[file]]`.
- Resolution order: an exact path first; otherwise a file name that is unique in the vault; an ambiguous file name resolves to the nearest file (fewest path steps up to the common folder, starting next to the linking file). A heading matches a heading in the target file.
- Displaying links never changes the text of a file.
- Renaming or moving a file updates the links that point to it; only the target part of the link text changes, surrounding text and aliases stay as written. Links are tracked in `vault_links` (02) so the update finds them.

## 8 Trash

- Delete is a soft delete into the trash with restore, like the space levels (02 "Deletion"). Deleting a folder takes its subtree. Purge removes nodes, their versions and their attachment data.

## 9 Folder mirror

- Moniki continuously writes each vault as plain files into a directory under `DATA_DIR` (`DATA_DIR/vaults/<vault key>/`), a mirror only for reading — programs that read a folder today keep working (concept "Ordnerkopie"). Writes go through the UI, REST or MCP, never into the mirror. The mirror stops while `vaultsEnabled` is off (section 1). Mirror files carry the current file content byte-for-byte.

## 10 Copy and move between vault and space

- Dragging a file or folder across the divider makes Moniki ask "Copy" or "Move", with "Copy" preselected, plus "Cancel" (`VaultDrop.dc.html`, V-E9).
- Vault → space: the file becomes a normal page in the target section; attachments it embeds with `![[…]]` are copied along as page attachments. Move removes the file from the vault (through the trash).
- Space → vault: the page content is converted with the same GitHub-flavored Markdown converter as export/import (08); page attachment images become vault files referenced by `![[…]]`. Move removes the source page (through the trash).
- Before the action the dialog names everything Markdown cannot carry, so nothing is lost silently: page comments, page version history and page permissions stay behind; canvas content is never converted and stays an attachment (concept "Bestand"); any block that cannot round-trip through Markdown is listed by name.

## 11 MCP tools (card V4)

Vault tools follow the path-based style of files: list, read, write, replace a text passage, move, delete, search. Full rules in this spec; the tool list lives in 06.

- While the tenant's `vaultsEnabled` is off every vault tool answers `vaults_disabled` (403).
- Writes name the content hash they are based on; a stale hash answers `version_conflict` (409) (section 5).
- A `read` token never sees a changing vault tool (06 "Token access").

## 12 Backup and restore (card V11)

Vaults live in the backup format since version 2 (`11-backup-restore.md`): instance and
tenant archives carry every vault with its folders, files, versions, links, attachment
bytes, grants and trash rows; the new **vault** scope exports and restores a single vault
(into itself or, at tenant level, into a new vault), and vault admins may back up their
own vault. Restoring an archive that carries vault data replaces the vaults inside the
target scope and re-resolves every link after the commit; **an archive without vault data
never deletes vaults** — existing vaults, their grants and their stored bytes survive
untouched, which keeps every version 1 archive restorable. The tenant's `vaultsEnabled`
switch travels in the projected `vault_settings` entity of tenant and instance archives;
backup and restore themselves ignore the switch — it gates the feature, never the data.
Each exported vault also gets the readable mirror `vault-files/<tenant>/<key>/` with the
live Markdown files at their real paths plus JSON sidecars (section 3.1 of the backup
spec); restore reads only the NDJSON files.

## 13 Not included

WebDAV / network drives, Obsidian plugins, canvas editing (canvas files stay attachments), working offline, and a web search UI — search does not exist in Moniki yet (spec 05 is not implemented). The "+ Vaults" button of the screens is part of that search and is NOT built until spec 05 exists.
