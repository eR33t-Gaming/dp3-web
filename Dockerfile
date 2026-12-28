# syntax=docker/dockerfile:1.7
# DP3-Web Multi-Stage Production Dockerfile (Clean-Room — ZERO Retail DP2 Assets Baked In!)
# Mount read-only retail `pball/` at `/data/pball:ro` and optional baked `.cache/` at runtime.

FROM node:24-slim AS builder
WORKDIR /app

# Copy root & workspace manifests first for optimal Docker dependency layer caching
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/bsp/package.json packages/bsp/tsconfig.json ./packages/bsp/
COPY packages/sim/package.json packages/sim/tsconfig.json ./packages/sim/
COPY packages/bots/package.json packages/bots/tsconfig.json ./packages/bots/
COPY apps/server/package.json apps/server/tsconfig.json ./apps/server/
COPY apps/client/package.json apps/client/tsconfig.json ./apps/client/

RUN npm ci --no-audit --no-fund

# Copy clean-room source code ONLY (never copy retail pball/, .cache/, or secrets!)
COPY packages/bsp/src ./packages/bsp/src
COPY packages/sim/src ./packages/sim/src
COPY packages/bots/src ./packages/bots/src
COPY apps/server/src ./apps/server/src
COPY apps/client/index.html apps/client/vite.config.ts ./apps/client/
COPY apps/client/src ./apps/client/src

# Typecheck & compile all 5 workspaces (`@dp3/client` Vite dist + `@dp3/server` tsc dist)
RUN npm run typecheck && npm run build

# Guarantee zero retail DP2 files or local baked caches are embedded inside the container image
RUN rm -rf /app/apps/client/dist/.cache /app/pball /app/.cache

FROM node:24-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    DP3_HOST=0.0.0.0 \
    DP3_PORT=27950 \
    DP3_PBALL_DIR=/data/pball

# Copy runtime workspace graph, compiled dist artifacts, and node_modules as non-root `node`
COPY --from=builder --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages ./packages
COPY --from=builder --chown=node:node /app/apps/server/package.json ./apps/server/
COPY --from=builder --chown=node:node /app/apps/server/dist ./apps/server/dist
COPY --from=builder --chown=node:node /app/apps/server/src ./apps/server/src
COPY --from=builder --chown=node:node /app/apps/client/package.json ./apps/client/
COPY --from=builder --chown=node:node /app/apps/client/dist ./apps/client/dist

# Prepare read-only mount points for retail pball assets and optional pre-baked WebP/KTX2 caches
RUN mkdir -p /data/pball /app/apps/client/dist/.cache /app/.cache/pbr \
 && chown -R node:node /data/pball /app/apps/client/dist/.cache /app/.cache

USER node
EXPOSE 27950

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.DP3_PORT || 27950) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# Note: workspace packages export TS sources; `node --import tsx` boots cleanly on Node 24
CMD ["node", "--import", "tsx", "apps/server/src/index.ts"]
