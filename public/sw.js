// WatchRoom service worker: only shows Home notifications (no caching, no offline).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch {}
  e.waitUntil(self.registration.showNotification(d.title || 'WatchRoom', {
    body: d.body || '',
    icon: '/logo.png',
    badge: '/favicon.png',
    image: d.image,
    tag: d.tag || 'watchroom',
    renotify: true,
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
