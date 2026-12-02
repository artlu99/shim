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
