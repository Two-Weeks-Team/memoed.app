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
RUN npm test

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json ./
COPY server/authority/capability-wire.mjs ./authority/capability-wire.mjs
COPY server/src ./src
COPY deploy/server/transport-smoke.mjs ./deploy/transport-smoke.mjs
# Files stay root-owned and read-only to the service user.
USER node
# server/src/serve.mjs is the production composition root that does not exist yet
# (see deploy/server/README.md, "P0"). Until it lands this command exits on start.
CMD ["node", "src/serve.mjs"]
