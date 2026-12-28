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
