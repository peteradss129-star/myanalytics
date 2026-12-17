// Vasera app: steps in only when the network is gone. Pages, data and the API always come from the
// server; the one thing kept on the device is the small offline page and the files it needs.
const CACHE = 'vasera-offline-v1';
const OFFLINE = '/offline';
const KEEP = [OFFLINE, '/offline.js', '/logo.svg', '/logo-dark.svg'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(KEEP)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('vasera-') && k !== CACHE) await caches.delete(k);
    // The page request starts while the worker wakes up, so pages are not slowed down.
    if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      try {
        return (await e.preloadResponse) || await fetch(req);
      } catch {
        return (await caches.match(OFFLINE)) || Response.error();
      }
    })());
  } else if (KEEP.includes(url.pathname)) {
    // The offline page's own files: fresh when online, from the device when not.
    e.respondWith(fetch(req).catch(() => caches.match(url.pathname)));
  }
  // Everything else (API, scripts, styles, pictures) is left to the browser as if there were no worker.
});
