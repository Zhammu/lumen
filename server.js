// WatchRoom — watch party server
// Serves the static app and runs the realtime room / sync / chat protocol over WebSockets.
// Rooms play YouTube, a file each person has on their own computer, or a video found on any
// website (web mode: web.js runs the browser, relay.js streams the video to everyone).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const relay = require('./relay');
const web = require('./web');
const push = require('./push');

const PORT = Number(process.env.PORT) || 3000;
const PUB = path.join(__dirname, 'public');

// Scheduled-start lead: play/seek take effect this many ms in the future so every
// client gets the message before the moment playback actually starts.
const LEAD_PLAY = 350;
const LEAD_SEEK = 450;
const LEAD_LOAD = 1200;
const ROOM_TTL = 30 * 60 * 1000;
const MAX_MESSAGES = 120;

const now = () => performance.timeOrigin + performance.now();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-Z0-9]{6}$/;
const VIDEO_RE = /^[A-Za-z0-9_-]{11}$/;
const COLORS = ['#fcad2c', '#ffe066', '#7cf29c', '#5ee7df', '#7aa8ff', '#b892ff', '#9df0ff', '#c8ff7a', '#ffd9a0', '#a0e8c0'];
const EMOJI = ['🔥', '😂', '😮', '❤️', '👏', '💀'];

/** @type {Map<string, Room>} */
const rooms = new Map();

