/* Whole Heart service worker — FIX-ALL6.
   v1 cached every GET forever (~84 MB of images/audio, never pruned).
   v2: precache only the app shell, runtime-cache only same-origin
   images/css/js, cap the cache and prune oldest entries, never cache
   audio/video/range/cross-origin/error responses. HTML/JS/CSS are
   network-first so a new deploy is never stuck behind a stale shell. */
const C = 'whole-heart-v2';
const MAX_ENTRIES = 80;
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.webp',
  './assets/game.css', './assets/game-ui3.js', './assets/playground-fake-Z6XguAN4.js'];
const CACHEABLE = /\.(?:webp|png|jpg|jpeg|gif|svg|css|js|webmanifest)$/i;
const NETWORK_FIRST = /(?:\.html|\.js|\.css|\.webmanifest)$/i;

async function prune(cache) {
  const keys = await cache.keys();
  const excess = keys.length - MAX_ENTRIES;
  for (let i = 0; i < excess; i++) await cache.delete(keys[i]);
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
      }).catch(() => caches.match('./index.html'))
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

  /* Images: cache-first, capped/pruned so the cache cannot grow unbounded. */
  e.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(r => {
      if (r.ok && r.type === 'basic') {
        const cp = r.clone();
        caches.open(C).then(async c => { await c.put(req, cp); await prune(c); });
      }
      return r;
    }))
  );
});
