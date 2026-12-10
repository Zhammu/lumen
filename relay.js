// Relay: plays a video found on any website for the whole room.
//
// The site only hands its video to a browser that looks like the one that found it (same
// cookies, Referer, User-Agent). So everyone in the room fetches it through this server, which
// asks the site exactly like that browser would and passes the bytes on (ported from the
// WatcherCast phone relay).
//
// Link format keeps the site's folder structure, so relative links inside playlists still work:
//   /m/<rid>/r/<base64 of https://cdn.site.com>/path/video.m3u8?query
//   "s" instead of "r" = a piece of an HLS stream (fake-image junk is cut off, pieces are cached).

const crypto = require('crypto');
const net = require('net');

const b64 = (s) => Buffer.from(s).toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url').toString();

/** @type {Map<string, any>} */
const sessions = new Map();

function create({ owner, headers = {}, cookies = [], live = null }) {
  const rid = crypto.randomBytes(12).toString('base64url');
  sessions.set(rid, { rid, owner, headers, cookies, live, media: null, created: Date.now(), used: Date.now() });
  return rid;
}
const get = (rid) => sessions.get(rid) || null;

// Old sessions go after a day without use (a room can keep watching for hours).
setInterval(() => {
  const t = Date.now();
  for (const [rid, s] of sessions) if (t - s.used > 24 * 3600 * 1000) sessions.delete(rid);
}, 10 * 60 * 1000).unref();

/** The relay link for a site link. */
function via(rid, abs, piece = false) {
  const u = new URL(abs);
  return `/m/${rid}/${piece ? 's' : 'r'}/${b64(u.origin)}${u.pathname}${u.search}`;
}

// Never let the relay reach this computer or the home network.
function privateHost(h) {
  h = h.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(h)) return h === '::1' || h === '::' || /^(fc|fd|fe80)/.test(h);
  return false;
}

// ---------------- cookies ----------------
function cookieMatches(c, u) {
  const host = u.hostname;
  const d = String(c.domain || '').replace(/^\./, '');
  if (!d) return false;
  const domOk = host === d || (String(c.domain).startsWith('.') || !c.hostOnly) && host.endsWith('.' + d);
  if (!domOk) return false;
  if (c.secure && u.protocol !== 'https:') return false;
  const p = c.path || '/';
  return u.pathname.startsWith(p);
}
// Asking the live browser for cookies takes a round trip; pieces of one stream share a folder,
// so its answer is reused for a few seconds.
async function cookieHeader(s, u) {
  let list = null;
  if (s.live) {
    const k = u.origin + u.pathname.replace(/[^/]*$/, '');
    const c = s.ck && s.ck.get(k);
    if (c && Date.now() - c.t < 15000) list = c.list;
    else {
      try { list = await s.live(u.href); } catch {}
      if (list) {
        (s.ck || (s.ck = new Map())).set(k, { list, t: Date.now() });
        if (s.ck.size > 200) s.ck.delete(s.ck.keys().next().value);
      }
    }
  }
  if (!list) list = s.cookies.filter((c) => cookieMatches(c, u));
  return list.map((c) => `${c.name}=${c.value}`).join('; ');
}

// ---------------- playlists ----------------
function resolve(base, ref) { try { return new URL(ref, base).href; } catch { return null; } }

function rewriteHls(text, url, rid) {
  const master = /#EXT-X-STREAM-INF/i.test(text);
  const pieces = [];
  const out = text.split(/\r?\n/).map((line) => {
    const l = line.trim();
    if (!l) return line;
    if (l.startsWith('#')) {
      if (!/URI="/i.test(l)) return line;
      return line.replace(/URI="([^"]*)"/gi, (m, v) => {
        if (/^(data|skd):/i.test(v)) return m;
        const abs = resolve(url, v);
        if (!abs || !/^https?:/i.test(abs)) return m;
        // init pieces (EXT-X-MAP) are pieces; keys and other lists are not
        return `URI="${via(rid, abs, /^#EXT-X-MAP/i.test(l))}"`;
      });
    }
    const abs = resolve(url, l);
    if (!abs || !/^https?:/i.test(abs)) return line;
    if (!master) pieces.push(abs);
    return via(rid, abs, !master);
  }).join('\n');
  if (pieces.length) notePieces(pieces);
  return out;
}

function rewriteDash(text, url, rid) {
  // Relative links already work (the relay link keeps the folders). Absolute ones are sent through the relay.
  return text.replace(/(>|")\s*(https?:\/\/[^"<\s]+)/g, (m, pre, abs) => pre + via(rid, abs.replace(/&amp;/g, '&')).replace(/&/g, '&amp;'));
}