function newCode() {
  let code;
  do {
    code = Array.from(crypto.randomBytes(6), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  } while (rooms.has(code));
  return code;
}

function getRoom(code, create) {
  let room = rooms.get(code);
  if (!room && create) {
    room = {
      code,
      members: new Map(),
      leaving: new Map(), // id -> { color, timer } for members who dropped and may reconnect
      messages: [],
      history: [],
      colorIdx: Math.floor(Math.random() * COLORS.length),
      emptySince: now(),
      // kind: 'yt' (videoId = YouTube id) | 'local' (everyone plays their own copy of a file) | 'web' (relay stream)
      state: { videoId: null, kind: 'yt', media: null, title: '', author: '', mode: 'video', playing: false, pos: 0, at: now(), rev: 0, by: null, action: null },
      ready: new Set(), // local files: who has a matching copy
      autoStart: false, // local files: start by itself once everyone has their copy
      queue: [], // YouTube videos up next: { qid, videoId, title, author, by }
      told: new Map(), // Home friends who have the "is watching" note up: dev -> { vid, t }
      emptyT: null,
    };
    rooms.set(code, room);
  }
  return room;
}

function posAt(st, t) {
  if (!st.playing) return st.pos;
  return st.pos + Math.max(0, t - st.at) / 1000;
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg, except) {
  const data = JSON.stringify(msg);
  for (const m of room.members.values()) {
    if (m.ws !== except && m.ws.readyState === 1) m.ws.send(data);
  }
}

// Profile photos: small JPEG/PNG/WebP data URLs made by the client (128px), size-capped.
const AVATAR_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const cleanAvatar = (a) => (typeof a === 'string' && a.length <= 40000 && AVATAR_RE.test(a) ? a : '');

function memberList(room) {
  return [...room.members.values()].map((m) => ({ id: m.id, name: m.name, color: m.color, avatar: m.avatar || '' }));
}

function pushMessage(room, msg) {
  room.messages.push(msg);
  if (room.messages.length > MAX_MESSAGES) room.messages.shift();
  broadcast(room, { t: 'chat', msg });
}

function sys(room, text) {
  pushMessage(room, { id: crypto.randomUUID(), sys: true, text, ts: Date.now() });
}

function commitState(room, member, action, patch) {
  if (action === 'load') room.state.audioPick = null;
  Object.assign(room.state, patch, { rev: room.state.rev + 1, by: member ? member.name : null, action });
  broadcast(room, { t: 'state', state: room.state });
  if (room.state.playing && (action === 'play' || action === 'load')) tellHome(room, member);
}

// Something started playing: friends who call this room Home get a note that stays up until the
// room is empty (sent once the title is known; a skipped pick doesn't count).
function tellHome(room, member) {
  const st = room.state, vid = st.videoId, name = (member && member.name) || st.picker || 'Someone';
  setTimeout(() => {
    if (!room.state.playing || room.state.videoId !== vid || !room.members.size) return;
    // only someone actually looking at the room needs no notification
    const here = new Set([...room.members.values()].filter((m) => !m.hidden).map((m) => m.dev).filter(Boolean));
    push.notify(room.code, room.state, name, here, room.told);
  }, 3000);
}

const MAX_QUEUE = 50;
const LEAVE_GRACE = 20000; // a dropped socket (phone in the background) may come back
const BYE_GRACE = 3000; // a closed or left page: just long enough for a reload to come back
const SILENT_MAX = 100000; // a page that has said nothing this long (closed, frozen phone tab) is gone
const sendQueue = (room) => broadcast(room, { t: 'queue', queue: room.queue });

// Start a YouTube video for the room: a pick, a video from the queue, or the next one when a
// video ends (no member then). A song from YT Music shows the record, anything else the video.
async function startYouTube(room, member, { id, start = 0, music = false, picker }) {
  const mode = music ? 'music' : 'video';
  room.autoStart = false;
  commitState(room, member, 'load', { videoId: id, kind: 'yt', media: null, title: '', author: '', picker, mode, playing: true, pos: start, at: now() + LEAD_LOAD });
  const meta = await fetchMeta(id);
  if (room.state.videoId === id) {
    room.state.title = meta.title;
    room.state.author = meta.author;
    broadcast(room, { t: 'meta', videoId: id, title: meta.title, author: meta.author });
  }
  room.history = [{ videoId: id, title: meta.title, author: meta.author }, ...room.history.filter((h) => h.videoId !== id)].slice(0, 12);
  broadcast(room, { t: 'history', history: room.history });
  sys(room, member ? `${member.name} started “${meta.title || id}”` : `Up next: “${meta.title || id}”`);
}

// ---- YouTube metadata via oEmbed (no API key needed) ----
const metaCache = new Map();
async function fetchMeta(id) {
  if (metaCache.has(id)) return metaCache.get(id);
  try {
    const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error('oembed ' + r.status);
    const j = await r.json();
    const meta = { title: String(j.title || ''), author: String(j.author_name || '') };
    metaCache.set(id, meta);
    return meta;
  } catch {
    return { title: '', author: '' };
  }
}

// ---- YouTube search (reads the public results page; no API key needed) ----
const searchCache = new Map();
const ytText = (t) => (t ? t.simpleText ?? (t.runs || []).map((r) => r.text).join('') : '') || '';

function collectVideos(node, out, seen) {
  if (!node || typeof node !== 'object' || out.length >= 40) return;
  if (Array.isArray(node)) { for (const x of node) collectVideos(x, out, seen); return; }
  const v = node.videoRenderer;
  if (v && v.videoId) {
    if (!seen.has(v.videoId)) {
      seen.add(v.videoId);
      const badges = JSON.stringify(v.badges || []) + JSON.stringify(v.thumbnailOverlays || []);
      out.push({
        id: v.videoId,
        title: ytText(v.title),
        channel: ytText(v.ownerText) || ytText(v.longBylineText),
        duration: ytText(v.lengthText),
        views: ytText(v.shortViewCountText) || ytText(v.viewCountText),
        age: ytText(v.publishedTimeText),
        live: !v.lengthText && /LIVE/.test(badges),
      });
    }
    return;
  }
  const l = node.lockupViewModel;
  if (l && l.contentId && /VIDEO/.test(l.contentType || '') && !seen.has(l.contentId)) {
    seen.add(l.contentId);
    try {
      const md = l.metadata?.lockupMetadataViewModel;
      const rows = md?.metadata?.contentMetadataViewModel?.metadataRows || [];
      const parts = rows.flatMap((r) => (r.metadataParts || []).map((p) => p.text?.content)).filter(Boolean);
      const dur = JSON.stringify(l.contentImage || {}).match(/"text":"(\d+(?::\d+)+)"/);
      out.push({ id: l.contentId, title: md?.title?.content || '', channel: parts[0] || '', duration: dur ? dur[1] : '', views: parts[1] || '', age: parts[2] || '', live: false });
    } catch {}
    return;
  }
  for (const k in node) collectVideos(node[k], out, seen);
}

async function ytSearch(q) {
  const key = q.toLowerCase();
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.items;
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&sp=${encodeURIComponent('EgIQAQ%3D%3D')}&hl=en`;
  const r = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
      Cookie: 'CONSENT=YES+1; SOCS=CAI',
    },
  });
  if (!r.ok) throw new Error('search ' + r.status);
  const html = await r.text();
  const m = html.match(/(?:var ytInitialData|window\["ytInitialData"\]) = (\{.*?\});<\/script>/s);
  if (!m) throw new Error('no data');
  const items = [];
  collectVideos(JSON.parse(m[1]), items, new Set());
  searchCache.set(key, { t: Date.now(), items });
  if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value);
  return items;
}

// ---- HTTP ----
function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const VENDOR = {
  '/vendor/hls.min.js': path.join(__dirname, 'node_modules/hls.js/dist/hls.min.js'),
  '/vendor/dash.min.js': path.join(__dirname, 'node_modules/dashjs/dist/modern/umd/dash.mediaplayer.min.js'),
};

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too big')); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  // relay links are used as they are (they carry the site's own path)
  if (url.pathname.startsWith('/m/')) return relay.handle(req, res, url.pathname, url.search);
  let p;
  try { p = decodeURIComponent(url.pathname); } catch { return json(res, 400, { error: 'bad path' }); }
  if (VENDOR[p]) {
    return fs.readFile(VENDOR[p], (err, data) => {
      if (err) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'public, max-age=86400' });
      res.end(data);
    });
  }
  if (p === '/api/web') return json(res, 200, { available: web.available(), why: web.why(), detail: web.whyDetail() });
  if (p === '/api/web/test') return json(res, 200, await web.selfTest());

  if (p === '/api/health') return json(res, 200, { ok: true, rooms: rooms.size });
  if (p === '/api/push/key') return json(res, 200, { key: push.publicKey, enabled: push.enabled });
  if (p === '/api/push/sync' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req, 256 * 1024)); } catch { return json(res, 400, { error: 'bad body' }); }
    const r = push.sync(body || {});
    if (r.error) return json(res, 400, r);
    // the friends in that room keep the newest list
    const hr = r.changed && r.home && rooms.get(r.home);
    if (hr && r.roster) broadcast(hr, { t: 'roster', roster: r.roster });
    return json(res, 200, { roster: r.roster });
  }
  if (p === '/api/push/status') return json(res, 200, push.status(String(url.searchParams.get('dev') || '')));
  if (p === '/api/push/test' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req, 4096)); } catch { return json(res, 400, { error: 'bad body' }); }
    return json(res, 200, await push.test(String((body && body.dev) || '')));
  }
  // The page is closing (a beacon, which gets through when the socket's goodbye doesn't): leave now.
  if (p === '/api/bye' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse(await readBody(req, 4096)); } catch {}
    const room = rooms.get(String(body.room || '').toUpperCase());
    const id = String(body.cid || '');
    if (room) {
      const m = room.members.get(id);
      if (m) { m.bye = true; try { m.ws.terminate(); } catch {} }
      const l = room.leaving.get(id);
      if (l) { clearTimeout(l.timer); l.timer = setTimeout(l.announce, BYE_GRACE); }
    }
    res.writeHead(204); return res.end();
  }
  if (p === '/api/new' && req.method === 'POST') {
    const code = newCode();
    getRoom(code, true);
    return json(res, 200, { code });
  }
  if (p.startsWith('/api/room/')) {
    const code = p.slice(10).toUpperCase();
    const room = rooms.get(code);
    // A reloaded room page is back on the join card: the goodbye it sent was a reload, so give
    // the usual time to rejoin quietly before "left".
    const back = room && room.leaving.get(url.searchParams.get('cid') || '');
    if (back) { clearTimeout(back.timer); back.timer = setTimeout(back.announce, LEAVE_GRACE); }
    return json(res, 200, { exists: !!room, members: room ? room.members.size : 0 });
  }
  if (p === '/api/search') {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
    if (!q) return json(res, 400, { error: 'empty' });
    try { return json(res, 200, { items: await ytSearch(q) }); }
    catch (e) { return json(res, 502, { error: 'search unavailable' }); }
  }
  if (p === '/api/meta') {
    const id = url.searchParams.get('id') || '';
    if (!VIDEO_RE.test(id)) return json(res, 400, { error: 'bad id' });
    return json(res, 200, await fetchMeta(id));
  }

  if (p === '/' || /^\/r\/[A-Za-z0-9]+\/?$/.test(p)) p = '/index.html';
  const fp = path.normalize(path.join(PUB, p));
  if (!fp.startsWith(PUB)) return json(res, 404, { error: 'not found' });
  fs.readFile(fp, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

// ---- WebSocket protocol ----
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 }); // room for a small profile photo
const webWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, sock, head) => {
  const u = new URL(req.url, 'http://local');
  if (u.pathname === '/ws') return wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req));
  if (u.pathname === '/webws') {
    // only people who are in a room get a web window
    const room = rooms.get(String(u.searchParams.get('room') || '').toUpperCase());
    const cid = String(u.searchParams.get('cid') || '');
    return webWss.handleUpgrade(req, sock, head, (ws) => web.attach(ws, { cid, ok: !!room && room.members.has(cid) }));
  }
  sock.destroy();
});

// Local files: once everyone in the room has a matching copy, playback starts by itself.
function checkReady(room) {
  const st = room.state;
  if (st.kind !== 'local' || !room.autoStart || st.playing) return;
  for (const id of room.members.keys()) if (!room.ready.has(id)) return;
  room.autoStart = false;
  commitState(room, null, 'play', { playing: true, pos: st.pos, at: now() + LEAD_PLAY });
  if (room.members.size > 1) sys(room, 'Everyone has the file. Playing!');
}
const readyList = (room) => [...room.ready].filter((id) => room.members.has(id));
const stripExt = (n) => n.replace(/\.[A-Za-z0-9]{1,5}$/, '');

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  /** @type {any} */ let room = null;
  /** @type {any} */ let me = null;
  let chatBudget = { n: 0, t: now() };

  ws.on('message', async (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;

    // Clock sync: answer as fast as possible, before anything else.
    if (me) me.seen = now();
    if (m.t === 'ping') return send(ws, { t: 'pong', c: m.c, s: now() });

    if (m.t === 'hello') {
      if (room) return;
      const code = String(m.room || '').toUpperCase();
      if (!CODE_RE.test(code)) return send(ws, { t: 'error', error: 'bad-room' });
      room = getRoom(code, true);
      const name = String(m.name || '').trim().slice(0, 24) || 'Guest';
      // A stable client id keeps "who is me" the same across reconnects (phones drop
      // sockets whenever the app is backgrounded), so chat sides never flip.
      const id = typeof m.cid === 'string' && /^[A-Za-z0-9]{8,32}$/.test(m.cid) ? m.cid : crypto.randomUUID().slice(0, 8);
      const prev = room.members.get(id);
      const pending = room.leaving.get(id);
      let color;
      if (prev) {
        color = prev.color;
        try { prev.ws.close(4000, 'replaced'); } catch {}
      } else if (pending) {
        clearTimeout(pending.timer);
        room.leaving.delete(id);
        color = pending.color;
      } else color = COLORS[room.colorIdx++ % COLORS.length];
      const rejoin = !!(prev || pending);
      me = { id, name, color, avatar: cleanAvatar(m.avatar), ws, dev: /^[a-z0-9]{8,32}$/.test(String(m.dev || '')) ? String(m.dev) : '', hidden: m.hidden === true, seen: now() };
      // their Home's list, as their device remembers it (survives this server restarting)
      if (m.roster) push.absorb(m.roster, me.dev);
      room.members.set(me.id, me);
      // A reloaded page no longer holds its local file: it says "ready" again if it does.
      const wasReady = room.ready.delete(id);
      room.emptySince = 0;
      clearTimeout(room.emptyT);
      // they're here now: their own note closes on their side
      if (me.dev) room.told.delete(me.dev);
      send(ws, {
        t: 'welcome',
        you: { id: me.id, name: me.name, color: me.color },
        code,
        state: room.state,
        members: memberList(room),
        messages: room.messages,
        history: room.history,
        ready: readyList(room),
        queue: room.queue,
        roster: push.rosterFor(code),
      });
      broadcast(room, { t: 'members', members: memberList(room) });
      if (wasReady) broadcast(room, { t: 'ready', ids: readyList(room) });
      if (!rejoin) sys(room, `${me.name} joined`);
      return;
    }

    if (!room || !me) return;
    const st = room.state;
    const num = (v, d = 0) => (Number.isFinite(+v) ? Math.max(0, +v) : d);

    switch (m.t) {
      // The page is being closed or left on purpose (not a phone dropping the socket in the
      // background): announce "left" right away instead of waiting for a reconnect.
      case 'bye': me.bye = true; break;
      // the page went to the background or came back: hidden members still get Home notifications
      case 'vis': me.hidden = m.hidden === true; break;
      case 'play': {
        if (!st.videoId) return;
        room.autoStart = false;
        commitState(room, me, 'play', { playing: true, pos: num(m.pos, posAt(st, now())), at: now() + LEAD_PLAY });
        break;
      }
      case 'pause': {
        if (!st.videoId) return;
        commitState(room, me, 'pause', { playing: false, pos: num(m.pos, posAt(st, now())), at: now() });
        break;
      }
      case 'seek': {
        if (!st.videoId) return;
        if (room.autoStart) { commitState(room, me, 'seek', { pos: num(m.pos, 0), at: now() }); break; }
        const pos = num(m.pos, posAt(st, now()));
        commitState(room, me, 'seek', { pos, at: st.playing ? now() + LEAD_SEEK : now() });
        break;
      }
      case 'load': {
        // The source decides the view: an audio file shows the record, a video the video.
        const modeFor = (audio) => (audio ? 'music' : 'video');
        if (m.kind === 'local') {
          const key = String(m.key || '');
          const name = String(m.name || '').trim().slice(0, 200);
          const duration = +m.duration;
          if (!/^[a-z0-9]{8,24}$/.test(key) || !name || !(duration > 0 && duration < 172800)) return;
          const audio = m.audio === true;
          room.ready = new Set([me.id]);
          room.autoStart = true;
          commitState(room, me, 'load', {
            videoId: 'local:' + key, kind: 'local', media: { key, name, duration, size: num(m.size, 0), audio },
            title: stripExt(name), author: 'Local file', picker: me.name, mode: modeFor(audio),
            playing: false, pos: 0, at: now(),
          });
          broadcast(room, { t: 'ready', ids: readyList(room) });
          sys(room, `${me.name} picked a file from their computer: “${name}”`);
          checkReady(room);
          break;
        }
        if (m.kind === 'web') {
          const r = relay.get(String(m.rid || ''));
          if (!r || r.owner !== me.id || !r.media) return;
          const md = r.media;
          room.autoStart = false;
          commitState(room, me, 'load', {
            videoId: 'web:' + r.rid, kind: 'web',
            media: { type: md.type, src: md.src, poster: md.poster, host: md.host, page: md.page, duration: md.duration, audio: md.audio },
            title: md.title || md.host || 'Web video', author: md.host || '', picker: me.name, mode: modeFor(!!md.audio),
            playing: true, pos: 0, at: now() + LEAD_LOAD,
          });
          sys(room, `${me.name} started “${md.title || md.host || 'a web video'}”`);
          break;
        }
        const id = String(m.videoId || '');
        if (!VIDEO_RE.test(id)) return;
        await startYouTube(room, me, { id, start: num(m.start, 0), music: m.music === true, picker: me.name });
        break;
      }
      case 'lang': {
        // a sound language for the room's web stream: everyone hears the same one
        if (st.kind !== 'web') return;
        const name = String(m.name || '').slice(0, 60), lang = String(m.lang || '').slice(0, 20);
        if (!name && !lang) return;
        if (st.audioPick && st.audioPick.name === name && st.audioPick.lang === lang) return;
        commitState(room, me, 'lang', { audioPick: { name, lang } });
        break;
      }
      case 'queue': {
        // add a YouTube video to the end of the queue
        const id = String(m.videoId || '');
        if (!VIDEO_RE.test(id) || room.queue.length >= MAX_QUEUE) return;
        const item = { qid: crypto.randomUUID().slice(0, 8), videoId: id, title: '', author: '', by: me.name, music: m.music === true };
        room.queue.push(item);
        sendQueue(room);
        const meta = await fetchMeta(id);
        item.title = meta.title;
        item.author = meta.author;
        if (room.queue.includes(item)) sendQueue(room);
        sys(room, `${me.name} added “${meta.title || id}” to the queue`);
        break;
      }
      case 'unqueue': {
        const i = room.queue.findIndex((q) => q.qid === m.qid);
        if (i < 0) return;
        room.queue.splice(i, 1);
        sendQueue(room);
        break;
      }
      case 'playq': {
        // play a queued video right now
        const i = room.queue.findIndex((q) => q.qid === m.qid);
        if (i < 0) return;
        const [item] = room.queue.splice(i, 1);
        sendQueue(room);
        await startYouTube(room, me, { id: item.videoId, picker: me.name, music: item.music });
        break;
      }
      case 'ended': {
        // someone's player reached the end: the next queued video starts for everyone
        // (the first report wins; the rest no longer match the room's video)
        if (m.videoId !== st.videoId || !st.playing || !room.queue.length) return;
        const dur = +m.dur;
        if (!(dur > 0) || posAt(st, now()) < dur - 3) return;
        const item = room.queue.shift();
        sendQueue(room);
        await startYouTube(room, null, { id: item.videoId, picker: item.by, music: item.music });
        break;
      }
      case 'ready': {
        // this person picked a copy of the room's local file that matches
        if (st.kind !== 'local' || m.videoId !== st.videoId) return;
        room.ready.add(me.id);
        broadcast(room, { t: 'ready', ids: readyList(room) });
        checkReady(room);
        break;
      }
      case 'chat': {
        const text = String(m.text || '').trim().slice(0, 600);
        if (!text) return;
        const t = now();
        if (t - chatBudget.t > 5000) chatBudget = { n: 0, t };
        if (++chatBudget.n > 12) return; // simple flood guard
        pushMessage(room, { id: crypto.randomUUID(), uid: me.id, name: me.name, color: me.color, text, ts: Date.now() });
        break;
      }
      case 'react': {
        if (!EMOJI.includes(m.emoji)) return;
        broadcast(room, { t: 'react', emoji: m.emoji, uid: me.id, name: me.name });
        break;
      }
      case 'typing': {
        broadcast(room, { t: 'typing', uid: me.id, name: me.name }, ws);
        break;
      }
      case 'profile': {
        const name = String(m.name || '').trim().slice(0, 24) || me.name;
        const avatar = cleanAvatar(m.avatar);
        if (name === me.name && avatar === (me.avatar || '')) return;
        const old = me.name;
        me.name = name;
        me.avatar = avatar;
        broadcast(room, { t: 'members', members: memberList(room) });
        if (old !== name) sys(room, `${old} is now ${name}`);
        break;
      }
      case 'rename': {
        const name = String(m.name || '').trim().slice(0, 24);
        if (!name || name === me.name) return;
        const old = me.name;
        me.name = name;
        broadcast(room, { t: 'members', members: memberList(room) });
        sys(room, `${old} is now ${name}`);
        break;
      }
    }
  });

  ws.on('close', (closeCode) => {
    if (!room || !me) return;
    if (room.members.get(me.id) !== me) return; // replaced by a newer connection of the same client
    // 1001 "going away": the browser closed the tab or left the page, even if our goodbye didn't make it
    if (closeCode === 1001) me.bye = true;
    room.members.delete(me.id);
    broadcast(room, { t: 'members', members: memberList(room) });
    if (room.state.kind === 'local') { broadcast(room, { t: 'ready', ids: readyList(room) }); checkReady(room); }
    // Only announce "left" if they don't come back shortly (e.g. a phone switching apps).
    // A page that said goodbye gets only a moment, just enough for a reload to come back
    // without a "left" / "joined" pair.
    const gone = me, r = room;
    const announce = () => { r.leaving.delete(gone.id); sys(r, `${gone.name} left`); };
    room.leaving.set(gone.id, { color: gone.color, announce, timer: setTimeout(announce, gone.bye ? BYE_GRACE : LEAVE_GRACE) });
    if (room.members.size === 0) {
      room.emptySince = now();
      // everyone's gone (not just a reload or a phone dropping for a moment): notes come down
      clearTimeout(room.emptyT);
      if (room.told.size) room.emptyT = setTimeout(() => { if (!room.members.size) push.end(room.code, room.told); }, LEAVE_GRACE + 5000);
    }
  });
});

// Drop dead sockets and expire empty rooms.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
  const t = now();
  for (const room of rooms.values()) {
    for (const m of room.members.values()) {
      // closed without a goodbye (or a phone that froze the page): out of the room
      if (t - (m.seen || t) > SILENT_MAX) { m.bye = true; try { m.ws.terminate(); } catch {} }
    }
  }
  for (const [code, room] of rooms) {
    if (room.members.size === 0 && room.emptySince && t - room.emptySince > ROOM_TTL) rooms.delete(code);
  }
}, 20000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  WatchRoom is live →  http://localhost:${PORT}\n`);
});
