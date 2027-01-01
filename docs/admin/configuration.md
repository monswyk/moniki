# Configuration

Moniki is configured exclusively through environment variables. Blank values are treated as
unset. On startup the configuration is validated; every problem produces one English line on
stderr (variable name and reason, never the value itself) and the process exits with code 1.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | — | Database connection string. Operation and tests use PostgreSQL: `postgres://…` (or `postgresql://…`). On first start Moniki creates the database if it does not exist (role needs LOGIN CREATEDB), then runs migrations. The build also ships dialect adapters for `mysql://…`/`mariadb://…` and `sqlite:…`; they are not covered by the tests. |
| `BASE_URL` | yes | — | Public URL of this instance, e.g. `https://wiki.example.com`. |
| `SECRET_KEY` | yes | — | Signing secret for sessions and tokens; at least 32 characters. |
| `STORAGE` | no | `fs` | Attachment storage: `fs` (files under `DATA_DIR/files`) or `s3`. `s3` is not implemented in this version — `STORAGE=s3` aborts startup with an error. |
| `S3_ENDPOINT` | only with `STORAGE=s3` | — | S3 endpoint URL. |
| `S3_BUCKET` | only with `STORAGE=s3` | — | S3 bucket name. |
| `S3_ACCESS_KEY` | only with `STORAGE=s3` | — | S3 access key id. |
| `S3_SECRET_KEY` | only with `STORAGE=s3` | — | S3 secret access key. |
| `S3_REGION` | only with `STORAGE=s3` | — | S3 region. |
| `MCP_ENABLED` | no | `true` | Enable the MCP server; `true` or `false` (case-insensitive). |
| `MONIKI_LANGUAGES` | no | (empty) | Comma-separated two-letter language codes to activate, e.g. `de,es,fr`. |
| `MONIKI_ADMIN_EMAIL` | no; only as a pair | — | Email of the initial instance admin. |
| `MONIKI_ADMIN_PASSWORD` | no; only as a pair | — | Password of the initial admin; at least 12 characters. |
| `PORT` | no | `3000` | HTTP listen port (1–65535). |
| `LOG_LEVEL` | no | `info` | Log level: `fatal`, `error`, `warn`, `info`, `debug` or `trace`. |
| `DATA_DIR` | no | `/data` | Data directory for uploads and the SQLite database. The Docker image runs as uid 1000: the directory (or the host path mapped to `/data`) must be writable by uid 1000, otherwise startup fails with `unable to open database file` — see [installation.md](installation.md). |
| `VAULT_MIRROR_DIR` | no | (unset) | Target folder of the read-only folder mirror (docs/spec/13 section 9): Moniki writes switched-on vaults as plain `.md` files and attachments into `<VAULT_MIRROR_DIR>/<tenant key>/<vault name>/`, one direction only (database to folder). Must be an absolute path inside the container, normally a mounted share writable by uid 1000. Unset keeps the feature invisible: no switch in Settings > Vaults, no writes. The per-vault switch defaults to off; turning it off stops writes and leaves the files. |
| `MAX_UPLOAD_MB` | no | `50` | Upload size cap per attachment file in megabytes (integer ≥ 1). Oversized uploads answer `413`. |
| `MONIKI_RESTORE_MAX_MB` | no | `2048` | Upload size cap for restore archives in megabytes (integer ≥ 1), enforced while streaming the upload (docs/spec/11 section 8). Oversized restore uploads answer `413`. |
| `COLLAB_MAX_DOCS` | no | `200` | Collaboration documents held in memory at once (integer ≥ 1). Above the limit the least recently used document without a connected editor is stored and evicted; unloaded documents are re-read from the database on the next connection (docs/spec/01 "Resource targets"). |
| `STT_URL` | no | (empty) | Voice-to-text: base URL of an OpenAI-compatible speech endpoint (docs/spec/12). Empty keeps the feature off. The request goes to `<STT_URL>/v1/audio/transcriptions`; a trailing slash and an already included `/v1` are accepted — `http://speech.example.com:9000`, `http://speech.example.com:9000/` and `http://speech.example.com:9000/v1` all address `http://speech.example.com:9000/v1/audio/transcriptions`. Requires `STT_MODEL`; setting `STT_URL` alone aborts startup with an error naming `STT_MODEL`. |
| `STT_MODEL` | only with `STT_URL` | — | Model name forwarded to the speech endpoint. |
| `STT_API_KEY` | no | (empty) | Optional bearer key sent as `Authorization: Bearer <key>`. Never logged and never part of an API answer. |
| `STT_MAX_SECONDS` | no | `120` | Maximum recording length in seconds advertised to the browser (integer 5–600). |
| `SOURCE_URL` | no | `https://github.com/monswyk/moniki` | Source address behind the footer version link on every page including the login (card L1, AGPL-3.0 section 13). Operators running a modified version point it at the source of their version; users of a network offering must be able to reach the source there. Must be an http(s) URL. |

