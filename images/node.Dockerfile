# Copyright The Beesion AI Gateway Authors
# SPDX-License-Identifier: Apache-2.0
#
# The Node images (bee-ai-gateway, bee-agent-server, bee-mcp-restserver): one Dockerfile, the server
# picked by SERVER. Built from the REPO ROOT (npm run images:build does it):
#   podman build -f images/node.Dockerfile --build-arg SERVER=ai-gateway -t bee-ai-gateway:dev .
# @beesionllc/ai-gateway is this checkout's src/, built like the published package. Configuration is a mounted
# YAML file, never baked in (see images/<server>/README.md).
#
# Layer order, so a change to src/ only rebuilds a few MB: the dependencies (one tree, pinned by
# images/<server>/package-lock.json) are their own layer and stay cached until that lock changes;
# the library and the server's files go on top.
ARG SERVER

# ── @beesionllc/ai-gateway from src/ (the same in every image: built once, cached for the three) ──
FROM node:24-alpine AS lib
WORKDIR /lib
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY scripts/build-js.cjs ./scripts/
COPY src ./src
RUN npm run build:js

# ── The server's dependencies (the library's and its own, in one tree): the base of the final image,
# so this big layer is reused as is (a COPY --from would hash all of node_modules on every build) ──
FROM node:24-alpine AS deps
ARG SERVER
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
WORKDIR /app
COPY images/${SERVER}/package.json images/${SERVER}/package-lock.json ./
RUN npm ci --omit=dev
COPY images/node-notices.cjs /tmp/
RUN node /tmp/node-notices.cjs > THIRD_PARTY_NOTICES.txt

# ── The texts of the licenses of the Alpine packages, which Alpine does not include ──
FROM debian:stable-slim AS licenses
RUN mkdir /licenses && cd /usr/share/common-licenses && cp -L GPL-2 GPL-3 LGPL-2.1 MPL-2.0 /licenses/ \
 && cp /usr/share/doc/libgcc-s1/copyright /licenses/GCC-RUNTIME-LIBRARY-EXCEPTION

# ── The server's own files (entrypoint, beesion-ai.js, ai-gateway's llm-adapters/) ──
FROM node:24-alpine AS server
ARG SERVER
COPY images/${SERVER} /server
RUN mkdir /out && cp /server/entrypoint.js /server/beesion-ai.js /out/ \
 && if [ -d /server/llm-adapters ]; then cp -r /server/llm-adapters /out/ && find /out/llm-adapters -name '*.test.js' -delete; fi

# ── Runtime: the dependencies + the library + the server ──
FROM deps
ARG SERVER
ARG PORTS
COPY --from=lib /lib/package.json ./node_modules/@beesionllc/ai-gateway/package.json
COPY --from=lib /lib/dist ./node_modules/@beesionllc/ai-gateway/dist
COPY --from=server /out ./
COPY --from=licenses /licenses ./licenses
COPY LICENSE NOTICE ./
USER appuser
LABEL org.opencontainers.image.title="bee-${SERVER}" \
      org.opencontainers.image.source="https://github.com/Beesion-Technologies/ai-gateway" \
      org.opencontainers.image.licenses="Apache-2.0"
# Documentation only: the real ports come from the mounted config's `transports:` block.
EXPOSE ${PORTS}
# No HEALTHCHECK: the port to probe depends on the mounted config. Define it on the compose/k8s service.
CMD ["node", "entrypoint.js"]
