/* Verified, cache-first engine asset loader.
 *
 * Flow for a build (lite by default, full only when the user picks it):
 *   1. Look in Cache Storage under the versioned engine cache. Every hit is
 *      re-checked for exact byte length + SHA-256; corrupt entries are dropped
 *      and re-downloaded. A complete valid cache hit needs no network at all.
 *   2. On a miss, fetch each file from the pinned HTTPS CDN first, then the
 *      same-origin local copy as fallback. Responses are streamed for real
 *      progress, capped at the expected byte length, verified for length and
 *      SHA-256, and only then written to Cache Storage. Partial or corrupt
 *      downloads are never cached and never replace a valid entry.
 *   3. Return Blob URLs for the worker so the Web Worker cannot pull a
 *      different or unverified build behind the loader's back.
 *
 * Concurrent loads of the same build share one in-flight promise; callers can
 * cancel through their AbortSignal and no partial bytes are left behind.
 * Only caches whose name starts with ENGINE_CACHE_PREFIX are ever pruned;
 * application caches, localStorage and saved positions are untouched.
 */
import {
  ENGINE_CACHE_NAME,
  ENGINE_CACHE_PREFIX,
  ENGINE_VERSION,
  getEngineBuild,
  totalBuildBytes,
} from "./engine-assets.js";

const CONNECT_TIMEOUT_MS = 12000;
const STALL_TIMEOUT_MS = 20000;
const PROGRESS_INTERVAL_MS = 80;

const inflight = new Map();

function abortError(code = "cancelled", message) {
  const err = new Error(message || code);
  err.code = code;
  err.name = "AbortError";
  return err;
}

export function isAbortError(err) {
  return !!(err && (err.code === "cancelled" || err.name === "AbortError"));
}

function toHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/* Pure-JS SHA-256 fallback for contexts without crypto.subtle (for example
 * an insecure http:// origin). The digest is identical to Web Crypto's. */
function sha256Fallback(buffer) {
  const bytes = new Uint8Array(buffer);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const data = new Uint8Array(paddedLen);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  let out = "";
  for (let i = 0; i < 8; i++) out += h[i].toString(16).padStart(8, "0");
  return out;
}

export async function sha256Hex(buffer, cryptoImpl = globalThis.crypto) {
  if (cryptoImpl && cryptoImpl.subtle && typeof cryptoImpl.subtle.digest === "function") {
    try {
      const digest = await cryptoImpl.subtle.digest("SHA-256", buffer);
      return toHex(digest);
    } catch (_) { /* fall through to the pure-JS implementation */ }
  }
  return sha256Fallback(buffer);
}

function formatBytesPerSecond(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return null;
  if (bps >= 1048576) return `${(bps / 1048576).toFixed(1)} MB/s`;
  if (bps >= 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 1) return "<1s";
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.ceil(seconds % 60);
  return `${m}m ${s}s`;
}

export async function pruneOldEngineCaches({
  keep = ENGINE_CACHE_NAME,
  caches: cachesApi = globalThis.caches,
} = {}) {
  if (!cachesApi || typeof cachesApi.keys !== "function" || typeof cachesApi.delete !== "function") return [];
  const removed = [];
  try {
    const keys = await cachesApi.keys();
    for (const key of keys) {
      if (key.startsWith(ENGINE_CACHE_PREFIX) && key !== keep) {
        try {
          if (await cachesApi.delete(key)) removed.push(key);
        } catch (_) { /* another tab may have removed it */ }
      }
    }
  } catch (_) { /* Cache Storage unavailable: loading still works without cache */ }
  return removed;
}

async function openEngineCache(cachesApi) {
  if (!cachesApi || typeof cachesApi.open !== "function") return null;
  try {
    return await cachesApi.open(ENGINE_CACHE_NAME);
  } catch (_) {
    return null;
  }
}

