// Web mode: a real Chrome runs on this server, one private window per person. Their WatchRoom
// window shows it live (a stream of pictures) and sends their clicks, scrolls and typing back.
// While they browse, a video catcher (ported from the WatcherCast phone app) collects every
// video the page loads. Picking one hands it to the relay, and the whole room plays it in sync.

const fs = require('fs');
const path = require('path');
const os = require('os');
const mem = require('./memory');
const HOSTED = mem.SMALL; // a small server: lean Chrome, closed as soon as it isn't needed
const relay = require('./relay');

let puppeteer = null;
try { puppeteer = require('puppeteer-core'); } catch {}

// ---------------- which links are videos (from WatcherCast's Media.kt) ----------------
const MEDIA_EXT = /\.(m3u8|m3u|mpd|mp4|m4v|webm|mkv|mov|mp3|m4a|ogg|opus|flac|wav)(\?|#|$)/i;
const FILE_EXT = /\.(mp4|m4v|webm|mkv|mov|mp3|m4a|ogg|opus|flac|wav)$/i;
const PART_OR_JUNK = /\.(ts|m4s|aac|vtt|webvtt|srt|key|jpg|jpeg|png|gif|webp|svg|js|css|json|html?)$|\/seg(ment)?[-_]?\d+[^/]*$|\/chunk[-_]?\d|[-_/]init\.mp4$|\/range\/\d|\/frag\(|\/fragments?\//i;
const AD_HOSTS = new RegExp([
  'doubleclick|googlesyndication|googleads|imasdk|adservice|adsystem|adnxs|advert|/ads?/|[?&]ad[_-]?(id|type|tag)=|/vast|vast\\.xml|vpaid|preroll|pre-roll|midroll|/creatives?/|/adv?_?(pre|post|video)|pubmatic|criteo|taboola|outbrain|popads|propeller|exoclick|exosrv|juicyads|trafficjunky|adsterra|hilltop|adcash|clickadu|realsrv',
  'tsyndicate|magsrv|trafficstars|trafficfactory|adtng|twinrdsrv|spotxchange|spotx\\.tv|springserve|smartadserver|teads\\.tv|innovid|tremorhub|serving-sys|flashtalking|2mdn\\.net|moatads|adform|adtelligent|aniview|vidazoo|primis|connatix|bidswitch',
  'sadbaguette|ultraomelette|zerodayromance|rmhfrtnd|hot-india|aaaconnect|animeapp\\.org|shareanynudes|blazingserver|vartoken|orbsrv|faphouse|juneworewyjyna|flirtify|tnmr\\.org',
  'rmshqa|bluetraffic|keitaro|dsccash|applzr|neurogrid|fhgte|//(ads?|adserver|adx|vast|track|clicks?)\\.',
].join('|'), 'i');
// Ad servers that are blocked outright (pages load faster, fewer pop-ups).
const BLOCK = ['*doubleclick.net*', '*googlesyndication.com*', '*googleadservices.com*', '*adservice.google.*', '*adnxs.com*', '*popads.net*', '*propellerads*', '*exoclick.com*', '*exosrv.com*', '*juicyads.com*', '*trafficjunky.*', '*adsterra*', '*hilltopads*', '*adcash.com*', '*clickadu*', '*realsrv.com*', '*tsyndicate.com*', '*magsrv.com*', '*trafficstars.com*', '*trafficfactory.biz*', '*taboola.com*', '*outbrain.com*', '*criteo.*', '*pubmatic.com*', '*moatads.com*', '*onclickads*', '*popcash.net*', '*a-ads.com*'];

const isAd = (u) => AD_HOSTS.test(u);
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^(www|m)\./, ''); } catch { return ''; } };
const isAdFrame = (f) => { const h = f ? hostOf(f) : ''; return !!h && AD_HOSTS.test('//' + h + '/'); };

