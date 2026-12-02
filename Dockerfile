# syntax=docker/dockerfile:1
# Dayline: one container is the whole product (API, live updates, MCP, the web app). It needs a
# PostgreSQL (DATABASE_URL) and, to chat, an agent runtime (Talon beside it: deploy/selfhost/docker-compose.yml).

# ---- install (cached on the lockfile)
FROM node:24-slim AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
COPY packages/ui/package.json packages/ui/
COPY packages/mcp-stdio/package.json packages/mcp-stdio/
# pnpm applies these to dependencies at install (FluidKit: contents stay with the edge a shape grows from).
COPY patches ./patches
RUN pnpm install --frozen-lockfile

# ---- build the web app
FROM deps AS build
COPY . .
# The app, then the MCP Apps widget into dist/widget (ADR-042; the app build empties dist first).
RUN pnpm --filter @dayline/web exec vite build && pnpm --filter @dayline/web exec vite build --config vite.widget.config.ts

# ---- run
FROM build AS run
ENV NODE_ENV=production \
    DAYLINE_HOST=0.0.0.0 \
    DAYLINE_PORT=4400 \
    DAYLINE_WEB_DIST=/app/apps/web/dist
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    install -d /usr/share/postgresql-common/pgdg; \
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc; \
    . /etc/os-release; \
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends postgresql-client-17; \
    rm -rf /var/lib/apt/lists/*; \
    mkdir -p /backups; \
    chmod +x /app/deploy/entrypoint.sh; \
    chown -R node:node /app/apps/web/dist /backups
# Last, so a new version doesn't rebuild the layers above.
ARG DAYLINE_VERSION=0.1.0-dev
ENV DAYLINE_VERSION=${DAYLINE_VERSION}
USER node
WORKDIR /app/apps/server
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4400/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/app/deploy/entrypoint.sh"]
CMD ["node", "--import", "tsx", "src/main.ts"]
