# ── Stage 1: builder ────────────────────────────────────────────────────────
# Installs all dependencies (including devDependencies) and compiles the
# TypeScript source to dist/.
FROM node:22-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# ── Stage 2: dev ─────────────────────────────────────────────────────────────
# Extends builder with the full node_modules (dev deps intact) and the TypeScript
# source tree.  Used by docker-compose.mock.yml so that mock:rpc and mock:poll
# can run via tsx without touching the production runner image.
FROM builder AS dev

ENV NODE_ENV=development

# Create the non-root user/group that the runner stage also uses, so the
# shared mock-data named volume is writable under the same UID/GID.
RUN addgroup -g 1001 nodejs && \
    adduser -S -u 1001 -G nodejs nodejs && \
    mkdir -p /app/data && \
    chown -R nodejs:nodejs /app

USER nodejs

CMD ["npm", "run", "mock:poll"]

# ── Stage 3: runner ──────────────────────────────────────────────────────────
# Minimal production image: compiled dist/ only, no source, no devDependencies.
FROM node:22-alpine AS runner

RUN addgroup -g 1001 nodejs && \
    adduser -S -u 1001 -G nodejs nodejs

WORKDIR /app

COPY --from=builder /app/package*.json ./
COPY --from=builder /app/dist ./dist

RUN npm ci --omit=dev

RUN mkdir -p /app/data && \
    chown -R nodejs:nodejs /app

USER nodejs

ENV NODE_ENV=production

CMD ["npm", "start"]
