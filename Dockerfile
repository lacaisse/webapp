# SPDX-License-Identifier: AGPL-3.0-or-later
# La Caisse webapp as a container for Citizen Pay's self-hosted platform.
# Everything about running it is in docs/container.md. Vercel does not use
# this file: without NEXT_OUTPUT the Next config is the one Vercel builds.
#
# Base image: node:22-bookworm-slim (Node 22, like CI), pinned by the digest
# of its multi-arch index, which lists linux/amd64 and linux/arm64. Refresh:
#   docker buildx imagetools inspect node:22-bookworm-slim
# and copy the top "Digest:" line here (check both platforms are listed).
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# ---------------------------------------------------------------------------
# base: OpenSSL for Prisma's migration engine (release command) and the CA
# store it verifies against when no DATABASE_CA_CERT is given.
FROM ${NODE_IMAGE} AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NEXT_TELEMETRY_DISABLED=1

# ---------------------------------------------------------------------------
# build: install from the lockfile, build the standalone server, bundle the
# seed and the maintenance scripts, collect the Prisma CLI for the release
# command and `pg` for the database checks.
FROM base AS build
WORKDIR /src
COPY package.json package-lock.json ./
# `npm ci` runs the postinstall (prisma generate + licenses), which needs the
# schema, the Prisma config and the license script.
COPY prisma ./prisma
COPY prisma.config.ts ./
COPY scripts/generate-licenses.mjs ./scripts/generate-licenses.mjs
RUN npm ci
COPY . .
# No secret and no database at build time. The build only needs
# DATABASE_URL to be present (services/db/prisma.ts throws at import
# without it while Next collects route configuration); it never connects.
# The placeholder lives in this one RUN, not in an ENV of any stage.
RUN NEXT_OUTPUT=standalone \
    DATABASE_URL=postgresql://build-placeholder@127.0.0.1:9/none \
    npm run build
# Release and maintenance tooling, all in /release:
# docker/release.mjs, the lockdown check and the comparison of two databases
# (plain JS), the seed and the hand-run scripts as one bundled file each, the
# Prisma config + schema + migrations, and the Prisma CLI and `pg` with their
# dependencies exactly as installed above.
RUN mkdir -p /release/scripts \
 && cp docker/release.mjs docker/db-verify.mjs scripts/check-db-lockdown.mjs \
      prisma.config.ts /release/ \
 && cp -r prisma /release/prisma \
 && bundle() { npx esbuild "$@" --bundle --platform=node --format=esm \
      --target=node22 --external:pg-native \
      --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" \
      --log-level=warning; } \
 && bundle scripts/seed-staging.ts --outfile=/release/seed-staging.mjs \
 && bundle scripts/rotate-app-cred-key.ts scripts/waive-subscription.ts \
      scripts/register-wallet-client.ts scripts/sync-card-holders.ts \
      scripts/renew-token-keys.ts scripts/relayer-address.ts \
      --outdir=/release/scripts --out-extension:.js=.mjs \
 && node docker/collect-deps.mjs /src /release/node_modules prisma dotenv pg

# ---------------------------------------------------------------------------
# runtime
FROM base AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    DEPLOY_TARGET=container
# Owned by root, read-only for the app user.
COPY --from=build /src/.next/standalone ./
COPY --from=build /src/.next/static ./.next/static
COPY --from=build /src/public ./public
COPY --from=build /release ./release
# Next keeps optimized images in <distDir>/cache/images and has no option for
# another path. The platform mounts the root file system read-only and a tmpfs
# on /tmp, so the cache directory is a link to /tmp: images land in
# /tmp/images. The link points at /tmp itself because that always exists; Next
# creates `images` in it, but cannot create the target of a dangling link.
# Size: unless images.maximumDiskCacheSize is set, Next allows itself half of
# the space free at start and evicts the least recently used images.
RUN rm -rf .next/cache && ln -s /tmp .next/cache
USER node
EXPOSE 3000
# Next's server handles SIGTERM: it stops accepting, finishes in-flight
# requests and pending after() callbacks, then exits (143).
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server.js"]