// ---------------- stream pieces ----------------
const SYNC = 0x47;
function box(b) { return b.length >= 8 ? b.toString('latin1', 4, 8) : ''; }
const MP4_BOX = new Set(['ftyp', 'styp', 'moof', 'sidx', 'moov', 'emsg', 'prft', 'free', 'mdat']);
function junkPrefix(b) {
  const n = b.length;
  if (n < 1200) return 0;
  if (b[0] === SYNC && b[188] === SYNC) return 0;
  if (MP4_BOX.has(box(b)) || (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xff && (b[1] & 0xf0) === 0xf0)) return 0;
  // five sync bytes 188 apart: real MPEG-TS starts here (sites hide pieces behind a fake picture)
  for (let i = 1; i < n - 752; i++) {
    if (b[i] === SYNC && b[i + 188] === SYNC && b[i + 376] === SYNC && b[i + 564] === SYNC && b[i + 752] === SYNC) return i;
  }
  return 0;
}
function pieceType(b, skip, original) {
  const o = (original || '').toLowerCase();
  if (skip > 0) return 'video/mp2t';
  const unlabelled = !o || o.startsWith('image/') || o.startsWith('text/') || o.includes('octet') || o.includes('html');
  if (!unlabelled) return original;
  if (b[0] === SYNC) return 'video/mp2t';
  if (MP4_BOX.has(box(b))) return 'video/mp4';
  return original || 'application/octet-stream';
}

// Pieces are shared by everyone watching: fetched once, kept a few minutes. A small hosted
// server (Render's free one: 512 MB for this app AND the Chrome of Web mode) keeps far fewer.
const mem = require('./memory');
const HOSTED = mem.SMALL;
const cache = new Map(); // url -> { buf, type, t }
let cacheBytes = 0;
const inflight = new Map(); // url -> { p, ac, wanted, ahead }
const CACHE_MAX = (+process.env.RELAY_CACHE_MB || (HOSTED ? 40 : 300)) * 1024 * 1024;
// above this the server is close to its limit: no read-ahead, and the store is emptied
const MEM_SOFT = +process.env.RELAY_MEM_MB * 1024 * 1024 || mem.LIMIT * 0.6;
const tight = () => MEM_SOFT > 0 && mem.used() > MEM_SOFT;
function trim(max) {
  while (cacheBytes > max && cache.size) {
    const [k, old] = cache.entries().next().value;
    cache.delete(k); cacheBytes -= old.buf.length;
  }
}
function cachePut(url, v) {
  if (v.buf.length > 40 * 1024 * 1024 || v.buf.length > CACHE_MAX / 3) return;
  cache.set(url, v); cacheBytes += v.buf.length;
  trim(tight() ? CACHE_MAX / 4 : CACHE_MAX);
}
setInterval(() => {
  const t = Date.now();
  for (const [k, v] of cache) if (t - v.t > 10 * 60 * 1000) { cache.delete(k); cacheBytes -= v.buf.length; }
}, 60 * 1000).unref();

// ---------------- read-ahead ----------------
// A stream's playlist lists its pieces in order. When a player asks for one, the next few are
// fetched in the background, so they're already here when it wants them: a slow or far-away
// site no longer makes the video wait (or stall) between pieces, and everyone in the room
// shares the same copies.
const AHEAD = 4; // pieces kept ready (a piece is usually 2–10 s of video)
const AHEAD_AT_ONCE = 2; // per stream, so the site isn't flooded
const nextOf = new Map(); // piece link -> { list, i }
const keyOf = (u) => { try { const x = new URL(u); return x.origin + x.pathname + x.search; } catch { return u; } };
function notePieces(list) {
  list = list.map(keyOf);
  list.forEach((u, i) => { nextOf.delete(u); nextOf.set(u, { list, i }); });
  while (nextOf.size > 50000) nextOf.delete(nextOf.keys().next().value);
}
// A jump (seek) elsewhere in the video: pieces being read ahead for the old spot are dropped
// at once, so the line is free for the piece the player needs now.
function noteWanted(s, target) {
  const at = nextOf.get(target);
  if (!at) return;
  const pos = s.pos;
  s.pos = { list: at.list, i: at.i };
  if (!pos || (pos.list === at.list && at.i >= pos.i && at.i <= pos.i + AHEAD + 1)) return;
  for (const job of s.aheadJobs || []) if (!job.wanted) job.ac.abort();
}
function readAhead(s, target) {
  const at = nextOf.get(target);
  if (!at || tight()) return;
  s.ahead = s.ahead || 0;
  s.aheadJobs = s.aheadJobs || new Set();
  for (let k = 1; k <= AHEAD && s.ahead < AHEAD_AT_ONCE; k++) {
    const u = at.list[at.i + k];
    if (!u) break;
    if (cache.has(u) || inflight.has(u)) continue;
    s.ahead++;
    const w = getPiece(s, u, true);
    s.aheadJobs.add(w.job);
    w.p.catch(() => {}).finally(() => { s.ahead--; s.aheadJobs.delete(w.job); });
  }
}

