# WatchRoom on Hugging Face Spaces (Docker Space). Upload this file as the Space's Dockerfile,
# with the app's files next to it (huggingface/README.md becomes the Space's README.md).
FROM node:22-bookworm-slim

# Chromium = the server's own browser for Web mode; fonts so web pages show text and emoji
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production CHROME_PATH=/usr/bin/chromium CHROME_NO_SANDBOX=1 WATCHROOM_GET_CHROME=0 PORT=7860

# Spaces run the app as user 1000 (the image's "node" user)
WORKDIR /app
RUN chown node:node /app
USER node
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node scripts ./scripts
RUN npm ci --omit=dev
COPY --chown=node:node . .

EXPOSE 7860
CMD ["node", "server.js"]
