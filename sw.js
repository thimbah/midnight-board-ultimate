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
 * The app shell is precached on install so a first visit can reopen offline;
 * other same-origin application files (HTML, CSS, JS modules, data) use a
 * network-first strategy with a runtime cache fallback. Cross-origin requests
 * and /tests/ are left alone. No user data (localStorage, IndexedDB, saved
 * positions) is read, modified or deleted by this worker.
 */
const APP_CACHE = "midnight-app-v3";
const ENGINE_CACHE_PREFIX = "midnight-engine-";
const ENGINE_PATH = /\/assets\/engines\//;

const APP_SHELL = [
  "./",
  "index.html",
  "guide.html",
  "assets/css/main.css",
  "assets/css/board.css",
  "assets/css/panels.css",
  "assets/chess/chess.js",
  "assets/workers/stockfish-worker.js",
  "assets/js/analysis-controller.js",
  "assets/js/app.js",
  "assets/js/board-view.js",
  "assets/js/chess-service.js",
  "assets/js/engine-assets.js",
  "assets/js/engine-loader.js",
  "assets/js/engine-manager.js",
  "assets/js/evaluation.js",
  "assets/js/i18n.js",
  "assets/js/opening-explorer.js",
  "assets/js/openings-view.js",
  "assets/js/pgn-controller.js",
  "assets/js/pieces.js",
  "assets/js/puzzle-controller.js",
  "assets/js/review.js",
  "assets/js/saved-positions.js",
  "assets/js/search-settings.js",
  "assets/js/storage-manager.js",
  "assets/js/tablebase.js",
  "assets/js/ui.js",
  "data/openings/openings.json",
  "data/puzzles/puzzles.json",
];

function shellUrl(path) {
  return new URL(path, self.registration.scope).href;
}

async function putAppCache(cache, request, response) {
  try {
    await cache.put(request, response);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    try { console.warn("[Midnight Board] app cache write failed:", request.url, message); } catch (_) { /* ignore */ }
    if (err && err.name === "QuotaExceededError") {
      /* Evict only non-shell runtime entries (never the precached shell or
         anything outside this cache), then retry once. */
      try {
        const keep = new Set(APP_SHELL.map((p) => shellUrl(p)));
        const keys = await cache.keys();
        for (const key of keys) {
          if (!keep.has(key.url)) await cache.delete(key).catch(() => false);
        }
        await cache.put(request, response);
      } catch (retryErr) {
        try { console.warn("[Midnight Board] app cache retry failed:", retryErr && retryErr.message ? retryErr.message : String(retryErr)); } catch (_) { /* ignore */ }
      }
    }
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(APP_CACHE);
      await Promise.all(APP_SHELL.map(async (path) => {
        const url = shellUrl(path);
        try {
          const response = await fetch(url, { cache: "reload" });
          if (response && response.ok && response.status === 200) {
            await putAppCache(cache, url, response);
          }
        } catch (_) { /* one unavailable shell file must not block install */ }
      }));
    } catch (_) { /* cache unavailable: runtime caching still works when possible */ }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    /* Remove only obsolete app-shell caches; engine caches are versioned and
       pruned by engine-loader.js after a verified load. */
    const names = await caches.keys().catch(() => []);
    const stale = names.filter((name) =>
      (name === "midnight-app-v1" || name === "midnight-app-v2" || name === "midnight-engine-v1") &&
      name !== APP_CACHE
    );
    await Promise.all(stale.map((name) => caches.delete(name).catch(() => false)));
    await self.clients.claim();
  })());
});

async function matchEngineCache(request) {
  const names = await caches.keys().catch(() => []);
  for (const name of names) {
    if (!name.startsWith(ENGINE_CACHE_PREFIX)) continue;
    if (name === "midnight-engine-v1") continue;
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

async function appRequest(request, event) {
  const cache = await caches.open(APP_CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok && response.status === 200 && response.type === "basic") {
      const copy = response.clone();
      const write = putAppCache(cache, request, copy);
      try { event.waitUntil(write); } catch (_) { /* event already settled */ }
    }
    return response;
  } catch (err) {
    const hit = await cache.match(request, { ignoreVary: true });
    if (hit) return hit;
    if (request.mode === "navigate") {
      const fallback = await cache.match(shellUrl("index.html"));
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
  event.respondWith(appRequest(request, event));
});
