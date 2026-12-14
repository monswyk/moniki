# syntax=docker/dockerfile:1

# ---- build stage: TypeScript -> dist/server, Vite -> dist/web ---------------
FROM node:24-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.base.json tsconfig.server.json vite.config.ts ./
COPY src ./src
# The web bundle inlines locales/en/*.json at build time (src/web/i18n.ts).
COPY locales ./locales

RUN npm run build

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
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${MONIKI_VERSION}" \
      org.opencontainers.image.revision="${MONIKI_COMMIT}"

WORKDIR /app

# Runtime dependencies only; the lockfile makes the install reproducible.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# version.ts and i18n.ts walk up to the package.json, so /app/package.json
# must sit above dist/; locales/ is read from the same package root.
# dist/ carries both halves: dist/server (API) and dist/web (SPA, served by
# src/server/web-static.ts with an SPA fallback in production).
COPY --from=build /app/dist ./dist
COPY locales ./locales
COPY package.json ./package.json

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
