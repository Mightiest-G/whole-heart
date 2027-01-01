/* Whole Heart service worker — FIX-ALL21 (v17).
   Shell: precached, protected from pruning; uncached offline images
   get an SVG placeholder; offline JS/CSS always resolves a real 504
   (never respondWith(undefined)) for the boot watchdog.
   FIX-ALL11 cache policy (was: images over 1.5 MB and ALL audio were
   network-only, so the big interact scene strips placeholdered and
   music/SFX went silent offline even after being played):
   - Images: visited files up to 4.5 MB cache (the largest interact
     strip is ~3.9 MB); runtime cache capped at 80 entries / ~40 MB,
     oldest evicted first, shell protected. Unvisited scenes still
     need network — this is a repeat-visit cache, not a full download.
   - Audio: visited .mp3/.ogg/.wav cache in a SEPARATE cache (so BGM
     cannot evict scene art or vice versa), 24 entries / ~18 MB,
     single files up to 4.5 MB (the opening track is ~3.3 MB). Range
     requests answer a real 206 slice of the cached full file; a
     network 206 partial is returned but never stored.
   Every cache write+prune is serialized through one chain inside
   waitUntil; a quota error prunes half the cache and retries once.
   HTML/JS/CSS stay network-first so a new deploy is never stuck
   behind a stale shell; video/cross-origin never cache. */
const C = 'whole-heart-v17'; // FIX-ALL21: drop v16 so the old shell cannot linger
const AUDIO_CACHE = 'whole-heart-audio-v1';
const MAX_RUNTIME = 80;
const MAX_RUNTIME_BYTES = 40 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4.5 * 1024 * 1024;
const MAX_AUDIO = 24;
const MAX_AUDIO_BYTES = 18 * 1024 * 1024;
const MAX_AUDIO_FILE_BYTES = 4.5 * 1024 * 1024;
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon.webp',
  './assets/game.css', './assets/game-ui3.js', './assets/playground-fake-Z6XguAN4.js'];
const SHELL_URLS = new Set(SHELL.map(p => new URL(p, self.location.href).href));
const CACHEABLE = /\.(?:webp|png|jpg|jpeg|gif|svg|css|js|webmanifest)$/i;
const NETWORK_FIRST = /(?:\.html|\.js|\.css|\.webmanifest)$/i;
const IMAGE = /\.(?:webp|png|jpg|jpeg|gif|svg)$/i;
const AUDIO = /\.(?:mp3|ogg|wav)$/i;
const PLACEHOLDER = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">' +
  '<rect width="100%" height="100%" fill="#0f172a"/>' +
  '<text x="50%" y="48%" fill="#fda4af" font-family="sans-serif" font-size="28" font-weight="700" text-anchor="middle">Whole Heart</text>' +
  '<text x="50%" y="56%" fill="#94a3b8" font-family="sans-serif" font-size="20" text-anchor="middle">image unavailable offline</text></svg>';

