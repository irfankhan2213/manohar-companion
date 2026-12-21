# Multi-stage production build for Manohar Companion (Unified Frontend + Backend + SQLite)
FROM node:22-alpine AS builder

WORKDIR /app

RUN npm install -g pnpm@10.25.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/agent/package.json apps/agent/package.json

RUN pnpm install --frozen-lockfile

COPY packages/ packages/
COPY apps/ apps/

# Reuse the portable runtime from the checked-in Windows installer.
# The build then packages the same bundle that the OTA endpoint serves.
RUN apk add --no-cache zip \
    && mkdir -p apps/web/public/tally-agent-windows \
    && unzip -p apps/web/public/tally-agent-windows.zip tally-agent-windows/node.exe > apps/web/public/tally-agent-windows/node.exe \
    && test -s apps/web/public/tally-agent-windows/node.exe

RUN pnpm build \
    && unzip -p apps/web/public/tally-agent-windows.zip tally-agent-windows/tally-agent.mjs | cmp - apps/agent/dist/tally-agent.mjs \
    && rm -rf apps/web/dist/tally-agent-windows

FROM node:22-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=80
ENV DB_PATH=/data/manohar.sqlite

RUN npm install -g pnpm@10.25.0

# Copy workspace manifests only so runner stays lean and caches prod installs
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json

# Install production dependencies only
RUN pnpm install --prod --frozen-lockfile

# Copy compiled bundles from builder
COPY --from=builder /app/packages/shared/dist packages/shared/dist
COPY --from=builder /app/apps/server/dist apps/server/dist
COPY --from=builder /app/apps/web/dist apps/web/dist
COPY --from=builder /app/apps/web/public/tally-agent-windows apps/web/public/tally-agent-windows

# Persistent volume directory for SQLite database
RUN mkdir -p /data
VOLUME /data

EXPOSE 80

CMD ["node", "apps/server/dist/index.js"]
