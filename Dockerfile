# syntax=docker/dockerfile:1
FROM --platform=$BUILDPLATFORM node:26-slim AS builder

ARG SOURCE_DATE_EPOCH=1796601600
ARG SOURCE_REVISION=""
ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} \
    SOURCE_REVISION=${SOURCE_REVISION}

WORKDIR /build
COPY . .

RUN npm ci --ignore-scripts \
    && npm run build \
    && mkdir -p /tmp/packs /opt/plurnk \
    && node --input-type=module -e ' \
        import { execFileSync } from "node:child_process"; \
        import { readFileSync, writeFileSync } from "node:fs"; \
        import path from "node:path"; \
        import { packRecords } from "./scripts/lib/npm-json.mjs"; \
        import { projectTarball } from "./scripts/lib/package-projection.mjs"; \
        const rootPkg = JSON.parse(readFileSync("package.json", "utf8")); \
        const overrides = {}; \
        let serviceTarball = ""; \
        for (const ws of rootPkg.workspaces) { \
            const manifest = JSON.parse(readFileSync(path.join(ws, "package.json"), "utf8")); \
            if (manifest.private === true || manifest.name === "@plurnk/plurnk-spec-check") continue; \
            const stdout = execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", "/tmp/packs"], { cwd: ws, encoding: "utf8" }); \
            const [packed] = packRecords(stdout); \
            const archive = path.join("/tmp/packs", packed.filename); \
            await projectTarball(archive, process.env.SOURCE_REVISION ? { gitHead: process.env.SOURCE_REVISION } : {}); \
            overrides[manifest.name] = `file:${archive}`; \
            if (manifest.name === "@plurnk/plurnk-service") serviceTarball = `file:${archive}`; \
        } \
        writeFileSync("/opt/plurnk/package.json", JSON.stringify({ \
            name: "plurnk-container-runtime", \
            private: true, \
            type: "module", \
            dependencies: { "@plurnk/plurnk-service": serviceTarball }, \
            overrides, \
        }, null, 2) + "\n"); \
    ' \
    && npm install --prefix /opt/plurnk --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm -rf /tmp/packs /root/.npm

FROM node:26-slim AS runtime

LABEL org.opencontainers.image.title="plurnk-service" \
      org.opencontainers.image.description="Plurnk agentic operating environment — ACPv2, MCPv2, and Plurnk Web daemon" \
      org.opencontainers.image.url="https://github.com/plurnk/plurnk-service" \
      org.opencontainers.image.source="https://github.com/plurnk/plurnk-service" \
      org.opencontainers.image.licenses="MIT"

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        procps \
        python3 \
        ripgrep \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /opt/plurnk/node_modules /opt/plurnk/node_modules

RUN printf '#!/bin/sh\nexec node /opt/plurnk/node_modules/@plurnk/plurnk-service/dist/service.js "$@"\n' >/usr/local/bin/plurnk-service \
    && chmod 0755 /usr/local/bin/plurnk-service \
    && mkdir -p \
        /var/lib/plurnk/config \
        /var/lib/plurnk/data \
        /var/lib/plurnk/state \
        /var/lib/plurnk/cache \
        /etc/xdg/plurnk/conf.d \
        /etc/xdg/plurnk/mcp.d \
        /workspaces \
    && chown -R node:node /var/lib/plurnk /workspaces

ENV HOME=/var/lib/plurnk \
    XDG_CONFIG_HOME=/var/lib/plurnk/config \
    XDG_DATA_HOME=/var/lib/plurnk/data \
    XDG_STATE_HOME=/var/lib/plurnk/state \
    XDG_CACHE_HOME=/var/lib/plurnk/cache \
    XDG_CONFIG_DIRS=/etc/xdg \
    PLURNK_HOST=0.0.0.0 \
    PLURNK_PORT=1066 \
    PLURNK_SERVICE_ROOTS=project,plurnk,global,system \
    PLURNK_SERVICE_UPDATEABLE=0 \
    NODE_OPTIONS=--max-semi-space-size=4 \
    MALLOC_ARENA_MAX=2

USER node
WORKDIR /workspaces
EXPOSE 1066
VOLUME ["/var/lib/plurnk", "/workspaces"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PLURNK_PORT}/healthz" >/dev/null || exit 1

CMD ["plurnk-service", "start"]
