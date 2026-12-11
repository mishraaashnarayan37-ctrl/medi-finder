// Dawakhana service worker: shows alerts and opens the right page when one is tapped.
// It doesn't cache app files or intercept requests.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// New-enquiry alert for a pharmacy phone (sent by the server, works even when Dawakhana is closed)
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Dawakhana', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'New Dawakhana enquiry', {
    body: d.body || 'Tap to reply.',
    tag: d.tag || 'mf-enquiry',
    renotify: true,
    requireInteraction: true,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    vibrate: [300, 150, 300, 150, 500],
    data: { kind: 'enquiry' },
  }).then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .then((wins) => wins.forEach((w) => w.postMessage({ type: 'mf-push' }))));
});

async function portalUrl() {
  try {
    const res = await (await caches.open('mf')).match('/__mf/portal-url');
    return res ? await res.text() : null;
  } catch { return null; }
}

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const data = e.notification.data || {};
    const url = data.kind === 'enquiry' ? (await portalUrl()) || '/' : data.url || '/';
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const match = data.kind === 'enquiry' ? wins.find((w) => w.url.includes('/#/p/')) : wins.find((w) => w.url === url);
    if (match) return match.focus();
    return self.clients.openWindow(url);
  })());
});
