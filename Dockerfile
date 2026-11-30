# syntax=docker/dockerfile:1
# Node 22, not 20: the engine at this ref uses zlib.zstdCompress/zstdDecompress for run logs,
# which Node 20 does not have (see NOTES.md).
ARG NODE_IMAGE=node:22.23.5-slim

# ---- build: engine + pieces from the pinned Activepieces ref, then the runner itself ----
FROM ${NODE_IMAGE} AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g bun@1.4.0
WORKDIR /app
ARG ACTIVEPIECES_REF=
ARG PIECES=
COPY runner.config.json ./
COPY scripts ./scripts
RUN ACTIVEPIECES_REF="${ACTIVEPIECES_REF}" PIECES="${PIECES}" scripts/build.sh \
 && rm -rf .build
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime: only the engine bundle, the piece bundles, compiled src and prod deps ----
FROM ${NODE_IMAGE}
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json /app/runner.config.json /app/build-manifest.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/engine ./engine
COPY --from=build --chown=node:node /app/pieces ./pieces
COPY --chown=node:node LICENSE THIRD_PARTY_LICENSES.md ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health',{headers:{authorization:'Bearer '+process.env.RUNNER_TOKEN}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
