// WatchRoom service worker: only shows Home notifications (no caching, no offline).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// Someone is playing in your Home: the note pops up once, then waits in the notification panel
// until the room is empty. A new song or video updates it there quietly; "end" takes it down.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch {}
  const tag = d.tag || 'watchroom';
  if (d.kind === 'end') {
    e.waitUntil(self.registration.getNotifications({ tag }).then((ns) => ns.forEach((n) => n.close())));
    return;
  }
  e.waitUntil(self.registration.showNotification(d.title || 'WatchRoom', {
    body: d.body || '',
    icon: '/logo.png',
    badge: '/favicon.png',
    image: d.image,
    tag,
    renotify: !d.quiet,
    silent: !!d.quiet,
    actions: [{ action: 'join', title: 'Join' }],
    data: { url: d.url || '/' },
  }));
});

// A click opens the room: an open WatchRoom window goes there, otherwise a new one opens.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const same = wins.find((w) => w.url === url);
    if (same) return same.focus();
    const any = wins.find((w) => 'navigate' in w);
    if (any) { try { await any.focus(); return await any.navigate(url); } catch {} }
    return self.clients.openWindow(url);
  })());
});
