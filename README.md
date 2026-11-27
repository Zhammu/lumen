# lumen

A YouTube watch party: rooms with a code and invite link, clock-synced playback, live chat and reactions.

## Run locally

```
npm install
npm start
```

Open http://localhost:3000.

## Deploy

`render.yaml` deploys this to Render's free plan as a Node web service (New → Blueprint, pick this repo).
Rooms live in memory, so they reset when the server restarts or the free instance sleeps.