async function prune(cache, checkBytes, maxCount = MAX_RUNTIME, maxBytes = MAX_RUNTIME_BYTES, protectShell = true) {
  const keys = await cache.keys();
  let runtime = protectShell ? keys.filter(req => !SHELL_URLS.has(req.url)) : [...keys];
  while (runtime.length > maxCount) {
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
  while (total > maxBytes && i < runtime.length) {
    await cache.delete(runtime[i]);
    total -= sizes[i];
    i++;
  }
}

/* Serialized cache writes: one chain, so concurrent image preloads
   prune against the real cache state instead of racing each other. */
let writeChain = Promise.resolve();
function cachePut(req, response, isImage, cacheName = C, maxFileBytes = MAX_IMAGE_BYTES) {
  const job = writeChain.then(async () => {
    if (isImage) {
      const len = Number(response.headers.get('content-length') || 0);
      if (len > maxFileBytes) return; /* oversize file: network-only */
      if (!len) {
        try {
          if ((await response.clone().blob()).size > maxFileBytes) return;
        } catch (e) { return; }
      }
    }
    const cache = await caches.open(cacheName);
    const retryCopy = response.clone();
    try {
      await cache.put(req, response);
    } catch (e) {
      /* Quota: drop the oldest half of the cache, retry once. */
      const keys = await cache.keys();
      const runtime = cacheName === C ? keys.filter(r => !SHELL_URLS.has(r.url)) : keys;
      for (let i = 0; i < Math.ceil(runtime.length / 2); i++) {
        await cache.delete(runtime[i]);
      }
      try { await cache.put(req, retryCopy); } catch (e2) { return; }
    }
    const keys = await cache.keys();
    if (cacheName === AUDIO_CACHE) {
      await prune(cache, keys.length > 12, MAX_AUDIO, MAX_AUDIO_BYTES, false);
    } else {
      const runtimeCount = keys.filter(r => !SHELL_URLS.has(r.url)).length;
      await prune(cache, runtimeCount > 48);
    }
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
      .then(ks => Promise.all(ks.filter(k => k !== C && k !== AUDIO_CACHE).map(k => caches.delete(k))))
      .then(() => caches.open(C)).then(c => prune(c, true))
      .then(() => caches.open(AUDIO_CACHE))
      .then(c => prune(c, true, MAX_AUDIO, MAX_AUDIO_BYTES, false))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (AUDIO.test(url.pathname)) {
    /* FIX-ALL11: cache-first audio with real Range slices. */
    e.respondWith((async () => {
      const cache = await caches.open(AUDIO_CACHE);
      const hit = await cache.match(req, { ignoreSearch: true });
      const range = req.headers.get('range');
      if (hit && range) {
        const blob = await hit.blob();
        const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (m && (m[1] || m[2])) {
          const start = m[1] ? Number(m[1]) : Math.max(0, blob.size - Number(m[2]));
          let end = m[1] && m[2] ? Math.min(Number(m[2]), blob.size - 1) : blob.size - 1;
          if (start >= blob.size) {
            return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${blob.size}` } });
          }
          if (end < start) end = start;
          const slice = blob.slice(start, end + 1);
          const headers = new Headers(hit.headers);
          headers.set('Content-Range', `bytes ${start}-${end}/${blob.size}`);
          headers.set('Content-Length', String(slice.size));
          headers.set('Accept-Ranges', 'bytes');
          return new Response(slice, { status: 206, headers });
        }
        return hit;
      }
      if (hit) return hit;
      try {
        const r = await fetch(req);
        if (r.status === 200 && (r.type === 'basic' || r.type === 'default')) {
          e.waitUntil(cachePut(new Request(req.url), r.clone(), true, AUDIO_CACHE, MAX_AUDIO_FILE_BYTES));
        }
        return r; /* 206 partials are returned, never stored */
      } catch (err) {
        return new Response('', { status: 504, statusText: 'Offline' });
      }
    })());
    return;
  }
  if (req.headers.has('range')) return; /* video/other ranges: network only */

  if (req.mode === 'navigate') {
    /* FIX-ALL21: a hanging network or a 404/500 deep link used to
       strand the player on a blank/error page despite a cached
       shell. Race the network against 4s; non-ok or timeout serves
       the cached shell, and the network copy still refreshes it. */
    const network = fetch(req).then(r => {
      if (r.ok) e.waitUntil(cachePut('./index.html', r.clone(), false));
      return r;
    });
    e.waitUntil(network.catch(() => {}));
    e.respondWith((async () => {
      const cached = await caches.match('./index.html') ||
        await caches.match('./');
      try {
        const r = await Promise.race([
          network,
          new Promise(res => setTimeout(() => res(null), 4000))
        ]);
        if (r && (r.ok || !cached)) return r;
        if (cached) return cached;
        if (r) return r;
      } catch (err) { if (cached) return cached; }
      return new Response('<!doctype html><title>Whole Heart</title><p>Offline — reconnect once to finish installing Whole Heart.</p>',
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    })());
    return;
  }

  if (!CACHEABLE.test(url.pathname)) return; /* video/etc: network only */

  if (NETWORK_FIRST.test(url.pathname)) {
    e.respondWith(
      fetch(req).then(r => {
        if (r.ok && (r.type === 'basic' || r.type === 'default')) {
          e.waitUntil(cachePut(req, r.clone(), false));
        }
        return r;
      }).catch(async () =>
        /* Never resolve undefined: an uncached script/style offline
           is a clean 504 the boot watchdog can report and retry. */
        (await caches.match(req)) ||
        (await caches.match(req, { ignoreSearch: true })) ||
        new Response('', { status: 504, statusText: 'Offline' }))
    );
    return;
  }

  /* Images: cache-first, count+byte capped (shell protected), offline
     placeholder for anything never cached. */
  e.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(r => {
      if (r.ok && (r.type === 'basic' || r.type === 'default')) {
        e.waitUntil(cachePut(req, r.clone(), true));
      }
      return r;
    }).catch(() => IMAGE.test(url.pathname)
      ? new Response(PLACEHOLDER, { headers: { 'Content-Type': 'image/svg+xml' } })
      : new Response('', { status: 504, statusText: 'Offline' })))
  );
});
