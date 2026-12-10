/* WatchRoom — client
 * Sync model: the server holds one authoritative state per room
 *   { videoId, playing, pos, at }  →  position(t) = pos + (t - at) / 1000   (when playing)
 * where `at` is in SERVER time. Each client estimates its clock offset to the server
 * (NTP-style, min-RTT filtered), then continuously steers its own YouTube player toward
 * the expected position: tiny drift → playback-rate nudging (if the video allows it),
 * large drift → calibrated seek. Play/seek are scheduled a few hundred ms in the future
 * so every client starts on the same frame.
 */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const now = () => performance.timeOrigin + performance.now();
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const store = {
    get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  };


  // ---------------- helpers ----------------
  function parseVideoId(input) {
    const s = String(input || '').trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    try {
      const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
      const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
      if (host === 'youtu.be') return valid(u.pathname.slice(1, 12));
      if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
        if (u.searchParams.get('v')) return valid(u.searchParams.get('v'));
        const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
        if (m) return m[1];
      }
    } catch {}
    return null;
    function valid(id) { return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null; }
  }
  function parseStart(input) {
    try {
      const u = new URL(/^https?:\/\//i.test(input) ? input : 'https://' + input);
      const t = u.searchParams.get('t') || u.searchParams.get('start');
      if (!t) return 0;
      const m = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
      return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
    } catch { return 0; }
  }
  const fmt = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  };
  const thumb = (id, q = 'hqdefault') => `https://i.ytimg.com/vi/${id}/${q}.jpg`;
  const initials = (n) => n.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?';

  let toastTimer;
  function toast(text) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2000);
  }
  async function copy(text, msg) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const ta = Object.assign(document.createElement('textarea'), { value: text });
      document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    toast(msg);
  }
  function openSheet(el) { el.hidden = false; el.classList.remove('closing'); }
  function closeSheet(el) {
    if (el.hidden) return;
    el.classList.add('closing');
    setTimeout(() => { el.hidden = true; el.classList.remove('closing'); }, 240);
  }

  // ============================================================
  // ROUTING / LANDING
  // ============================================================
  const codeFromPath = () => (location.pathname.match(/^\/r\/([A-Za-z0-9]{6})\/?$/) || [])[1]?.toUpperCase();

  function showLanding() {
    $('#landing').hidden = false;
    $('#room').hidden = true;
    $('#createBtn').onclick = () => ensureProfile(async () => {
      try {
        const r = await fetch('/api/new', { method: 'POST' });
        const { code } = await r.json();
        enterRoom(code, profile.name());
      } catch { $('#landingErr').textContent = 'Could not reach the server.'; }
    });
    const ci = $('#codeInput');
    ci.addEventListener('input', () => { ci.value = ci.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); $('#landingErr').textContent = ''; });
    $('#joinForm').onsubmit = async (e) => {
      e.preventDefault();
      const code = ci.value.trim().toUpperCase();
      if (code.length !== 6) { shake(ci); return; }
      try {
        const r = await (await fetch('/api/room/' + code)).json();
        if (!r.exists) { $('#landingErr').textContent = 'No room with that code.'; shake(ci); return; }
        ensureProfile(() => enterRoom(code, profile.name()));
      } catch { $('#landingErr').textContent = 'Could not reach the server.'; }
    };
  }
  // ============================================================
  // HOME: a room code this browser opens straight into. Friends who set the same code share the
  // room and get a notification when one of them starts playing there.
  // ============================================================
  const CODE_OK = /^[A-Z0-9]{6}$/;
  const home = {
    get: () => { const h = String(store.get('lumen:home', '')).toUpperCase(); return CODE_OK.test(h) ? h : ''; },
    set: (h) => { try { h ? localStorage.setItem('lumen:home', h) : localStorage.removeItem('lumen:home'); } catch {} },
  };
  // this browser, for good (the tab id below changes per tab): who to notify, and who not to
  const devId = () => {
    let d = store.get('lumen:dev', '');
    if (!/^[a-z0-9]{8,32}$/.test(d)) { d = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join(''); store.set('lumen:dev', d); }
    return d;
  };
  const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[b % 31]).join('');
  const sameKey = (a, b) => {
    try { return btoa(String.fromCharCode(...new Uint8Array(a))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === b; } catch { return false; }
  };
  const b64uBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

  // Tell the server where to reach this browser for its Home (and hand back the friends' list it
  // keeps for the Home, so nothing is lost when the server restarts).
  let pushBusy = null;
  function syncPush(askFirst) {
    if (pushBusy) return pushBusy;
    pushBusy = (async () => {
      const h = home.get();
      let sub = null;
      try {
        if (h && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) {
          const perm = askFirst && Notification.permission === 'default' ? await askFirst : Notification.permission;
          const reg = await navigator.serviceWorker.register('/sw.js');
          if (perm === 'granted') {
            const { key, enabled } = await (await fetch('/api/push/key')).json();
            if (enabled) {
              await navigator.serviceWorker.ready;
              sub = await reg.pushManager.getSubscription();
              if (sub && !sameKey(sub.options.applicationServerKey, key)) { await sub.unsubscribe().catch(() => {}); sub = null; }
              if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uBytes(key) });
            }
          }
        }
      } catch {}
      try {
        const r = await fetch('/api/push/sync', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dev: devId(), home: h || null, sub: sub ? sub.toJSON() : null, roster: h ? store.get('lumen:roster:' + h, '') : '' }),
        });
        const j = await r.json();
        if (h && j.roster) store.set('lumen:roster:' + h, j.roster);
      } catch {}
      return !!sub;
    })().finally(() => { pushBusy = null; });
    return pushBusy;
  }

  function renderHome() {
    const lbl = $('#homeCodeLbl');
    if (lbl) lbl.textContent = home.get();
  }
  function openHome() {
    const h = home.get();
    const inp = $('#homeInput');
    inp.value = h;
    $('#homeErr').textContent = '';
    $('#homeRemove').hidden = !h;
    paintHomeSave();
    paintNotif();
    openSheet($('#homeSheet'));
    setTimeout(() => inp.focus(), 250);
  }
  // What this device's Home notifications look like, and a test to prove them.
  async function paintNotif() {
    const line = $('#notifLine'), txt = $('#notifText'), btn = $('#notifBtn');
    const h = home.get();
    line.hidden = !h;
    if (!h) return;
    btn.hidden = false;
    btn.disabled = false;
    if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
      txt.textContent = 'This browser can’t show notifications. On iPhone, add WatchRoom to your Home Screen first.';
      btn.hidden = true; return;
    }
    const p = Notification.permission;
    if (p === 'denied') { txt.textContent = 'Notifications are blocked. Allow them in this site’s settings (the icon left of the address).'; btn.hidden = true; return; }
    if (p === 'default') { txt.textContent = 'Notifications are off on this device.'; btn.textContent = 'Turn on'; return; }
    txt.textContent = 'Notifications are on for this device.';
    btn.textContent = 'Send a test';
  }
  async function notifAction() {
    const btn = $('#notifBtn'), txt = $('#notifText');
    btn.disabled = true;
    if ('Notification' in window && Notification.permission === 'default') {
      const ask = Notification.requestPermission().catch(() => 'default');
      await syncPush(ask);
      return paintNotif();
    }
    const ok = await syncPush();
    if (!ok) { txt.textContent = 'Couldn’t set up notifications here. Try reloading WatchRoom.'; btn.disabled = false; return; }
    try {
      const r = await (await fetch('/api/push/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dev: devId() }) })).json();
      txt.textContent = r.ok ? 'Sent. A notification should pop up in a moment.' : r.why === 'wait' ? 'Just sent one. Try again in a few seconds.' : 'The test didn’t go through. Reload WatchRoom and try again.';
    } catch { txt.textContent = 'Couldn’t reach the server.'; }
    setTimeout(() => { btn.disabled = false; }, 4000);
  }
  function paintHomeSave() {
    const v = $('#homeInput').value.trim().toUpperCase(), h = home.get();
    $('#homeSave').textContent = v && v === h ? 'Open Home' : 'Save and open';
  }
  function bindHomeUI() {
    const sheet = $('#homeSheet'), inp = $('#homeInput');
    const close = () => closeSheet(sheet);
    $('#homeBtn').onclick = openHome;
    $('#homeClose').onclick = close;
    sheet.onclick = (e) => { if (e.target === sheet) close(); };
    sheet.onkeydown = (e) => { if (e.key === 'Escape') close(); };
    inp.addEventListener('input', () => { inp.value = inp.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); $('#homeErr').textContent = ''; paintHomeSave(); });
    $('#notifBtn').onclick = notifAction;
    $('#homeNew').onclick = () => { inp.value = randomCode(); $('#homeErr').textContent = ''; paintHomeSave(); };
    $('#homeRemove').onclick = () => {
      home.set('');
      renderHome();
      syncPush();
      close();
      toast('Home removed');
    };
    $('#homeForm').onsubmit = (e) => {
      e.preventDefault();
      const v = inp.value.trim().toUpperCase();
      if (!CODE_OK.test(v)) { $('#homeErr').textContent = 'A Home code has 6 letters or numbers.'; shake(inp); return; }
      // ask for notifications right on the click (browsers only allow it then)
      const ask = 'Notification' in window && Notification.permission === 'default' ? Notification.requestPermission().catch(() => 'default') : null;
      home.set(v);
      renderHome();
      close();
      syncPush(ask);
      ensureProfile(() => enterRoom(v, profile.name()));
    };
    renderHome();
  }

  function shake(el) {
    el.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-8px)' }, { transform: 'translateX(7px)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(0)' }], { duration: 380, easing: 'ease-out' });
  }

  function showGate(code) {
    $('#landing').hidden = true;
    const gate = $('#gate');
    $('#gateCode').textContent = code;
    openSheet(gate);
    // with this tab's id: after a reload the server holds off on "left" while we're on this card
    let tab = ''; try { tab = sessionStorage.getItem('lumen:cid') || ''; } catch {}
    fetch('/api/room/' + code + (tab ? '?cid=' + encodeURIComponent(tab) : '')).then((r) => r.json()).then((r) => {
      $('#gateInfo').textContent = r.members ? `${r.members} ${r.members === 1 ? 'person is' : 'people are'} watching right now.` : 'Join to watch in sync.';
    }).catch(() => {});
    // the click (on Join, or on Save in the profile sheet) is the user gesture that allows audio autoplay
    $('#gateBtn').onclick = () => ensureProfile(() => { closeSheet(gate); enterRoom(code, profile.name()); });
    setTimeout(() => $('#gateBtn').focus(), 300);
  }

  // ============================================================
  // PROFILE: a name and an optional photo, kept in this browser so you never type them again
  // ============================================================
  const AV_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
  const AV_MAX = 40000;
  const okAvatar = (a) => (typeof a === 'string' && a.length <= AV_MAX && AV_RE.test(a) ? a : '');
  const profile = {
    name: () => String(store.get('lumen:name', '')).trim().slice(0, 24),
    avatar: () => okAvatar(store.get('lumen:avatar', '')),
  };
  const PERSON = '<svg viewBox="0 0 24 24" style="width:62%;height:62%;fill:currentColor;stroke:none"><circle cx="12" cy="8.5" r="4" /><path d="M4 20.5c.8-4.2 4-6.5 8-6.5s7.2 2.3 8 6.5z" /></svg>';
  function paintAv(el, name, avatar) {
    el.style.backgroundImage = avatar ? `url("${avatar}")` : '';
    if (avatar) el.textContent = '';
    else if (name) el.textContent = initials(name);
    else el.innerHTML = PERSON;
  }
  function renderProfile() {
    const n = profile.name(), a = profile.avatar();
    document.querySelectorAll('[data-profile]').forEach((b) => {
      paintAv(b.querySelector('.pf-av'), n, a);
      b.querySelector('.pf-name').textContent = n || 'Set your name';
    });
  }
  function ensureProfile(then) {
    if (profile.name()) then();
    else openProfile(then, true);
  }
  let profileDraft = '', profileThen = null;
  function openProfile(then = null, first = false) {
    profileThen = then;
    profileDraft = profile.avatar();
    $('#profileEyebrow').textContent = first ? 'Welcome to WatchRoom' : 'Your profile';
    $('#profileTitle').textContent = first ? 'First, who’s watching?' : 'How should friends see you?';
    $('#profileSave').textContent = first ? 'Continue' : 'Save';
    $('#profileName').value = profile.name();
    paintDraft();
    openSheet($('#profile'));
    setTimeout(() => $('#profileName').focus(), 250);
  }
  function paintDraft() {
    paintAv($('#profilePreview'), $('#profileName').value.trim(), profileDraft);
    $('#profileRemove').hidden = !profileDraft;
  }
  // Center-crop and shrink the photo to a small JPEG so it is cheap to share with the room.
  function shrinkPhoto(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        if (!side) return reject(new Error('empty'));
        const c = document.createElement('canvas');
        c.width = c.height = 128;
        const g = c.getContext('2d');
        g.fillStyle = '#272727'; g.fillRect(0, 0, 128, 128);
        g.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 128, 128);
        for (const q of [0.85, 0.7, 0.55, 0.4]) {
          const d = c.toDataURL('image/jpeg', q);
          if (d.length <= AV_MAX) return resolve(d);
        }
        reject(new Error('too big'));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad image')); };
      img.src = url;
    });
  }
  function bindProfileUI() {
    document.addEventListener('click', (e) => {
      const b = e.target.closest('[data-profile]');
      if (b) openProfile();
    });
    const sheet = $('#profile');
    const close = () => { profileThen = null; closeSheet(sheet); };
    $('#profileClose').onclick = close;
    sheet.onclick = (e) => { if (e.target === sheet) close(); };
    sheet.onkeydown = (e) => { if (e.key === 'Escape') close(); };
    $('#profileName').oninput = paintDraft;
    $('#profileFile').onchange = async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try { profileDraft = await shrinkPhoto(f); paintDraft(); }
      catch { toast('Couldn’t use that picture. Try another one.'); }
    };
    $('#profileRemove').onclick = () => { profileDraft = ''; paintDraft(); };
    $('#profileForm').onsubmit = (e) => {
      e.preventDefault();
      const ni = $('#profileName');
      const name = ni.value.trim().slice(0, 24);
      if (!name) { ni.focus(); shake(ni); return; }
      store.set('lumen:name', name);
      try { profileDraft ? localStorage.setItem('lumen:avatar', profileDraft) : localStorage.removeItem('lumen:avatar'); } catch {}
      renderProfile();
      if (code && ws) { myName = name; send({ t: 'profile', name, avatar: profileDraft }); }
      const then = profileThen;
      profileThen = null;
      closeSheet(sheet);
      if (then) then();
    };
    renderProfile();
  }

  // ============================================================
  // ROOM
  // ============================================================
  let ws, me, code, myName;
  let S = null; // authoritative room state (server)
  let members = [];
  let queue = []; // YouTube videos up next (the server's list)
  let reconnectDelay = 500;

  // ---- clock sync ----
  let offset = 0;
  let rtt = 0;
  const samples = [];
  const serverNow = () => now() + offset;
  function onPong(m) {
    const t = now();
    const r = t - m.c;
    samples.push({ r, off: m.s - (m.c + r / 2) });
    if (samples.length > 12) samples.shift();
    // Lowest-RTT sample has the least asymmetric-delay error.
    const best = samples.reduce((a, b) => (b.r < a.r ? b : a));
    // Once settled, the clock estimate only glides (at most 3 ms per ping). A jumpy
    // estimate on a mobile connection looked to the sync loop like the video drifting,
    // and every "fix" for that is a speed change, which is a visible hiccup.
    const step = best.off - offset;
    // (the first burst after connecting settles fast)
    if (samples.length <= 9 || Math.abs(step) > 250) offset = samples.length === 1 ? best.off : offset * 0.5 + best.off * 0.5;
    else offset += clamp(step, -3, 3);
    rtt = best.r;
  }
  function pingBurst(n = 8) {
    for (let i = 0; i < n; i++) setTimeout(() => send({ t: 'ping', c: now() }), i * 90);
  }

  function send(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); }

  function enterRoom(c, name) {
    code = c; myName = name;
    if (location.pathname !== '/r/' + code) history_push('/r/' + code);
    document.body.classList.add('room-active');
    $('#landing').hidden = true;
    $('#room').hidden = false;
    $('#roomCode').textContent = code;
    if (code === home.get()) {
      $('#codeChip .pill-label').textContent = 'Home';
      // you're in: the "is watching" note isn't needed any more
      navigator.serviceWorker?.getRegistration().then((reg) => reg?.getNotifications({ tag: 'home-' + code })).then((ns) => ns?.forEach((n) => n.close())).catch(() => {});
    }
    document.title = `WatchRoom · ${code}`;
    bindRoomUI();
    loadYouTubeApi();
    // back from a reload: the server holds off on "left" while we connect
    fetch('/api/room/' + code + '?cid=' + encodeURIComponent(cid)).catch(() => {});
    connect();
  }
  function history_push(p) { try { history.pushState(null, '', p); } catch {} }

  // One id per browser tab, kept across reloads and reconnects, so the server
  // always knows which chat messages are "mine".
  const newCid = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  let cid = (() => { try { return sessionStorage.getItem('lumen:cid'); } catch { return null; } })() || newCid();
  const saveCid = () => { try { sessionStorage.setItem('lumen:cid', cid); } catch {} };
  saveCid();

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const sock = new WebSocket(`${proto}://${location.host}/ws`);
    ws = sock;
    sock.onopen = () => {
      reconnectDelay = 500;
      samples.length = 0;
      pingBurst(1);
      send({ t: 'hello', room: code, name: myName, avatar: profile.avatar(), cid, dev: devId(), hidden: document.hidden, roster: code === home.get() ? store.get('lumen:roster:' + code, '') : '' });
      pingBurst(8);
    };
    sock.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      handle(m);
    };
    sock.onclose = (e) => {
      if (sock !== ws) return; // an old socket we already replaced
      // 4000 = another tab is using this id (e.g. a duplicated tab): take a fresh one.
      if (e.code === 4000) { cid = newCid(); saveCid(); }
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 1.7, 6000);
    };
  }
  let reconnectTimer;
  // Closing the tab, going back or opening Home: say goodbye so the room shows "left" right away
  // (a socket that just drops, like a phone in the background, gets time to come back).
  // pagehide, not visibilitychange: switching apps only hides the page.
  window.addEventListener('pagehide', () => {
    if (!code || !ws) return;
    const sock = ws;
    ws = null; // no reconnect from this page
    clearTimeout(reconnectTimer);
    try { if (sock.readyState === 1) sock.send(JSON.stringify({ t: 'bye' })); sock.close(1000, 'bye'); } catch {}
    // the socket's goodbye can get lost on the way (hosting proxies); a beacon still arrives
    try { navigator.sendBeacon('/api/bye', new Blob([JSON.stringify({ room: code, cid })], { type: 'text/plain' })); } catch {}
  });
  // Back from the browser's back/forward cache: join again.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && code && !ws) { reconnectDelay = 500; connect(); }
  });
  // Phones freeze background tabs; reconnect right away when the page comes back.
  document.addEventListener('visibilitychange', () => {
    // hidden or minimized: still in the room, but Home notifications reach you again
    if (code && ws && ws.readyState === 1) send({ t: 'vis', hidden: document.hidden });
    if (document.visibilityState !== 'visible' || !code || !ws) return;
    if (ws.readyState > 1) { clearTimeout(reconnectTimer); reconnectDelay = 500; connect(); }
    else pingBurst(4);
  });
  setInterval(() => send({ t: 'ping', c: now() }), 2500);
  // Free hosts sleep after a few idle minutes of HTTP traffic; keep the server awake while a room is open.
  setInterval(() => { if (code) fetch('/api/health', { cache: 'no-store' }).catch(() => {}); }, 4 * 60 * 1000);

  function handle(m) {
    switch (m.t) {
      case 'pong': onPong(m); break;
      case 'welcome':
        if (m.roster && code === home.get()) store.set('lumen:roster:' + code, m.roster);
        me = m.you;
        members = m.members;
        noteFaces();
        queue = m.queue || [];
        renderQueue();
        readyIds = m.ready || [];
        $('#messages').innerHTML = '';
        lastMsg = null;
        m.messages.forEach((x) => renderMsg(x, true));
        scrollChat(true);
        renderMembers();
        applyState(m.state, true);
        // back after a dropped connection with the file still open: still ready
        if (localFor(S)) send({ t: 'ready', videoId: S.videoId });
        break;
      case 'state': applyState(m.state); break;
      case 'roster': if (m.roster && code === home.get()) store.set('lumen:roster:' + code, m.roster); break;
      case 'meta':
        if (S && S.videoId === m.videoId) { S.title = m.title; S.author = m.author; renderNowPlaying(); }
        break;
      case 'queue': queue = m.queue || []; renderQueue(); break;
      case 'members': members = m.members; renderMembers(); renderLocalGate(); break;
      case 'ready': readyIds = m.ids || []; renderLocalGate(); break;
      case 'chat': renderMsg(m.msg); break;
      case 'react': spawnReaction(m.emoji, m.uid === me?.id ? 'you' : m.name); break;
      case 'typing': showTyping(m.name); break;
    }
  }

  // ============================================================
  // STATE + PLAYER
  // ============================================================
  const YS = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
  // `player` is whichever player shows the room's video: YouTube's (yt) or the page's own
  // <video> (hv: local files and web videos). Both answer the same calls, so the sync loop
  // below works the same for all of them.
  let player = null, playerReady = false, loadedVid = null;
  let yt = null, ytReady = false, apiReady = false;
  let fineRate = null; // null = unknown, true/false after probing
  let curRate = 1;
  let mutedNow = false, muteCheckT;
  let lastSeekAt = 0, seekLead = 0.12, calib = null, badCount = 0;
  let endSent = ''; // "videoId:rev" of the end we already reported
  const driftWin = [];
  let driftShown = 0;
  let wantPlaySince = 0, autoplayBlocked = false;
  let localAction = 0; // timestamp of our own last optimistic action
  const kindOf = (st = S) => (st && st.kind) || 'yt';

  function expectedPos(st = S) {
    if (!st) return 0;
    if (!st.playing) return st.pos;
    return st.pos + Math.max(0, serverNow() - st.at) / 1000;
  }

  function applyState(st, initial) {
    // The welcome is always the server's truth: after a server restart the count starts again at 0.
    if (S && !initial && st.rev < S.rev) return;
    const prevVid = S?.videoId;
    const prevAction = S?.rev;
    S = { ...st };
    if (S.videoId !== prevVid || initial) onVideoChange();
    if (!initial && prevAction !== S.rev && S.by && S.by !== myName && S.action && S.action !== 'load') {
      const label = { play: 'resumed', pause: 'paused', seek: 'jumped to ' + fmt(S.pos) }[S.action];
      if (label) { toast(`${S.by} ${label}`); if (isFs()) showFsMsg({ sys: true, text: `${S.by} ${label}` }); } // the toast is hidden behind a fullscreen video
    }
    if (!initial && S.action === 'lang' && prevAction !== S.rev) {
      applyAudioPick();
      if (!initial && S.audioPick) toast(`${S.by === myName ? 'You' : S.by} switched the language to ${langLabel(S.audioPick)}`);
      return; // the playback itself didn't change
    }
    renderSettingsBtn();
    driftWin.length = 0; badCount = 0; holdUntil = 0;
    scheduleStart();
    renderNowPlaying();
    renderMode();
    renderLocalGate();
  }

  // Fire the sync loop exactly when a scheduled play/seek is due, not on the next 150ms tick.
  let startTimer;
  function scheduleStart() {
    clearTimeout(startTimer);
    if (!S?.playing) return;
    const wait = S.at - serverNow();
    if (wait > 0) startTimer = setTimeout(syncTick, wait + 1);
  }

  function onVideoChange() {
    const vid = S?.videoId;
    const kind = kindOf();
    srcOpen = false; // a new video closes the "change video" circles
    renderSources();
    $('#frame').scrollTop = 0; // older browsers without overflow: clip
    $('#frame').classList.toggle('has-video', !!vid);
    $('#frame').dataset.kind = vid ? kind : '';
    $('#controls').classList.toggle('disabled', !vid);
    fineRate = null;
    lastStartAt = now(); // the first load of a video is expected to buffer
    if (autoplayBlocked) setBlocked(false);
    localErr = '';
    adoptLocal();
    tintFromCover();
    if (!vid) { hv.unload(); return; }
    if (kind === 'yt') {
      hv.unload();
      player = yt; playerReady = ytReady;
      if (!yt) { loadedVid = null; createPlayer(); return; }
      if (ytReady && loadedVid !== vid) {
        loadedVid = vid;
        const start = expectedPos();
        if (S.playing) yt.loadVideoById({ videoId: vid, startSeconds: start });
        else yt.cueVideoById({ videoId: vid, startSeconds: start });
      }
      applyVolume();
      return;
    }
    // a local file or a web video: YouTube stops (no sound, no data) and the page's player takes over
    if (ytReady) { try { yt.stopVideo(); } catch {} }
    player = hv; playerReady = true; fineRate = true;
    const start = expectedPos() + (S.playing ? seekLead : 0);
    if (kind === 'web') {
      loadedVid = vid;
      hv.load(S.media.type, S.media.src, vid, start);
    } else {
      const lf = localFor(S);
      if (lf) { loadedVid = vid; hv.load('file', lf.url, vid, start); }
      else { loadedVid = null; hv.unload(); }
    }
    applyVolume();
  }

  // The picture used for the glow, the record label and the music background.
  function coverUrl(hi) {
    if (!S?.videoId) return '';
    const k = kindOf();
    if (k === 'yt') return thumb(S.videoId, hi ? 'maxresdefault' : 'mqdefault');
    if (k === 'web') return S.media?.poster || '';
    const lf = localFor(S);
    return (lf && lf.cover) || '';
  }
  // ---------------- ambient glow ----------------
  // A soft glow around the frame in the colours on screen right now. Local and web videos are
  // read straight from the playing picture. YouTube's player can't be read from the page, so
  // its colour comes from the three frames YouTube publishes for every video (about ¼, ½ and
  // ¾ of the way in), blended by where playback is. The colour is checked about once a second
  // and the frame's box-shadow transition fades each change in, so it drifts rather than jumps.
  const amb = { ctx: null, cover: null, yt: null, ytFor: '', live: true, last: null };
  function avgColor(src) {
    if (!amb.ctx) {
      const c = document.createElement('canvas'); c.width = c.height = 8;
      amb.ctx = c.getContext('2d', { willReadFrequently: true });
    }
    amb.ctx.drawImage(src, 0, 0, 8, 8);
    const d = amb.ctx.getImageData(0, 0, 8, 8).data; // throws for a cross-origin picture
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const sat = Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
      const w = 1 + sat / 20; // colourful pixels count more than grey ones
      r += d[i] * w; g += d[i + 1] * w; b += d[i + 2] * w; n += w;
    }
    return [r / n, g / n, b / n];
  }
  function setAmb(c) {
    const root = document.documentElement.style;
    if (!c) { amb.last = null; root.removeProperty('--amb-rgb'); return; }
    const v = c.map((x) => Math.round(clamp(x * 1.35, 30, 255)));
    // tiny shifts aren't worth a repaint of the big blurred shadow
    if (amb.last && v.every((x, i) => Math.abs(x - amb.last[i]) < 6)) return;
    amb.last = v;
    root.setProperty('--amb-rgb', v.join(', '));
  }
  function loadImg(src, cb) {
    const img = new Image();
    img.onload = () => cb(img);
    if (!src.startsWith('data:') && !src.startsWith('/') && !src.startsWith('blob:')) img.crossOrigin = 'anonymous';
    img.src = src;
  }
  // a new video: start from its cover, then follow the picture
  function tintFromCover() {
    const vid = S?.videoId, src = coverUrl();
    amb.cover = null; amb.live = true;
    if (!src) setAmb(null);
    else loadImg(src, (img) => { if (S?.videoId !== vid) return; try { amb.cover = avgColor(img); } catch {} ambTick(); });
    if (vid && kindOf() === 'yt' && amb.ytFor !== vid) {
      amb.ytFor = vid; amb.yt = [null, null, null];
      [1, 2, 3].forEach((n, i) => loadImg(thumb(vid, 'mq' + n), (img) => {
        // a missing frame comes back as YouTube's small grey placeholder
        if (amb.ytFor !== vid || img.naturalWidth <= 120) return;
        try { amb.yt[i] = avgColor(img); } catch {}
        ambTick();
      }));
    }
  }
  function ambTick() {
    if (!S?.videoId) return;
    const kind = kindOf();
    if (kind !== 'yt' && player === hv && amb.live) {
      const v = $('#hv');
      if (v.videoWidth && v.readyState >= 2) {
        try { return setAmb(avgColor(v)); } catch { amb.live = false; } // a cross-origin stream can't be read
      }
    }
    if (kind === 'yt' && amb.yt) {
      const pts = amb.yt.map((c, i) => c && [(i + 1) / 4, c]).filter(Boolean);
      let dur = 0;
      try { dur = (playerReady && player.getDuration()) || S.media?.duration || 0; } catch {}
      if (pts.length && dur > 0) {
        const p = clamp(expectedPos() / dur, 0, 1);
        let c = pts[0][1];
        for (let i = 0; i < pts.length; i++) {
          const [t, col] = pts[i], next = pts[i + 1];
          if (p >= t) c = col;
          if (next && p > t && p < next[0]) { const f = (p - t) / (next[0] - t); c = col.map((x, j) => x + (next[1][j] - x) * f); break; }
        }
        return setAmb(c);
      }
    }
    if (amb.cover) setAmb(amb.cover);
  }
  setInterval(() => { if (!document.hidden) ambTick(); }, 900);

  function applyVolume() {
    if (!playerReady || !player) return;
    try {
      player.setVolume(+store.get('lumen:vol', 100));
      mutedNow = store.get('lumen:muted', '0') === '1';
      mutedNow ? player.mute() : player.unMute();
    } catch {}
    renderVolume();
  }

  function loadYouTubeApi() {
    if (window.YT?.Player) { apiReady = true; return; }
    window.onYouTubeIframeAPIReady = () => { apiReady = true; if (S?.videoId && kindOf() === 'yt' && !yt) createPlayer(); };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    document.head.append(s);
  }

  function createPlayer() {
    if (yt || !apiReady || !S?.videoId || kindOf() !== 'yt') return;
    loadedVid = S.videoId;
    yt = new YT.Player('yt', {
      videoId: S.videoId,
      host: 'https://www.youtube-nocookie.com',
      playerVars: {
        controls: 0, disablekb: 1, modestbranding: 1, rel: 0, playsinline: 1, iv_load_policy: 3, fs: 0,
        start: Math.floor(expectedPos()), origin: location.origin, enablejsapi: 1,
      },
      events: {
        onReady: () => {
          ytReady = true;
          if (kindOf() !== 'yt') { try { yt.stopVideo(); } catch {} return; }
          player = yt; playerReady = true;
          applyVolume();
          if (loadedVid !== S.videoId) onVideoChange();
        },
        onStateChange: (e) => {
          if (player !== yt) return;
          if (e.data === YS.PLAYING) {
            if (autoplayBlocked) setBlocked(false);
            // the player's own mute flag is reliable once it has been playing a moment
            clearTimeout(muteCheckT);
            muteCheckT = setTimeout(() => {
              try { const m = yt.isMuted(); if (m !== mutedNow) { mutedNow = m; renderVolume(); } } catch {}
            }, 1200);
          }
          renderPlayBtn();
          updateSpin();
        },
        onPlaybackRateChange: (e) => { if (player === yt) onRateEvent(e.data); },
        onError: () => { if (player === yt) toast('This video can’t be embedded — try another'); },
      },
    });
  }

  // ---------------- the page's own player (local files, web videos) ----------------
  // Answers the same calls as YouTube's player. Web streams (HLS/DASH) play through hls.js /
  // dash.js, loaded only when needed.
  const scripts = {};
  function loadScript(src) {
    return scripts[src] || (scripts[src] = new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = () => { delete scripts[src]; no(new Error('load ' + src)); };
      document.head.append(s);
    }));
  }
  // Web streams: a deep buffer, patient retries and careful quality steps, so a slow moment at
  // the site is ridden out instead of showing as a stall.
  const HLS_SMOOTH = {
    capLevelToPlayerSize: true,
    startFragPrefetch: true,
    // Web streams come through the server's relay: after a jump, a smaller lead means the
    // new spot is ready sooner and the server isn't asked for minutes of video at once.
    maxBufferLength: 30, // seconds kept ready ahead…
    maxMaxBufferLength: 60, // …and up to this when pieces are small
    maxBufferSize: 60 * 1000 * 1000, // phones evict above this anyway
    backBufferLength: 20,
    maxBufferHole: 0.5, // step over tiny gaps between pieces instead of waiting
    abrEwmaDefaultEstimate: 1.5e6, // first guess at the speed, before anything is measured
    abrBandWidthFactor: 0.8, // stay well inside the measured speed…
    abrBandWidthUpFactor: 0.6, // …and step up in quality only with lots of room
    fragLoadPolicy: { default: {
      maxTimeToFirstByteMs: 15000, maxLoadTimeMs: 60000,
      timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
      errorRetry: { maxNumRetry: 8, retryDelayMs: 800, maxRetryDelayMs: 8000, backoff: 'exponential' },
    } },
    playlistLoadPolicy: { default: {
      maxTimeToFirstByteMs: 10000, maxLoadTimeMs: 20000,
      timeoutRetry: { maxNumRetry: 3, retryDelayMs: 0, maxRetryDelayMs: 0 },
      errorRetry: { maxNumRetry: 6, retryDelayMs: 1000, maxRetryDelayMs: 8000, backoff: 'exponential' },
    } },
  };
  const DASH_SMOOTH = { streaming: {
    buffer: { bufferTimeDefault: 30, bufferTimeAtTopQuality: 45, bufferTimeAtTopQualityLongForm: 60, bufferToKeep: 30 },
    retryAttempts: { MediaSegment: 8, MPD: 5, InitializationSegment: 5 },
    retryIntervals: { MediaSegment: 1000, MPD: 1000, InitializationSegment: 1000 },
    abr: { initialBitrate: { video: 1500 } },
  } };
  const hv = (() => {
    const v = $('#hv');
    let hls = null, dash = null, key = '', started = false, pendingSeek = null, errShown = '';
    const mine = () => player === api;
    v.addEventListener('ratechange', () => { if (mine()) onRateEvent(v.playbackRate); });
    // Really stuck waiting for data, as the video itself reports it. (readyState alone dips for
    // a moment while playing perfectly well, which made the sync think the line was struggling.)
    let stuck = false, lastT = 0;
    v.addEventListener('waiting', () => { stuck = true; });
    for (const ev of ['playing', 'pause', 'seeked', 'emptied']) v.addEventListener(ev, () => { stuck = false; });
    v.addEventListener('timeupdate', () => { if (v.currentTime !== lastT) { lastT = v.currentTime; if (!v.seeking) stuck = false; } });
    for (const ev of ['playing', 'pause', 'waiting', 'ended', 'canplay', 'seeked']) {
      v.addEventListener(ev, () => {
        if (!mine()) return;
        if (ev === 'playing' && autoplayBlocked) setBlocked(false);
        renderPlayBtn(); updateSpin();
      });
    }
    v.addEventListener('loadedmetadata', () => {
      if (pendingSeek != null) { try { v.currentTime = pendingSeek; } catch {} pendingSeek = null; }
      if (mine()) { frameLoop(); renderMusic(); }
    });
    v.addEventListener('error', () => { if (mine() && key) fail(); });
    function fail() {
      if (errShown === key) return;
      errShown = key;
      toast(kindOf() === 'local' ? 'This browser can’t play that file.' : 'The video stopped loading. The site may have blocked it.');
    }
    function stopEngines() {
      if (hls) { try { hls.destroy(); } catch {} hls = null; }
      if (dash) { try { dash.reset(); } catch {} dash = null; }
    }
    const api = {
      el: v,
      // `start`: where the room is right now, so nobody plays from 0:00 and then jumps.
      async load(type, src, id, start = 0) {
        const k = id + '|' + src;
        if (k === key) return;
        key = k; started = false; pendingSeek = start > 0.5 ? start : null;
        stopEngines();
        v.removeAttribute('src'); v.load();
        $('#frame').classList.toggle('audio-only', !!S?.media?.audio);
        try {
          if (type === 'hls' && (window.MediaSource || window.ManagedMediaSource)) {
            await loadScript('/vendor/hls.min.js');
            if (key !== k) return;
            if (window.Hls && Hls.isSupported()) {
              hls = new Hls({ ...HLS_SMOOTH, startLevel: isMusic() ? 0 : -1, startPosition: pendingSeek ?? -1 });
              // hls.js starts loading where the room is; a live stream has no shared
              // timeline, so it goes back to the live edge.
              const at = pendingSeek;
              pendingSeek = null;
              if (at != null) hls.once(Hls.Events.LEVEL_LOADED, (e, d) => { if (hls && d.details?.live) { hls.stopLoad(); hls.startLoad(-1); } });
              let recover = 0;
              hls.on(Hls.Events.ERROR, (e, d) => {
                if (!d.fatal) return;
                if (d.type === Hls.ErrorTypes.NETWORK_ERROR && recover++ < 6) setTimeout(() => hls && hls.startLoad(), 800 * recover);
                else if (d.type === Hls.ErrorTypes.MEDIA_ERROR && recover++ < 6) hls.recoverMediaError();
                else fail();
              });
              hls.on(Hls.Events.MANIFEST_PARSED, () => { api.applyQuality(); tracksChanged(); });
              hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, tracksChanged);
              hls.loadSource(src);
              hls.attachMedia(v);
              api.music(isMusic());
              return;
            }
          }
          if (type === 'dash') {
            await loadScript('/vendor/dash.min.js');
            if (key !== k) return;
            dash = dashjs.MediaPlayer().create();
            try { dash.updateSettings(DASH_SMOOTH); } catch {}
            dash.initialize(v, src, false);
            dash.on('error', () => fail());
            dash.on('streamInitialized', tracksChanged);
            return;
          }
          v.src = src; // files, and HLS on Safari (built in)
        } catch { fail(); }
      },
      unload() {
        if (!key) return;
        key = ''; started = false; pendingSeek = null;
        stopEngines();
        try { v.pause(); } catch {}
        v.removeAttribute('src'); v.load();
      },
      // music mode: the tiny player only needs the smallest stream
      // (a forced switch only once it plays: switching while it starts up stalls it)
      music(on) {
        if (!hls) return;
        try {
          if (on) { hls.autoLevelCapping = 0; if (hls.levels?.length && hls.currentLevel > 0 && v.readyState >= 3) hls.nextLevel = 0; }
          else api.applyQuality();
        } catch {}
      },
      // ---- sound languages (the room's pick) and quality (each person's own) ----
      audioTracks() {
        try {
          if (hls) return (hls.audioTracks || []).map((t, i) => ({ i, name: t.name || '', lang: t.lang || '' }));
          if (dash) return (dash.getTracksFor('audio') || []).map((t, i) => ({ i, name: (t.labels && t.labels[0] && (t.labels[0].text || t.labels[0])) || '', lang: t.lang || '', t }));
        } catch {}
        return [];
      },
      audioIndex() {
        try {
          if (hls) return hls.audioTrack;
          if (dash) { const cur = dash.getCurrentTrackFor('audio'), list = dash.getTracksFor('audio') || []; return list.indexOf(cur); }
        } catch {}
        return -1;
      },
      setAudio(i) {
        try {
          if (hls && hls.audioTrack !== i) hls.audioTrack = i;
          if (dash) { const t = (dash.getTracksFor('audio') || [])[i]; if (t && t !== dash.getCurrentTrackFor('audio')) dash.setCurrentTrack(t); }
        } catch {}
      },
      heights() {
        if (!hls || !hls.levels) return [];
        return [...new Set(hls.levels.map((l) => l.height).filter((h) => h > 0))].sort((a, b) => b - a);
      },
      applyQuality() {
        if (!hls || isMusic()) return;
        try {
          const max = +store.get('lumen:maxh', 0) || 0;
          if (!max) { hls.autoLevelCapping = -1; return; }
          let cap = -1;
          hls.levels.forEach((l, i) => { if (l.height && l.height <= max && (cap < 0 || l.height >= hls.levels[cap].height)) cap = i; });
          hls.autoLevelCapping = cap;
          if (cap >= 0 && hls.currentLevel > cap) hls.nextLevel = cap;
        } catch {}
      },
      isLive: () => !!(hls && hls.levels?.length && hls.levels[hls.currentLevel >= 0 ? hls.currentLevel : 0]?.details?.live) || v.duration === Infinity,
      getPlayerState() {
        if (!key) return YS.UNSTARTED;
        if (v.ended) return YS.ENDED;
        if (v.paused) return started ? YS.PAUSED : YS.CUED;
        if (v.seeking || stuck || v.readyState < 2) return YS.BUFFERING;
        return YS.PLAYING;
      },
      getCurrentTime: () => v.currentTime || 0,
      getDuration: () => (isFinite(v.duration) ? v.duration : 0) || 0,
      seekTo(t) {
        if (v.readyState < 1) { pendingSeek = t; return; }
        try { v.currentTime = t; } catch {}
      },
      playVideo() {
        started = true;
        const p = v.play();
        if (p && p.catch) p.catch(() => {});
      },
      pauseVideo() { try { v.pause(); } catch {} },
      setPlaybackRate(r) { try { v.playbackRate = r; } catch {} },
      getPlaybackRate: () => v.playbackRate || 1,
      getAvailablePlaybackRates: () => [0.75, 1, 1.25],
      getVideoLoadedFraction() {
        const d = api.getDuration();
        if (!d) return 0;
        const b = v.buffered, t = v.currentTime;
        for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) >= t) return clamp(b.end(i) / d, 0, 1);
        return t / d;
      },
      setVolume(n) { v.volume = clamp(n / 100, 0, 1); },
      getVolume: () => Math.round(v.volume * 100),
      mute() { v.muted = true; },
      unMute() { v.muted = false; },
      isMuted: () => v.muted,
      getPlaybackQuality: () => (hls && hls.levels?.[hls.currentLevel] ? hls.levels[hls.currentLevel].height + 'p' : v.videoHeight ? v.videoHeight + 'p' : ''),
    };
    return api;
  })();

  // ---------------- language & quality (web streams) ----------------
  // Several sound languages: the room picks one, so everyone hears the same. Quality is each
  // person's own (their connection), remembered in this browser. Like YuvaCast's pickers.
  const sameLang = (a, b) => {
    const x = (a.lang || '').toLowerCase().split('-')[0], y = (b.lang || '').toLowerCase().split('-')[0];
    if (x && y && x !== 'und' && y !== 'und') return x === y;
    return langLabel(a).toLowerCase() === langLabel(b).toLowerCase();
  };
  function langLabel(t) {
    const n = (t.name || '').trim(), l = (t.lang || '').trim();
    let fromLang = '';
    try { if (l) fromLang = new Intl.DisplayNames(['en'], { type: 'language' }).of(l) || ''; } catch {}
    if (fromLang.toLowerCase() === l.toLowerCase()) fromLang = '';
    if (n && n.toLowerCase() !== l.toLowerCase() && !/^(audio|track|stereo|default|und|mul)\s*\d*$/i.test(n)) return n;
    return fromLang || n || l || 'Sound';
  }
  function webStream() { return player === hv && S?.kind === 'web'; }
  function tracksChanged() {
    applyAudioPick();
    // the person who started the video brings their usual language, if this video has it
    const tracks = hv.audioTracks();
    if (tracks.length > 1 && S && !S.audioPick && S.picker === myName) {
      let fav = null; try { fav = JSON.parse(store.get('lumen:lang', 'null')); } catch {}
      if (fav && tracks.some((t) => sameLang(t, fav))) send({ t: 'lang', name: fav.name || '', lang: fav.lang || '' });
    }
    renderSettingsBtn();
  }
  function applyAudioPick() {
    if (!webStream() || !S?.audioPick) return;
    const i = hv.audioTracks().findIndex((t) => sameLang(t, S.audioPick));
    if (i >= 0) hv.setAudio(i);
  }
  function renderSettingsBtn() {
    const show = webStream() && (hv.audioTracks().length > 1 || hv.heights().length > 1);
    $('#setBtn').hidden = !show;
    if (!show) closeSettings();
  }
  function closeSettings() { $('#setMenu').hidden = true; }
  function openSettings() {
    const menu = $('#setMenu');
    if (!menu.hidden) return closeSettings();
    menu.innerHTML = '';
    const section = (title, items) => {
      const h = document.createElement('div'); h.className = 'sm-head'; h.textContent = title; menu.append(h);
      for (const it of items) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'sm-item' + (it.on ? ' on' : '');
        b.innerHTML = '<span></span><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>';
        b.firstChild.textContent = it.label;
        b.onclick = () => { it.pick(); closeSettings(); };
        menu.append(b);
      }
    };
    const tracks = hv.audioTracks();
    if (tracks.length > 1) {
      const cur = hv.audioIndex();
      section('Language', tracks.map((t) => ({
        label: langLabel(t), on: t.i === cur,
        pick: () => { store.set('lumen:lang', JSON.stringify({ name: t.name, lang: t.lang })); send({ t: 'lang', name: t.name, lang: t.lang }); },
      })));
    }
    const hs = hv.heights();
    if (hs.length > 1) {
      const max = +store.get('lumen:maxh', 0) || 0;
      section('Quality (just you)', [{ label: 'Auto', on: !max, h: 0 }, ...hs.map((h) => ({ label: h + 'p', on: max === h, h }))].map((o) => ({
        ...o, pick: () => { store.set('lumen:maxh', String(o.h)); hv.applyQuality(); toast(o.h ? `Quality: up to ${o.h}p` : 'Quality: Auto'); },
      })));
    }
    menu.hidden = false;
  }

  // Some videos accept arbitrary playback rates (smooth correction), others only 0.25 steps.
  // We don't test this up front (a test speed change is itself a hiccup): the first
  // real nudge is the test, and if the player rounded it away we fall back to 1.25x.
  let coarseRate = true; // 1.25x / 0.75x available for bigger corrections
  let rateProbe = null, rateProbeT;
  function setRate(r, force) {
    if (!force && Math.abs(r - curRate) < 0.001) return;
    curRate = r;
    try { player.setPlaybackRate(r); } catch {}
    if (fineRate === null && r !== 1 && Math.abs(r * 4 - Math.round(r * 4)) > 0.001) {
      // The player confirms every real speed change with an event. No event (or a
      // rounded one) means this video only takes 0.25 steps.
      rateProbe = r;
      clearTimeout(rateProbeT);
      rateProbeT = setTimeout(() => {
        if (rateProbe == null) return;
        rateProbe = null; fineRate = false; curRate = 1;
        try { coarseRate = (player.getAvailablePlaybackRates() || [1.25]).includes(1.25); } catch {}
      }, 1500);
    }
  }
  function onRateEvent(rate) {
    curRate = rate;
    if (rateProbe != null) {
      fineRate = Math.abs(rate - rateProbe) < 0.001;
      rateProbe = null;
      clearTimeout(rateProbeT);
    }
  }

  // getCurrentTime() is a cached value posted from the iframe a few times per second;
  // extrapolate it from its receive timestamp for ms-level accuracy.
  function playerTime() {
    const t = player.getCurrentTime() || 0;
    const pi = player.playerInfo;
    if (player.getPlayerState() === YS.PLAYING && pi && typeof pi.currentTimeLastUpdated_ === 'number' && typeof pi.currentTime === 'number') {
      const age = Date.now() / 1000 - pi.currentTimeLastUpdated_;
      if (age >= 0 && age < 1.5) return pi.currentTime + age * (player.getPlaybackRate() || 1);
    }
    return t;
  }

  function seekTo(t) {
    lastSeekAt = now();
    player.seekTo(Math.max(0, t), true);
  }

  // ---------------- the sync loop ----------------
  // Corrections are chosen so they never cause new buffering, and act only on a
  // steady reading built from YouTube's real position reports:
  //   small gap          → nudge playback speed (not while the connection struggles)
  //   behind, downloaded → one instant jump, at most every 6 s
  //   ahead (rare)       → hold still for the lead
  //   far off            → seek, with growing back-off so it can never loop
  let holdUntil = 0, bufferingSince = 0, settleUntil = 0, seekBackoff = 2500;

  function updateVeil(show, label) {
    const v = $('#veil');
    v.classList.toggle('on', show);
    const vt = $('#veilText');
    if (label != null && vt.textContent !== label) vt.textContent = label;
    const ts = $('#trackState'), st = show ? vt.textContent : 'Now playing';
    if (ts.textContent !== st) ts.textContent = st;
  }

  function syncTick() {
    if (!playerReady || !S?.videoId || loadedVid !== S.videoId || typeof player.getPlayerState !== 'function') return;
    const t = now();
    const st = player.getPlayerState();
    const dur = player.getDuration() || 0;
    const exp = expectedPos();
    const ended = dur > 0 && exp >= dur - 0.25;
    // The end of the video: tell the server once, so the next queued video starts for everyone.
    if (ended && S.playing && queue.length && endSent !== S.videoId + ':' + S.rev) {
      endSent = S.videoId + ':' + S.rev;
      send({ t: 'ended', videoId: S.videoId, dur });
    }
    const scheduled = S.playing && serverNow() < S.at;
    const wantPlay = S.playing && !scheduled && !ended;
    const cur = playerTime();

    // Live web streams have no shared timeline: everyone just plays the live edge together.
    if (player.isLive && player.isLive()) {
      updateVeil(!S.playing, 'Paused');
      if (S.playing && !scheduled) { if (st !== YS.PLAYING && st !== YS.BUFFERING) player.playVideo(); }
      else if (st === YS.PLAYING || st === YS.BUFFERING) player.pauseVideo();
      return;
    }

    if (!wantPlay) {
      wantPlaySince = 0; holdUntil = 0; bufferingSince = 0;
      if (autoplayBlocked) setBlocked(false);
      if (st === YS.PLAYING || st === YS.BUFFERING) player.pauseVideo();
      setRate(1);
      if (!ended) {
        const target = dur ? Math.min(exp, dur - 0.05) : exp;
        if (Math.abs(cur - target) > 0.5 && t - lastSeekAt > 1500) seekTo(target);
      }
      updateVeil(!scheduled, ended ? 'Ended · tap to replay' : S.by && S.action === 'pause' ? `Paused by ${S.by === myName ? 'you' : S.by}` : 'Paused');
      setSync(scheduled ? 'warn' : 'ok', scheduled ? 'starting…' : ended ? 'ended' : 'paused');
      return;
    }
    updateVeil(false);
    // Background tab: phones pause video there anyway; don't fight it. We resync on return.
    if (document.hidden) { driftWin.length = 0; if (curRate !== 1) setRate(1); return; }

    // Holding still because we were ahead of everyone.
    if (holdUntil) {
      if (t < holdUntil) return;
      holdUntil = 0;
      driftWin.length = 0;
      settleUntil = t + 600;
      player.playVideo();
      return;
    }

    if (st !== YS.PLAYING && st !== YS.BUFFERING) {
      player.playVideo();
      lastStartAt = t;
      if (!wantPlaySince) wantPlaySince = t;
      if (!autoplayBlocked && t - wantPlaySince > 2500 && (st === YS.UNSTARTED || st === YS.CUED || st === YS.PAUSED)) setBlocked(true);
      setSync('warn', 'syncing…');
      return;
    }
    wantPlaySince = 0;
    if (st === YS.BUFFERING) {
      if (!bufferingSince) {
        bufferingSince = t;
        stats.buffers++;
        // Loading right after a start, jump or new video is expected; only a stall in
        // the middle of steady playback means the connection is struggling.
        if (t - lastSeekAt > 5000 && t - lastStartAt > 5000) stalls.push(t);
      }
      if (curRate !== 1) setRate(1); // never ask a struggling connection for more data
      setSync('warn', 'buffering');
      return;
    }
    if (bufferingSince) {
      // Just recovered from buffering: give playback a moment before judging drift.
      bufferingSince = 0;
      driftWin.length = 0;
      settleUntil = t + 1500;
    }
    if (t < settleUntil) return;

    // Only real position reports from YouTube are used (no guessing in between),
    // and only a steady reading over ~2 s triggers anything.
    const d = driftSample();
    if (d == null) return;
    // A running speed correction is ended from the newest reading, not the 2.5 s
    // median: the median lags behind and would carry us past the target.
    if (curRate !== 1) {
      const lead = Math.abs(curRate - 1) * 0.3; // the change takes a moment to land
      if ((curRate > 1 && d > -lead) || (curRate < 1 && d < lead)) {
        setRate(1); lastRateAt = t; driftWin.length = 0;
        return;
      }
      // the page's own player: a gap that grew while catching up gets a little more speed
      if (player === hv && curRate > 1 && curRate < 1.15 && d < -1.5) { setRate(1.15); stats.rateChanges++; }
    }
    driftWin.push({ t, d });
    while (driftWin.length && t - driftWin[0].t > 2500) driftWin.shift();
    if (driftWin.length < 4) return;
    const vals = driftWin.map((x) => x.d).sort((a, b) => a - b);
    const med = vals[vals.length >> 1];
    const spread = vals[vals.length - 1] - vals[0];
    const a = Math.abs(med);
    driftShown = med;
    setSync(a < 0.12 ? 'ok' : a < 0.4 ? 'warn' : 'bad', `±${Math.round(a * 1000)}ms`);
    if (spread > 0.6) return; // readings disagree — wait for a clean picture

    // Calibrate how far ahead we must seek to land on time after loading.
    if (calib && t - calib.t > 2500) {
      seekLead = clamp(seekLead - med * 0.6, 0, 1.2);
      calib = null;
    }
    if (t - lastSeekAt > 30000) seekBackoff = 4000;

    // A connection that buffered recently gets a gentler policy: no speed-ups,
    // more tolerance, and seeks only into video that is already downloaded.
    while (stalls.length && t - stalls[0] > 60000) stalls.shift();
    const struggling = stalls.length > 0 && t - stalls[stalls.length - 1] < 30000;
    const bufEnd = dur * (player.getVideoLoadedFraction?.() || 0);
    const target = exp + seekLead;
    const cooled = t - lastFixAt > 6000;

    const solo = members.length < 2; // alone: only big gaps (e.g. after a long stall) are fixed
    // The page's own player (web videos, local files) changes speed without a hiccup, so it
    // closes gaps of a few seconds by playing a little faster or slower: no visible jump or pause.
    const glide = player === hv;

    // Behind, and the moment we need is already downloaded: one instant jump.
    if (!solo && med < (glide ? -3 : struggling ? -0.9 : -1.2) && bufEnd - target > (struggling ? 5 : 3) && cooled) {
      fix('seek'); setRate(1); seekTo(target); calib = { t };
      return;
    }

    // Far off and not downloaded yet: seek, backing off so we can never loop.
    if ((med < (struggling ? -8 : -5) || med > 8) && t - lastSeekAt > seekBackoff) {
      fix('seek'); setRate(1);
      seekTo(exp + (med < 0 ? seekLead : 0));
      calib = med < 0 ? { t } : null;
      seekBackoff = Math.min(seekBackoff * 2, 60000);
      setSync('warn', 'resyncing');
      return;
    }

    // Ahead (rare: only after an overshoot): hold still for the lead.
    if (!solo && med > (glide ? 3 : 0.7) && cooled) {
      fix('hold'); setRate(1);
      player.pauseVideo();
      holdUntil = t + (med - 0.1) * 1000;
      return;
    }

    // Small differences: nudge the speed. Every speed change makes the player hiccup
    // for a moment (very visible on phones), so a nudge starts only on a clear gap,
    // runs in one go until we're close, and never flips straight to the other side.
    // After a stall, speeding up is still safe if plenty is already downloaded.
    const cushion = bufEnd - exp;
    let r = curRate;
    // Watching alone there's nobody to be in sync with: never touch the speed.
    if (solo) r = 1;
    else if (struggling && cushion < 10 && med < 0) r = 1; // slowing down needs no extra data, so it's still fine
    else if (curRate === 1) {
      // A plain <video> changes speed without a hiccup, so local files and web videos
      // can be held much closer than YouTube's player.
      const smooth = player === hv;
      const start = smooth ? (TOUCH ? 0.15 : 0.08) : RATE_START;
      if (t - lastRateAt > (smooth ? 3000 : RATE_GAP_MS)) {
        const fine = fineRate !== false; // unknown → try a fine rate; it doubles as the test
        if (med < -start) r = fine ? (glide && med < -1.5 ? 1.15 : med < -0.6 ? 1.1 : 1.05) : coarseRate ? 1.25 : 1;
        else if (med > start) r = fine ? (glide && med > 1 ? 0.9 : 0.95) : coarseRate ? 0.75 : 1;
      }
    } // (a running correction is stopped above, from the newest reading)
    if (r !== curRate) { stats.rateChanges++; lastRateAt = t; }
    setRate(r);
  }
  setInterval(syncTick, 150);

  const stalls = [];
  const stats = { buffers: 0, seeks: 0, holds: 0, rateChanges: 0 };
  let lastFixAt = 0, lastSampleStamp = 0, lastStartAt = 0, lastRateAt = 0;
  // Phones report positions late and unevenly, so they need a bigger gap before acting.
  const TOUCH = matchMedia('(pointer: coarse)').matches;
  // A gap this small is invisible between two screens in different places, while the
  // speed change that would close it is a visible hiccup: only act on clear gaps.
  const RATE_START = TOUCH ? 0.4 : 0.25; // seconds off before a speed nudge starts
  const RATE_GAP_MS = TOUCH ? 12000 : 9000; // rest between nudges
  function fix(kind) {
    lastFixAt = now();
    stats[kind + 's']++;
    driftWin.length = 0;
  }

  function expectedPosAt(serverT) {
    if (!S.playing) return S.pos;
    return S.pos + Math.max(0, serverT - S.at) / 1000;
  }
  // Drift from the latest position report YouTube posted, compared with where the
  // room was at the moment of that report. Returns null if no new report arrived.
  function driftSample() {
    const pi = player.playerInfo;
    if (pi && typeof pi.currentTime === 'number' && typeof pi.currentTimeLastUpdated_ === 'number') {
      if (pi.currentTimeLastUpdated_ === lastSampleStamp) return null;
      lastSampleStamp = pi.currentTimeLastUpdated_;
      const age = Date.now() - pi.currentTimeLastUpdated_ * 1000;
      if (age < 0 || age > 2000) return null;
      return pi.currentTime - expectedPosAt(serverNow() - age);
    }
    const c = player.getCurrentTime();
    if (c === lastSampleStamp) return null;
    lastSampleStamp = c;
    return c - expectedPos();
  }

  // Read-only debug hook: open the console and run __lumen() to see sync internals.
  window.__lumen = () => ({
    state: S, expected: expectedPos(), player: playerReady ? playerTime() : null,
    driftMs: playerReady ? Math.round((playerTime() - expectedPos()) * 1000) : null,
    offsetMs: +offset.toFixed(2), rttMs: +rtt.toFixed(1), fineRate, seekLead, status: syncStatus, cid,
    quality: playerReady ? player.getPlaybackQuality?.() : null,
    measuredDriftMs: Math.round(driftShown * 1000), stats: { ...stats }, rate: curRate, coarseRate,
    struggling: stalls.length > 0 && now() - stalls[stalls.length - 1] < 30000,
  });

  // Sync status is kept for the __lumen() debug hook only; it is no longer shown in the UI.
  let syncStatus = 'idle';
  function setSync(cls, text) { syncStatus = text; }

  // ---------------- actions (optimistic) ----------------
  function act(type, pos) {
    if (!S?.videoId) return;
    const dur = playerReady ? player.getDuration() || 0 : 0;
    if (dur) pos = clamp(pos, 0, dur - 0.1);
    localAction = now();
    const lead = type === 'play' ? 350 : type === 'seek' && S.playing ? 450 : 0;
    if (type === 'play') S = { ...S, playing: true, pos, at: serverNow() + lead };
    if (type === 'pause') S = { ...S, playing: false, pos, at: serverNow() };
    if (type === 'seek') S = { ...S, pos, at: serverNow() + lead };
    driftWin.length = 0;
    holdUntil = 0;
    send({ t: type, pos });
    scheduleStart();
    syncTick();
    renderPlayBtn();
    if (!dragging) frameLoop(); // show the new position right away
  }
  const currentPos = () => (playerReady && loadedVid === S?.videoId ? (S.playing ? expectedPos() : S.pos) : expectedPos());
  function togglePlay() {
    if (!S?.videoId) return;
    const dur = playerReady ? player.getDuration() : 0;
    if (S.playing) act('pause', currentPos());
    else act('play', dur && currentPos() >= dur - 0.5 ? 0 : currentPos());
  }
  function nudge(sec) { if (S?.videoId) act('seek', currentPos() + sec); }
  // The source decides the view: a song picked in YT Music (or a music.youtube.com link) shows
  // the record, anything else the video.
  function loadVideo(id, start = 0, src = '', music = false) {
    send({ t: 'load', videoId: id, start, music: music || /music\.youtube\.com/i.test(src) });
  }

  // ============================================================
  // LOCAL FILES — everyone plays their own copy of the same file
  // ============================================================
  // Nothing is uploaded: each person picks the file on their own device. A copy counts as the
  // same file when its length matches (within a second) and the first half of its name matches.
  let localFile = null; // { key, url, name, duration, size, audio, cover }
  let readyIds = [];
  let localErr = '';
  const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  const localFor = (st) => (st && st.kind === 'local' && st.media && localFile && localFile.key === st.media.key ? localFile : null);
  const baseName = (n) => String(n || '').replace(/\.[A-Za-z0-9]{1,5}$/, '').toLowerCase().replace(/[._\-\s]+/g, ' ').trim();
  function sameName(mine, room) {
    const A = baseName(mine), B = baseName(room);
    const half = Math.ceil(B.length / 2);
    return half > 0 && A.slice(0, half) === B.slice(0, half);
  }
  const sameFile = (name, dur, m) => sameName(name, m.name) && Math.abs(dur - m.duration) <= 1;
  const fmtSize = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? Math.round(b / 1e6) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB');

  function chooseFile() {
    const inp = $('#localFile');
    inp.value = '';
    return new Promise((done) => {
      inp.onchange = () => done(inp.files[0] || null);
      inp.oncancel = () => done(null);
      inp.click();
    });
  }
  // Can this browser play it, and how long is it?
  async function readFile(file) {
    const url = URL.createObjectURL(file);
    const el = document.createElement('video');
    el.preload = 'metadata'; el.muted = true; el.playsInline = true;
    try {
      await new Promise((ok, no) => {
        el.onloadedmetadata = ok; el.onerror = no;
        setTimeout(() => no(new Error('slow')), 20000);
        el.src = url;
      });
      const duration = el.duration;
      if (!isFinite(duration) || duration <= 0) throw new Error('no length');
      const audio = !el.videoWidth || /^audio\//.test(file.type);
      return { url, duration, audio, el };
    } catch (e) {
      URL.revokeObjectURL(url);
      throw e;
    }
  }
  // A still from the video for the glow and the record label (made on this device only).
  function makeCover(lf, el) {
    if (lf.audio) { el.removeAttribute('src'); el.load(); return; }
    el.onseeked = () => {
      try {
        const w = 320, h = Math.round(320 * (el.videoHeight / el.videoWidth || 9 / 16));
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        c.getContext('2d').drawImage(el, 0, 0, w, h);
        lf.cover = c.toDataURL('image/jpeg', 0.8);
        if (localFor(S) === lf) { tintFromCover(); labelFor = null; musicBgFor = null; renderMusic(); }
      } catch {}
      el.removeAttribute('src'); el.load();
    };
    try { el.currentTime = Math.min(el.duration * 0.1, 30); } catch {}
  }
  function useLocal(lf) {
    if (localFile && localFile !== lf && localFile.url !== lf.url) {
      const old = localFile.url;
      setTimeout(() => URL.revokeObjectURL(old), 2000);
    }
    localFile = lf;
  }

  async function startLocal() {
    const f = await chooseFile();
    if (!f) return;
    let info;
    try { info = await readFile(f); }
    catch { toast('This browser can’t play that file. MP4, WebM and MP3 work everywhere.'); return; }
    const lf = { key: newKey(), url: info.url, name: f.name, duration: info.duration, size: f.size, audio: info.audio, cover: '' };
    useLocal(lf);
    makeCover(lf, info.el);
    localErr = '';
    send({ t: 'load', kind: 'local', key: lf.key, name: lf.name, duration: lf.duration, size: lf.size, audio: lf.audio });
  }

  async function pickMyCopy() {
    const m = S?.media;
    if (kindOf() !== 'local' || !m) return;
    const f = await chooseFile();
    if (!f) return;
    let info;
    try { info = await readFile(f); }
    catch { localErr = 'This browser can’t play that file.'; renderLocalGate(); return; }
    if (!sameFile(f.name, info.duration, m)) {
      URL.revokeObjectURL(info.url);
      const okName = sameName(f.name, m.name), okLen = Math.abs(info.duration - m.duration) <= 1;
      localErr = !okName && !okLen ? `“${f.name}” (${fmt(info.duration)}) is a different file.`
        : !okName ? `The name “${f.name}” doesn’t match.`
        : `That file is ${fmt(info.duration)} long, the room’s is ${fmt(m.duration)}.`;
      renderLocalGate();
      return;
    }
    const lf = { key: m.key, url: info.url, name: f.name, duration: info.duration, size: f.size, audio: info.audio, cover: '' };
    useLocal(lf);
    makeCover(lf, info.el);
    localErr = '';
    send({ t: 'ready', videoId: S.videoId });
    onVideoChange();
    renderLocalGate();
  }

  // The same file came back (or was picked again by someone): use the copy this device already has.
  function adoptLocal() {
    const m = S?.media;
    if (kindOf() !== 'local' || !m || !localFile || localFile.key === m.key) return;
    if (!sameFile(localFile.name, localFile.duration, m)) return;
    localFile.key = m.key;
    send({ t: 'ready', videoId: S.videoId });
  }

  function renderLocalGate() {
    const g = $('#localGate');
    const m = S?.media;
    if (kindOf() !== 'local' || !m || !S.videoId) { g.hidden = true; return; }
    const have = !!localFor(S);
    const others = members.filter((x) => !readyIds.includes(x.id));
    const waiting = have && !S.playing && S.action === 'load' && others.length > 0;
    g.hidden = have && !waiting;
    if (g.hidden) return;
    g.classList.toggle('waiting', waiting);
    const pickedByMe = S.picker === myName;
    $('#lgWho').textContent = waiting ? 'Waiting for everyone to choose their copy'
      : pickedByMe ? 'Choose this file again to keep watching'
      : `${S.picker || 'Someone'} is playing a file from their computer. Choose your copy:`;
    $('#lgName').textContent = m.name;
    $('#lgMeta').textContent = [fmt(m.duration), m.size ? fmtSize(m.size) : '', m.audio ? 'audio' : ''].filter(Boolean).join(' · ');
    $('#lgPick').hidden = have;
    $('#lgStart').hidden = !waiting;
    $('#lgErr').textContent = localErr;
    const nameOf = (x) => (x.id === me?.id ? 'you' : x.name);
    const ready = members.filter((x) => readyIds.includes(x.id)).map(nameOf);
    $('#lgReady').textContent = members.length > 1
      ? [ready.length ? 'Ready: ' + ready.join(', ') : '', others.length ? 'Waiting for ' + others.map(nameOf).join(', ') : ''].filter(Boolean).join('  ·  ')
      : '';
  }

  // ============================================================
  // SOURCES — YouTube, YT Music, a local file, or any website
  // ============================================================
  let webOk = null;
  function openSource(kind) {
    if (srcOpen) { srcOpen = false; renderSources(); }
    if (kind === 'video') openBrowser('video');
    else if (kind === 'music') openBrowser('music');
    else if (kind === 'local') startLocal();
    else if (kind === 'web') openWeb();
  }
  async function openWeb() {
    // Asked each time until it works. A server that is waking up or restarting doesn't answer
    // for a few seconds: wait for it instead of saying Web mode can't run.
    let why = '', answered = false;
    for (let i = 0; i < 8 && !webOk && !answered; i++) {
      if (i === 1) toast('Waking up the server for Web mode…');
      if (i) await new Promise((ok) => setTimeout(ok, 3000));
      try {
        const r = await fetch('/api/web', { cache: 'no-store' });
        if (!r.ok) continue;
        const j = await r.json();
        webOk = !!j.available; why = j.why || ''; answered = true;
      } catch {}
    }
    if (!webOk) { toast(answered ? why || 'Web mode isn’t available on this server.' : 'The server didn’t answer. Try Web again in a moment.'); return; }
    WebWin.open();
  }

  // "Change video" shows the four circles over the video, which keeps playing underneath.
  let srcOpen = false;
  function renderSources() {
    const vid = S?.videoId;
    const e = $('#empty');
    e.hidden = !!vid && !srcOpen;
    e.classList.toggle('over', !!vid);
    $('#browseBtn').classList.toggle('on', !!vid && srcOpen);
  }
  function toggleSources() {
    if (!S?.videoId) {
      // nothing on yet: the circles are already there, so point at them
      const e = $('#empty');
      e.classList.remove('nudge'); void e.offsetWidth; e.classList.add('nudge');
      return;
    }
    srcOpen = !srcOpen;
    renderSources();
  }

  // ============================================================
  // QUEUE — YouTube videos waiting their turn
  // ============================================================
  // Is something on (playing or paused, not finished)? Then a new pick asks: play now, or queue it?
  function hasCurrent() {
    if (!S?.videoId) return false;
    const d = playerReady && loadedVid === S.videoId ? player.getDuration() || 0 : S.media?.duration || 0;
    return !(d > 0 && expectedPos() >= d - 0.5);
  }
  let asking = null; // { id, start, src } while "Play now / Add to queue" is open
  function chooseVideo(id, start = 0, src = '', title = '') {
    if (!hasCurrent()) { playFromBrowser(id, start, src); return; }
    asking = { id, start, src };
    $('#brAskImg').src = thumb(id, 'mqdefault');
    $('#brAskTitle').textContent = title || 'This video';
    if (!title) {
      fetch('/api/meta?id=' + id).then((r) => r.json()).then((m) => {
        if (asking && asking.id === id && m.title) $('#brAskTitle').textContent = m.title;
      }).catch(() => {});
    }
    $('#brAsk').hidden = false;
    $('#brAskPlay').focus({ preventScroll: true });
  }
  function closeAsk() { asking = null; $('#brAsk').hidden = true; }
  function addToQueue(id) {
    if (queue.length >= 50) { toast('The queue is full'); return; }
    send({ t: 'queue', videoId: id, music: brKind === 'music' });
    toast(queue.length ? 'Added to the queue' : 'Up next');
  }

  function renderQueue() {
    const list = $('#unList');
    $('#upNext').hidden = !queue.length;
    $('#unCount').textContent = queue.length > 1 ? `${queue.length} videos` : '';
    list.innerHTML = '';
    queue.forEach((q) => {
      const row = document.createElement('div');
      row.className = 'un-item';
      const img = document.createElement('img');
      img.src = thumb(q.videoId, 'mqdefault'); img.alt = ''; img.loading = 'lazy';
      const txt = document.createElement('div');
      txt.className = 'un-text';
      const b = document.createElement('b'); b.textContent = q.title || 'Loading…';
      const sm = document.createElement('small');
      sm.textContent = [q.author, `added by ${q.by === myName ? 'you' : q.by}`].filter(Boolean).join(' · ');
      txt.append(b, sm);
      row.append(img, txt,
        unBtn('Play now', '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor" stroke="none" />', () => send({ t: 'playq', qid: q.qid })),
        unBtn('Remove', '<path d="M6 6l12 12M18 6 6 18" />', () => send({ t: 'unqueue', qid: q.qid })));
      list.append(row);
    });
  }
  function unBtn(label, svg, fn) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'un-btn'; b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = `<svg viewBox="0 0 24 24">${svg}</svg>`;
    b.onclick = fn;
    return b;
  }

  // ============================================================
  // UI
  // ============================================================
  let bound = false;
  function bindRoomUI() {
    if (bound) return;
    bound = true;

    $('#codeChip').onclick = () => copy(code, 'Room code copied');
    // back to the first page: leaves the room (and doesn't jump straight back into Home)
    const leave = (e) => { e?.preventDefault(); try { sessionStorage.setItem('lumen:out', '1'); } catch {} location.href = '/'; };
    $('#leaveBtn').onclick = leave;
    $('#brandLink').onclick = leave;
    $('#linkBtn').onclick = () => copy(`${location.origin}/r/${code}`, 'Invite link copied');
    $('#playBtn').onclick = togglePlay;
    $('#shield').onclick = onVideoTap;
    $('#shield').ondblclick = toggleFs;
    $('#backBtn').onclick = () => nudge(-10);
    $('#fwdBtn').onclick = () => nudge(10);
    $('#fsBtn').onclick = toggleFs;
    $('#setBtn').onclick = (e) => { e.stopPropagation(); openSettings(); };
    document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.set-wrap')) closeSettings(); });
    // When the browser blocks playback, the tap has to land inside YouTube's own player
    // (a tap on our page can't unlock it). The overlay lets taps through to the player;
    // the page loses focus to it at that moment, so we nudge play from here too.
    window.addEventListener('blur', () => {
      if (!autoplayBlocked) return;
      setTimeout(() => {
        try { player.playVideo(); } catch {}
        wantPlaySince = now();
      }, 60);
    });

    // volume — tracked here, because the player's own mute flag lags behind
    $('#muteBtn').onclick = () => {
      if (!playerReady) return;
      if (mutedNow || player.getVolume() === 0) {
        setMuted(false);
        if (player.getVolume() === 0) { player.setVolume(60); store.set('lumen:vol', 60); renderVolume(60); }
      } else setMuted(true);
    };
    $('#volRange').oninput = (e) => {
      if (!playerReady) return;
      const v = +e.target.value;
      player.setVolume(v);
      store.set('lumen:vol', v);
      if (v > 0 && mutedNow) setMuted(false);
      renderVolume(v);
    };

    bindScrubber();

    // YouTube browser
    $('#browseBtn').onclick = toggleSources;
    $('#membersBtn').onclick = listMembers;
    $('#emptyClose').onclick = () => { srcOpen = false; renderSources(); };
    // a tap beside the circles closes them (only when they cover a video)
    $('#empty').onclick = (e) => { if (e.target.id === 'empty' && srcOpen) { srcOpen = false; renderSources(); } };
    $('#brAskPlay').onclick = () => { const a = asking; closeAsk(); if (a) playFromBrowser(a.id, a.start, a.src); };
    $('#brAskQueue').onclick = () => { const a = asking; closeAsk(); if (a) addToQueue(a.id); };
    $('#brAskCancel').onclick = closeAsk;
    $('#brAsk').onclick = (e) => { if (e.target.id === 'brAsk') closeAsk(); };
    $('#srcVideo').onclick = () => openSource('video');
    $('#srcMusic').onclick = () => openSource('music');
    $('#srcLocal').onclick = () => openSource('local');
    $('#srcWeb').onclick = () => openSource('web');
    $('#lgPick').onclick = pickMyCopy;
    $('#lgStart').onclick = () => act('play', S?.pos || 0);
    // the page's own player can be started by a tap on our "tap to start" overlay
    $('#tapSync').onclick = () => {
      if (player !== hv) return;
      const p = hv.el.play();
      wantPlaySince = now();
      if (p && p.then) p.then(() => setBlocked(false)).catch(() => {});
    };
    WebWin.init({
      room: () => code, cid: () => cid, toast,
      onPick: (rid) => { send({ t: 'load', kind: 'web', rid }); toast('Playing for everyone'); },
      onYouTube: (id, url) => { loadVideo(id, parseStart(url), url); toast('Playing for everyone'); },
    });
    $('#brClose').onclick = closeBrowser;
    $('#browser').onclick = (e) => { if (e.target.id === 'browser') closeBrowser(); };
    $('#brInput').oninput = onBrowserInput;
    $('#brInput').onkeydown = (e) => { if (e.key === 'Escape') closeBrowser(); };
    $('#brForm').onsubmit = (e) => {
      e.preventDefault();
      clearTimeout(brTimer);
      const v = $('#brInput').value;
      const id = parseVideoId(v);
      if (id) chooseVideo(id, parseStart(v), v);
      else { runSearch(v); $('#brInput').blur(); }
    };


    // chat
    let lastTyping = 0;
    $('#chatInput').oninput = () => {
      if (now() - lastTyping > 2500) { lastTyping = now(); send({ t: 'typing' }); }
    };
    $('#composer').onsubmit = (e) => {
      e.preventDefault();
      const i = $('#chatInput');
      const text = i.value.trim();
      if (!text) return;
      send({ t: 'chat', text });
      i.value = '';
      lastTyping = 0;
    };
    // tapping send keeps the text box (and the phone keyboard) open, like a messaging app
    $('#composer .send').addEventListener('mousedown', (e) => e.preventDefault());
    const rb = $('#reactBar');
    ['🔥', '😂', '😮', '❤️', '👏', '💀'].forEach((em) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = em; b.setAttribute('aria-label', 'React ' + em);
      b.onclick = () => send({ t: 'react', emoji: em });
      rb.append(b);
    });

    // keyboard
    document.addEventListener('keydown', (e) => {
      if (e.target.closest('input, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (WebWin.isOpen()) return; // keys go to the web page
      if (!$('#browser').hidden) { if (e.key === 'Escape') { if (asking) closeAsk(); else closeBrowser(); } return; }
      if (srcOpen && e.key === 'Escape') { srcOpen = false; renderSources(); return; }
      if (e.key === 'Escape' && document.body.classList.contains('pseudo-fs')) { toggleFs(); return; }
      if (e.key === ' ' || e.key === 'k') { e.preventDefault(); togglePlay(); }
      else if (e.key === 'ArrowLeft' || e.key === 'j') nudge(e.key === 'j' ? -10 : -5);
      else if (e.key === 'ArrowRight' || e.key === 'l') nudge(e.key === 'l' ? 10 : 5);
      else if (e.key === 'f') toggleFs();
      else if (e.key === 'm') $('#muteBtn').click();
      else if (e.key === '/' || e.key === 'Enter') { e.preventDefault(); $('#chatInput').focus(); }
    });

    // fullscreen: floating controls appear on mouse movement or any touch on them
    const stage = $('#stage');
    stage.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' && isFs()) showControls(); });
    $('#controls').addEventListener('pointerdown', () => { if (isFs()) showControls(); });
    document.addEventListener('fullscreenchange', syncFsClass);
    document.addEventListener('webkitfullscreenchange', syncFsClass);

    window.addEventListener('popstate', () => location.reload());
    frameLoop();
  }

  // ---------------- fullscreen ----------------
  let idleT, lastPlayingShown = null;
  const isFs =() => $('#stage').classList.contains('fs');
  // Show the floating controls, then fade them out after a few seconds of playback.
  // They stay up while paused, while scrubbing, or while the mouse is over them.
  function showControls() {
    const st = $('#stage');
    st.classList.remove('idle');
    clearTimeout(idleT);
    idleT = setTimeout(function check() {
      if (!isFs()) return;
      if (!S?.playing || dragging || $('#controls').matches(':hover') && !TOUCH) { idleT = setTimeout(check, 3000); return; }
      st.classList.add('idle');
    }, 3000);
  }
  function syncFsClass() {
    const on = !!(document.fullscreenElement || document.webkitFullscreenElement) || document.body.classList.contains('pseudo-fs');
    $('#stage').classList.toggle('fs', on);
    if (on) showControls();
    else { clearTimeout(idleT); $('#stage').classList.remove('idle'); }
  }
  // Tapping the video in fullscreen on a phone shows/hides the controls instead of
  // pausing for everyone.
  function onVideoTap() {
    if (isFs() && TOUCH) {
      if ($('#stage').classList.contains('idle')) showControls();
      else { clearTimeout(idleT); $('#stage').classList.add('idle'); }
      return;
    }
    togglePlay();
  }

  function toggleFs() {
    const st = $('#stage');
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
    if (document.body.classList.contains('pseudo-fs')) { document.body.classList.remove('pseudo-fs'); syncFsClass(); return; }
    const req = st.requestFullscreen || st.webkitRequestFullscreen;
    const pseudo = () => { document.body.classList.add('pseudo-fs'); syncFsClass(); }; // iPhone: no element fullscreen
    if (!req) return pseudo();
    try {
      Promise.resolve(req.call(st))
        .then(() => screen.orientation?.lock?.('landscape').catch(() => {}))
        .catch(pseudo);
    } catch { pseudo(); }
  }

  // ---------------- YouTube browser ----------------
  const FEEDS = [
    ['For you', 'trending videos today'],
    ['Music', 'new music video official'],
    ['Gaming', 'gaming highlights'],
    ['Trailers', 'official trailer'],
    ['Podcasts', 'podcast full episode'],
    ['Comedy', 'stand up comedy'],
    ['Sports', 'sports highlights'],
    ['Tech', 'tech review'],
    ['Anime', 'anime'],
    ['Lofi', 'lofi hip hop'],
    ['News', 'news today'],
  ];
  // YT Music side: the same search, with music shelves as the chips
  const MUSIC_FEEDS = [
    ['Top hits', 'top hits songs this week official audio'],
    ['New releases', 'new songs official audio'],
    ['Bollywood', 'bollywood hit songs official audio'],
    ['Pop', 'pop hits official audio'],
    ['Hip hop', 'hip hop hits official audio'],
    ['Punjabi', 'punjabi hit songs official audio'],
    ['Chill', 'chill songs playlist audio'],
    ['Lofi', 'lofi hip hop'],
    ['Workout', 'workout songs official audio'],
    ['Romance', 'romantic songs official audio'],
    ['Party', 'party songs official audio'],
  ];
  let brQuery = '', brSeq = 0, brKind = '';

  function openBrowser(kind) {
    kind = kind || (isMusic() ? 'music' : 'video');
    const chips = $('#brChips');
    const feeds = kind === 'music' ? MUSIC_FEEDS : FEEDS;
    if (kind !== brKind) {
      brKind = kind;
      brQuery = '';
      chips.innerHTML = '';
      feeds.forEach(([label, q]) => {
        const b = document.createElement('button');
        b.className = 'chip'; b.type = 'button'; b.textContent = label;
        b.onclick = () => { $('#brInput').value = ''; runSearch(q, b); };
        chips.append(b);
      });
      $('#brInput').value = '';
      $('#brInput').placeholder = kind === 'music' ? 'Search songs, artists or paste a link' : 'Search YouTube or paste a link';
      $('#browser .browser').setAttribute('aria-label', kind === 'music' ? 'Browse YT Music' : 'Browse YouTube');
    }
    openSheet($('#browser'));
    if (!brQuery) runSearch(feeds[0][1], chips.children[0]);
  }
  function closeBrowser() { closeAsk(); closeSheet($('#browser')); }

  function setChip(btn) {
    [...$('#brChips').children].forEach((c) => c.classList.toggle('on', c === btn));
  }

  async function runSearch(q, chip) {
    q = q.trim();
    if (!q) return;
    setChip(chip || null);
    brQuery = q;
    const seq = ++brSeq;
    const grid = $('#brGrid');
    grid.innerHTML = '';
    for (let i = 0; i < 8; i++) {
      grid.insertAdjacentHTML('beforeend', '<div class="vcard skel"><div class="vthumb"></div><div class="vtitle">loading loading loading</div><div class="vmeta">loading</div></div>');
    }
    $('#brBody').scrollTop = 0;
    try {
      const r = await fetch('/api/search?q=' + encodeURIComponent(q));
      const j = await r.json();
      if (seq !== brSeq) return;
      if (!r.ok) throw new Error(j.error);
      renderResults(j.items || []);
    } catch {
      if (seq !== brSeq) return;
      grid.innerHTML = '<div class="br-note">YouTube search isn’t answering right now.<br>You can still paste a link in the box above.</div>';
    }
  }

  function renderResults(items) {
    const grid = $('#brGrid');
    grid.innerHTML = '';
    if (!items.length) { grid.innerHTML = '<div class="br-note">No videos found. Try different words.</div>'; return; }
    items.forEach((v, i) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'vcard';
      card.style.animationDelay = Math.min(i, 12) * 35 + 'ms';
      const th = document.createElement('div'); th.className = 'vthumb';
      const img = document.createElement('img'); img.loading = 'lazy'; img.alt = ''; img.src = thumb(v.id, 'mqdefault');
      th.append(img);
      if (v.duration || v.live) {
        const d = document.createElement('span');
        d.className = 'vdur' + (v.live ? ' live' : '');
        d.textContent = v.live ? 'LIVE' : v.duration;
        th.append(d);
      }
      const t = document.createElement('div'); t.className = 'vtitle'; t.textContent = v.title || 'Untitled';
      const m = document.createElement('div'); m.className = 'vmeta';
      m.textContent = [v.channel, v.views, v.age].filter(Boolean).join(' · ');
      card.append(th, t, m);
      card.onclick = () => chooseVideo(v.id, 0, '', v.title);
      grid.append(card);
    });
  }

  function playFromBrowser(id, start = 0, src = '') {
    loadVideo(id, start, src, brKind === 'music');
    closeBrowser();
    toast('Playing for everyone');
  }

  // Typing a link shows a one-tap card; typing words searches (debounced).
  let brTimer;
  function onBrowserInput() {
    const v = $('#brInput').value;
    clearTimeout(brTimer);
    const id = parseVideoId(v);
    if (id) {
      const start = parseStart(v);
      const grid = $('#brGrid');
      grid.innerHTML = '';
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'br-link';
      const img = document.createElement('img'); img.src = thumb(id, 'mqdefault'); img.alt = '';
      const txt = document.createElement('div');
      txt.innerHTML = '<b>Play this link</b><div class="vmeta"></div>';
      txt.querySelector('.vmeta').textContent = v.trim();
      b.append(img, txt);
      b.onclick = () => chooseVideo(id, start, v.trim());
      grid.append(b);
      setChip(null);
      brQuery = '';
      return;
    }
    if (v.trim().length >= 2) brTimer = setTimeout(() => runSearch(v), 550);
  }

  // ---------------- scrubber ----------------
  let dragging = false, dragPos = 0;
  function bindScrubber() {
    const sc = $('#scrub');
    const posFromEvent = (e) => {
      const r = sc.getBoundingClientRect();
      return clamp((e.clientX - r.left) / r.width, 0, 1);
    };
    sc.addEventListener('pointermove', (e) => {
      if (!playerReady) return;
      const p = posFromEvent(e);
      if (dragging) dragPos = p;
      const tip = $('#scrubTip');
      tip.style.left = p * 100 + '%';
      tip.textContent = fmt(p * (player.getDuration() || 0));
    });
    sc.addEventListener('pointerdown', (e) => {
      if (!playerReady || !S?.videoId) return;
      const was = dragging;
      dragging = true; dragPos = posFromEvent(e);
      if (!was) frameLoop(); // switch the bar to every-frame updates while dragging
      sc.setPointerCapture(e.pointerId);
      sc.classList.add('drag');
    });
    const end = (e) => {
      if (!dragging) return;
      dragging = false;
      sc.classList.remove('drag');
      const dur = player.getDuration() || 0;
      if (dur) act('seek', dragPos * dur);
    };
    sc.addEventListener('pointerup', end);
    sc.addEventListener('pointercancel', () => { dragging = false; sc.classList.remove('drag'); });
    sc.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); nudge(-5); }
      if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); nudge(5); }
    });
  }

  // ---------------- per-frame UI ----------------
  // Only touch the DOM when a value visibly changes (keeps phones' video smooth).
  const last = {};
  let scrubRO = null, scrubW = 0;
  function put(key, el, prop, val) {
    if (last[key] === val) return;
    last[key] = val;
    if (prop === 'text') el.textContent = val; else el.style[prop] = val;
  }
  // The progress bar and clock only change visibly a few times per second, so they're
  // updated 4x a second (every frame only while dragging). An every-frame loop kept the
  // page's main thread busy 60x a second next to the video for nothing.
  let loopT = 0;
  function frameLoop() {
    clearTimeout(loopT);
    if (dragging) requestAnimationFrame(frameLoop);
    else loopT = setTimeout(frameLoop, 250);
    if (!S || document.hidden) return;
    const ready = playerReady && loadedVid === S.videoId && S.videoId;
    // Before this device has the file (or the stream), show the length the room knows.
    const dur = (ready ? player.getDuration() || 0 : 0) || (S.videoId && S.media && S.media.duration) || 0;
    let t = dragging ? dragPos * dur : S.videoId ? expectedPos() : 0;
    if (dur) t = clamp(t, 0, dur);
    // Snap the bar to whole screen pixels: it only redraws when it visibly moves
    // (every second or two on a phone), not on every frame.
    if (!scrubRO) {
      scrubRO = new ResizeObserver(([e]) => { scrubW = e.contentRect.width; });
      scrubRO.observe($('#scrub'));
      scrubW = $('#scrub').clientWidth;
    }
    const dpr = window.devicePixelRatio || 1;
    const px = (f) => Math.round(clamp(f, 0, 1) * scrubW * dpr) / dpr + 'px';
    const p = px(dur ? t / dur : 0);
    put('fill', $('#scrubFill'), 'width', p);
    put('thumb', $('#scrubThumb'), 'left', p);
    put('buf', $('#scrubBuf'), 'width', px(ready ? player.getVideoLoadedFraction?.() || 0 : 0));
    put('cur', $('#curTime'), 'text', fmt(t));
    put('dur', $('#durTime'), 'text', ready && player.isLive && player.isLive() ? 'LIVE' : fmt(dur));
    updateArm();
  }

  function renderPlayBtn() {
    const on = !!S?.playing;
    const b = $('#playBtn');
    b.classList.toggle('playing', on);
    b.setAttribute('aria-label', on ? 'Pause' : 'Play');
    if (on !== lastPlayingShown) { lastPlayingShown = on; if (isFs()) showControls(); } // bar returns when someone pauses/plays
    $('.np-eq')?.classList.toggle('on', on);
    updateArm();
    updateSpin();
  }
  function setMuted(m) {
    mutedNow = m;
    try { m ? player.mute() : player.unMute(); } catch {}
    clearTimeout(muteCheckT); // our choice wins over a stale reading
    renderVolume();
  }
  function setBlocked(on) {
    autoplayBlocked = on;
    $('#tapSync').hidden = !on;
    $('#frame').classList.toggle('blocked', on);
  }
  function renderVolume(v) {
    if (!playerReady) return;
    const muted = mutedNow;
    v = v ?? player.getVolume();
    const range = $('#volRange');
    range.value = muted ? 0 : v;
    range.style.setProperty('--v', (muted ? 0 : v) + '%');
    const btn = $('#muteBtn');
    btn.classList.toggle('is-muted', muted || v === 0);
    btn.classList.toggle('is-low', !muted && v > 0 && v < 50);
    store.set('lumen:muted', muted ? '1' : '0');
  }

  // ---------------- music mode ----------------
  // The room can show a spinning record instead of the video. The record turns with a
  // GPU-only rotation that eases up to speed on play and coasts down on pause.
  const isMusic = () => S?.mode === 'music';
  // "Reduce motion" (often on in Windows) still gets a record that turns, just slowly:
  // the turning record is the whole point of this mode.
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let discAnim = null, spinRate = 0, spinTarget = 0, spinRaf = 0, labelFor = null, musicBgFor = null;

  function renderMode() {
    const on = isMusic();
    const stage = $('#stage');
    stage.classList.toggle('music-mode', on);
    if (on) renderMusic();
    updateArm();
    updateSpin();
    hv.music(on);
    if (on && modeShown === false && kindOf() === 'yt') lightenPlayer();
    modeShown = on;
  }

  // YouTube picks the video quality only when a video starts loading, not when the
  // player shrinks. So on switching to music mode the song is reloaded at the same spot
  // in the now tiny player, which makes YouTube stream its lowest quality. (Back in
  // video mode it raises the quality by itself as the player grows.)
  let modeShown = null, lightenT;
  function lightenPlayer() {
    clearTimeout(lightenT);
    lightenT = setTimeout(() => {
      if (!isMusic() || !playerReady || player !== yt || !S?.videoId || loadedVid !== S.videoId || $('#frame').classList.contains('blocked')) return;
      const at = expectedPos();
      try {
        if (S.playing) { player.loadVideoById({ videoId: S.videoId, startSeconds: at + seekLead }); lastStartAt = now(); lastSeekAt = now(); }
        else player.cueVideoById({ videoId: S.videoId, startSeconds: at });
        curRate = 1; driftWin.length = 0;
      } catch {}
    }, 800); // after the player has shrunk (the shrink waits for the record to fade in)
  }

  // "Artist - Song (Official Video)" → { title: "Song", artist: "Artist" }
  function trackInfo(title, author) {
    let t = String(title || '')
      .replace(/\s*[(\[][^)\]]*\b(official|lyrics?|audio|video|visuali[sz]er|mv|hd|4k|hq)\b[^)\]]*[)\]]/gi, '')
      .replace(/\s*\|.*$/, '').trim();
    let a = String(author || '').replace(/\s*-\s*topic$/i, '').replace(/\s*vevo$/i, '').trim();
    const m = t.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (m) { a = m[1].trim(); t = m[2].trim(); }
    return { title: t || title || '', artist: a };
  }

  function renderMusic() {
    if (!isMusic() || !S?.videoId) return;
    const vid = S.videoId;
    const info = trackInfo(S.title, S.author);
    $('#trackTitle').textContent = info.title || 'Loading…';
    $('#trackArtist').textContent = info.artist;
    const n = members.length;
    $('#trackMeta').textContent = [S.picker ? `picked by ${S.picker === myName ? 'you' : S.picker}` : '', n > 1 ? `${n} listening` : ''].filter(Boolean).join(' · ');
    const cover = coverUrl();
    if (labelFor !== vid) {
      labelFor = vid;
      const lab = $('#discLabel');
      lab.style.backgroundImage = cover ? `url("${cover}")` : '';
      lab.classList.toggle('blank', !cover);
      // the sharp version when the video has one (a missing one comes back as a tiny placeholder)
      if (kindOf() === 'yt') {
        const hi = new Image();
        hi.onload = () => { if (labelFor === vid && hi.naturalWidth > 200) lab.style.backgroundImage = `url(${hi.src})`; };
        hi.src = coverUrl(true);
      }
    }
    if (musicBgFor !== vid) {
      musicBgFor = vid;
      if (!cover) { musicImg = null; paintMusicBg(null); }
      else {
        const img = new Image();
        if (!cover.startsWith('data:') && !cover.startsWith('/')) img.crossOrigin = 'anonymous';
        img.onload = () => { if (musicBgFor === vid) paintMusicBg(img); };
        img.src = cover;
      }
    }
  }

  // Blurred cover art behind the record, painted once into a tiny canvas that the
  // browser stretches (free blur) — no live CSS filter.
  let musicImg = null;
  function paintMusicBg(img) {
    if (img) musicImg = img;
    const c = $('#musicBg');
    const x = c.getContext('2d');
    if (!x) return;
    const W = 96, H = 54;
    c.width = W; c.height = H;
    x.fillStyle = '#08080b'; x.fillRect(0, 0, W, H);
    if (musicImg) {
      try {
        const s = document.createElement('canvas'); s.width = 24; s.height = 14;
        s.getContext('2d').drawImage(musicImg, 0, 0, 24, 14);
        x.save();
        if ('filter' in x) x.filter = 'blur(6px) saturate(1.6)';
        x.globalAlpha = 0.75;
        x.drawImage(s, -W * 0.2, -H * 0.2, W * 1.4, H * 1.4);
        x.restore();
        x.fillStyle = 'rgba(8, 8, 11, 0.45)'; x.fillRect(0, 0, W, H);
      } catch {}
    }
  }

  function setSpin(on) {
    const target = on ? 1 : 0;
    if (target === spinTarget) return;
    spinTarget = target;
    $('#stage').classList.toggle('spinning', on);
    if (!discAnim) {
      discAnim = $('#disc').animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: reduceMotion ? 6000 : 2400, iterations: Infinity });
      discAnim.pause();
    }
    if (on && discAnim.playState !== 'running') { discAnim.playbackRate = Math.max(spinRate, 0.01); discAnim.play(); }
    cancelAnimationFrame(spinRaf);
    // ease up to speed like a turntable motor; coast down a little longer
    const from = spinRate, t0 = performance.now(), dur = on ? 1100 : 1600;
    const step = (now) => {
      const k = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - k, 3);
      spinRate = from + (target - from) * e;
      discAnim.playbackRate = Math.max(spinRate, 0.001);
      if (k < 1) spinRaf = requestAnimationFrame(step);
      else if (!on) { discAnim.pause(); spinRate = 0; }
    };
    spinRaf = requestAnimationFrame(step);
  }

  function updateSpin() {
    let on = false;
    try { on = isMusic() && !!S?.playing && playerReady && loadedVid === S.videoId && player.getPlayerState() === YS.PLAYING; } catch {}
    setSpin(on);
  }

  // The tonearm rests beside the record when paused, drops onto the outer groove on play
  // and creeps toward the label as the song plays, like a real one.
  let armDeg = null;
  function updateArm() {
    let deg = 0;
    if (isMusic() && S?.playing && S.videoId) {
      const dur = playerReady && loadedVid === S.videoId ? player.getDuration() || 0 : 0;
      deg = 17 + 16 * (dur ? clamp(expectedPos() / dur, 0, 1) : 0);
    }
    deg = Math.round(deg * 10) / 10;
    if (deg === armDeg) return;
    armDeg = deg;
    $('#tonearm').style.transform = `rotate(${deg}deg)`;
  }

  function renderNowPlaying() {
    renderPlayBtn();
    const np = $('#nowPlaying');
    if (!S?.videoId) { np.innerHTML = ''; return; }
    np.innerHTML = '<div class="np-eq"><b></b><b></b><b></b></div><div class="np-text"><span class="np-title"></span><span class="np-sub"></span></div>';
    np.querySelector('.np-title').textContent = S.title || 'Now playing';
    np.querySelector('.np-sub').textContent = [S.author, S.picker ? `picked by ${S.picker}` : ''].filter(Boolean).join(' · ');
    renderPlayBtn();
    renderMusic();
  }

  // photos of everyone seen in this room, so their chat messages keep a face after they leave
  const faces = new Map();
  function noteFaces() { members.forEach((m) => { const a = okAvatar(m.avatar); if (a) faces.set(m.id, a); else faces.delete(m.id); }); }

  function renderMembers() {
    noteFaces();
    const n = Math.max(1, members.length);
    $('#memberCount').textContent = n;
    $('#membersBtn').setAttribute('aria-label', `Who's here: ${n}`);
    renderMusic();
  }
  // The member count in the top bar: a tap lists everyone in the chat, as a note only this
  // person sees (like "… joined"). It never pops up over a fullscreen video.
  function listMembers() {
    const names = members.map((m) => m.name + (m.id === me?.id ? ' (you)' : ''));
    const text = names.length === 1 ? `Just you here for now: ${names[0]}` : `${names.length} here: ${names.join(', ')}`;
    renderMsg({ sys: true, text, local: true });
    scrollChat();
  }

  // ---------------- chat ----------------
  let lastMsg = null;
  function nearBottom() { const m = $('#messages'); return m.scrollHeight - m.scrollTop - m.clientHeight < 120; }
  // ---------------- phone keyboard ----------------
  // iPhones slide the whole page up to show the box being typed in, pushing the video off the
  // top. Instead the room is sized to what's left above the keyboard and kept at the top: the
  // video stays where it is and only the chat gets shorter.
  // Safari decides to slide the page the moment the keyboard starts coming up, so waiting for
  // the keyboard's real height is too late (the page bounces down and back). On focus the room
  // is already sized for the keyboard (its height from last time, or a typical one): the chat
  // box sits above it before it arrives and nothing has to move.
  (() => {
    const vv = window.visualViewport;
    if (!vv || !TOUCH) return;
    const root = document.documentElement;
    const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const typing = () => { const a = document.activeElement; return !!a && a.matches('input:not([type="range"]), textarea, [contenteditable="true"]'); };
    const zoomed = () => Math.abs(vv.scale - 1) > 0.01;
    const setH = (h) => root.style.setProperty('--app-h', h + 'px');
    let raf = 0, fullH = Math.round(vv.height), kbUp = false, guessT = 0;
    const fit = () => {
      raf = 0;
      if (zoomed()) { root.style.removeProperty('--app-h'); return; } // pinch-zoomed: leave it be
      if (!typing()) { kbUp = false; clearTimeout(guessT); guessT = 0; root.style.removeProperty('--app-h'); return; }
      const h = Math.round(vv.height), kb = fullH - h;
      if (kb > 100) {
        const first = !kbUp;
        kbUp = true; clearTimeout(guessT); guessT = 0; setH(h);
        if (first && document.activeElement?.id === 'chatInput') requestAnimationFrame(() => scrollChat(true)); // newest messages in view
        if (IOS) store.set('lumen:kbh', String(kb));
      } else if (!guessT) root.style.removeProperty('--app-h');
      if (!$('#room').hidden && (window.scrollY || vv.offsetTop)) window.scrollTo(0, 0);
    };
    const soon = () => { if (!raf) raf = requestAnimationFrame(fit); };
    vv.addEventListener('resize', soon);
    vv.addEventListener('scroll', soon);
    // height before the keyboard (captured ahead of any focus handler)
    document.addEventListener('focus', () => { if (!kbUp && !zoomed()) fullH = Math.round(vv.height); }, true);
    document.addEventListener('focusout', soon);
    const ci = $('#chatInput');
    ci.addEventListener('focus', () => {
      root.classList.add('kb-open');
      scrollChat(true);
      if (IOS && !kbUp && !zoomed()) {
        // too big a guess only leaves a gap under the box for a moment; too small lets Safari slide the page
        const kb = +store.get('lumen:kbh', 0) || Math.round(fullH * 0.47);
        setH(Math.max(240, fullH - kb));
        clearTimeout(guessT); // no keyboard after all (a hardware one): undo the guess
        guessT = setTimeout(() => { guessT = 0; if (!kbUp) root.style.removeProperty('--app-h'); }, 1200);
      }
      setTimeout(() => scrollChat(true), 350);
    });
    ci.addEventListener('blur', () => { root.classList.remove('kb-open'); soon(); });
  })();

  function scrollChat(force) {
    const m = $('#messages');
    if (force) m.scrollTop = m.scrollHeight;
    else m.scrollTo({ top: m.scrollHeight, behavior: 'smooth' });
  }
  function renderMsg(msg, bulk) {
    const box = $('#messages');
    const stick = bulk || nearBottom() || msg.uid === me?.id;
    if (msg.sys) {
      const d = document.createElement('div');
      d.className = bulk ? 'sysmsg' : 'sysmsg new';
      d.textContent = msg.text;
      box.append(d);
      lastMsg = null;
    } else {
      const mine = msg.uid === me?.id;
      const grouped = lastMsg && lastMsg.uid === msg.uid && msg.ts - lastMsg.ts < 120000;
      const wrap = document.createElement('div');
      wrap.className = 'msg' + (mine ? ' me' : '') + (grouped ? '' : ' first') + (bulk ? '' : ' new');
      if (!grouped) {
        const who = document.createElement('div');
        who.className = 'who';
        if (!mine) {
          const f = document.createElement('span');
          f.className = 'c-av';
          const a = faces.get(msg.uid);
          if (a) f.style.backgroundImage = `url("${a}")`;
          else { f.style.background = msg.color; f.textContent = initials(msg.name || '?'); }
          who.append(f);
        }
        const n = document.createElement('span');
        n.textContent = mine ? 'You' : msg.name;
        n.style.color = mine ? 'var(--fg-2)' : msg.color;
        const tm = document.createElement('time');
        tm.textContent = new Date(msg.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        mine ? who.append(tm, n) : who.append(n, tm);
        wrap.append(who);
      }
      const b = document.createElement('div');
      b.className = 'bubble';
      b.textContent = msg.text;
      // Shared YouTube links become one-tap "play for everyone" cards.
      const urlMatch = msg.text.match(/(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\/\S+/i);
      const vid = urlMatch && parseVideoId(urlMatch[0]);
      if (vid) {
        const card = document.createElement('button');
        card.className = 'yt-card';
        const img = document.createElement('img'); img.src = thumb(vid, 'mqdefault'); img.alt = '';
        const sp = document.createElement('span'); sp.textContent = '▶ Play for everyone';
        card.append(img, sp);
        card.onclick = () => loadVideo(vid, parseStart(urlMatch[0]), msg.text);
        b.append(card);
      }
      wrap.append(b);
      box.append(wrap);
      lastMsg = msg;
    }
    while (box.children.length > 300) box.firstChild.remove();
    if (!bulk && stick) scrollChat();
    // fullscreen shows others' messages and room notes (joined, left, …), never notes only for this person
    if (!bulk && !msg.local && msg.uid !== me?.id && isFs()) showFsMsg(msg);
    if (msg.uid && msg.uid !== me?.id) clearTyping(msg.name);
  }

  // Fullscreen: others' messages slide in on the right and leave after ~3 s.
  // The stack sits centred on the right edge, so when one is added or leaves the others glide
  // to their new places instead of jumping.
  function showFsMsg(msg) {
    const box = $('#fsChat');
    const el = document.createElement('div');
    const text = msg.text.length > 160 ? msg.text.slice(0, 157) + '…' : msg.text;
    if (msg.sys) { el.className = 'fs-msg sys'; el.textContent = text; }
    else {
      el.className = 'fs-msg';
      const n = document.createElement('b');
      n.textContent = msg.name;
      n.style.color = msg.color || 'var(--fg-2)';
      el.append(n, document.createTextNode(text));
    }
    glide(box, () => {
      box.append(el);
      while (box.children.length > 4) box.firstChild.remove();
    });
    setTimeout(() => { if (el.isConnected) glide(box, () => el.remove()); }, 3500);
  }
  function glide(box, change) {
    const kids = [...box.children], before = new Map(kids.map((k) => [k, k.getBoundingClientRect().top]));
    change();
    for (const k of box.children) {
      const was = before.get(k);
      if (was == null) continue;
      const dy = was - k.getBoundingClientRect().top;
      if (Math.abs(dy) > 0.5) k.animate([{ translate: `0 ${dy}px` }, { translate: '0 0' }], { duration: 300, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
    }
  }

  const typers = new Map();
  function showTyping(name) {
    clearTimeout(typers.get(name));
    typers.set(name, setTimeout(() => clearTyping(name), 3500));
    renderTyping();
  }
  function clearTyping(name) {
    clearTimeout(typers.get(name));
    typers.delete(name);
    renderTyping();
  }
  function renderTyping() {
    const el = $('#typing');
    const names = [...typers.keys()];
    if (!names.length) { el.innerHTML = ''; return; }
    el.innerHTML = '<span class="dots"><i></i><i></i><i></i></span>';
    el.append(names.length > 2 ? `${names.length} people are typing` : `${names.join(' & ')} ${names.length > 1 ? 'are' : 'is'} typing`);
  }

  // ---------------- reactions ----------------
  // Normally reactions rise from the reaction bar up over the chat; in fullscreen
  // they rise up the left edge of the screen.
  function spawnReaction(emoji, name) {
    const fs = isFs();
    const layer = fs ? $('#fsReacts') : $('#chatFx');
    if (!fs) {
      // the chat layer ends right on top of the reaction bar
      const chat = layer.parentElement.getBoundingClientRect();
      const bar = $('#reactBar').getBoundingClientRect();
      layer.style.bottom = Math.max(0, chat.bottom - bar.top) + 'px';
    }
    const h = layer.clientHeight || 300;
    const el = document.createElement('div');
    el.className = 'float';
    el.style.setProperty('--rise', Math.round(Math.min(Math.max(h - 60, 120), 380)) + 'px');
    el.style.left = (fs ? 6 + Math.random() * 50 : 6 + Math.random() * 78) + '%';
    el.style.setProperty('--wx1', (Math.random() * 40 - 20).toFixed(0) + 'px');
    el.style.setProperty('--wx2', (Math.random() * 120 - 60).toFixed(0) + 'px');
    el.style.setProperty('--rot', (Math.random() * 50 - 25).toFixed(0) + 'deg');
    el.textContent = emoji;
    const s = document.createElement('small'); s.textContent = name;
    el.append(s);
    layer.append(el);
    setTimeout(() => el.remove(), 2900);
  }

  // ============================================================
  // BOOT
  // ============================================================
  bindProfileUI();
  bindHomeUI();
  const c = codeFromPath(), h = home.get();
  let out = false; try { out = sessionStorage.getItem('lumen:out') === '1'; } catch {}
  if (c && c === h) ensureProfile(() => enterRoom(c, profile.name())); // Home (a notification, or a reload)
  else if (c) showGate(c);
  else if (h && !out && profile.name()) { history.replaceState(null, '', '/r/' + h); enterRoom(h, profile.name()); }
  else showLanding();
  // keep this browser reachable for its Home's notifications
  if (h) syncPush();
})();
