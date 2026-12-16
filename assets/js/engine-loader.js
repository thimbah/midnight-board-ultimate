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

export async function sha256Hex(buffer, cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl || !cryptoImpl.subtle || typeof cryptoImpl.subtle.digest !== "function") return null;
  const digest = await cryptoImpl.subtle.digest("SHA-256", buffer);
  return toHex(digest);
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
    if (hash && hash !== file.sha256) throw new Error("cached sha256 mismatch");
    return { buffer, hash: hash || file.sha256, hashVerified: !!hash, fromCache: true };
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
    if (hash && hash !== file.sha256) {
      throw Object.assign(new Error(`SHA-256 mismatch for ${file.name}`), { code: "integrity-mismatch" });
    }
    return {
      buffer: bytes.buffer,
      hash: hash || file.sha256,
      hashVerified: !!hash,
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
    return materialize(build, results, true);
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
      try {
        const contentType = file.role === "wasm" ? "application/wasm" : "text/javascript";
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
      } catch (_) { /* storage full or denied: verified bytes still load */ }
    }
  }

  emit("downloading", total, { force: true, speed: false });
  return materialize(build, results, false);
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
    entry = { controller };
    inflight.set(buildId, entry);
    entry.promise = runLoad(build, controller.signal, options)
      .finally(() => {
        if (inflight.get(buildId) === entry) inflight.delete(buildId);
      });
    entry.promise.catch(() => {});
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      try { entry.controller.abort(); } catch (_) { /* ignore */ }
      reject(abortError("cancelled"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (value) => {
        if (settled) {
          try { value.revoke(); } catch (_) { /* ignore */ }
          return;
        }
        settled = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}
