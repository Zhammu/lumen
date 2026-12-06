/* WatchRoom — web window
 * A real Chrome runs on the WatchRoom server. This window shows that browser live (a stream of
 * pictures drawn on a canvas) and sends clicks, scrolls, touches and typing back to it. Videos
 * the page loads are caught on the server; "Play for everyone" hands one to the room.
 */
(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const TOUCH = matchMedia('(pointer: coarse)').matches;
  const QUICK = [
    ['Dailymotion', 'dailymotion.com'], ['Vimeo', 'vimeo.com'], ['Internet Archive', 'archive.org/details/movies'],
    ['Twitch', 'twitch.tv'], ['Reddit', 'reddit.com/r/videos'], ['Bilibili', 'bilibili.tv'],
  ];

  let opts = null, ws = null, opened = false, vp = null, roT = null, frameBusy = false, pending = null;
  let state = { url: '', title: '', loading: false, canBack: false, canFwd: false };
  let finds = [], listOpen = false, pickReq = 0, picking = false, queuedUrl = null;

  const fmt = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  };
  const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

  function init(o) {
    opts = o;
    const tiles = $('#wTiles');
    QUICK.forEach(([name, url]) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'web-tile';
      const i = document.createElement('span'); i.className = 'wt-icon'; i.textContent = name[0];
      const t = document.createElement('span'); t.textContent = name;
      b.append(i, t);
      b.onclick = () => go(url);
      tiles.append(b);
    });
    $('#wClose').onclick = close;
    $('#webwin').addEventListener('click', (e) => { if (e.target.id === 'webwin') close(); });
    $('#wBack').onclick = () => send({ t: 'back' });
    $('#wFwd').onclick = () => send({ t: 'forward' });
    $('#wReload').onclick = () => send({ t: state.loading ? 'stop' : 'reload' });
    $('#wForm').onsubmit = (e) => { e.preventDefault(); go($('#wAddr').value); $('#wAddr').blur(); };
    $('#wAddr').addEventListener('focus', () => $('#wAddr').select());
    $('#wAddr').addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('#wAddr').value = state.url; $('#wAddr').blur(); } });
    $('#wFoundInfo').onclick = () => { if (finds.length || ytId()) toggleList(); };
    $('#wPlay').onclick = () => { const b = best(); if (ytId() && (!b || b.short || b.ad)) playYouTube(); else if (b) pick(b.id); };
    $('#wKeys').onclick = () => focusTrap();
    bindInput();
    new ResizeObserver(() => { clearTimeout(roT); roT = setTimeout(sendSize, 200); }).observe($('#wBody'));
    document.addEventListener('keydown', (e) => { if (opened && e.key === 'Escape' && document.activeElement !== $('#wScreen')) close(); });
  }

  function measure() {
    const r = $('#wBody').getBoundingClientRect();
    return { w: Math.max(240, Math.round(r.width)), h: Math.max(200, Math.round(r.height)), dpr: Math.min(window.devicePixelRatio || 1, TOUCH ? 1.75 : 1.5) };
  }

  function open(url) {
    if (!opts) return;
    const el = $('#webwin');
    el.hidden = false; el.classList.remove('closing');
    opened = true;
    if (url) queuedUrl = url;
    if (ws && ws.readyState <= 1) { if (ws.readyState === 1 && queuedUrl) { send({ t: 'go', url: queuedUrl }); queuedUrl = null; } return; }
    setMsg('Opening the web browser…');
    requestAnimationFrame(connect);
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const sock = new WebSocket(`${proto}://${location.host}/webws?room=${encodeURIComponent(opts.room())}&cid=${encodeURIComponent(opts.cid())}`);
    sock.binaryType = 'blob';
    ws = sock;
    sock.onopen = () => {
      vp = measure();
      send({ t: 'open', ...vp, mobile: TOUCH });
      sizeCanvas();
    };
    sock.onmessage = (e) => {
      if (typeof e.data !== 'string') return draw(e.data);
      let m; try { m = JSON.parse(e.data); } catch { return; }
      onMsg(m);
    };
    sock.onclose = (e) => {
      if (sock !== ws) return;
      ws = null;
      if (e.code === 4001) { setMsg('Join the room again to use the web window.'); return; }
      if (opened) { setMsg('Reconnecting…'); setTimeout(() => { if (opened && !ws) connect(); }, 1200); }
    };
  }

  function onMsg(m) {
    switch (m.t) {
      case 'starting': if (m.fresh) setMsg('Opening the web browser…'); break;
      case 'ready':
        setMsg(null);
        if (queuedUrl) { send({ t: 'go', url: queuedUrl }); queuedUrl = null; }
        if (!TOUCH) $('#wScreen').focus();
        break;
      case 'state':
        state = m;
        if (document.activeElement !== $('#wAddr')) $('#wAddr').value = prettyUrl(m.url);
        $('#wBack').disabled = !m.canBack;
        $('#wFwd').disabled = !m.canFwd;
        $('#webwin').classList.toggle('loading', !!m.loading);
        $('#wHome').hidden = !!(m.url && m.url !== 'about:blank');
        renderFound();
        break;
      case 'finds': finds = m.items || []; renderFound(); if (listOpen) renderList(); break;
      case 'focus': if (m.on && TOUCH) focusTrap(); break;
      case 'popup': opts.toast('Blocked a pop-up'); break;
      case 'error': opts.toast(m.error || 'Something went wrong'); if (!state.url) setMsg(m.error); break;
      case 'picked':
        if (m.req !== pickReq) return;
        picking = false; renderFound();
        opts.onPick(m.rid);
        close();
        break;
      case 'pickFailed':
        if (m.req !== pickReq) return;
        picking = false; renderFound();
        opts.toast(m.error || 'That video didn’t open. Try another one.');
        break;
    }
  }

  function setMsg(t) {
    $('#wMsg').hidden = !t;
    if (t) $('#wMsgText').textContent = t;
    $('#wMsg').classList.toggle('busy', !!t && /…$/.test(t));
  }

  const prettyUrl = (u) => (!u || u === 'about:blank' ? '' : u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''));

  function go(text) {
    const v = String(text || '').trim();
    if (!v) return;
    $('#wHome').hidden = true;
    if (ws && ws.readyState === 1) send({ t: 'go', url: v });
    else { queuedUrl = v; if (!ws && opened) connect(); }
  }

  function close() {
    if (!opened) return;
    opened = false;
    listOpen = false; $('#wList').hidden = true; $('#webwin').classList.remove('list-open');
    const el = $('#webwin');
    el.classList.add('closing');
    setTimeout(() => { el.hidden = true; el.classList.remove('closing'); }, 160);
    const s = ws; ws = null;
    try { s?.close(); } catch {}
    $('#wKeyTrap').blur();
  }

  // ---------------- the picture ----------------
  function sizeCanvas() {
    const c = $('#wScreen');
    const r = $('#wBody').getBoundingClientRect();
    const d = vp ? vp.dpr : 1;
    c.width = Math.round(r.width * d); c.height = Math.round(r.height * d);
  }
  function sendSize() {
    if (!opened || !ws || ws.readyState !== 1) return;
    const n = measure();
    if (vp && n.w === vp.w && n.h === vp.h && n.dpr === vp.dpr) return;
    vp = n;
    sizeCanvas();
    send({ t: 'size', ...vp });
  }
  // Newest picture wins: if one is still being decoded, the next waits and older ones are dropped.
  function draw(blob) {
    if (frameBusy) { pending = blob; return; }
    frameBusy = true;
    createImageBitmap(blob).then((bmp) => {
      const c = $('#wScreen');
      const g = c.getContext('2d');
      g.drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close();
    }).catch(() => {}).finally(() => {
      frameBusy = false;
      if (pending) { const p = pending; pending = null; draw(p); }
    });
  }

  // ---------------- input ----------------
  function pt(e) {
    const r = $('#wScreen').getBoundingClientRect();
    const sx = vp ? vp.w / r.width : 1, sy = vp ? vp.h / r.height : 1;
    return { x: Math.round((e.clientX - r.left) * sx), y: Math.round((e.clientY - r.top) * sy) };
  }
  const mods = (e) => ({ alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey });
  const BTN = ['left', 'middle', 'right'];

  function bindInput() {
    const c = $('#wScreen');
    let moveRaf = 0, lastMove = null, down = 0;
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') return;
      e.preventDefault();
      c.focus();
      down |= 1 << e.button;
      send({ t: 'mouse', type: 'mousePressed', ...pt(e), button: BTN[e.button] || 'left', buttons: down, clicks: e.detail || 1, ...mods(e) });
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      lastMove = { ...pt(e), buttons: down, button: down & 1 ? 'left' : 'none', ...mods(e) };
      if (!moveRaf) moveRaf = requestAnimationFrame(() => { moveRaf = 0; if (lastMove) send({ t: 'mouse', type: 'mouseMoved', ...lastMove }); lastMove = null; });
    });
    const up = (e) => {
      if (e.pointerType === 'touch') return;
      down &= ~(1 << e.button);
      send({ t: 'mouse', type: 'mouseReleased', ...pt(e), button: BTN[e.button] || 'left', buttons: down, clicks: e.detail || 1, ...mods(e) });
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1;
      send({ t: 'wheel', ...pt(e), dx: e.deltaX * k, dy: e.deltaY * k, ...mods(e) });
    }, { passive: false });

    // touch: passed on as touches, so the page scrolls and taps like on a phone
    let touchRaf = 0, lastTouches = null;
    const points = (e) => [...e.touches].map((t) => ({ ...pt(t), id: t.identifier }));
    c.addEventListener('touchstart', (e) => { e.preventDefault(); send({ t: 'touch', type: 'touchStart', points: points(e) }); }, { passive: false });
    c.addEventListener('touchmove', (e) => {
      e.preventDefault();
      lastTouches = points(e);
      if (!touchRaf) touchRaf = requestAnimationFrame(() => { touchRaf = 0; if (lastTouches) send({ t: 'touch', type: 'touchMove', points: lastTouches }); lastTouches = null; });
    }, { passive: false });
    const tend = (e) => {
      e.preventDefault();
      if (lastTouches) { send({ t: 'touch', type: 'touchMove', points: lastTouches }); lastTouches = null; }
      send({ t: 'touch', type: e.type === 'touchcancel' ? 'touchCancel' : 'touchEnd', points: points(e) });
    };
    c.addEventListener('touchend', tend, { passive: false });
    c.addEventListener('touchcancel', tend, { passive: false });

    // keyboard (computers): keys typed while the page has focus go to the page
    c.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && /^[vcx]$/i.test(e.key)) return; // copy/paste go through the paste event
      if (e.key === 'F5') { e.preventDefault(); send({ t: 'reload' }); return; }
      if (e.key === 'Tab' || e.key.length === 1 || /^(Enter|Backspace|Delete|Arrow|Home|End|Page|Escape|Space)/.test(e.key)) e.preventDefault();
      send({ t: 'key', type: 'keyDown', key: e.key, code: e.code, keyCode: e.keyCode, text: keyText(e), ...mods(e) });
    });
    c.addEventListener('keyup', (e) => send({ t: 'key', type: 'keyUp', key: e.key, code: e.code, keyCode: e.keyCode, ...mods(e) }));
    c.addEventListener('paste', (e) => { e.preventDefault(); const t = e.clipboardData?.getData('text'); if (t) send({ t: 'text', text: t }); });

    // phones: an invisible text box brings up the keyboard; what's typed goes to the page
    const trap = $('#wKeyTrap');
    let sent = '', composing = false;
    trap.addEventListener('compositionstart', () => { composing = true; });
    trap.addEventListener('compositionend', () => { composing = false; flush(); });
    trap.addEventListener('input', () => { if (!composing) flush(); });
    trap.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); flush(); key('Enter', 13, '\r'); trap.value = ''; sent = ''; }
      else if (e.key === 'Backspace' && !trap.value) { e.preventDefault(); key('Backspace', 8); }
    });
    trap.addEventListener('blur', () => { trap.value = ''; sent = ''; });
    function flush() {
      const v = trap.value;
      let i = 0;
      while (i < v.length && i < sent.length && v[i] === sent[i]) i++;
      for (let k = sent.length; k > i; k--) key('Backspace', 8);
      if (v.length > i) send({ t: 'text', text: v.slice(i) });
      sent = v;
    }
    function key(k, code, text) {
      send({ t: 'key', type: 'keyDown', key: k, code: k, keyCode: code, text: text || '' });
      send({ t: 'key', type: 'keyUp', key: k, code: k, keyCode: code });
    }
  }
  function keyText(e) {
    if (e.ctrlKey || e.metaKey) return '';
    if (e.key === 'Enter') return '\r';
    return e.key.length === 1 ? e.key : '';
  }
  function focusTrap() { const t = $('#wKeyTrap'); t.value = ''; t.focus({ preventScroll: true }); }

  // ---------------- found videos ----------------
  function ytId() {
    const u = state.url || '';
    const m = u.match(/^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
    return m ? m[1] : null;
  }
  const best = () => finds.find((f) => !f.ad) || null;

  function renderFound() {
    const b = best();
    const yt = ytId();
    const title = $('#wFoundTitle'), sub = $('#wFoundSub');
    const real = finds.filter((f) => !f.ad);
    $('#webwin').classList.toggle('has-find', !!(b || yt));
    if (yt && (!b || b.short)) {
      title.textContent = 'YouTube video';
      sub.textContent = 'Plays with the YouTube player';
    } else if (b) {
      title.textContent = real.length > 1 ? `${real.length} videos found` : 'Video found';
      sub.textContent = [b.label, b.duration ? fmt(b.duration) : '', b.playing ? 'playing on the page' : ''].filter(Boolean).join(' · ');
    } else {
      title.textContent = state.loading ? 'Loading the page…' : 'Looking for videos';
      sub.textContent = 'Start the video on the page and it shows up here';
    }
    const play = $('#wPlay');
    play.hidden = !(b || yt);
    play.disabled = picking;
    play.textContent = picking ? 'Opening…' : 'Play for everyone';
  }

  function toggleList() {
    listOpen = !listOpen;
    $('#wList').hidden = !listOpen;
    $('#webwin').classList.toggle('list-open', listOpen);
    if (listOpen) renderList();
  }
  function renderList() {
    const l = $('#wList');
    l.innerHTML = '';
    const yt = ytId();
    if (yt) {
      const b = row('YouTube video', 'Plays with the YouTube player', false);
      b.onclick = playYouTube;
      l.append(b);
    }
    finds.forEach((f) => {
      const sub = [f.duration ? fmt(f.duration) : '', f.playing ? 'playing on the page' : '', f.ad ? 'looks like an ad' : f.short ? 'short clip' : ''].filter(Boolean).join(' · ');
      const b = row(f.label, sub, f.ad);
      b.onclick = () => pick(f.id);
      l.append(b);
    });
    if (!l.children.length) l.innerHTML = '<p class="wl-empty">No videos yet. Start the video on the page.</p>';
  }
  function row(title, sub, dim) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'wl-item' + (dim ? ' dim' : '');
    const t = document.createElement('b'); t.textContent = title;
    const s = document.createElement('small'); s.textContent = sub;
    const g = document.createElement('span'); g.className = 'wl-go'; g.textContent = 'Play';
    const tx = document.createElement('span'); tx.className = 'wl-text'; tx.append(t, s);
    b.append(tx, g);
    return b;
  }

  function pick(id) {
    if (picking) return;
    picking = true; renderFound();
    pickReq++;
    send({ t: 'pick', id, req: pickReq });
    const mine = pickReq;
    setTimeout(() => { if (picking && pickReq === mine) { picking = false; renderFound(); opts.toast('That video took too long to open. Try again.'); } }, 25000);
  }
  function playYouTube() {
    const id = ytId();
    if (!id) return;
    opts.onYouTube(id, state.url);
    close();
  }

  window.WebWin = { init, open, close, isOpen: () => opened };
})();
