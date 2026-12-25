# IRONLINE LMS — Production Docker Image (Node 24, built-in node:sqlite, zero native builds)
FROM node:24-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4173 \
    DATABASE_PATH=/data/ironline.db \
    UPLOAD_DIR=/uploads

WORKDIR /app

# Copy application source (secrets, data, and uploads are excluded via .dockerignore)
COPY package.json server.js index.html ./
COPY lib ./lib
COPY routes ./routes
COPY public ./public
COPY assets ./assets

# Create persistent mount directories owned by non-root node user
RUN mkdir -p /data /uploads && chown -R node:node /app /data /uploads

USER node
EXPOSE 4173

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4173) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