function looksLikeMedia(u) {
  if (!/^https?:/i.test(u)) return false;
  if (/googlevideo\.com\//i.test(u)) return false; // YouTube's own pieces: YouTube plays through its own player
  const path = u.split('#')[0].split('?')[0];
  if (PART_OR_JUNK.test(path)) return false;
  return MEDIA_EXT.test(path) || MEDIA_EXT.test(u) || /mime=video/i.test(u) || /\/get_file\//i.test(u) || /\/manifest\/hls/i.test(u) || /format=m3u8/i.test(u);
}
function kindOf(u) {
  const p = u.split('#')[0].split('?')[0].toLowerCase(), l = u.toLowerCase();
  if (p.endsWith('.m3u8') || p.endsWith('.m3u')) return 'hls';
  if (p.endsWith('.mpd')) return 'dash';
  if (FILE_EXT.test(p)) return 'file';
  if (l.includes('m3u8') || l.includes('/hls/') || l.includes('/manifest/hls')) return 'hls';
  if (l.includes('.mpd') || l.includes('/dash/')) return 'dash';
  return 'file';
}
const isAudioFile = (u) => /\.(mp3|m4a|ogg|opus|flac|wav)(\?|$)/i.test(u);
function score(u) {
  const l = u.toLowerCase();
  const k = kindOf(u);
  let s = k === 'hls' ? (/master|playlist|index/.test(l) ? 100 : 90) : k === 'dash' ? 80 : isAudioFile(l) ? 30 : 60;
  if (/preview|trailer|thumb|sprite|teaser|promo|_small|\/small\//.test(l)) s -= 40;
  return s;
}
// Tube sites list many files on one page; the real one carries the page's video number.
function matchesPage(u, page) {
  if (!page || !/\/get_file\//i.test(u)) return 0;
  const m = page.match(/\/(?:videos?|embed|watch)\/(\d{3,})(?:[/_.-]|$)/i);
  if (!m) return 0;
  return new RegExp(`[/_]${m[1]}(?:[/_.-]|$)`).test(u.split('?')[0]) ? 1 : -1;
}
function hgt(s) { const m = /(?:^|[^0-9])(4320|2160|1440|1080|720|540|480|360|240|144)p/i.exec(String(s || '')); return m ? +m[1] : /\b4k\b/i.test(s) ? 2160 : 0; }
// The last part of a link's path, readable and short ("x36xhzz.m3u8").
function fileOf(u) {
  try {
    const seg = new URL(u).pathname.split('/').filter(Boolean).pop() || '';
    let n = seg; try { n = decodeURIComponent(seg); } catch {}
    return n.length > 36 ? n.slice(0, 16) + '…' + n.slice(-16) : n;
  } catch { return ''; }
}
function label(u) {
  const k = kindOf(u);
  const h = hgt(u);
  const type = k === 'hls' ? 'Stream' : k === 'dash' ? 'Stream (DASH)' : isAudioFile(u) ? 'Audio file' : 'Video file';
  return [type + (h ? ` · ${h}p` : ''), hostOf(u)].filter(Boolean).join(' · ');
}

// ---------------- the page script (runs in every page and frame) ----------------
// Reports stream links the player fetches, what <video> elements play (and whether the player
// shows an ad then), and which box has the keyboard focus (phones need their keyboard opened).
function HOOK() {
  if (window.__wrHooked) return; window.__wrHooked = 1;
  var seen = {}, seenEl = {};
  var MRE = /\.(m3u8|mpd)(\?|#|$)|\.(mp4|webm|m4v|mov|mkv|mp3|m4a)(\?|#|$)|\/get_file\//i;
  var ADH = /doubleclick|googlesyndication|imasdk|2mdn\.net|adnxs|adsystem|exoclick|exosrv|trafficjunky|tsyndicate|magsrv|trafficstars|juicyads|adsterra|spotx|springserve|serving-sys|\/vast|vpaid|preroll/i;
  var ADC = /jw-flag-ads|vjs-ad-playing|vjs-ad-loading|fp-ad\b|is-ad-playing|plyr--ad|ad-showing|ad-interrupting|videoAdUi/i;
  var ADW = /(^|[\s_-])(ad|ads|advert|preroll|midroll|vast|vpaid)([\s_-]|$)|adplayer|ad-player|ad_player|videoad|video-ad/i;
  var ADT = /skip\s*(the\s*)?ads?\b|skip\s*in\s*\d|ad\s*will\s*end|\bad\s*\d+\s*(of|\/)\s*\d+|video\s*will\s*(begin|start|play)\s*in|remaining\s*ad/i;
  var inAdFrame = ADH.test(location.hostname);
  function post(o) {
    o.f = location.href;
    try { if (typeof window.__wrHook === 'function') { window.__wrHook(JSON.stringify(o)); return; } } catch (e) {}
    try { if (window.top !== window) window.top.postMessage({ __wrMsg: o }, '*'); } catch (e) {}
  }
  if (window.top === window) window.addEventListener('message', function (e) { try { if (e.data && e.data.__wrMsg && typeof window.__wrHook === 'function') window.__wrHook(JSON.stringify(e.data.__wrMsg)); } catch (_) {} });
  function abs(u) { try { return new URL(String(u), location.href).href; } catch (e) { return String(u); } }
  function rep(u) { try { u = abs(u); if (!/^https?:/i.test(u) || seen[u]) return; seen[u] = 1; post({ k: 'found', u: u }); } catch (e) {} }
  function isList(t) { t = (t || '').slice(0, 600).replace(/^\uFEFF/, '').trim(); return t.indexOf('#EXTM3U') === 0 || /<MPD[\s>]/.test(t); }
  function shown(e) { try { var r = e.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return false; var s = getComputedStyle(e); return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0'; } catch (_) { return false; } }
  function adSigns(v) {
    if (inAdFrame) return true;
    try {
      if (ADH.test(String(v.currentSrc || v.src || ''))) return true;
      var e = v, d = 0;
      while (e && e.nodeType === 1 && d < 12 && e !== document.body && e !== document.documentElement) {
        var c = (e.getAttribute('class') || '') + ' ' + (e.id || '');
        if (ADC.test(c)) return true;
        if (d <= 3 && ADW.test(c)) return true;
        if (d > 0 && d <= 4) {
          var o = e.querySelectorAll('[class*="ima-ad-container"],[class*="videoAdUi"],[class*="skip-ad"],[class*="skipAd"],[class*="ad-skip"],[class*="skip_ad"]');
          for (var i = 0; i < o.length; i++) if (shown(o[i]) && o[i] !== v) return true;
          var t = e.innerText || '';
          if (t.length < 1500 && ADT.test(t)) return true;
        }
        e = e.parentElement; d++;
      }
    } catch (_) {}
    return false;
  }
  try {
    var of = window.fetch;
    if (of) window.fetch = function () {
      var a0 = arguments[0], u0 = '';
      try { u0 = (a0 && a0.url) ? a0.url : String(a0); if (MRE.test(u0)) rep(u0); } catch (e) {}
      var p = of.apply(this, arguments);
      try { p.then(function (r) { try {
        var ct = r.headers.get('content-type') || '';
        if (/mpegurl|dash\+xml/i.test(ct)) rep(r.url || u0);
        else if (/text|octet/i.test(ct) && !/video|audio|image|html/i.test(ct)) r.clone().text().then(function (t) { if (isList(t)) rep(r.url || u0); }).catch(function () {});
      } catch (e) {} }, function () {}); } catch (e) {}
      return p;
    };
  } catch (e) {}
  try {
    var oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) { try { this.__wu = abs(u); if (MRE.test(this.__wu)) rep(this.__wu); } catch (e) {} return oo.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function () {
      var x = this;
      try { x.addEventListener('load', function () { try {
        var ct = x.getResponseHeader('content-type') || '';
        if (/mpegurl|dash\+xml/i.test(ct)) rep(x.responseURL || x.__wu);
        else if ((x.responseType === '' || x.responseType === 'text') && isList(x.responseText)) rep(x.responseURL || x.__wu);
      } catch (e) {} }); } catch (e) {}
      return os.apply(this, arguments);
    };
  } catch (e) {}
  function scan() {
    try {
      var els = document.querySelectorAll('video,audio');
      for (var i = 0; i < els.length; i++) {
        var v = els[i];
        var playing = !v.paused && v.readyState > 1;
        var ad = playing ? adSigns(v) : inAdFrame;
        var du = isFinite(v.duration) ? v.duration : -1;
        var s = v.currentSrc || v.src;
        if (s && /^https?:/i.test(s)) {
          s = abs(s); seen[s] = 1;
          var key = s + '|' + (du > 0);
          if (playing || !seenEl[key]) { seenEl[key] = 1; post({ k: 'media', u: s, d: du, ad: ad, p: playing }); }
        } else if (playing) post({ k: 'time', d: du, ad: ad });
        var ss = v.querySelectorAll('source[src]'); for (var j = 0; j < ss.length; j++) rep(ss[j].getAttribute('src'));
      }
      var es = performance.getEntriesByType('resource');
      for (var k = 0; k < es.length; k++) if (MRE.test(es[k].name)) rep(es[k].name);
    } catch (e) {}
  }
  setInterval(scan, 1500);
  document.addEventListener('DOMContentLoaded', scan);
  // links that would open a new tab open here instead (new tabs are closed: they are nearly always ads)
  document.addEventListener('click', function (e) {
    try { var a = e.target && e.target.closest && e.target.closest('a[target]'); if (a && a.target !== '_self' && a.target !== '_parent' && a.target !== '_top') a.target = '_self'; } catch (_) {}
  }, true);
  function editable(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    var t = (el.tagName || '').toLowerCase();
    if (t === 'textarea') return true;
    if (t !== 'input') return false;
    return !/^(button|checkbox|radio|range|color|file|submit|reset|image|hidden)$/i.test(el.type || 'text');
  }
  document.addEventListener('focusin', function (e) { if (editable(e.target)) post({ k: 'focus', on: true }); }, true);
  document.addEventListener('focusout', function (e) { if (editable(e.target)) post({ k: 'focus', on: false }); }, true);
}

// Reads the page itself for video links (players' settings, og:video, JSON-LD, <video>/<source>,
// links written in the page's code). From WatcherCast's SCAN_JS.
function SCAN() {
  var out = [], best = [], img = '', poster = '';
  function fix(u) { try { if (!u) return null; u = new URL(String(u).replace(/\\\//g, '/').replace(/&amp;/g, '&'), location.href).href; return /^https?:/i.test(u) ? u : null; } catch (e) { return null; } }
  function add(u) { u = fix(u); if (u) out.push(u); }
  function top(u) { u = fix(u); if (u) best.push(u); }
  try {
    for (var k in window) {
      if (!/^flashvars/.test(k)) continue;
      var fv = window[k];
      if (fv && fv.mediaDefinitions && fv.mediaDefinitions.length) {
        var defs = fv.mediaDefinitions.filter(function (d) { return d && d.videoUrl && (d.format === 'hls' || /m3u8/.test(d.videoUrl)); });
        defs.sort(function (a, b) { return (parseInt(b.quality) || 0) - (parseInt(a.quality) || 0); });
        for (var q = 0; q < defs.length && q < 2; q++) top(defs[q].videoUrl);
        if (fv.image_url && !poster) poster = fv.image_url;
      }
    }
    var kv = window.flashvars;
    if (kv && typeof kv === 'object') {
      ['video_alt_url3', 'video_alt_url2', 'video_alt_url', 'video_url'].forEach(function (n) { var u = kv[n]; if (typeof u === 'string' && !/^function\//.test(u)) top(u); });
      if (kv.preview_url && !poster) poster = kv.preview_url;
    }
    try { if (window.jwplayer) { var pl = window.jwplayer().getPlaylist() || []; pl.forEach(function (it) { if (it.file) top(it.file); if (it.image && !poster) poster = it.image; (it.sources || []).forEach(function (s) { top(s.file); }); }); } } catch (e) {}
    try { if (window.videojs && window.videojs.getPlayers) { var ps = window.videojs.getPlayers(); for (var id in ps) { var p = ps[id]; if (!p) continue; if (p.currentSources) p.currentSources().forEach(function (s) { top(s.src); }); try { if (p.poster && p.poster() && !poster) poster = p.poster(); } catch (e) {} } } } catch (e) {}
    var m = document.querySelectorAll('meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"],meta[name="twitter:player:stream"]');
    for (var i = 0; i < m.length; i++) add(m[i].getAttribute('content'));
    var im = document.querySelector('meta[property="og:image"]'); if (im) img = im.getAttribute('content') || '';
    var vids = document.querySelectorAll('video[poster]'), area = 0;
    for (var pi = 0; pi < vids.length; pi++) { var r = vids[pi].getBoundingClientRect(); if (r.width * r.height >= area) { area = r.width * r.height; poster = poster || vids[pi].getAttribute('poster'); } }
    var v = document.querySelectorAll('video[src],source[src]');
    for (var j = 0; j < v.length; j++) add(v[j].getAttribute('src'));
    var ld = document.querySelectorAll('script[type="application/ld+json"]');
    for (var k2 = 0; k2 < ld.length; k2++) { try { var d = JSON.parse(ld[k2].textContent); (Array.isArray(d) ? d : [d]).forEach(function (it) { if (it && it.contentUrl) add(it.contentUrl); if (it && it.thumbnailUrl && !img) img = [].concat(it.thumbnailUrl)[0]; }); } catch (e) {} }
    var h = document.documentElement.innerHTML.slice(0, 3000000).replace(/\\\//g, '/');
    var re = /https?:\/\/[^\s"'<>\\]*\.(?:m3u8|mp4|mpd|webm)[^\s"'<>\\]*/gi, x, n = 0;
    while ((x = re.exec(h)) && n < 80) { add(x[0]); n++; }
    var gf = /https?:\/\/[^\s"'<>\\]*\/get_file\/[^\s"'<>\\]*/gi; n = 0;
    while ((x = gf.exec(h)) && n < 40) { add(x[0]); n++; }
  } catch (e) {}
  return { best: best, media: out, image: fix(poster) || fix(img) || '', title: document.title || '' };
}

function PAUSE() { try { document.querySelectorAll('video,audio').forEach(function (v) { try { v.pause(); } catch (_) {} }); } catch (_) {} }

// ---------------- Chrome ----------------
function findChrome() {
  const c = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    process.env.LOCALAPPDATA && process.env.LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
  ].filter(Boolean);
  return c.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || bundledChrome();
}
// The headless Chrome fetched while the app was built (scripts/get-chrome.mjs), for hosts with none.
let bundled;
function bundledChrome() {
  if (bundled !== undefined) return bundled;
  bundled = null;
  try {
    const dir = path.join(__dirname, '.chrome');
    const hit = fs.readdirSync(dir, { recursive: true }).map(String)
      .filter((n) => /^chrome-headless-shell(\.exe)?$/.test(path.basename(n)) && fs.statSync(path.join(dir, n)).isFile()).sort().pop();
    if (hit) bundled = path.join(dir, hit);
  } catch {}
  return bundled;
}

// A Chromium made for servers with nothing installed (no system libraries needed): ships inside
// the app (node_modules), so Web mode works on any Linux host, however the host builds the app.
let sparticuz = null, sparticuzMod = null;
if (process.platform === 'linux') { try { sparticuzMod = require('@sparticuz/chromium'); sparticuz = sparticuzMod.default || sparticuzMod; } catch {} }
let lastLaunchError = '';

// That Chromium unpacks the system libraries it needs (libnss3 and others) only on Amazon's
// servers. Elsewhere (Google Cloud Run, slim Docker images…) they're missing and it can't start,
// so unpack them on every Linux server, and point Chromium at them.
let serverLibs = null;
function serverChromiumLibs() {
  if (!serverLibs) serverLibs = (async () => {
    try {
      const bin = path.join(path.dirname(require.resolve('@sparticuz/chromium')), '..', 'bin');
      const pack = path.join(bin, 'al2023.tar.br');
      if (fs.existsSync(pack) && sparticuzMod.inflate) await sparticuzMod.inflate(pack);
      if (sparticuzMod.setupLambdaEnvironment) sparticuzMod.setupLambdaEnvironment(path.join(os.tmpdir(), 'al2023', 'lib'));
    } catch (e) { console.warn('web: could not unpack the server Chromium libraries:', e.message); }
  })();
  return serverLibs;
}

// Browsers to try, best first: one installed on the machine (or CHROME_PATH), the one fetched
// while installing (./.chrome), then the built-in server Chromium.
function chromeChoices() {
  const out = [];
  const exe = findChrome();
  if (exe) out.push({ exe, kind: /chrome-headless-shell/i.test(exe) ? 'shell' : 'full' });
  if (sparticuz) out.push({ kind: 'server' });
  return out;
}

let browser = null, launching = null, desktopUA = '', closeT = null;
async function getBrowser() {
  if (browser && browser.connected) return browser;
  if (launching) return launching;
  const choices = chromeChoices();
  if (!puppeteer || !choices.length) throw new Error('Web mode needs Google Chrome or Microsoft Edge on the computer running WatchRoom.');
  launching = (async () => {
    let b, err;
    for (const c of choices) {
      try { b = await launchChrome(c); break; } catch (e) {
        err = e;
        console.warn(`web: couldn't start ${c.exe || 'the built-in server Chromium'}: ${String(e.message || e).split('\n')[0]}`);
      }
    }
    if (!b) { lastLaunchError = String(err?.message || err || ''); throw new Error('Web mode couldn’t start its browser on this server.'); }
    lastLaunchError = '';
    desktopUA = (await b.userAgent()).replace(/HeadlessChrome/g, 'Chrome');
    b.on('disconnected', () => { if (browser === b) browser = null; for (const s of webSessions.values()) s.dead(); });
    b.on('targetcreated', onTarget);
    browser = b;
    return b;
  })();
  try { return await launching; } finally { launching = null; }
}

async function launchChrome(c) {
  const server = c.kind === 'server';
  if (server) await serverChromiumLibs();
  const exe = server ? await sparticuz.executablePath() : c.exe;
  const shell = server || c.kind === 'shell';
  // a hosted server (a container, small memory): keep Chrome lean
  const hosted = HOSTED || shell;
  // Chrome's sandbox can't run as root (Docker, most servers) or in many containers
  const noSandbox = hosted || process.env.CHROME_NO_SANDBOX === '1' || (process.platform === 'linux' && process.getuid?.() === 0);
  const b = await puppeteer.launch({
    executablePath: exe,
    headless: shell ? 'shell' : true,
    defaultViewport: null,
    timeout: 60000,
    args: [
      '--no-first-run', '--no-default-browser-check', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
      // every frame in one process: the catcher then sees inside embedded players too
      // (one --disable-features only: Chrome keeps just the last one given)
      '--disable-features=IsolateOrigins,site-per-process,Translate,MediaRouter' + (hosted ? ',OptimizationHints' : ''), '--disable-site-isolation-trials',
      '--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage', '--hide-scrollbars',
      '--window-size=1280,800',
      ...(noSandbox ? ['--no-sandbox'] : []),
      // the server Chromium draws with its own software graphics, and has no zygote helper;
      // its network part runs inside the main process (in some containers, such as Google Cloud
      // Run, a separate network process hangs and no page ever loads)
      ...(server ? ['--disable-setuid-sandbox', '--no-zygote', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--in-process-gpu', '--font-render-hinting=none', '--enable-features=NetworkServiceInProcess2'] : []),
      ...(hosted ? [...(server ? [] : ['--disable-gpu']), '--disable-extensions', '--disable-background-networking', '--renderer-process-limit=1', '--js-flags=--max-old-space-size=160'] : []),
    ],
  });
  // keep Chrome's own error lines (for /api/web/test)
  try { b.process()?.stderr?.on('data', (d) => { chromeLog = (chromeLog + d).slice(-20000); }); } catch {}
  launchedWith = server ? 'built-in server Chromium' : c.kind === 'shell' ? 'downloaded headless Chrome' : path.basename(exe);
  return b;
}
let chromeLog = '', launchedWith = '';

// GET /api/web/test: the server's browser opens example.com and says what happened
let testing = null;
async function selfTest() {
  if (testing) return testing;
  testing = (async () => {
    const t0 = Date.now();
    const out = { ok: false, steps: [] };
    let ctx;
    try {
      const b = await getBrowser();
      out.browser = launchedWith;
      out.steps.push(`browser ready ${Date.now() - t0} ms`);
      ctx = await b.createBrowserContext();
      const page = await ctx.newPage();
      out.steps.push(`page ready ${Date.now() - t0} ms`);
      await page.goto('https://example.com', { waitUntil: 'domcontentloaded', timeout: 20000 });
      out.title = await page.title();
      out.steps.push(`example.com loaded ${Date.now() - t0} ms`);
      out.ok = true;
    } catch (e) {
      out.error = String(e.message || e).split('\n')[0].slice(0, 300);
      out.detail = whyDetail();
    }
    ctx?.close().catch(() => {});
    // Chrome's error lines only, without any web addresses
    out.chromeErrors = chromeLog.split('\n').filter((l) => /ERROR|FATAL|error while|cannot|failed/i.test(l))
      .slice(-12).map((l) => l.replace(/https?:\/\/\S+/g, '<url>').slice(0, 240));
    maybeCloseBrowser();
    return out;
  })();
  try { return await testing; } finally { setTimeout(() => { testing = null; }, 3000); }
}

function maybeCloseBrowser() {
  clearTimeout(closeT);
  if (webSessions.size) return;
  // a small hosted server shuts Chrome at once: its memory is needed for the room's video
  closeT = setTimeout(() => { if (!webSessions.size && browser) { browser.close().catch(() => {}); browser = null; } }, HOSTED ? 2000 : 3 * 60 * 1000);
}

// ---------------- memory guard (small hosted servers) ----------------
// Render's free server has 512 MB for everything: this app, Chrome and the video pieces. Going
// over it kills the whole server (everyone's room drops). So, close to the limit: first the
// relay lets go of its stored pieces, then Chrome is shut (the web window says why).
const usedMemory = mem.used, MB = mem.MB;
// with 512 MB: pieces dropped at about 360 MB, Chrome shut at about 420 MB
const MEM_SHED = +process.env.MEM_SHED_MB * MB || mem.LIMIT * 0.7;
const MEM_KILL = +process.env.MEM_KILL_MB * MB || mem.LIMIT * 0.82;
let memLogAt = 0, memLogged = 0;
if (MEM_KILL > 0) setInterval(() => {
  const used = usedMemory();
  if (Math.abs(used - memLogged) > 40 * MB || Date.now() - memLogAt > 5 * 60 * 1000) {
    memLogged = used; memLogAt = Date.now();
    console.log(`memory: ${Math.round(used / MB)} MB in use (app ${Math.round(process.memoryUsage().rss / MB)} MB, chrome ${browser ? 'open' : 'closed'})`);
  }
  if (used > MEM_SHED) relay.shed();
  if (used > MEM_KILL && browser) {
    console.log('memory: near the limit, closing the web browser');
    for (const ws of [...webSessions.values()]) {
      ws.sendJson({ t: 'error', error: 'The web window closed: the server was running out of memory. Your video keeps playing.' });
      ws.close();
    }
    const b = browser; browser = null;
    b.close().catch(() => {});
  }
}, 1500).unref();

// New tabs are nearly always ads: close them, and tell the person.
async function onTarget(t) {
  try {
    if (t.type() !== 'page') return;
    const opener = t.opener();
    if (!opener) return;
    for (const s of webSessions.values()) {
      if (s.page && opener === s.page.target()) {
        const p = await t.page();
        await p?.close().catch(() => {});
        s.sendJson({ t: 'popup' });
        return;
      }
    }
  } catch {}
}

const MOBILE_UA = (v) => `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Mobile Safari/537.36`;

// ---------------- one person's browser window ----------------
/** @type {Map<string, WebSession>} */
const webSessions = new Map();

class WebSession {
  constructor(cid) {
    this.cid = cid;
    this.ws = null;
    this.ctx = null; this.page = null; this.cdp = null;
    this.ready = null;
    this.vp = { w: 960, h: 540, dsf: 1, mobile: false };
    this.finds = new Map();
    this.seq = 0;
    this.pageUrl = ''; this.title = ''; this.image = '';
    this.loading = false;
    this.casting = false;
    this.killT = null;
    this.findsT = null;
  }

  sendJson(o) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(o)); }

  dead() { this.page = null; this.ctx = null; this.cdp = null; this.ready = null; this.casting = false; }

  async start(vp) {
    if (this.page && !this.page.isClosed()) return;
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const b = await getBrowser();
      this.vp = vp;
      this.ctx = await b.createBrowserContext();
      const page = await this.ctx.newPage();
      this.page = page;
      const ver = (desktopUA.match(/Chrome\/([\d.]+)/) || [])[1] || '131.0.0.0';
      await page.setUserAgent(vp.mobile ? MOBILE_UA(ver) : desktopUA);
      await page.setViewport({ width: vp.w, height: vp.h, deviceScaleFactor: vp.dsf, isMobile: vp.mobile, hasTouch: vp.mobile });
      await page.exposeFunction('__wrHook', (j) => this.onHook(j));
      await page.evaluateOnNewDocument(HOOK);
      const cdp = this.cdp = await page.createCDPSession();
      await cdp.send('Page.enable');
      await cdp.send('Network.enable');
      await cdp.send('Network.setBlockedURLs', { urls: BLOCK }).catch(() => {});
      cdp.on('Page.screencastFrame', (f) => this.onFrame(f));
      this.mainId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
      cdp.on('Page.frameNavigated', ({ frame }) => { if (!frame.parentId) this.mainId = frame.id; });
      cdp.on('Page.frameStartedLoading', ({ frameId }) => { if (frameId === this.mainId) this.setLoading(true); });
      cdp.on('Page.frameStoppedLoading', ({ frameId }) => { if (frameId === this.mainId) { this.setLoading(false); this.scanSoon(1200); } });
      page.on('framenavigated', (f) => { if (f === page.mainFrame()) this.onNavigated(f.url()); });
      page.on('domcontentloaded', () => this.refreshTitle());
      page.on('load', () => { this.refreshTitle(); this.scanSoon(2500); });
      page.on('request', (r) => this.onRequest(r));
      page.on('response', (r) => this.onResponse(r));
      page.on('dialog', (d) => d.dismiss().catch(() => {}));
      page.on('close', () => this.dead());
    })();
    try { await this.ready; } finally { this.ready = null; }
  }

  // ---------- the live picture ----------
  async startCast() {
    if (!this.cdp) return;
    const { w, h, dsf } = this.vp;
    await this.cdp.send('Page.stopScreencast').catch(() => {});
    // a small hosted server: smaller, lighter pictures, every other frame (it stays responsive)
    const q = HOSTED ? 55 : 72, n = HOSTED ? 2 : 1, sc = HOSTED ? 1 : dsf;
    await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: q, maxWidth: Math.round(w * sc), maxHeight: Math.round(h * sc), everyNthFrame: n }).catch(() => {});
    this.casting = true;
    // a still page sends no new pictures: ask for one now
    this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: q }).then(({ data }) => this.sendFrame(data)).catch(() => {});
  }
  async stopCast() {
    this.casting = false;
    await this.cdp?.send('Page.stopScreencast').catch(() => {});
  }
  onFrame({ data, sessionId }) {
    this.cdp?.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    this.sendFrame(data);
  }
  sendFrame(data) {
    const ws = this.ws;
    // a slow connection skips pictures instead of falling behind
    if (ws && ws.readyState === 1 && ws.bufferedAmount < 1.5 * 1024 * 1024) ws.send(Buffer.from(data, 'base64'), { binary: true });
  }

  async resize(vp) {
    const mobileChanged = vp.mobile !== this.vp.mobile;
    this.vp = { ...vp, mobile: this.vp.mobile }; // phone/computer is fixed when the window opens
    if (!this.page) return;
    if (mobileChanged) {} // (keeps the first choice; a reload would lose the page)
    await this.page.setViewport({ width: vp.w, height: vp.h, deviceScaleFactor: vp.dsf, isMobile: this.vp.mobile, hasTouch: this.vp.mobile }).catch(() => {});
    if (this.casting) this.startCast();
  }

  // ---------- page state ----------
  setLoading(on) { if (this.loading !== on) { this.loading = on; this.sendState(); } }
  async refreshTitle() { try { this.title = await this.page.title(); } catch {} this.sendState(); }
  async sendState() {
    let canBack = false, canFwd = false;
    try {
      const h = await this.cdp.send('Page.getNavigationHistory');
      canBack = h.currentIndex > 0; canFwd = h.currentIndex < h.entries.length - 1;
    } catch {}
    this.sendJson({ t: 'state', url: this.pageUrl, title: this.title, loading: this.loading, canBack, canFwd });
  }
  onNavigated(url) {
    if (url === this.pageUrl) return;
    const sameDoc = (() => { try { const a = new URL(url), b = new URL(this.pageUrl); return a.origin === b.origin; } catch { return false; } })();
    this.pageUrl = url;
    // a new page: forget what the old one had (same site: keep only what is still fresh)
    if (sameDoc) { const cut = Date.now() - 2500; for (const [k, f] of this.finds) if (f.at < cut) this.finds.delete(k); }
    else this.finds.clear();
    this.blobAt = 0; this.blobDur = 0;
    this.image = '';
    this.sendFinds();
    this.sendState();
  }

  // ---------- the catcher ----------
  add(url, { referer = null, headers = null, force = false, duration = -1, ad = false, playing = false } = {}) {
    const u = String(url || '').trim();
    if (!/^https?:/i.test(u) || isAd(u)) return;
    if (!force && !looksLikeMedia(u)) return;
    let f = this.finds.get(u), changed = false;
    if (!f) {
      f = { url: u, referer, headers, seq: ++this.seq, at: Date.now(), hardAd: false, adHits: 0, contentHits: 0, duration: -1, playing: false };
      this.finds.set(u, f);
      changed = true;
    } else {
      if (!f.referer && referer) f.referer = referer;
      if (!f.headers && headers) { f.headers = headers; }
    }
    const wasAd = f.hardAd || f.adHits > f.contentHits;
    if (isAdFrame(referer)) f.hardAd = true;
    if (playing) { if (ad) f.adHits++; else f.contentHits++; f.playingAt = Date.now(); }
    if (duration > 0 && isFinite(duration) && Math.abs(duration - f.duration) > 0.5) { f.duration = duration; changed = true; }
    if (wasAd !== (f.hardAd || f.adHits > f.contentHits)) changed = true;
    if (playing && !f.playing) { f.playing = true; changed = true; }
    if (changed) this.sendFindsSoon();
  }

  onRequest(r) {
    try {
      const url = r.url();
      if (!/^https?:/i.test(url)) return;
      const type = r.resourceType();
      const media = type === 'media';
      if (!media && !looksLikeMedia(url)) return;
      this.add(url, { referer: r.frame()?.url() || this.pageUrl, headers: pickHeaders(r.headers()), force: media && !isAd(url) });
    } catch {}
  }
  onResponse(r) {
    try {
      const ct = r.headers()['content-type'] || '';
      const url = r.url();
      if (/mpegurl|dash\+xml/i.test(ct) || (/^(video|audio)\//i.test(ct) && r.request().resourceType() === 'media')) {
        this.add(url, { referer: r.frame()?.url() || this.pageUrl, headers: pickHeaders(r.request().headers()), force: true });
      }
    } catch {}
  }
  onHook(j) {
    let o; try { o = JSON.parse(j); } catch { return; }
    const frame = typeof o.f === 'string' ? o.f : this.pageUrl;
    if (o.k === 'found') this.add(o.u, { referer: frame });
    else if (o.k === 'media') this.add(o.u, { referer: frame, duration: +o.d, ad: !!o.ad, playing: !!o.p });
    // the page's player plays through a hidden (blob) link: remember that real content plays
    else if (o.k === 'time' && !o.ad) {
      const first = !this.blobAt || Date.now() - this.blobAt > 5000;
      this.blobAt = Date.now();
      if (+o.d > 0 && isFinite(+o.d)) this.blobDur = +o.d;
      if (first) this.sendFindsSoon();
    }
    else if (o.k === 'focus') this.sendJson({ t: 'focus', on: !!o.on });
  }

  scanSoon(ms) { clearTimeout(this.scanT); this.scanT = setTimeout(() => this.scan(), ms); }
  async scan() {
    if (!this.page) return;
    for (const fr of this.page.frames()) {
      try {
        const r = await Promise.race([fr.evaluate(SCAN), new Promise((_, no) => setTimeout(() => no(new Error('slow')), 2500))]);
        if (!r) continue;
        if (fr === this.page.mainFrame()) { if (r.image) this.image = r.image; if (r.title) this.title = r.title; }
        else if (!this.image && r.image) this.image = r.image;
        r.best.forEach((u) => this.add(u, { referer: fr.url(), force: true }));
        r.media.forEach((u) => this.add(u, { referer: fr.url() }));
      } catch {}
    }
    this.sendFinds();
  }

  // Streams play through hidden "blob:" links, so the page can't say which one plays. When you
  // switch server (or language) on the page, its player loads the new stream's list first, then
  // its parts: the first stream of the newest burst is the one playing now (as in YuvaCast).
  newestStream() {
    const streams = [...this.finds.values()]
      .filter((f) => kindOf(f.url) !== 'file' && !f.hardAd && !(f.adHits > f.contentHits) && !(f.duration > 0 && f.duration <= 61))
      .sort((a, b) => a.at - b.at);
    if (!streams.length) return null;
    // a quality the player switches to later lives next to the first list: same server
    const folder = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/[^/]*$/, ''); } catch { return u; } };
    const firsts = [];
    const seen = new Set();
    for (const f of streams) { const k = folder(f.url); if (!seen.has(k)) { seen.add(k); firsts.push(f); } }
    let i = firsts.length - 1;
    while (i > 0 && firsts[i].at - firsts[i - 1].at <= 4000) i--;
    return firsts[i];
  }

  list() {
    const page = this.pageUrl;
    const blobPlaying = this.blobAt && Date.now() - this.blobAt < 5000;
    const anyHttpPlaying = [...this.finds.values()].some((f) => f.playingAt && Date.now() - f.playingAt < 5000);
    const newest = blobPlaying && !anyHttpPlaying ? this.newestStream() : null;
    if (newest && !(newest.duration > 0) && this.blobDur > 61) newest.duration = this.blobDur;
    const items = [...this.finds.values()].map((f) => {
      const ad = f.hardAd || f.adHits > f.contentHits;
      const short = f.duration > 0 && f.duration <= 61;
      const playingNow = (f.playingAt && Date.now() - f.playingAt < 5000) || f === newest;
      let s = score(f.url);
      if (playingNow && !short && !ad) s += 60;
      if (short) s -= 70;
      if (ad) s -= 300;
      s += 30 * matchesPage(f.url, page);
      return { f, s, ad, short, playingNow };
    });
    items.sort((a, b) => b.s - a.s || b.f.seq - a.f.seq);
    const out = items.slice(0, 12).map(({ f, ad, short, playingNow }) => ({
      id: f.seq, label: label(f.url), kind: kindOf(f.url), duration: f.duration > 0 ? f.duration : 0,
      ad, short, playing: !!playingNow, audio: isAudioFile(f.url), url: f.url,
    }));
    // Several finds that read the same ("Stream · site.com") get their file name added.
    const count = {};
    for (const o of out) count[o.label] = (count[o.label] || 0) + 1;
    for (const o of out) {
      if (count[o.label] > 1) { const n = fileOf(o.url); if (n) o.label += ' · ' + n; }
      delete o.url;
    }
    return out;
  }
  sendFindsSoon() { if (this.findsT) return; this.findsT = setTimeout(() => { this.findsT = null; this.sendFinds(); }, 400); }
  sendFinds() { this.sendJson({ t: 'finds', items: this.list(), image: !!this.image }); }

  // ---------- picking a video for the room ----------
  async pick(id) {
    const f = [...this.finds.values()].find((x) => x.seq === id);
    if (!f) throw new Error('That video is gone. Pick another one.');
    const headers = { 'User-Agent': this.vp.mobile ? MOBILE_UA((desktopUA.match(/Chrome\/([\d.]+)/) || [])[1] || '131.0.0.0') : desktopUA };
    const ref = f.headers?.referer || f.referer || this.pageUrl;
    if (ref && /^https?:/i.test(ref)) headers.Referer = ref;
    for (const [k, v] of Object.entries(f.headers || {})) {
      if (k === 'referer') continue;
      headers[k.replace(/(^|-)([a-z])/g, (m, a, c) => a + c.toUpperCase())] = v;
    }
    const cookies = await this.ctx.cookies().catch(() => []);
    const cdp = this.cdp;
    const self = this;
    const rid = relay.create({
      owner: this.cid, headers, cookies,
      // while this window is still open, ask Chrome for fresh cookies each time
      live: async (url) => (self.cdp === cdp && cdp ? (await cdp.send('Network.getCookies', { urls: [url] })).cookies : null),
    });
    const s = relay.get(rid);
    const pr = await relay.probe(s, f.url);
    const poster = this.image && /^https?:/i.test(this.image) ? relay.via(rid, this.image) : '';
    s.media = {
      type: pr.type, src: relay.via(rid, pr.url), poster, title: (this.title || '').slice(0, 200), host: hostOf(this.pageUrl) || hostOf(f.url),
      page: this.pageUrl, duration: f.duration > 0 ? f.duration : 0, audio: isAudioFile(f.url),
    };
    // stop the video in the server's browser: the room plays its own copy
    for (const fr of this.page.frames()) fr.evaluate(PAUSE).catch(() => {});
    return rid;
  }

  // ---------- input ----------
  async input(m) {
    const c = this.cdp;
    if (!c) return;
    const mods = (m.alt ? 1 : 0) | (m.ctrl ? 2 : 0) | (m.meta ? 4 : 0) | (m.shift ? 8 : 0);
    switch (m.t) {
      case 'mouse':
        return c.send('Input.dispatchMouseEvent', { type: m.type, x: m.x, y: m.y, button: m.button || 'none', buttons: m.buttons || 0, clickCount: m.clicks || 0, modifiers: mods }).catch(() => {});
      case 'wheel':
        return c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: m.x, y: m.y, deltaX: m.dx || 0, deltaY: m.dy || 0, modifiers: mods }).catch(() => {});
      case 'touch':
        return c.send('Input.dispatchTouchEvent', { type: m.type, touchPoints: (m.points || []).slice(0, 5).map((p) => ({ x: p.x, y: p.y, id: p.id })), modifiers: mods }).catch(() => {});
      case 'key': {
        const ev = { type: m.type, key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode || 0, nativeVirtualKeyCode: m.keyCode || 0, modifiers: mods };
        if (m.type === 'keyDown' && m.text) ev.text = m.text;
        if (m.type === 'keyDown' && !m.text) ev.type = 'rawKeyDown';
        return c.send('Input.dispatchKeyEvent', ev).catch(() => {});
      }
      case 'text':
        return c.send('Input.insertText', { text: String(m.text || '').slice(0, 2000) }).catch(() => {});
    }
  }

  async go(raw) {
    let u = String(raw || '').trim();
    if (!u) return;
    if (!/^[a-z]+:\/\//i.test(u)) {
      u = /^[^\s]+\.[a-z]{2,}(\/|$|:|\?)/i.test(u) || /^localhost/i.test(u) ? 'https://' + u : 'https://duckduckgo.com/?q=' + encodeURIComponent(u);
    }
    let url;
    try { url = new URL(u); } catch { return; }
    if (!/^https?:$/.test(url.protocol) || relay.privateHost(url.hostname)) { this.sendJson({ t: 'error', error: 'That address can’t be opened here.' }); return; }
    this.page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => {
      if (!/net::ERR_ABORTED|Navigating frame was detached|Execution context/i.test(e.message)) this.sendJson({ t: 'error', error: 'The page didn’t load.' });
    });
  }

  close() {
    clearTimeout(this.killT);
    webSessions.delete(this.cid);
    const ctx = this.ctx;
    this.dead();
    ctx?.close().catch(() => {});
    maybeCloseBrowser();
  }
}

function pickHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    const l = k.toLowerCase();
    if (l === 'referer' || l === 'origin' || l === 'authorization' || l.startsWith('x-')) out[l] = v;
  }
  return out;
}

// ---------------- the window's connection ----------------
function attach(ws, { cid, ok }) {
  if (!ok) { ws.close(4001, 'not in a room'); return; }
  let s = webSessions.get(cid);
  if (!s) { s = new WebSession(cid); webSessions.set(cid, s); }
  clearTimeout(closeT);
  clearTimeout(s.killT);
  if (s.ws && s.ws !== ws) { try { s.ws.close(4000, 'replaced'); } catch {} }
  s.ws = ws;

  ws.on('message', async (raw, isBinary) => {
    if (isBinary) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    try {
      if (m.t === 'open') {
        const vp = { w: clampInt(m.w, 240, 2400, 960), h: clampInt(m.h, 200, 1600, 540), dsf: HOSTED ? 1 : Math.min(2, Math.max(1, +m.dpr || 1)), mobile: !!m.mobile };
        const fresh = !s.page;
        s.sendJson({ t: 'starting', fresh });
        await s.start(vp);
        if (!fresh) await s.resize(vp);
        await s.startCast();
        s.sendState();
        s.sendFinds();
        if (fresh && m.url) s.go(m.url);
        s.sendJson({ t: 'ready', fresh });
        return;
      }
      if (!s.page) return;
      switch (m.t) {
        case 'size': await s.resize({ w: clampInt(m.w, 240, 2400, 960), h: clampInt(m.h, 200, 1600, 540), dsf: HOSTED ? 1 : Math.min(2, Math.max(1, +m.dpr || 1)) }); break;
        case 'go': await s.go(m.url); break;
        case 'back': s.page.goBack({ timeout: 30000 }).catch(() => {}); break;
        case 'forward': s.page.goForward({ timeout: 30000 }).catch(() => {}); break;
        case 'reload': s.page.reload({ timeout: 45000 }).catch(() => {}); break;
        case 'stop': s.cdp?.send('Page.stopLoading').catch(() => {}); break;
        case 'scan': await s.scan(); break;
        case 'pick': {
          try {
            const rid = await s.pick(+m.id);
            s.sendJson({ t: 'picked', rid, req: m.req });
          } catch (e) {
            s.sendJson({ t: 'pickFailed', req: m.req, error: e.message || 'That video didn’t open.' });
          }
          break;
        }
        default: s.input(m);
      }
    } catch (e) {
      s.sendJson({ t: 'error', error: e.message || 'Something went wrong in the web window.' });
    }
  });
  ws.on('close', () => {
    if (s.ws !== ws) return;
    s.ws = null;
    s.stopCast();
    // the window closed: stop the page's sound/video, keep the page for a while in case it's reopened
    if (s.page) for (const fr of s.page.frames()) fr.evaluate(PAUSE).catch(() => {});
    // (a small hosted server closes it at once: Chrome's memory is needed for the room's video)
    s.killT = setTimeout(() => s.close(), HOSTED ? 15 * 1000 : 10 * 60 * 1000);
  });
}
const clampInt = (v, a, b, d) => (Number.isFinite(+v) ? Math.min(b, Math.max(a, Math.round(+v))) : d);

const available = () => !!(puppeteer && chromeChoices().length);
// why Web mode can't run here (shown to people instead of a vague message)
function why() {
  if (!puppeteer) return 'Web mode isn’t installed on this server (run npm install).';
  if (!chromeChoices().length) return process.platform === 'linux'
    ? 'Web mode needs a browser on the server: reinstall with npm install (it adds one), or deploy with the Dockerfile.'
    : 'Web mode needs Google Chrome or Microsoft Edge on the computer running WatchRoom.';
  if (lastLaunchError) return 'Web mode couldn’t start its browser on this server. Deploy with the Dockerfile (it includes Chromium).';
  return '';
}

// the browser's own error, short (for /api/web: tells what is missing on a new host)
function whyDetail() {
  const lines = String(lastLaunchError || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => /error while loading|cannot open|No such file|not found|ENOENT|EACCES|crash|Failed to launch|Timed out/i.test(l)) || lines[0] || '';
  return hit.replace(/\/(home|root|Users)\/[^\s/]+/g, '/$1/…').slice(0, 300);
}

module.exports = { attach, available, why, whyDetail, selfTest, webSessions };
