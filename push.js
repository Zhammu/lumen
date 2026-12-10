// Home rooms: friends who set the same Home code get a notification (Web Push) when one of
// them starts watching there, even with WatchRoom closed.
//
// Free hosts forget everything on a restart, so the list of who wants notifications for a Home
// also lives with the friends themselves: every device keeps a sealed copy of its Home's list
// (only this server can open it) and hands it back whenever it opens WatchRoom.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
let webpush = null;
try { webpush = require('web-push'); } catch {}

const DATA = path.join(__dirname, 'data');
const SUBS_FILE = path.join(DATA, 'subs.json');
const CODE_RE = /^[A-Z0-9]{6}$/;
const DEV_RE = /^[a-z0-9]{8,32}$/;
// only real browser push services: the server never posts anywhere else
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/;
const b64u = (buf) => Buffer.from(buf).toString('base64url');

// ---- keys: one secret seed (VAPID_SEED on the host, or a local file) makes both the push
// keys and the key that seals the lists, so they stay the same across restarts ----
function loadSeed() {
  if (process.env.VAPID_SEED) return process.env.VAPID_SEED;
  const f = path.join(DATA, 'seed');
  try { const s = fs.readFileSync(f, 'utf8').trim(); if (s) return s; } catch {}
  const s = crypto.randomBytes(32).toString('base64url');
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(f, s); } catch {}
  return s;
}
const seed = loadSeed();
const keys = (() => {
  for (let i = 0; ; i++) {
    const priv = crypto.createHash('sha256').update(`watchroom-vapid:${i}:${seed}`).digest();
    try {
      const e = crypto.createECDH('prime256v1');
      e.setPrivateKey(priv);
      return { pub: b64u(e.getPublicKey()), priv: b64u(priv) };
    } catch {}
  }
})();
const boxKey = crypto.createHash('sha256').update('watchroom-roster:' + seed).digest();
const subject = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://github.com/Zhammu/lumen';

// ---- who wants what: dev -> { dev, home, sub, at }; home null = they removed their Home ----
/** @type {Map<string, {dev: string, home: string|null, was?: string|null, sub: any, at: number}>} */
const subs = new Map();
try { for (const e of JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8'))) if (validEntry(e)) subs.set(e.dev, e); } catch {}
let saveT = null;
function save() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(SUBS_FILE, JSON.stringify([...subs.values()])); } catch {}
  }, 1000);
}

function cleanSub(s) {
  try {
    const u = new URL(String(s.endpoint));
    if (u.protocol !== 'https:' || !PUSH_HOSTS.test(u.hostname) || u.href.length > 1000) return null;
    const p = String(s.keys.p256dh), a = String(s.keys.auth);
    if (!/^[A-Za-z0-9_-]{40,200}$/.test(p) || !/^[A-Za-z0-9_-]{10,100}$/.test(a)) return null;
    return { endpoint: u.href, keys: { p256dh: p, auth: a } };
  } catch { return null; }
}
function validEntry(e) {
  if (!e || !DEV_RE.test(e.dev) || !(e.at > 0)) return false;
  if (e.home === null) return true;
  if (!CODE_RE.test(e.home)) return false;
  e.sub = cleanSub(e.sub || {});
  return !!e.sub;
}
function merge(e) {
  if (!validEntry(e)) return false;
  const cur = subs.get(e.dev);
  if (cur && cur.at >= e.at) return false;
  subs.set(e.dev, { dev: e.dev, home: e.home, was: e.home === null ? (e.was || null) : null, sub: e.home ? e.sub : null, at: e.at });
  return true;
}

