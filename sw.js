/* Whole Heart service worker — FIX-ALL7.
   v2 pruned oldest-first across the WHOLE cache, so after ~80 runtime
   images the precached shell itself (index/game-ui3/css) was evicted
   and offline reload broke. v3: shell entries are protected and never
   pruned; only runtime entries count toward the cap. Uncached images
   requested offline get an SVG placeholder instead of a broken glyph.
   HTML/JS/CSS stay network-first so a new deploy is never stuck
   behind a stale shell; audio/video/range/cross-origin never cache. */
const C = 'whole-heart-v3';
const MAX_RUNTIME = 80;
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.webp',
  './assets/game.css', './assets/game-ui3.js', './assets/playground-fake-Z6XguAN4.js'];
const SHELL_URLS = new Set(SHELL.map(p => new URL(p, self.location.href).href));
const CACHEABLE = /\.(?:webp|png|jpg|jpeg|gif|svg|css|js|webmanifest)$/i;
const NETWORK_FIRST = /(?:\.html|\.js|\.css|\.webmanifest)$/i;
const IMAGE = /\.(?:webp|png|jpg|jpeg|gif|svg)$/i;
const PLACEHOLDER = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">' +
  '<rect width="100%" height="100%" fill="#0f172a"/>' +
  '<text x="50%" y="48%" fill="#fda4af" font-family="sans-serif" font-size="28" font-weight="700" text-anchor="middle">Whole Heart</text>' +
  '<text x="50%" y="56%" fill="#94a3b8" font-family="sans-serif" font-size="20" text-anchor="middle">image unavailable offline</text></svg>';

async function prune(cache) {
  const keys = await cache.keys();
  const runtime = keys.filter(req => !SHELL_URLS.has(req.url));
  const excess = runtime.length - MAX_RUNTIME;
  for (let i = 0; i < excess; i++) await cache.delete(runtime[i]);
}

self.addEventListener('install', e => {
  e.waitUntil(caches.open(C).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k))))
      .then(() => caches.open(C)).then(prune)
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.headers.has('range')) return; /* never cache audio/video ranges */

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then(r => {
        if (r.ok) { const cp = r.clone(); caches.open(C).then(c => c.put('./index.html', cp)); }
        return r;
      }).catch(async () =>
        (await caches.match('./index.html')) ||
        new Response('<!doctype html><title>Whole Heart</title><p>Offline — reconnect once to finish installing Whole Heart.</p>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))
    );
    return;
  }

  if (!CACHEABLE.test(url.pathname)) return; /* audio/video/etc: network only */

  if (NETWORK_FIRST.test(url.pathname)) {
    e.respondWith(
      fetch(req).then(r => {
        if (r.ok && r.type === 'basic') {
          const cp = r.clone();
          caches.open(C).then(async c => { await c.put(req, cp); await prune(c); });
        }
        return r;
      }).catch(() => caches.match(req))
    );
    return;
  }

  /* Images: cache-first, runtime-capped (shell protected), offline
     placeholder for anything never cached. */
  e.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(r => {
      if (r.ok && r.type === 'basic') {
        const cp = r.clone();
        caches.open(C).then(async c => { await c.put(req, cp); await prune(c); });
      }
      return r;
    }).catch(() => IMAGE.test(url.pathname)
      ? new Response(PLACEHOLDER, { headers: { 'Content-Type': 'image/svg+xml' } })
      : new Response('', { status: 504, statusText: 'Offline' })))
  );
});
