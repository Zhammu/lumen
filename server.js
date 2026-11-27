// lumen — YouTube watch party server
// Serves the static app and runs the realtime room / sync / chat protocol over WebSockets.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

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
const COLORS = ['#ff7a90', '#ffb86b', '#ffe066', '#7cf29c', '#5ee7df', '#7aa8ff', '#b892ff', '#ff8be0', '#9df0ff', '#c8ff7a'];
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
      messages: [],
      history: [],
      colorIdx: Math.floor(Math.random() * COLORS.length),
      emptySince: now(),
      state: { videoId: null, title: '', author: '', playing: false, pos: 0, at: now(), rev: 0, by: null, action: null },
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

function memberList(room) {
  return [...room.members.values()].map((m) => ({ id: m.id, name: m.name, color: m.color }));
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
  Object.assign(room.state, patch, { rev: room.state.rev + 1, by: member ? member.name : null, action });
  broadcast(room, { t: 'state', state: room.state });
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

// ---- HTTP ----
function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  let p = decodeURIComponent(url.pathname);

  if (p === '/api/health') return json(res, 200, { ok: true, rooms: rooms.size });
  if (p === '/api/new' && req.method === 'POST') {
    const code = newCode();
    getRoom(code, true);
    return json(res, 200, { code });
  }
  if (p.startsWith('/api/room/')) {
    const code = p.slice(10).toUpperCase();
    const room = rooms.get(code);
    return json(res, 200, { exists: !!room, members: room ? room.members.size : 0 });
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
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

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
    if (m.t === 'ping') return send(ws, { t: 'pong', c: m.c, s: now() });

    if (m.t === 'hello') {
      if (room) return;
      const code = String(m.room || '').toUpperCase();
      if (!CODE_RE.test(code)) return send(ws, { t: 'error', error: 'bad-room' });
      room = getRoom(code, true);
      const name = String(m.name || '').trim().slice(0, 24) || 'Guest';
      me = { id: crypto.randomUUID().slice(0, 8), name, color: COLORS[room.colorIdx++ % COLORS.length], ws };
      room.members.set(me.id, me);
      room.emptySince = 0;
      send(ws, {
        t: 'welcome',
        you: { id: me.id, name: me.name, color: me.color },
        code,
        state: room.state,
        members: memberList(room),
        messages: room.messages,
        history: room.history,
      });
      broadcast(room, { t: 'members', members: memberList(room) });
      sys(room, `${me.name} joined`);
      return;
    }

    if (!room || !me) return;
    const st = room.state;
    const num = (v, d = 0) => (Number.isFinite(+v) ? Math.max(0, +v) : d);

    switch (m.t) {
      case 'play': {
        if (!st.videoId) return;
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
        const pos = num(m.pos, posAt(st, now()));
        commitState(room, me, 'seek', { pos, at: st.playing ? now() + LEAD_SEEK : now() });
        break;
      }
      case 'load': {
        const id = String(m.videoId || '');
        if (!VIDEO_RE.test(id)) return;
        const start = num(m.start, 0);
        commitState(room, me, 'load', { videoId: id, title: '', author: '', picker: me.name, playing: true, pos: start, at: now() + LEAD_LOAD });
        const meta = await fetchMeta(id);
        if (room.state.videoId === id) {
          room.state.title = meta.title;
          room.state.author = meta.author;
          broadcast(room, { t: 'meta', videoId: id, title: meta.title, author: meta.author });
        }
        room.history = [{ videoId: id, title: meta.title, author: meta.author }, ...room.history.filter((h) => h.videoId !== id)].slice(0, 12);
        broadcast(room, { t: 'history', history: room.history });
        sys(room, `${me.name} started “${meta.title || id}”`);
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

  ws.on('close', () => {
    if (!room || !me) return;
    room.members.delete(me.id);
    broadcast(room, { t: 'members', members: memberList(room) });
    sys(room, `${me.name} left`);
    if (room.members.size === 0) room.emptySince = now();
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
  for (const [code, room] of rooms) {
    if (room.members.size === 0 && room.emptySince && t - room.emptySince > ROOM_TTL) rooms.delete(code);
  }
}, 20000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  lumen is live →  http://localhost:${PORT}\n`);
});
