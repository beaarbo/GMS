// The app's service worker: it only shows a "No connection" page when a page can't load.
// Nothing else is cached, so scores, bout lists and screens always come from the server.
const CACHE = 'gms-offline-v1';
const OFFLINE = ['/offline.html', '/styles.css'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(OFFLINE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => caches.match('/offline.html')));
});

// Phone notifications (src/push.js): { title, body, url }, shown as they arrive.
self.addEventListener('push', (event) => {
  let message = {};
  try { message = event.data ? event.data.json() : {}; } catch (error) { message = { title: event.data.text() }; }
  event.waitUntil(self.registration.showNotification(message.title || 'GMS', {
    body: message.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: message.url || '/notifications' },
    tag: message.tag,
  }));
});

// Tapping one opens its page, in an open tab of the site if there is one.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || '/notifications', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((tabs) => {
    const open = tabs.find((tab) => tab.url.startsWith(self.location.origin));
    return open ? open.navigate(url).then((tab) => (tab || open).focus()) : self.clients.openWindow(url);
  }));
});
