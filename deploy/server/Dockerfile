# syntax=docker/dockerfile:1
# Memoed authority HTTP service image. Build from the repository root:
#   docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target runtime -t memoed-authority:<sha> .
# Node 26.13.1 / npm 11.20.0 match server/package.json engines and the CI pin.
ARG NODE_IMAGE=node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Synthetic unit tests on the same base image (no emulator, no credentials).
FROM ${NODE_IMAGE} AS test
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund --include=dev
COPY server/authority ./authority
COPY server/src ./src
COPY server/tests ./tests
# Deploy files the tests read: the snippet generator, the vhost with its default-server check and the
# README, and the Firestore index definitions (test stage only).
COPY deploy/server/nginx/generate-cloudflare-snippets.sh /deploy/server/nginx/generate-cloudflare-snippets.sh
COPY deploy/server/nginx/api.memoed.app.conf deploy/server/nginx/check-default-server.sh /deploy/server/nginx/
COPY deploy/server/README.md /deploy/server/README.md
COPY server/firebase.json server/firestore.indexes.json ./
RUN npm test

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json ./
COPY server/authority/capability-wire.mjs ./authority/capability-wire.mjs
COPY server/src ./src
COPY deploy/server/transport-smoke.mjs ./deploy/transport-smoke.mjs
# Files stay root-owned and read-only to the service user. The Sync originals directory is the
# only writable path; a new named volume mounted here copies its node:node 0700 ownership.
RUN mkdir -p /var/lib/memoed/originals && chown node:node /var/lib/memoed/originals && chmod 700 /var/lib/memoed/originals
USER node
# Production entrypoint. It reads only environment variables (deploy/server/.env.example),
# refuses to start (exit 78) on missing or invalid configuration, and exits 0 on SIGTERM.
STOPSIGNAL SIGTERM
CMD ["node", "src/serve.mjs"]
