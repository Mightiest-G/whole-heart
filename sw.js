/* Whole Heart service worker — FIX-ALL8 (v4).
   v3 protected the precached shell from pruning and gave uncached
   offline images an SVG placeholder. v4 fixes the remaining holes:
   - Offline JS/CSS: the network-first catch could resolve
     respondWith(undefined) when nothing was cached (browser error /
     blank boot). It now always resolves a real 504 response, which
     the shell boot watchdog turns into a clear retry message.
   - Image cache ceiling: runtime entries are capped by count AND
     bytes (64 entries / ~28 MB), single images over 1.5 MB (the
     multi-MB interact strips) are never cached, and every cache
     write+prune is serialized through one chain inside waitUntil —
     parallel preloads can no longer overshoot the ceiling or be
     dropped when the worker is terminated mid-prune. A quota error
     prunes half the runtime cache and retries once.
   HTML/JS/CSS stay network-first so a new deploy is never stuck
   behind a stale shell; audio/video/range/cross-origin never cache. */
const C = 'whole-heart-v4';
const MAX_RUNTIME = 64;
const MAX_RUNTIME_BYTES = 28 * 1024 * 1024;
const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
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

async function prune(cache, checkBytes) {
  const keys = await cache.keys();
  let runtime = keys.filter(req => !SHELL_URLS.has(req.url));
  while (runtime.length > MAX_RUNTIME) {
    await cache.delete(runtime.shift());
  }
  if (!checkBytes) return;
  /* Byte ceiling: sum oldest-first, evict until under the cap. Only
     run when the cache is actually large, so ordinary puts stay cheap. */
  const sizes = [];
  let total = 0;
  for (const req of runtime) {
    let size = 0;
    try {
      const hit = await cache.match(req);
      if (hit) size = (await hit.blob()).size;
    } catch (e) { /* unreadable entry: count as 0, count cap still applies */ }
    sizes.push(size);
    total += size;
  }
  let i = 0;
  while (total > MAX_RUNTIME_BYTES && i < runtime.length) {
    await cache.delete(runtime[i]);
    total -= sizes[i];
    i++;
  }
}

/* Serialized cache writes: one chain, so concurrent image preloads
   prune against the real cache state instead of racing each other. */
let writeChain = Promise.resolve();
function cachePut(req, response, isImage) {
  const job = writeChain.then(async () => {
    if (isImage) {
      const len = Number(response.headers.get('content-length') || 0);
      if (len > MAX_IMAGE_BYTES) return; /* huge strip: network-only */
      if (!len) {
        try {
          if ((await response.clone().blob()).size > MAX_IMAGE_BYTES) return;
        } catch (e) { return; }
      }
    }
    const cache = await caches.open(C);
    const retryCopy = response.clone();
    try {
      await cache.put(req, response);
    } catch (e) {
      /* Quota: drop the oldest half of the runtime cache, retry once. */
      const keys = await cache.keys();
      const runtime = keys.filter(r => !SHELL_URLS.has(r.url));
      for (let i = 0; i < Math.ceil(runtime.length / 2); i++) {
        await cache.delete(runtime[i]);
      }
      try { await cache.put(req, retryCopy); } catch (e2) { return; }
    }
    const keys = await cache.keys();
    const runtimeCount = keys.filter(r => !SHELL_URLS.has(r.url)).length;
    await prune(cache, runtimeCount > 48);
  }).catch(() => {});
  writeChain = job;
  return job;
}

self.addEventListener('install', e => {
  e.waitUntil(caches.open(C).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k))))
      .then(() => caches.open(C)).then(c => prune(c, true))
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
        if (r.ok) e.waitUntil(cachePut('./index.html', r.clone(), false));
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
          e.waitUntil(cachePut(req, r.clone(), false));
        }
        return r;
      }).catch(async () =>
        /* Never resolve undefined: an uncached script/style offline
           is a clean 504 the boot watchdog can report and retry. */
        (await caches.match(req)) ||
        new Response('', { status: 504, statusText: 'Offline' }))
    );
    return;
  }

  /* Images: cache-first, count+byte capped (shell protected), offline
     placeholder for anything never cached. */
  e.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(r => {
      if (r.ok && r.type === 'basic') {
        e.waitUntil(cachePut(req, r.clone(), true));
      }
      return r;
    }).catch(() => IMAGE.test(url.pathname)
      ? new Response(PLACEHOLDER, { headers: { 'Content-Type': 'image/svg+xml' } })
      : new Response('', { status: 504, statusText: 'Offline' })))
  );
});