async function readVerifiedFromCache(cache, file, cryptoImpl) {
  if (!cache) return null;
  let response = null;
  try {
    response = await cache.match(file.local, { ignoreVary: true });
  } catch (_) {
    return null;
  }
  if (!response) return null;
  try {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength !== file.bytes) throw new Error("cached size mismatch");
    const hash = await sha256Hex(buffer, cryptoImpl);
    if (hash !== file.sha256) throw new Error("cached sha256 mismatch");
    return { buffer, hash, hashVerified: true, fromCache: true };
  } catch (_) {
    try { await cache.delete(file.local); } catch (__) { /* ignore */ }
    return null;
  }
}

async function downloadSource(file, source, { signal, fetchImpl, cryptoImpl, timeouts, onBytes, onVerify }) {
  if (signal && signal.aborted) throw abortError("cancelled");
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", forwardAbort, { once: true });

  let connectTimer = setTimeout(() => controller.abort(), timeouts.connect);
  let stallTimer = null;
  const armStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), timeouts.stall);
  };

  try {
    const response = await fetchImpl(source.url, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(connectTimer);
    connectTimer = null;
    if (!response || !response.ok) {
      const status = response ? response.status : "network";
      throw Object.assign(new Error(`HTTP ${status}`), { code: "download-failed" });
    }

    const chunks = [];
    let loaded = 0;
    const reader = response.body && typeof response.body.getReader === "function"
      ? response.body.getReader()
      : null;
    armStall();

    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        loaded += chunk.byteLength;
        if (loaded > file.bytes) {
          try { await reader.cancel(); } catch (_) { /* ignore */ }
          throw Object.assign(new Error(`response larger than ${file.bytes} bytes`), { code: "integrity-mismatch" });
        }
        chunks.push(chunk);
        onBytes(chunk.byteLength);
        armStall();
      }
    } else {
      const buffer = new Uint8Array(await response.arrayBuffer());
      loaded = buffer.byteLength;
      if (loaded > file.bytes) {
        throw Object.assign(new Error(`response larger than ${file.bytes} bytes`), { code: "integrity-mismatch" });
      }
      chunks.push(buffer);
      onBytes(loaded);
    }

    clearTimeout(stallTimer);
    stallTimer = null;
    if (loaded !== file.bytes) {
      throw Object.assign(new Error(`expected ${file.bytes} bytes, got ${loaded}`), { code: "integrity-mismatch" });
    }

    const bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (typeof onVerify === "function") onVerify();
    const hash = await sha256Hex(bytes.buffer, cryptoImpl);
    if (hash !== file.sha256) {
      throw Object.assign(new Error(`SHA-256 mismatch for ${file.name}`), { code: "integrity-mismatch" });
    }
    return {
      buffer: bytes.buffer,
      hash,
      hashVerified: true,
      source: source.kind || (source.url === file.local ? "local" : "cdn"),
    };
  } catch (err) {
    if (signal && signal.aborted) throw abortError("cancelled");
    if (err && err.code === "integrity-mismatch") throw err;
    const aborted = err && err.name === "AbortError";
    throw Object.assign(new Error(err && err.message ? err.message : "download failed"), {
      code: aborted ? "timeout" : "download-failed",
    });
  } finally {
    if (connectTimer) clearTimeout(connectTimer);
    if (stallTimer) clearTimeout(stallTimer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
    controller.abort();
  }
}

function materialize(build, results, fromCache) {
  const script = results.script;
  const wasm = results.wasm;
  if (!script || !wasm) throw Object.assign(new Error("Incomplete engine build"), { code: "integrity-mismatch" });

  const scriptMeta = { source: script.fromCache ? "cache" : script.source, fromCache: script.fromCache, hashVerified: script.hashVerified };
  const wasmMeta = { source: wasm.fromCache ? "cache" : wasm.source, fromCache: wasm.fromCache, hashVerified: wasm.hashVerified };
  const scriptBlob = new Blob([script.buffer], { type: "text/javascript" });
  const wasmBlob = new Blob([wasm.buffer], { type: "application/wasm" });
  script.buffer = null;
  wasm.buffer = null;
  const scriptUrl = URL.createObjectURL(scriptBlob);
  const wasmUrl = URL.createObjectURL(wasmBlob);
  let revoked = false;
  return {
    engine: build.id,
    buildId: build.id,
    version: ENGINE_VERSION,
    scriptUrl,
    wasmUrl,
    fromCache: !!fromCache,
    sources: { script: scriptMeta, wasm: wasmMeta },
    hashVerified: !!(script.hashVerified && wasm.hashVerified),
    revoke() {
      if (revoked) return;
      revoked = true;
      try { URL.revokeObjectURL(scriptUrl); } catch (_) { /* ignore */ }
      try { URL.revokeObjectURL(wasmUrl); } catch (_) { /* ignore */ }
    },
  };
}

