// MedFinder service worker: only shows alerts and opens the results page when one is tapped.
// It doesn't cache anything or intercept requests.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      const same = wins.find((w) => w.url === url) || wins[0];
      return same ? same.focus() : self.clients.openWindow(url);
    }),
  );
});
