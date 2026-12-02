# Run on Node 26 Alpine. npm installs from the one committed lockfile.
FROM node:26-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:26-alpine
WORKDIR /app

# Alpine ships BusyBox wget for the Compose healthcheck, so no downloader is
# installed here. ca-certificates is explicit for anything that uses the
# system trust store (Node bundles its own roots by default).
RUN apk add --no-cache ca-certificates

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src

# SQLite store lives here (SQLITE_PATH=/app/data/shim.sqlite, compose volume
# shimdata). The dir must EXIST and be owned by the image user: docker seeds
# a fresh named volume by copying this path's ownership — a mount point
# created at attach time would be root-owned and the app would die with
# EACCES on first write. `node` is uid/gid 1000 on Alpine, the same ids the
# previous Debian image used, so an existing shimdata volume keeps working.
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