// ---- the sealed list a device keeps for its Home ----
function seal(home) {
  const list = [...subs.values()].filter((e) => e.home === home || (e.home === null && e.was === home));
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', boxKey, iv);
  const body = Buffer.concat([c.update(JSON.stringify(list)), c.final()]);
  return b64u(Buffer.concat([iv, c.getAuthTag(), body]));
}
function unseal(s) {
  try {
    const buf = Buffer.from(String(s), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', boxKey, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    const list = JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString());
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

// A device's copy of its Home's list (from the page as it joins the room): anything newer goes in.
function absorb(roster, exceptDev) {
  if (!roster || String(roster).length > 200000) return false;
  let changed = false;
  for (const e of unseal(roster)) if (e.dev !== exceptDev && merge(e)) changed = true;
  if (changed) save();
  return changed;
}
const hasHome = (home) => [...subs.values()].some((e) => e.home === home);
const rosterFor = (home) => (hasHome(home) ? seal(home) : '');
const status = (dev) => { const e = subs.get(dev); return { known: !!(e && e.home), home: (e && e.home) || null }; };

// POST /api/push/sync { dev, home, sub, roster } → { roster, changed }
function sync(body) {
  const dev = String(body.dev || '');
  if (!DEV_RE.test(dev)) return { error: 'bad dev' };
  const home = CODE_RE.test(String(body.home || '')) ? String(body.home) : null;
  let changed = false;
  // what friends' devices remember first, then this device's own (newer) word
  if (home && body.roster && String(body.roster).length < 200000) {
    for (const e of unseal(body.roster)) if (e.dev !== dev && merge(e)) changed = true;
  }
  const cur = subs.get(dev);
  const sub = body.sub ? cleanSub(body.sub) : null;
  if (home && sub) {
    if (!cur || cur.home !== home || cur.sub?.endpoint !== sub.endpoint || cur.sub?.keys.auth !== sub.keys.auth) changed = merge({ dev, home, sub, at: Date.now() }) || changed;
  } else if (cur && cur.home) {
    // no Home (or no permission) any more: remember that, so old copies of the list don't bring it back
    changed = merge({ dev, home: null, was: cur.home, at: Date.now() }) || changed;
  }
  if (changed) save();
  return { roster: home ? seal(home) : '', changed, home };
}

// The Home notification stays up while someone is in the room: the first one pops up, a new
// song or video updates it in place, and it goes away once the room is empty.
// `told` (kept per room) is who currently has it: dev -> { vid, t }.
function deliver(e, code, payload) {
  return webpush.sendNotification(e.sub, payload, {
    TTL: 900, urgency: 'high',
    vapidDetails: { subject, publicKey: keys.pub, privateKey: keys.priv },
  }).catch((err) => {
    // gone for good (unsubscribed, browser data cleared): forget it
    if (err && (err.statusCode === 404 || err.statusCode === 410)) { merge({ dev: e.dev, home: null, was: code, at: Date.now() }); save(); }
    console.warn('push failed', e.dev.slice(0, 6), err && (err.statusCode || err.message), err && err.body ? String(err.body).slice(0, 200) : '');
    throw err;
  });
}
function notify(code, st, byName, here, told) {
  if (!webpush) return;
  const t = Date.now();
  const verb = st.mode === 'music' ? 'listening' : 'watching';
  const info = {
    kind: 'play',
    title: `${byName} is ${verb}`,
    body: st.title || `Something's playing in your Home room`,
    image: st.kind === 'yt' && st.videoId ? `https://i.ytimg.com/vi/${st.videoId}/hqdefault.jpg` : undefined,
    url: '/r/' + code,
    tag: 'home-' + code,
  };
  for (const e of subs.values()) {
    if (e.home !== code || !e.sub || here.has(e.dev)) continue;
    const last = told.get(e.dev);
    if (last && last.vid === st.videoId) continue; // already showing this
    // a new pick only updates the note (quietly), at most every 15 s
    if (last && t - last.t < 15000) continue;
    told.set(e.dev, { vid: st.videoId, t });
    deliver(e, code, JSON.stringify({ ...info, quiet: !!last })).then(() => console.log('push sent', e.dev.slice(0, 6), code), () => {});
  }
}
// The room is empty: take the note down everywhere it's showing.
function end(code, told) {
  if (!webpush) return;
  const payload = JSON.stringify({ kind: 'end', tag: 'home-' + code });
  for (const dev of told.keys()) {
    const e = subs.get(dev);
    if (e && e.sub) deliver(e, code, payload).catch(() => {});
  }
  told.clear();
}
// "Send me a test": proves this device can get Home notifications.
const lastTest = new Map();
async function test(dev) {
  const e = subs.get(dev);
  if (!webpush) return { ok: false, why: 'off' };
  if (!e || !e.sub) return { ok: false, why: 'unknown' };
  if (Date.now() - (lastTest.get(dev) || 0) < 8000) return { ok: false, why: 'wait' };
  lastTest.set(dev, Date.now());
  try {
    await deliver(e, e.home, JSON.stringify({ kind: 'test', title: 'WatchRoom notifications work', body: `You'll hear about it when a friend plays in Home ${e.home}.`, url: '/r/' + e.home, tag: 'home-test' }));
    return { ok: true };
  } catch (err) { return { ok: false, why: 'push', code: err && err.statusCode }; }
}

module.exports = { publicKey: keys.pub, enabled: !!webpush, sync, notify, end, absorb, rosterFor, status, test };
