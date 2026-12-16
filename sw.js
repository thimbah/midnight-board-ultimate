/*
 * Service worker for Midnight Board.
 *
 * Engine assets are stored by engine-loader.js only after exact size and
 * SHA-256 verification. This worker serves those verified entries cache-first
 * (checking every versioned midnight-engine-* cache), and NEVER writes engine
 * responses it fetched itself: an unverified network copy must not enter the
 * cache. The old "midnight-engine-v1" unverified cache is not touched here;
 * the loader prunes obsolete midnight-engine-* caches on the next load.
 *
 * Other same-origin application files (HTML, CSS, JS modules, data) use a
 * network-first strategy with a runtime cache fallback so a previously
 * visited page can still open offline. Cross-origin requests and /tests/ are
 * left alone. No user data (localStorage, IndexedDB, saved positions) is
 * read, modified or deleted by this worker.
 */
const APP_CACHE = "midnight-app-v2";
const ENGINE_CACHE_PREFIX = "midnight-engine-";
const ENGINE_PATH = /\/assets\/engines\//;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    /* Remove only obsolete app-shell caches; engine caches are versioned and
       pruned by engine-loader.js after a verified load. */
    const names = await caches.keys().catch(() => []);
    const stale = names.filter((name) =>
      (name === "midnight-app-v1" || name === "midnight-engine-v1") && name !== APP_CACHE
    );
    await Promise.all(stale.map((name) => caches.delete(name).catch(() => false)));
    await self.clients.claim();
  })());
});

async function matchEngineCache(request) {
  const names = await caches.keys().catch(() => []);
  for (const name of names) {
    if (!name.startsWith(ENGINE_CACHE_PREFIX)) continue;
    try {
      const cache = await caches.open(name);
      const hit = await cache.match(request, { ignoreVary: true });
      if (hit) return hit;
    } catch (_) { /* ignore unreadable cache */ }
  }
  return null;
}

async function engineRequest(request) {
  const hit = await matchEngineCache(request);
  if (hit) return hit;
  return fetch(request);
}

async function appRequest(request) {
  const cache = await caches.open(APP_CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok && response.status === 200 && response.type === "basic") {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch (err) {
    const hit = await cache.match(request, { ignoreVary: true });
    if (hit) return hit;
    if (request.mode === "navigate") {
      const fallback = await cache.match(new URL("./index.html", self.registration.scope).href);
      if (fallback) return fallback;
    }
    throw err;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || request.headers.has("range")) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (ENGINE_PATH.test(url.pathname)) {
    event.respondWith(engineRequest(request));
    return;
  }
  if (url.pathname.includes("/tests/")) return;
  event.respondWith(appRequest(request));
});