// ---------------- fetching ----------------
async function siteFetch(s, target, extra = {}, signal) {
  const u = new URL(target);
  const h = { Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9', 'Accept-Encoding': 'identity', ...s.headers, ...extra };
  const ck = await cookieHeader(s, u);
  if (ck) h.Cookie = ck;
  // follow redirects by hand, so a redirect can't lead into the home network
  let url = target;
  for (let hop = 0; hop < 6; hop++) {
    const uu = new URL(url);
    if (!/^https?:$/.test(uu.protocol) || privateHost(uu.hostname)) throw new Error('blocked');
    const r = await fetch(url, { headers: h, redirect: 'manual', signal });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      url = new URL(r.headers.get('location'), url).href;
      try { r.body?.cancel(); } catch {}
      continue;
    }
    return { r, url };
  }
  throw new Error('too many redirects');
}

async function readAll(body, max) {
  const chunks = []; let n = 0;
  for await (const c of body) { chunks.push(c); n += c.length; if (n > max) throw new Error('too big'); }
  return Buffer.concat(chunks);
}

// Returns { p, job, drop }. `drop()`: this player no longer wants it (it jumped away or left);
// once nobody wants a piece, its download stops.
function getPiece(s, target, ahead = false) {
  const hit = cache.get(target);
  if (hit) return { p: Promise.resolve(hit), job: null, drop() {} };
  let job = inflight.get(target);
  if (!job) {
    job = { ac: new AbortController(), wanted: 0, done: false };
    job.p = loadPiece(s, target, job.ac.signal).finally(() => { job.done = true; inflight.delete(target); });
    inflight.set(target, job);
  }
  if (ahead) return { p: job.p, job, drop() {} };
  job.wanted++;
  let dropped = false;
  return { p: job.p, job, drop() { if (dropped) return; dropped = true; if (--job.wanted <= 0 && !job.done) job.ac.abort(); } };
}

async function loadPiece(s, target, stop) {
  {
    // A hiccup at the site (timeout, dropped connection, 5xx, "slow down") is tried again
    // before the player ever sees an error; a real "no" (403, 404) is not.
    let r, buf, err;
    for (let attempt = 0; attempt < 3 && !buf && !stop.aborted; attempt++) {
      if (attempt) await new Promise((ok) => setTimeout(ok, attempt === 1 ? 400 : 1500));
      try {
        ({ r } = await siteFetch(s, target, {}, AbortSignal.any([stop, AbortSignal.timeout(30000)])));
        if (!r.ok) {
          try { r.body?.cancel(); } catch {}
          err = new Error('status'); err.status = r.status;
          if (r.status < 500 && r.status !== 408 && r.status !== 429) break;
          continue;
        }
        buf = await readAll(r.body, 60 * 1024 * 1024);
      } catch (e) {
        err = e;
        if (e.message === 'blocked' || e.message === 'too big') break;
      }
    }
    if (!buf) throw err || new Error('failed');
    const skip = junkPrefix(buf);
    const type = pieceType(buf, skip, r.headers.get('content-type'));
    if (skip) buf = buf.subarray(skip);
    const v = { buf, type, t: Date.now() };
    cachePut(target, v);
    return v;
  }
}

const isListType = (ct) => /mpegurl|dash\+xml/i.test(ct || '');

