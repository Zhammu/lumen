# WatchRoom

Watch videos together: rooms with a code and invite link, clock-synced playback, live chat and reactions.

## Run locally

```
npm install
npm start
```

Open http://localhost:3000.

## Deploy

See **DEPLOY.md**: requirements, hosts that work, environment variables, and a ready-made prompt
for an AI assistant. `render.yaml` (Render) and `Dockerfile` (Railway, Fly.io, Koyeb, Cloud Run,
any VPS) are included. Rooms live in memory, so they reset when the server restarts.
