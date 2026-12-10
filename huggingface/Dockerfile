# WatchRoom on Hugging Face Spaces (Docker Space).
# This file (with README.md) is all the Space holds: the app's code comes from GitHub.
# A new commit on GitHub's main branch is picked up on the next rebuild (Settings → Restart / Factory rebuild).
FROM node:22-bookworm-slim

# Chromium = the server's own browser for Web mode; fonts so web pages show text and emoji
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production CHROME_PATH=/usr/bin/chromium CHROME_NO_SANDBOX=1 WATCHROOM_GET_CHROME=0 PORT=7860

# Spaces run the app as user 1000 (the image's "node" user)
WORKDIR /app
RUN chown node:node /app
USER node

# refetched every build: a new commit on main makes the next build take the new code
ADD https://api.github.com/repos/Zhammu/lumen/commits/main /tmp/latest-commit.json
RUN git clone --depth 1 https://github.com/Zhammu/lumen.git . && npm ci --omit=dev

EXPOSE 7860
CMD ["node", "server.js"]
