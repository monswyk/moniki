# Tenants, hierarchy, permissions, auth

## Tenants
- A tenant separates all data. Every request runs in exactly one tenant context (`ctx.tenantId`).
- Tenant selection: path prefix `/t/<tenantKey>/…` for web routes; API and MCP calls carry the tenant of the session or token.
- A user can belong to several tenants (`tenant_members`). After login the user picks a tenant if more than one.
- Instance admin (`users.is_instance_admin`) creates and disables tenants. At first start a default tenant `default` is created together with the admin from `MONIKI_ADMIN_EMAIL/PASSWORD`.

## Hierarchy
- Space (formerly Organization): the level between tenant and project. The tenant already is the organization.
Tenant > Space > Project > Book > (Chapter > Page > Sub-page …) or (Page directly in book > Sub-page …).
Valid move targets: space → (none, reorder only); project → space; book → project; chapter → book; page → book (top level), chapter, or page (as sub-page, no cycles).

## Roles
| Level | Roles |
|---|---|
| Instance | instance admin |
| Tenant | tenant admin, user |
| Space / Project / Book | admin, editor, reader, none |

- Roles are granted to users or groups on space, project or book. They inherit downwards; a lower level may restrict (`none`) or extend.
- Effective role = most specific grant on the path (book > project > space); among grants on the same level the highest role wins.
- Tenant admins have admin on everything in their tenant.
- Chapters and pages inherit from their book (no own grants).
- `books.is_public`: readable without login.
- Actions: `read` (reader+), `comment` (reader+), `edit` (editor+), `manage` (admin: permissions, delete, move across books).

## Authentication
- Local users, password hash Argon2id. Sessions stored in DB (`sessions`), cookie `moniki_session` (httpOnly, sameSite=lax, secure if BASE_URL is https).
- API tokens for MCP/REST: random 32 bytes, shown once, stored as SHA-256 hash; bound to user and tenant. Each token carries an access level `read` | `full` (default `full`); a `read` token can never change data whatever the roles of its owner (06 "Token access").
- OIDC: later, not in MVP.
- Login rate limit: 10 failed attempts per IP and 15 minutes.
