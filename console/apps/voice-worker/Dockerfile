# The voice worker image (E64.9, #1512). Built from console/ like the API image:
#   docker build -f apps/voice-worker/Dockerfile .
# It holds no database and no owner data beyond the calls in progress. Configuration: README, "Configuration".
FROM node:24-slim AS base
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
# npm ci needs the manifest of every workspace the lockfile names; only the worker's dependencies are installed.
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/
COPY apps/cli/package.json ./apps/cli/
COPY apps/mcp-ui/package.json ./apps/mcp-ui/
COPY apps/voice-worker/package.json ./apps/voice-worker/
COPY packages/shared ./packages/shared/
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/hexactra-agent/package.json ./packages/hexactra-agent/
COPY packages/hexactra-browser-agent/package.json ./packages/hexactra-browser-agent/
COPY packages/hexactra-kgraph/package.json ./packages/hexactra-kgraph/
COPY packages/hexactra-web-agent/package.json ./packages/hexactra-web-agent/
COPY packages/hexactra-files-agent/package.json ./packages/hexactra-files-agent/
COPY packages/hexactra-voice-agent/package.json ./packages/hexactra-voice-agent/
RUN npm ci --workspace=@hexactra/voice-worker --include-workspace-root

FROM base AS build
COPY --from=deps /app ./
COPY tsconfig.base.json ./
# The worker's sources only: spike/ (E64.3) is never part of the image.
COPY apps/voice-worker/package.json apps/voice-worker/tsconfig.json apps/voice-worker/tsconfig.build.json ./apps/voice-worker/
COPY apps/voice-worker/src ./apps/voice-worker/src
RUN npm run build --workspace=@hexactra/voice-worker

FROM base AS production
ENV NODE_ENV=production
# The system root certificates (#1600): node:24-slim has none, and @livekit/rtc-node's native core reads them to open its TLS
# connection to LiveKit (Node's own HTTP calls use Node's bundled roots, which is why only joining a room failed).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/apps/voice-worker/dist ./apps/voice-worker/dist
COPY apps/voice-worker/package.json ./apps/voice-worker/
WORKDIR /app/apps/voice-worker
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