async function runLoad(build, signal, options) {
  const cachesApi = options.caches !== undefined ? options.caches : globalThis.caches;
  const fetchImpl = options.fetch || ((...args) => globalThis.fetch(...args));
  const cryptoImpl = options.crypto !== undefined ? options.crypto : globalThis.crypto;
  const timeouts = {
    connect: Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : CONNECT_TIMEOUT_MS,
    stall: Number(options.stallTimeoutMs) > 0 ? Number(options.stallTimeoutMs) : STALL_TIMEOUT_MS,
  };
  const total = totalBuildBytes(build);
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
  let lastEmit = 0;
  let lastLoaded = 0;
  let lastTime = Date.now();
  let started = Date.now();
  let downloaded = 0;

  const emit = (phase, loaded, { force = false, speed = false, extra = {} } = {}) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < PROGRESS_INTERVAL_MS) return;
    lastEmit = now;
    const percent = total > 0 ? Math.min(100, Math.max(0, (loaded / total) * 100)) : 0;
    let speedText = null;
    let etaText = null;
    if (speed && downloaded > 0 && now > started) {
      const elapsedSec = Math.max(0.001, (now - started) / 1000);
      const bps = downloaded / elapsedSec;
      speedText = formatBytesPerSecond(bps);
      const remaining = Math.max(0, total - loaded);
      if (bps > 0) etaText = formatEta(remaining / bps);
    }
    try {
      onProgress({
        engine: build.id,
        phase,
        percent,
        loaded,
        total,
        speedText,
        etaText,
        ...extra,
      });
    } catch (_) { /* progress listeners must not break loading */ }
  };

  await pruneOldEngineCaches({ caches: cachesApi, keep: ENGINE_CACHE_NAME });
  const cache = await openEngineCache(cachesApi);
  const results = {};
  const cacheErrors = [];
  let cachedBytes = 0;
  let allCached = true;

  for (const file of build.files) {
    const hit = await readVerifiedFromCache(cache, file, cryptoImpl);
    if (hit) {
      results[file.role] = hit;
      cachedBytes += file.bytes;
    } else {
      allCached = false;
    }
  }

  if (allCached) {
    emit("cached", total, { force: true, extra: { fromCache: true } });
    const cached = materialize(build, results, true);
    cached.cacheErrors = cacheErrors;
    return cached;
  }

  let loaded = cachedBytes;
  started = Date.now();
  lastTime = started;
  lastLoaded = loaded;
  emit("downloading", loaded, { force: true });

  for (const file of build.files) {
    if (results[file.role]) continue;
    const sources = typeof options.sources === "function"
      ? options.sources(file, build)
      : [
          { url: file.cdn, kind: "cdn" },
          { url: file.local, kind: "local" },
        ];
    let lastErr = null;
    let downloadedFile = null;

    for (const source of sources) {
      if (signal.aborted) throw abortError("cancelled");
      let attemptBytes = 0;
      try {
        downloadedFile = await downloadSource(file, source, {
          signal,
          fetchImpl,
          cryptoImpl,
          timeouts,
          onBytes: (n) => {
            attemptBytes += n;
            downloaded += n;
            loaded += n;
            lastLoaded = loaded;
            lastTime = Date.now();
            emit("downloading", loaded, { speed: true });
          },
          onVerify: () => {
            emit("verifying", total, { force: true });
          },
        });
        lastErr = null;
        break;
      } catch (err) {
        if (isAbortError(err)) throw abortError("cancelled");
        lastErr = err;
        loaded -= attemptBytes;
        downloaded -= attemptBytes;
        downloadedFile = null;
      }
    }

    if (!downloadedFile) {
      throw Object.assign(
        new Error(`Could not load ${file.name}: ${lastErr ? lastErr.message : "all sources failed"}`),
        { code: lastErr && lastErr.code ? lastErr.code : "download-failed", file: file.name }
      );
    }

    results[file.role] = {
      buffer: downloadedFile.buffer,
      hash: downloadedFile.hash,
      hashVerified: downloadedFile.hashVerified,
      fromCache: false,
      source: downloadedFile.source,
    };

    if (cache) {
      const contentType = file.role === "wasm" ? "application/wasm" : "text/javascript";
      try {
        const body = new Blob([results[file.role].buffer], { type: contentType });
        await cache.put(file.local, new Response(body, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "X-Midnight-Engine-Version": ENGINE_VERSION,
            "X-Midnight-Engine-Build": build.id,
            "X-Midnight-Engine-Sha256": file.sha256,
            "X-Midnight-Engine-Bytes": String(file.bytes),
          },
        }));
      } catch (err) {
        /* Storage full or denied: the verified bytes still load this session,
           the previous intact cache entry (if any) is left untouched, and the
           failure is surfaced instead of being swallowed. */
        const info = {
          file: file.name,
          code: err && err.name === "QuotaExceededError" ? "quota-exceeded" : "cache-write-failed",
          message: err && err.message ? err.message : String(err),
        };
        cacheErrors.push(info);
        emit("cache-warning", total, { force: true, extra: { cacheError: info } });
        if (typeof options.onCacheError === "function") {
          try { options.onCacheError(info); } catch (_) { /* listener errors must not break loading */ }
        }
        try { console.warn("[Midnight Board] could not cache engine asset:", info.message); } catch (_) { /* ignore */ }
      }
    }
  }

  emit("downloading", total, { force: true, speed: false });
  const loadedResult = materialize(build, results, false);
  loadedResult.cacheErrors = cacheErrors;
  return loadedResult;
}