/** GET /m/... */
async function handle(req, res, rawPath, search) {
  const m = rawPath.match(/^\/m\/([A-Za-z0-9_-]{8,40})\/([rs])\/([A-Za-z0-9_-]+)(\/[^?#]*)?$/);
  const s = m && sessions.get(m[1]);
  if (!s) { res.writeHead(404); return res.end(); }
  s.used = Date.now();
  let origin;
  try { origin = new URL(unb64(m[3])).origin; } catch { res.writeHead(400); return res.end(); }
  const target = origin + (m[4] || '/') + (search || '');
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  try {
    if (m[2] === 's' && !req.headers.range) {
      const k = keyOf(target);
      noteWanted(s, k);
      const w = getPiece(s, k);
      res.on('close', () => w.drop()); // the player gave up on it (a jump): stop fetching it
      readAhead(s, k);
      const p = await w.p;
      w.drop();
      readAhead(s, k); // a slot may have freed up while this one loaded
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Type': p.type, 'Content-Length': p.buf.length, 'Cache-Control': 'private, max-age=600' });
      return res.end(p.buf);
    }
    // playlists are always fetched whole (they're rewritten), even if a player asks for a part
    const listName = /\.(m3u8?|mpd)$/i.test(new URL(target).pathname);
    const range = listName ? null : req.headers.range;
    const extra = {};
    if (range) extra.Range = range;
    const { r, url } = await siteFetch(s, target, extra, ac.signal);
    const ct = r.headers.get('content-type') || '';
    const path = new URL(url).pathname.toLowerCase();
    const listByName = /\.(m3u8?|mpd)$/.test(path);
    // Lists (small, text) are read whole and rewritten so every link inside goes through the relay.
    if (r.ok && (isListType(ct) || listByName || /^(text\/|application\/(json|octet-stream|x-mpegurl))/i.test(ct) || !ct) && !range) {
      const len = +r.headers.get('content-length') || 0;
      if (len < 8 * 1024 * 1024) {
        const buf = await readAll(r.body, 8 * 1024 * 1024);
        const head = buf.subarray(0, 600).toString('utf8').replace(/^﻿/, '').trim();
        if (head.startsWith('#EXTM3U')) {
          const out = rewriteHls(buf.toString('utf8'), url, s.rid);
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
          return res.end(out);
        }
        if (/<MPD[\s>]/.test(head) || /<MPD[\s>]/.test(buf.subarray(0, 4000).toString('utf8'))) {
          const out = rewriteDash(buf.toString('utf8'), url, s.rid);
          res.writeHead(200, { 'Content-Type': 'application/dash+xml', 'Cache-Control': 'no-store' });
          return res.end(out);
        }
        res.writeHead(r.status, { 'Content-Type': ct || 'application/octet-stream', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
        return res.end(buf);
      }
    }
    // Files: passed straight through (with Range, so jumping around works).
    const h = { 'Content-Type': ct || 'application/octet-stream', 'Accept-Ranges': r.headers.get('accept-ranges') || 'bytes', 'Cache-Control': 'no-store' };
    for (const k of ['content-length', 'content-range']) if (r.headers.get(k)) h[k] = r.headers.get(k);
    if (/^(image|text)\//i.test(ct) && /\.(mp4|m4v|webm|mov|mkv)$/.test(path)) h['Content-Type'] = 'video/mp4';
    res.writeHead(r.status, h);
    if (!r.body) return res.end();
    for await (const c of r.body) { if (!res.write(c)) await new Promise((ok) => res.once('drain', ok)); }
    res.end();
  } catch (e) {
    if (res.headersSent) { try { res.destroy(); } catch {} return; }
    res.writeHead(e.status || 502, { 'Content-Type': 'text/plain' });
    res.end('relay: ' + (e.status || e.message));
  }
}

/**
 * Look at a link before the room plays it: does it answer, and is it an HLS list, a DASH list
 * or a plain file? Returns { type: 'hls'|'dash'|'file', ok } or throws.
 */
async function probe(s, target) {
  const { r, url } = await siteFetch(s, target, { Range: 'bytes=0-65535' }, AbortSignal.timeout(15000));
  if (!r.ok) { try { r.body?.cancel(); } catch {} const e = new Error('The site answered ' + r.status); e.status = r.status; throw e; }
  const ct = r.headers.get('content-type') || '';
  let head = '';
  try {
    const reader = r.body.getReader();
    const { value } = await reader.read();
    head = Buffer.from(value || []).subarray(0, 4000).toString('utf8').replace(/^﻿/, '').trim();
    reader.cancel().catch(() => {});
  } catch {}
  if (head.startsWith('#EXTM3U') || /mpegurl/i.test(ct)) return { type: 'hls', url };
  if (/<MPD[\s>]/.test(head) || /dash\+xml/i.test(ct)) return { type: 'dash', url };
  if (/^text\/html/i.test(ct) || /^<(!doctype|html)/i.test(head)) { const e = new Error('That link is a web page, not a video'); throw e; }
  return { type: 'file', url };
}

// the server is short of memory: let go of every stored piece (they're fetched again if needed)
function shed() { if (cacheBytes) { cache.clear(); cacheBytes = 0; } }

module.exports = { create, get, via, handle, probe, privateHost, sessions, shed };
