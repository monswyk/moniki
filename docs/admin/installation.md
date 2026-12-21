# Installation

Moniki ships as a Docker image (`ghcr.io/monswyk/moniki`). Supported ways to run it: Docker
Compose on any Linux host, or the Unraid template. All configuration is environment
variables — see [configuration.md](configuration.md).

## Docker Compose quick start

1. Create a directory for the deployment and put `compose.yaml` and `.env.example` in it — clone
   the repository or download both files from GitHub. Releases currently ship only the container
   image, not these files.
2. Create the environment file: `cp .env.example .env`, then set at least `DATABASE_URL`,
   `BASE_URL`, `SECRET_KEY` and `POSTGRES_PASSWORD`. With `compose.yaml` the database host is
   the `postgres` service, e.g.
   `DATABASE_URL=postgres://moniki:***@postgres:5432/moniki`.
3. Create the data directory before the first start with the ownership the container needs. The
   Moniki image runs as uid 1000 and writes to `/data`, which is mapped to `MONIKI_DATA`
   (default `./data`). Docker creates a missing host directory as `root:root`, which uid 1000
   cannot write to; the symptom is a crash loop with `unable to open database file`. Create it
   correctly instead (as root): `install -d -o 1000 -g 1000 data`.
4. Start: `docker compose up -d`
5. Check: `curl http://localhost:3000/healthz` should answer `{"status":"ok", ...}`; the web UI
   listens on `MONIKI_PORT` (default 3000).

Compose-only variables (`MONIKI_VERSION`, `MONIKI_PORT`, `MONIKI_DATA`, `MONIKI_PG_DATA`,
`POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`) are listed in
[configuration.md](configuration.md#docker-compose-variables).

## Unraid template

The template file is `unraid/moniki.xml` (not listed in Community Applications yet).

1. Copy `unraid/moniki.xml` to `/boot/config/plugins/dockerMan/templates-user/` on the Unraid
   machine (e.g. over SMB to the `flash` share).
2. Docker page → **Add New Container** → pick **Moniki** in the *Template* dropdown.
3. Keep or adjust the `/data` mapping (default `/mnt/user/appdata/moniki`) and the host port.
   The container runs as uid 1000, so the mapped folder must be writable by uid 1000 — before
   the first start grant that via the share's access settings or run
   `chown -R 1000:1000 /mnt/user/appdata/moniki` in the Unraid terminal. A folder uid 1000
   cannot write to makes the container crash-loop with `unable to open database file`.
4. Fill in `BASE_URL` and `SECRET_KEY` (≥ 32 characters). Operation and tests use
   PostgreSQL: point `DATABASE_URL` at your PostgreSQL server — the connecting role needs
   LOGIN CREATEDB; on first start Moniki creates the database if it does not exist, then
   runs migrations. A single-container setup can instead leave the template default
   `sqlite:/data/moniki.db` (the SQLite adapter ships, but only PostgreSQL is tested).
5. Optionally set `MONIKI_ADMIN_EMAIL` + `MONIKI_ADMIN_PASSWORD` to create the first admin
   while the database is still empty.

## Reverse proxy

Terminate TLS in front of Moniki and set `BASE_URL` to the public URL. The proxy **must
forward WebSockets for `/collab`** (live collaboration runs on the same port as the web UI).
nginx example:

```nginx
location / {
    proxy_pass http://moniki:3000;  # host or Docker service name of the container
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 86400s;
}
```

## Backup

Backup and restore are part of the app since spec 11: in the settings ("Backup" page) any
scope (instance, tenant, organization, project, book) can be downloaded as a documented
ZIP and restored again (REPLACE). That covers structure, pages, versions, comments,
attachments, users, groups and grants — never sessions, API tokens, invitation links or
live editor state.

Mechanics of the in-app path (spec 11, settings → Backup page):

- **Who sees it**: the menu item appears for users with admin rights on at least one scope;
  the picker tree offers instance/tenant nodes only to instance/tenant admins.
- **Format**: a ZIP named `moniki-backup-<scope>-<name>-<UTC timestamp>.zip` containing
  `manifest.json` (scope, path, creation date, Moniki version, counts), one NDJSON file per
  table under `data/` and every attachment bit under `attachments/`.
- **Restore**: the archive is uploaded (file picker or drag & drop), inspected before
  anything changes (`/api/backup/validate`), and only applied after the target name is typed
  in full. A restore first writes an automatic backup of the current state to
  `<DATA_DIR>/backups/pre-restore/` (with the Compose default: `/data/backups/pre-restore/`)
  and then replaces the scope atomically; the result message names that file with the full path
  it was written to.
- **Upload limit**: restore uploads are capped by `MONIKI_RESTORE_MAX_MB` (default 2048,
  see [configuration](configuration.md)); oversized uploads are refused with HTTP 413.

The operator-level backup below stays valid and is the only one that covers everything
including sessions and tokens; a consistent backup has two parts — do both in one short
maintenance window (stop the app container briefly) so database and files match:

1. **Database dump** — `pg_dump`. With the
   compose setup: `docker compose exec postgres pg_dump -U moniki moniki > moniki.sql`.
   With the `sqlite:/data/moniki.db` default no separate dump is needed — the database file lives under `/data`.
2. **Copy of `/data`** — attachments and (for SQLite) the database, e.g.
   `rsync -a ./data/ /backup/moniki/` or the Unraid share behind the `/data` mapping.