export function cancelEngineLoad(buildId) {
  const id = buildId || Array.from(inflight.keys())[0];
  if (!id) return false;
  const entry = inflight.get(id);
  if (!entry) return false;
  try { entry.controller.abort(); } catch (_) { /* ignore */ }
  return true;
}

export function loadEngineBuild(buildId, options = {}) {
  const build = getEngineBuild(buildId);
  if (!build) {
    return Promise.reject(Object.assign(new Error(`Unknown engine build: ${buildId}`), { code: "unknown-engine" }));
  }
  const signal = options.signal || null;
  if (signal && signal.aborted) return Promise.reject(abortError("cancelled"));

  let entry = inflight.get(buildId);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, subscribers: new Set() };
    inflight.set(buildId, entry);
    entry.promise = runLoad(build, controller.signal, options)
      .finally(() => {
        if (inflight.get(buildId) === entry) inflight.delete(buildId);
      });
    entry.promise.then(
      (value) => {
        /* Everyone cancelled in the narrow window between verification and
           resolution: release the blob URLs instead of leaking them. */
        if (entry.subscribers.size === 0) {
          try { value.revoke(); } catch (_) { /* ignore */ }
        }
      },
      () => {}
    );
  }

  const subscriber = {};
  entry.subscribers.add(subscriber);
  return new Promise((resolve, reject) => {
    let settled = false;
    const release = () => {
      entry.subscribers.delete(subscriber);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      release();
      /* Only cancel the shared download when no other caller still needs it. */
      if (entry.subscribers.size === 0) {
        try { entry.controller.abort(); } catch (_) { /* ignore */ }
      }
      reject(abortError("cancelled"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        release();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        release();
        reject(err);
      }
    );
  });
}
