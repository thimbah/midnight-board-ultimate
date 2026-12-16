/*
 * Service worker: keeps the Stockfish WASM builds (loader script + wasm) in the
 * Cache Storage API after the first download, so returning users start the
 * engine from disk instead of re-downloading tens of megabytes every visit.
 * Only engine assets under assets/engine/ and assets/engines/ are cached;
 * every other request follows normal network behaviour.
 */
const CACHE_NAME = "midnight-engine-v1";
const ENGINE_PATH = /\/assets\/engines?\//;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    const stale = names.filter((name) => name.startsWith("midnight-engine-") && name !== CACHE_NAME);
    await Promise.all(stale.map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || request.headers.has("range")) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !ENGINE_PATH.test(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(request, { ignoreVary: true });
    if (hit) return hit;
    const response = await fetch(request);
    if (response && response.ok && response.status === 200) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  })());
});
