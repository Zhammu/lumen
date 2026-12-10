# Deploying WatchRoom

WatchRoom is one Node.js server. It serves the website, runs the rooms over WebSockets, relays
web videos, and (for Web mode) drives its own headless Chrome. Everything runs in one process,
on one port.

## Prompt to give an AI (copy all of this)

> Deploy this Node.js app ("WatchRoom", the files in this zip) to a host so it is reachable on a
> public HTTPS address. Read DEPLOY.md first; these are hard requirements, please follow them:
>
> - It is a long-running Node server (Node 22; at least 20.3): `npm ci` then `npm start`
>   (`node server.js`). It listens on the `PORT` environment variable, on 0.0.0.0. The health
>   check is `GET /api/health`.
> - It needs **WebSockets** on the same port (paths `/ws` and `/webws`). Serverless or static
>   hosting (Vercel functions, Netlify, Cloudflare Pages, GitHub Pages) will NOT work.
> - Run exactly **one instance**: rooms live in memory. No autoscaling to several copies, and no
>   load balancer splitting users between copies.
> - It must be served over **HTTPS** (service worker, push notifications and "install app" need it).
> - **Web mode runs a browser on the server.** Nothing extra is needed on Linux: the app ships
>   its own server Chromium (`@sparticuz/chromium`, an optional dependency). So install
>   dependencies normally (`npm ci`, NOT `--omit=optional` and NOT `--ignore-scripts`), and keep
>   `node_modules` in what gets deployed. The included `Dockerfile` (system Chromium) also works.
>   `/tmp` must be writable (the server Chromium unpacks itself there on first use).
> - Memory: 1 GB or more is best. 512 MB works: the app finds its container's memory limit and
>   closes Chrome before going over it (set `MEM_LIMIT_MB` if the host doesn't expose a limit).
> - Set the environment variable `VAPID_SEED` to a long random string and never change it
>   afterwards (Home notifications depend on it). If I give you the old value, use that one.
> - Set `PUBLIC_URL` to the final https address of the site.
> - No database and no disk needed. Optional: mount a persistent volume at `/app/data`
>   (Docker) or `./data` so notification sign-ups survive restarts (they also restore themselves).
> - When it's live, open the site, create a room, and check that `/api/health` answers
>   `{"ok":true,...}` and `/api/web` answers `{"available":true,"why":""}`. Then press **Web** in
>   a room: a browser window must open inside the page. If it says it couldn't start its
>   browser, read the server log lines starting with `web:` and fix that (usually: deploy with the
>   Dockerfile instead).
>
> Tell me the final URL, and anything I must do myself (sign-in, payment, verification).

## Good hosts for it

| Host | Notes |
| --- | --- |
| **Render** (current) | `render.yaml` included. Free plan = 512 MB / 0.1 CPU: works, but Web mode is slow there. |
| **Railway** | Deploys the `Dockerfile` directly. Pick a plan with 1 GB+. |
| **Fly.io** | `fly launch` uses the `Dockerfile`. Use one machine, 1 GB RAM. |
| **Hugging Face Spaces** (free, 16 GB) | Docker Space with the two files in `huggingface/`; add `VAPID_SEED` as a secret. Sleeps after 2 days without visitors. |
| **Koyeb** | Docker deploy; free tier is 512 MB. |
| **Google Cloud Run** | Docker; set min/max instances to 1, 1 GB, "CPU always allocated", session affinity on. |
| **Any VPS** (Hetzner, DigitalOcean, Oracle Cloud free ARM) | `docker build -t watchroom . && docker run -d -p 80:3000 -e VAPID_SEED=... watchroom`, with a reverse proxy (Caddy) for HTTPS. Most room for Web mode. |

Not suitable: Vercel, Netlify, Cloudflare Pages/Workers, GitHub Pages (no long-running server
or WebSockets).

## Environment variables

| Name | What it does |
| --- | --- |
| `PORT` | Port to listen on (default 3000). Most hosts set it. |
| `VAPID_SEED` | Secret that Home notification keys come from. Set once, never change. Without it a random one is kept in `data/seed` (lost on hosts with no disk, so set it). |
| `PUBLIC_URL` | The site's https address (used in notifications). |
| `CHROME_PATH` | Path to Chrome/Chromium to use first (the Dockerfile sets `/usr/bin/chromium`). Without it, Linux servers use the built-in server Chromium. |
| `MEM_LIMIT_MB` | The server's memory in MB, if the host doesn't show its limit. Turns on the memory guard. |
| `SMALL_SERVER` | `1` = lean mode (smaller video store, lighter Chrome) on a small server. On by itself at 1.5 GB or less. |
| `RELAY_CACHE_MB` | How much video the relay keeps in memory (default 40 on small servers, 300 otherwise). |
| `CHROME_NO_SANDBOX` | `1` = run Chrome without its sandbox (needed in many containers). |
| `WATCHROOM_GET_CHROME` | `1` = always download Chrome's headless browser while installing, `0` = never. |

## Run it on your own computer

```
npm install
npm start
```

Open http://localhost:3000. Web mode uses the Chrome or Edge installed on the computer.

## If Web mode says it can't run

- **"needs a browser on the server"**: `node_modules/@sparticuz/chromium` is missing. Install
  with plain `npm ci` / `npm install` (optional dependencies included) and deploy `node_modules`.
- **"couldn't start its browser"**: the server log has a line starting with `web:` saying why.
  Deploying with the `Dockerfile` (it installs Chromium and its libraries) fixes nearly all cases.
- Web mode can't run inside the visitor's own browser alone: a web page isn't allowed to see
  another site's video links. That's why the server runs its own browser.
