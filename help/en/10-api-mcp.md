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
