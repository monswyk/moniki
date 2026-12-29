# Tokens and AI access

## MCP and API

Open Settings and open MCP and API. Create a personal token with a name, pick its access and
optionally an expiry. "Read only" is the preselected default and can never change anything
— reach for "Full access" only when a program really has to write. The secret is shown
exactly once — copy it into your tool right away; a token can only be revoked later, never
read again. Tenant admins additionally see all tokens of their tenant and can switch tenant-wide
MCP access off; connected clients lose it at once.

## Connecting an MCP client

Moniki speaks MCP (Model Context Protocol). The page's "Connect a client" block shows the address
of this instance followed by `/mcp`, the Authorization header and a ready-made Claude Code command,
each with a copy button — authenticate with your token as bearer token. The client can then read
content the same way you can; with a full-access token it can also write. A token works as you, so
create one per tool, prefer read-only and revoke it when the tool goes away. Tokens keep working
for the plain API even when MCP is switched off.

## Connect Claude Desktop

Claude Desktop connects through a desktop extension — no Node.js and no public address needed. On the
"MCP and API" page use "Download extension" to get `moniki.mcpb`. In Claude Desktop open Settings >
Extensions, add the file and enter the address of your instance (with or without `/mcp`) together with
a token from the page. If Moniki runs with a certificate from an internal certificate authority, point
the optional CA certificate setting at that certificate file. The extension only forwards requests, so
new Moniki tools appear without a new extension; with a read-only token Claude Desktop can only read.

## Managing vaults

Open Settings and open Vaults, listed after Backup; the page is visible to tenant admins only.
Switch "Use vaults in the tenant <name>" on — it is off by default. Switching it off asks for a
short confirmation: agents lose access, all files are kept. While the switch is off, only the
switch and its explanation are shown.

When vaults are on, the page lists every vault with its name, file count, the agents with access
and the last change with time and author. Agents with access are the users holding a role on the
vault, tenant admins excluded; more than three are shown as `+n`. Per vault: Rename, Manage
access, Export and Delete — Delete confirms and moves the vault to the vault trash, where you
can restore it or purge it.

"New vault" asks only for a name. "Manage access" grants users and groups the role admin, editor
or reader, and adds, changes and removes these grants. As the hint on the page says, give every
agent its own user and its own token under Settings > MCP and API.

"Import folder" takes a ZIP file or a folder picked in the browser, which the browser packs into
a ZIP. It targets a new or an existing vault, runs a check first and lets you choose what happens
to existing files: skip, replace or keep both. The import then shows progress and ends in a
report.

## Agents and vaults

When the tenant has vaults switched on, agents work in a vault like in a folder of files. The tools
take a vault (name or id) and a path: `list_vaults`, `vault_list`, `vault_read`, `vault_write`,
`vault_edit`, `vault_append`, `vault_mkdir`, `vault_move`, `vault_delete` and `vault_restore`,
`vault_search`, `vault_backlinks`, `vault_history` and `vault_read_version`. Every replacement names
the content hash of the last read; a stale hash answers `version_conflict` with the current one, and
`vault_edit` only changes text that matches exactly once. Errors name similar paths and the missing
step so an agent can continue. A single file is also readable as the resource
`moniki://vault/<vault id>/<path>`. Vault roles and protected folders apply exactly as in the app,
and with a `read` token the changing tools are not offered at all.
