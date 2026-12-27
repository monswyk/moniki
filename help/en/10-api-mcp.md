# Tokens and AI access

## API tokens

Open Settings and open API tokens. Create a personal token, optionally with an expiry date. The secret is shown exactly once — copy it into your tool right away; a token can only be revoked later, never read again. Tenant admins additionally see and revoke all tokens of their tenant.

## Connecting an MCP client

Moniki speaks MCP (Model Context Protocol). Point your MCP client to the address of this Moniki instance followed by `/mcp`, and authenticate with your API token as bearer token. The client can then read and write content the same way you can — a token works as you, so create one per tool and revoke it when the tool goes away.
