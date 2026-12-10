# WatchRoom in a container: works on any host that runs Docker images
# (Railway, Fly.io, Koyeb, Google Cloud Run, a VPS with Docker, ...).
FROM node:22-bookworm-slim

# Chromium = the server's own browser for Web mode; fonts so web pages show text and emoji
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production CHROME_PATH=/usr/bin/chromium WATCHROOM_GET_CHROME=0 PORT=3000

WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN npm ci --omit=dev
COPY . .

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
