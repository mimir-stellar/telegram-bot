# Use the official Node.js 20 Alpine image as a base
FROM node:20-alpine AS builder

# Set the working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci

# Copy the rest of the application code
COPY . .

# Build the application
RUN npm run build

# Development image for the credential-free mock compose stack.
# Extends the builder stage so devDependencies (including tsx) and the
# TypeScript source tree remain available; the production runner stage
# below omits them on purpose.
FROM builder AS dev

ENV NODE_ENV=development

# Create the same non-root user/group as the runner stage so the shared
# mock-data named volume is writable under the same UID/GID.
RUN addgroup -g 1001 nodejs && \
    adduser -S -u 1001 -G nodejs nodejs && \
    mkdir -p /app/data && \
    chown -R nodejs:nodejs /app

USER nodejs

# Production image
FROM node:20-alpine AS runner

# Create a non-root user
RUN addgroup -g 1001 nodejs && \
    adduser -S -u 1001 -G nodejs nodejs

# Set the working directory
WORKDIR /app

# Copy built artifacts and production dependencies from builder
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/dist ./dist

# Install only production dependencies
RUN npm ci --omit=dev

# Prepare data directory for the named volume and set ownership to the non-root user
RUN mkdir -p /app/data && \
    chown -R nodejs:nodejs /app

# Switch to the non-root user
USER nodejs

# Expose any necessary ports (optional, based on your app, telegram bots using polling often don't need ports)
# EXPOSE 3000

# Set environment variables for production
ENV NODE_ENV=production

# Start the notifier with node directly, in exec form, so node is PID 1 and
# SIGTERM/SIGINT from `docker stop` or an orchestrator reach the graceful-drain
# handlers in dist/index.js. `npm start` would sit at PID 1 instead and does not
# reliably forward the signal. See "Graceful shutdown" in README.md.
CMD ["node", "dist/index.js"]
