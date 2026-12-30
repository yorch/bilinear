# syntax=docker/dockerfile:1

# ---- deps stage ----
FROM node:26-alpine AS deps
WORKDIR /app

COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn .yarn
# Node 26 images ship neither `yarn` nor `corepack` (Node 25 unbundled
# Corepack, and `node:26` dropped the Yarn Classic launcher `node:24` carried).
# Shim `yarn` to the release vendored at `.yarnrc.yml` `yarnPath` — no network,
# no extra package. Repeated after each `.yarn` copy in the stages that run yarn.
RUN printf '#!/bin/sh\nexec node %s "$@"\n' /app/.yarn/releases/yarn-*.cjs > /usr/local/bin/yarn && chmod +x /usr/local/bin/yarn

# The root `postinstall` runs `prisma generate`, so the schema must be present
# before install. Copying it here (rather than skipping build scripts) keeps
# native dependency builds working.
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN yarn install --immutable

# ---- production dependencies ----
# The runner needs a real node_modules (see the runner stage: Prisma CLI for
# migrate-on-boot, tsx for the WS server), but it does not need the dev tree —
# playwright, vitest, jsdom, typescript, biome and friends. Building that tree
# separately lets the runner copy production deps only instead of overlaying the
# builder's full install.
FROM node:26-alpine AS prod-deps
WORKDIR /app

COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn .yarn
# Same vendored-release `yarn` shim as the deps stage.
RUN printf '#!/bin/sh\nexec node %s "$@"\n' /app/.yarn/releases/yarn-*.cjs > /usr/local/bin/yarn && chmod +x /usr/local/bin/yarn
# `postinstall` runs `prisma generate`, so the schema must be present first.
COPY prisma.config.ts ./
COPY prisma ./prisma
RUN yarn workspaces focus --production

# ---- builder stage ----
FROM node:26-alpine AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/.yarn ./.yarn
# Same vendored-release `yarn` shim as the deps stage.
RUN printf '#!/bin/sh\nexec node %s "$@"\n' /app/.yarn/releases/yarn-*.cjs > /usr/local/bin/yarn && chmod +x /usr/local/bin/yarn
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1

RUN yarn build

# ---- runner stage ----
FROM node:26-alpine AS runner
WORKDIR /app

ARG APP_VERSION=unknown
ARG COMMIT_HASH=unknown
ARG BUILD_TIME=unknown
ARG GIT_BRANCH=unknown
ARG GIT_TAG=unknown
ARG GIT_TIMESTAMP=unknown
ARG BUILD_NUMBER=unknown

ENV APP_VERSION=${APP_VERSION}
ENV COMMIT_HASH=${COMMIT_HASH}
ENV BUILD_TIME=${BUILD_TIME}
ENV GIT_BRANCH=${GIT_BRANCH}
ENV GIT_TAG=${GIT_TAG}
ENV GIT_TIMESTAMP=${GIT_TIMESTAMP}
ENV BUILD_NUMBER=${BUILD_NUMBER}

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Prisma needs the schema, prisma.config.ts (datasource URL lives there in
# Prisma 7), and a real node_modules (CLI + engines) to run `migrate deploy` on
# boot. The full production tree is needed because the slimmer node_modules that
# .next/standalone bundles only covers the Next app and this image also runs the
# WS server (see below). The standalone copy further down lands on top of it.
#
# It comes from `prod-deps`, not `builder`: the runtime needs `prisma` and `tsx`
# (both now declared as dependencies rather than devDependencies, which is what
# they actually are for this image), but nothing from the dev tree.
COPY --from=builder --chown=node:node /app/prisma ./prisma
COPY --from=builder --chown=node:node /app/prisma.config.ts ./prisma.config.ts
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json

COPY --from=builder /app/public ./public
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static

# The standalone build only produces the Next.js app. The WS server is a
# second, independent process (`yarn ws:server`) that owns real-time sync
# fan-out, the webhook retry sweep and cycle auto-rollover — without it the
# browser's `wss://` connection has nothing to connect to. It runs straight
# from TypeScript via tsx, which the full node_modules overlay above already
# provides, so shipping the source plus tsconfig (for the `@/*` path alias)
# is what lets ONE image serve both processes. Copied AFTER the standalone
# overlay so these are the files that win. See docker-compose.prod.yml.
COPY --from=builder --chown=node:node /app/src ./src
COPY --from=builder --chown=node:node /app/tsconfig.json ./tsconfig.json

COPY --chown=node:node docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh

# Attachment storage. /app is root-owned, so create it for the runtime user; a
# fresh named volume mounted here inherits this ownership.
RUN mkdir -p /app/uploads && chown node:node /app/uploads

USER node

EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# The start period must outlast the migration timeout in docker-entrypoint.sh
# (120s): `ws` and `yjs` wait for this container to be healthy.
HEALTHCHECK --interval=30s --timeout=3s --start-period=150s --start-interval=5s --retries=3 CMD ["node", "-e", "require('http').get('http://127.0.0.1:3000/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]

# Runs migrations, then the command below
ENTRYPOINT ["./docker-entrypoint.sh"]

CMD ["node", "server.js"]
