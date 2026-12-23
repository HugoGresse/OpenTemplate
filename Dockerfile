# syntax=docker/dockerfile:1.7

# ---------- builder ----------
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS builder
WORKDIR /app

# Force a development install in the builder regardless of any NODE_ENV
# build-arg the host (e.g. Coolify) may inject: `bun run build` needs
# typescript from devDependencies.
ENV NODE_ENV=development \
    PUPPETEER_SKIP_DOWNLOAD=true

# Copy the things the install needs FIRST: the dependency patches, and what
# postinstall (copy:monaco) reads and writes.
COPY package.json bun.lock ./
COPY patches ./patches
COPY scripts ./scripts
COPY public ./public

RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile

# Compile the TypeScript sources, then keep the production dependencies only.
COPY tsconfig.json ./
COPY src ./src
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun run build \
    && rm -rf node_modules \
    && bun install --frozen-lockfile --production

# ---------- runtime ----------
# Official Puppeteer image — Chromium + system libs + non-root user pre-baked.
# IMPORTANT: keep this image tag in lockstep with the `puppeteer` version in
# package.json. The base image ships a Chromium build matched to a specific
# puppeteer release; a mismatch produces "Could not find Chrome (ver. X)" at
# runtime.
FROM ghcr.io/puppeteer/puppeteer:26.3.0@sha256:a17db30d6972c4bfb849c04a6be562f0695cf8d907fe4e5e848bc768236020a4 AS runtime

WORKDIR /home/pptruser/app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    TEMPLATES_DIR=/data/templates \
    FILES_DIR=/data/files \
    # Sandbox OFF by default for container PaaS (Coolify, Fly, Railway, etc.).
    # Most container hosts block Chromium's user-namespace sandbox (AppArmor on
    # Ubuntu 23.10+, restricted seccomp profiles). Trade-off: Chrome's
    # in-process sandbox is bypassed. Acceptable here because rendered HTML
    # comes from the operator's own templates. Set to "true" if your host
    # supports userns or you grant CAP_SYS_ADMIN to the container.
    PUPPETEER_SANDBOX=false
# Do NOT set PUPPETEER_EXECUTABLE_PATH or PUPPETEER_SKIP_DOWNLOAD here. The
# official Puppeteer base image ships Chromium in the puppeteer cache
# (PUPPETEER_CACHE_DIR=/home/pptruser/.cache/puppeteer) and the puppeteer
# library auto-discovers it. Overriding the path to /usr/bin/google-chrome-stable
# breaks because that binary isn't installed in this image.

# Run as root through this stage so we can pre-create dirs and so the
# entrypoint can chown freshly-mounted volumes at start time. The entrypoint
# drops privileges to pptruser before exec'ing bun.
USER root

# The upstream Puppeteer image lags behind Debian security updates (125 fixable HIGH
# findings on 25.11.0), so patch the OS packages at build time. The digest pin above keeps
# the base reproducible; rebuilding picks up the patches. The app runs on Bun, so the
# Node.js toolchain of the base image goes away with the CVEs of its bundled dependencies.
RUN apt-get update \
    && apt-get -y upgrade \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
       /usr/local/bin/node /usr/local/bin/nodejs /usr/local/bin/npm /usr/local/bin/npx \
       /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY --from=builder /usr/local/bin/bun /usr/local/bin/bun

RUN mkdir -p /data/templates /data/files \
    && chown -R pptruser:pptruser /data \
    && chmod -R 750 /data

COPY --chown=pptruser:pptruser package.json bun.lock ./
COPY --from=builder --chown=pptruser:pptruser /app/node_modules ./node_modules
COPY --from=builder --chown=pptruser:pptruser /app/dist ./dist
# public/ from the builder includes vendor/monaco populated by postinstall
COPY --from=builder --chown=pptruser:pptruser /app/public ./public

# Entrypoint chowns mounted volumes (Coolify et al. often create them as root)
# and switches to pptruser. Required so saves don't silently fail on a
# root-owned bind mount.
COPY scripts/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 0755 /usr/local/bin/entrypoint.sh

# Persistent volumes:
# - /data/templates  → JSON template definitions
# - /data/files      → rendered PNG/PDF outputs from ?store=true
VOLUME ["/data/templates", "/data/files"]

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["bun", "dist/server.js"]
