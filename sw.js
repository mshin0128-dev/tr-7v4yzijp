/* TOEIC リーディング service worker */
const CACHE = 'toeicrd-v2026.12.08c';
const FILES = [
  './index.html',
  './【TOEIC読解】index.html',
  './【TOEIC文章】index.html',
  './questions.json',
  './【TOEIC読解】questions.json',
  './【TOEIC文章】questions.json',
  './glossary.json',
  './【TOEIC読解】glossary.json',
  './【TOEIC文章】glossary.json',
  './sync.js',
  './manifest.webmanifest',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) =>
      Promise.all(FILES.map((u) =>
        fetch(u, { cache: 'reload' })
          .then((r) => { if (r.ok) return c.put(u, r); })
          .catch(() => {})
      ))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => k.startsWith('toeicrd-') && k !== CACHE)
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const hit = await c.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const r = await fetch(req);
      if (r.ok && req.mode !== 'navigate') c.put(req, r.clone());
      return r;
    } catch (err) {
      if (req.mode === 'navigate') {
        return (await c.match('./index.html')) || (await c.match('./【TOEIC読解】index.html')) || (await c.match('./【TOEIC文章】index.html')) || Response.error();
      }
      return Response.error();
    }
  })());
});
