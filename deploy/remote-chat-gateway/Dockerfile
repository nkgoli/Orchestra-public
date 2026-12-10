# syntax=docker/dockerfile:1
# ADR-368/ADR-345: the remote chat gateway as one container. Build from the repository root:
#   docker build -f deploy/remote-chat-gateway/Dockerfile -t orchestra-remote-chat-gateway .
# TLS ends in front of the container. The gateway keeps its state in memory, so run exactly one.
# Configuration comes from the host's secret settings (docs/REMOTE_CHAT.md), never from this file.

ARG NODE_IMAGE=node:22-bookworm-slim

# Compile the service and build only the phone page, from the lockfile.
FROM ${NODE_IMAGE} AS build
WORKDIR /src
ENV npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false
COPY package.json package-lock.json ./
COPY schemas/package.json schemas/
COPY service/package.json service/
COPY app/package.json app/
COPY testkit/package.json testkit/
RUN npm ci --ignore-scripts
COPY schemas schemas
COPY service service
COPY app app
COPY scripts/check-app-bundle-budget.mjs scripts/
COPY deploy/remote-chat-gateway/build-chat-page.mjs deploy/remote-chat-gateway/
RUN node service/scripts/clean-dist.mjs && npm exec --workspace @orchestra/service -- tsc --project tsconfig.json
RUN node deploy/remote-chat-gateway/build-chat-page.mjs /src/chat-page

# The service's production dependencies alone.
FROM ${NODE_IMAGE} AS dependencies
WORKDIR /srv
ENV npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false
COPY package.json package-lock.json ./
COPY schemas/package.json schemas/
COPY service/package.json service/
COPY app/package.json app/
COPY testkit/package.json testkit/
RUN npm ci --omit=dev --workspace @orchestra/service --ignore-scripts

# The gateway: compiled service, wire schemas, and the phone page it serves at /.
FROM ${NODE_IMAGE}
WORKDIR /srv
ENV NODE_ENV=production \
    ORCHESTRA_REMOTE_CHAT_HOST=0.0.0.0 \
    ORCHESTRA_REMOTE_CHAT_PORT=8080 \
    ORCHESTRA_REMOTE_CHAT_STATIC_ROOT=/srv/app/dist
COPY --from=dependencies /srv/node_modules node_modules
COPY package.json ./
COPY schemas schemas
COPY service/package.json service/
# The lockfile places some of the service's dependencies, such as fastify, beside the workspace.
COPY --from=dependencies /srv/service/node_modules service/node_modules
COPY --from=build /src/service/dist service/dist
COPY --from=build /src/chat-page/chat.html app/dist/chat.html
COPY --from=build /src/chat-page/assets app/dist/assets
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "service/dist/composition/remote-chat/gateway-main.js"]
