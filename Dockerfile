# Build with Bun (the package manager), run on Node 26. The runtime image
# never needs Bun: node_modules is copied in from the build stage.
FROM oven/bun:1-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

FROM node:26-slim
WORKDIR /app

# The compose healthcheck probes with curl, not node: a probe that
# cold-starts a JS runtime every 30s burns CPU/RAM on a box that fights
# bursts, and a bare exit 1 hides the failure reason that curl prints.
# node:26-slim ships without curl — install it here, as root, before the
# USER switch below.
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src

# SQLite store lives here (SQLITE_PATH=/app/data/shim.sqlite, compose volume
# shimdata). The dir must EXIST and be owned by the image user: docker seeds
# a fresh named volume by copying this path's ownership — a mount point
# created at attach time would be root-owned and the app would die with
# EACCES on first write. `node` is uid/gid 1000, the same ids the Bun image's
# `bun` user had, so an existing shimdata volume keeps working.
RUN mkdir -p /app/data && chown node:node /app/data

ENV NODE_ENV=production
ENV TZ=UTC
ENV PORT=3000

# .git is not in the image. Compose passes the sha at build time.
ARG SHIM_GIT_SHA=unknown
ENV SHIM_GIT_SHA=${SHIM_GIT_SHA}

USER node
EXPOSE 3000

# No image-level HEALTHCHECK: docker-compose.yml defines both services'
# probes and overrides this layer's copy anyway — one source of truth.
# Node 26 strips the TypeScript types itself; no loader and no build step.
CMD ["node", "src/shim-service.ts"]
