# syntax=docker/dockerfile:1

# ---- build stage: TypeScript -> dist/server, Vite -> dist/web ---------------
FROM node:24-bookworm-slim AS build

WORKDIR /app

# The full `npm ci` below installs better-sqlite3/argon2 from `dependencies`
# too and rebuilds them (implicit node-gyp), so this stage needs the same
# toolchain as the deps stage. It is never shipped: only `runtime` is.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.base.json tsconfig.server.json vite.config.ts ./
COPY src ./src
# The web bundle inlines locales/en/*.json at build time (src/web/i18n.ts).
COPY locales ./locales
# Vite's publicDir (brand icons, see vite.config.ts) is copied into dist/web.
COPY public ./public
# Build scripts: build-icons, build-licenses and build-stack (About stack
# manifest, card F5) run inside `npm run build`. The manifest lands in
# dist/server/stack-manifest.json — the only copy the runtime stage carries,
# because it is the only stage that survives into the image.
COPY scripts ./scripts
# build:mcpb (card F8) bundles the Claude Desktop bridge and packs
# dist/web/downloads/moniki.mcpb from this folder.
COPY desktop-extension ./desktop-extension

RUN npm run build

# ---- deps stage: production node_modules with a native toolchain -------------
# better-sqlite3 and argon2 are native add-ons: npm rebuilds them during every
# install (implicit node-gyp), which needs python3, make and g++. The toolchain
# lives only in the two discarded stages (build, deps), so the shipped runtime
# image stays a plain slim image without build tools.
# All three stages use the same base image: same Node major and same Debian
# release, so the compiled ABI and the C library match the runtime.
FROM node:24-bookworm-slim AS deps

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

# Runtime dependencies only; the lockfile makes the install reproducible.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- runtime stage -----------------------------------------------------------
FROM node:24-bookworm-slim AS runtime

# Build provenance: short commit SHA and released version, passed by release.yml.
ARG MONIKI_COMMIT=dev
ARG MONIKI_VERSION=0.0.0-dev

ENV NODE_ENV=production \
    DATA_DIR=/data \
    MONIKI_COMMIT=${MONIKI_COMMIT}

LABEL org.opencontainers.image.title="Moniki" \
      org.opencontainers.image.description="Self-hosted wiki that behaves like Confluence" \
      org.opencontainers.image.source="https://github.com/monswyk/moniki" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${MONIKI_VERSION}" \
      org.opencontainers.image.revision="${MONIKI_COMMIT}"

WORKDIR /app

# Production dependencies are installed in the deps stage and copied over whole:
# this image has no python/make/g++, so `npm ci` here would fail while rebuilding
# the native add-ons. The lockfile is not needed at runtime.
COPY --from=deps /app/node_modules ./node_modules

# version.ts and i18n.ts walk up to the package.json, so /app/package.json
# must sit above dist/; locales/ is read from the same package root.
# dist/ carries both halves: dist/server (API) and dist/web (SPA, served by
# src/server/web-static.ts with an SPA fallback in production).
COPY --from=build /app/dist ./dist
COPY locales ./locales
COPY package.json ./package.json
# License texts shipped inside the image (card L1): AGPL text, NOTICE.md and
# the generated dependency list (dist/web/licenses.txt, served at /licenses.txt).
COPY LICENSE NOTICE.md ./
# Brand files under /public/ (src/server/web-static.ts) come straight from
# the repo; they are committed build artifacts of `npm run build:icons`.
COPY public ./public

# The node user (uid 1000) owns the writable data volume.
RUN mkdir -p /data && chown node:node /data

# Numeric uid/gid form (hadolint DL3066); 1000 is the "node" user above.
USER 1000:1000

VOLUME /data
EXPOSE 3000

# No curl in the slim image: probe /healthz with Node's global fetch.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/server/server/main.js"]
