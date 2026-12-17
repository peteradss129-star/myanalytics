// Served as /sw.js when the app is switched off (PWA=off): removes the worker and its cache from
// every browser that installed it, at the browser's next update check.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('vasera-')) await caches.delete(k);
    await self.registration.unregister();
  })());
});
