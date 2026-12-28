/* همیشه اول نسخه‌ی تازه از شبکه؛ بدون اینترنت از حافظه */
const CACHE = 'darko-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(CACHE).then(x => x.put(u.pathname, c)); } return r; })
    .catch(() => caches.match(u.pathname).then(r => r || Response.error())));
});
