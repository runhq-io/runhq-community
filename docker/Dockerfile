# syntax=docker/dockerfile:1.7
#
# RunHQ Community — container image.
#
#   docker compose -f docker/compose.yaml up -d --build      (recommended)
#   docker build -f docker/Dockerfile -t runhq-community .   (build context = repo root)
#   docker run -d -p 127.0.0.1:3001:3001 -e RUNHQ_PUBLISHED_AT=127.0.0.1:3001 \
#     -v runhq-data:/data --read-only --tmpfs /tmp runhq-community
#
# RUNHQ_PUBLISHED_AT names the host-loopback address the port is published at: the
# server listens on every interface of the container and refuses to start like that
# without TLS unless it is reachable through a loopback publish alone.
#
# Two stages: `build` compiles the server and the web app; the runtime stage holds
# only the deployed server (production dependencies), the static web app, git and a
# shell for the agents — no compilers, no package-manager caches. It runs as an
# unprivileged user with a read-only root filesystem (see compose.yaml); everything
# RunHQ writes lives in /data.
#
# The base image is pinned by digest; it is bumped in RunHQ's source repository, from which
# this tree is published.

ARG NODE_IMAGE=node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /src

# Native modules (better-sqlite3, node-pty) build from source when no prebuilt
# binary matches.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
RUN corepack enable && corepack install

# Manifests first so the dependency layer caches across source edits.
COPY packages/protocol/package.json packages/protocol/
COPY packages/shared/package.json packages/shared/
COPY packages/runtime/package.json packages/runtime/
COPY packages/ui/package.json packages/ui/
COPY server/package.json server/
COPY client/package.json client/
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY packages/ packages/
COPY server/ server/
COPY client/ client/

# Server and its workspace libraries, then the web app as the Community edition.
RUN pnpm --filter "@runhq/server..." build \
 && pnpm --filter @runhq/server-web build:community

# A self-contained copy of the server with production dependencies only.
RUN pnpm --filter @runhq/server deploy --prod /out/server \
 && cp -r client/dist-community /out/web

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

# Tools the agents and git worktrees need at run time. tini reaps the agents'
# child processes.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git bash ca-certificates curl jq openssh-client ripgrep tini \
 && rm -rf /var/lib/apt/lists/*

# Unprivileged runtime user (no login shell needed; agents get bash explicitly).
RUN groupadd --system --gid 10001 runhq \
 && useradd --system --uid 10001 --gid runhq --home-dir /data/home --no-create-home --shell /bin/bash runhq \
 && mkdir -p /data/home \
 && chown -R runhq:runhq /data \
 && chmod 0700 /data

WORKDIR /app
COPY --from=build --chown=root:root /out/server /app/server
COPY --from=build --chown=root:root /out/web /app/web

# Git's credential helper: GitHub tokens for linked repositories come from the
# server (/api/internal/git-credential). HOME is on the data volume, so the
# helper is set in the system config, which isolated jobs' configs name too.
COPY --chown=root:root server/git-credential-runhq /usr/local/bin/runhq-git-credential
RUN chmod 0755 /usr/local/bin/runhq-git-credential \
 && git config --system credential.helper /usr/local/bin/runhq-git-credential \
 && git config --system credential.useHttpPath true

# Listen on all interfaces INSIDE the container; compose publishes the port on
# the host's loopback only and says so (RUNHQ_PUBLISHED_AT). Coder CLIs the user installs (`npm i -g …`) go to the
# data volume, so they survive upgrades and the root filesystem stays read-only.
ENV NODE_ENV=production \
    RUNHQ_EDITION=community \
    HOST=0.0.0.0 \
    PORT=3001 \
    DATA_DIR=/data \
    HOME=/data/home \
    RUNHQ_WEB_DIST=/app/web \
    NPM_CONFIG_PREFIX=/data/npm-global \
    PATH=/data/npm-global/bin:$PATH

USER 10001:10001
VOLUME ["/data"]
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/server/dist/main.community.js"]