`MONIKI_ADMIN_EMAIL` and `MONIKI_ADMIN_PASSWORD` must be set together or not at all. `S3_*`
variables that are set while `STORAGE=fs` are ignored.

Logs are JSON on stdout. The fields `req.headers.authorization`, `req.headers.cookie`,
`*.password` and `*.token` are redacted (value replaced by `[REDACTED]`).

## Connect an MCP client

Moniki serves the Model Context Protocol at `/mcp` on the instance URL, e.g.
`https://wiki.example.com/mcp` (Streamable HTTP). A client authenticates with a Moniki API
token (created in the web UI under Settings → API tokens) as a bearer token; a session cookie
is not accepted. Generic client configuration (`mcp.json`-style, Claude Desktop and similar):

```json
{
  "mcpServers": {
    "moniki": {
      "url": "https://wiki.example.com/mcp",
      "headers": { "Authorization": "Bearer mk_<your-token>" }
    }
  }
}
```

The endpoint is stateless and answers JSON responses; only POST is served. Tool calls run with
the permissions of the token's user and tenant — the same checks as the web UI applies. API
tokens carry an access level (`read` | `full`): a read-only token can use only tools and
endpoints that change nothing, changing attempts answer `token_read_only`, and changing tools
are not even listed for it. `MCP_ENABLED=false` switches the endpoint off entirely (every
request answers 404). A single
tenant can additionally turn MCP off with the `mcpEnabled` setting (default true); while it is
off, `/mcp` answers 403 for that tenant's tokens and a tenant admin re-enables it through the
`update_tenant_settings` tool or the settings API.

Pages, chapters and books are also exposed as MCP resources (`moniki://page/<id>` and similar),
and files travel both ways within the configured limits: downloads (attachments, font files,
backup archives) arrive as embedded base64 resources up to `MAX_UPLOAD_MB`, uploads accept
base64 parts in the tool arguments, and backup archives may instead be referenced by file name
when they already sit under the data directory's `backups` folder.

### Diagram tools

Agents create and change diagrams on a page through five tools (docs/spec/12): `list_diagrams`
(all diagram blocks in reading order, nested containers included), `get_diagram` (one block's
type, source, version), `create_diagram` (insert `mermaid` or `bpmn` at `start`, `end` or after
a block), `update_diagram` (replace one block's source, guarded by `base_version`) and
`validate_diagram` (check a source without storing it). Mermaid sources are validated by
mermaid itself inside a dedicated worker thread that starts on first use and stops after about
a minute idle — an idle server does not hold its ~100 MB. BPMN sources need no coordinates:
the server computes the layout.

### Claude Desktop extension

The Claude Desktop extension (`desktop-extension/`, manifest_version 0.3) is built into
`dist/web/downloads/moniki.mcpb` and served for download at `/downloads/moniki.mcpb`; the
"MCP and API" settings page offers it as "Download extension". The packed bridge is a pure
relay from stdio to `/mcp`, so administrators get no extra configuration — the user enters
address and token in Claude Desktop under Settings > Extensions.

#### Internal certificates

If the instance serves HTTPS with a certificate from an internal certificate authority, the
extension user must set the certificate file of that CA in the extension's optional
"CA certificate file" field — without it Node.js does not trust the instance and the
extension answers with a clear hint. Moniki never disables certificate verification and the
extension offers no such option; ship the full chain (leaf certificate signed by the
internal CA) and hand out the CA certificate file to the users.

## Docker Compose variables

`compose.yaml` reads these variables from the same `.env` file (Compose interpolation). They
orchestrate the containers only and are not read by the Moniki process:

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MONIKI_VERSION` | no | `latest` | Image tag of `ghcr.io/monswyk/moniki` to run, e.g. `0.1.7`. |
| `MONIKI_PORT` | no | `3000` | Host port the container's port 3000 is published on. |
| `MONIKI_DATA` | no | `./data` | Host directory mounted as `/data` (uploads, SQLite); must already exist and be writable by uid 1000 (the container's user) before the first start. |
| `MONIKI_MIRROR` | no | `./vault-mirror` | Host folder mapped to the container's `/vault-mirror` when the commented folder-mirror volume in `compose.yaml` is enabled; pair it with `VAULT_MIRROR_DIR=/vault-mirror`. |
| `MONIKI_PG_DATA` | no | `./pgdata` | Host directory for the PostgreSQL data directory. |
| `POSTGRES_USER` | no | `moniki` | User created by the `postgres:15` container. |
| `POSTGRES_PASSWORD` | yes (compose) | — | Password for that user; Compose refuses to start without it. |
| `POSTGRES_DB` | no | `moniki` | Database created by the `postgres:15` container. |

With `compose.yaml`, `DATABASE_URL` must point at the `postgres` service, e.g.
`postgres://moniki:***@postgres:5432/moniki`.
