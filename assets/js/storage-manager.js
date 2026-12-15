/* Namespaced, versioned localStorage wrapper.
 *
 * Guarantees:
 *   · nothing in this module throws into the UI;
 *   · a storage quota or a private-mode failure never loses the session — it
 *     falls back to memory and reports `ok:false` plus the reason;
 *   · data written by earlier versions (mb.v2.*) is migrated on first read;
 *   · an export/import round-trip carries a schema version and is validated
 *     before anything is written. */
const PREFIX = "mb.v3.";
const LEGACY_PREFIXES = ["mb.v2."];
const SCHEMA = 3;
const memory = new Map();
const state = { backend: "memory", lastError: null };

function backend() {
  try {
    const probe = PREFIX + "__probe";
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
    state.backend = "local";
    return localStorage;
  } catch (err) {
    state.backend = "memory";
    state.lastError = err && err.message ? err.message : String(err);
    return null;
  }
}

let store = backend();

/* Re-probes the backend (a quota error can be transient, a user may free
   space or leave private mode). */
export function refreshBackend() {
  store = backend();
  return state.backend;
}

function quotaError(err) {
  return err && (err.name === "QuotaExceededError" || err.name === "NS_ERROR_DOM_QUOTA_REACHED" || err.code === 22 || err.code === 1014);
}

function migrate(key) {
  for (const prefix of LEGACY_PREFIXES) {
    try {
      const raw = store ? store.getItem(prefix + key) : null;
      if (raw == null) continue;
      store.setItem(PREFIX + key, raw);
      store.removeItem(prefix + key);
      return true;
    } catch (err) {
      return false;
    }
  }
  return false;
}

export function read(key, fallback) {
  try {
    if (!store) return memory.has(key) ? memory.get(key) : fallback;
    let raw = store.getItem(PREFIX + key);
    if (raw == null) {
      if (migrate(key)) raw = store.getItem(PREFIX + key);
      if (raw == null) return fallback;
    }
    return JSON.parse(raw);
  } catch (err) {
    state.lastError = err.message;
    return fallback;
  }
}

/* Returns { ok, reason }. `reason` is "quota" or "unavailable" when the value
   only reached the in-memory mirror. */
export function write(key, value) {
  memory.set(key, value);
  if (!store) {
    refreshBackend();
    if (!store) {
      state.lastError = "unavailable";
      return { ok: false, reason: "unavailable" };
    }
  }
  try {
    store.setItem(PREFIX + key, JSON.stringify(value));
    return { ok: true };
  } catch (err) {
    state.lastError = quotaError(err) ? "quota" : "unavailable";
    if (quotaError(err)) store = null;
    return { ok: false, reason: state.lastError };
  }
}

export function remove(key) {
  memory.delete(key);
  try { if (store) store.removeItem(PREFIX + key); } catch (err) { /* ignore */ }
}

export function keysWithPrefix(prefix) {
  const out = new Set();
  try {
    if (store) {
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && k.startsWith(PREFIX + prefix)) out.add(k.slice(PREFIX.length));
      }
    }
  } catch (err) { /* ignore */ }
  for (const k of memory.keys()) if (k.startsWith(prefix)) out.add(k);
  return [...out];
}

export function storageInfo() {
  return { backend: state.backend, schema: SCHEMA, error: state.lastError, keys: keysWithPrefix("").length };
}

/* Everything this app owns, with a schema envelope. */
export function exportAll(extra = {}) {
  const data = {};
  for (const key of keysWithPrefix("")) {
    data[key] = read(key, null);
  }
  return {
    app: "midnight-board",
    schema: SCHEMA,
    exportedAt: new Date().toISOString(),
    data,
    ...extra
  };
}

/* Validates the envelope before touching storage. Returns
   { ok, written, skipped, error }. */
export function importAll(payload, { merge = true } = {}) {
  if (!payload || typeof payload !== "object" || payload.app !== "midnight-board") {
    return { ok: false, error: "not-a-midnight-board-backup", written: 0 };
  }
  if (typeof payload.schema === "number" && payload.schema > SCHEMA) {
    return { ok: false, error: "newer-schema", written: 0, schema: payload.schema };
  }
  const data = payload.data;
  if (!data || typeof data !== "object") return { ok: false, error: "missing-data", written: 0 };
  let written = 0;
  let skipped = 0;
  let firstReason = null;
  for (const [key, value] of Object.entries(data)) {
    if (key.includes("__probe")) continue;
    if (value == null) { skipped += 1; continue; }
    if (!merge && read(key, null) != null) { skipped += 1; continue; }
    const res = write(key, value);
    if (res.ok) written += 1;
    else { skipped += 1; firstReason = firstReason || res.reason; }
  }
  return { ok: written > 0, written, skipped, reason: firstReason };
}

export function downloadJSON(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function downloadText(filename, text, type = "text/plain") {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function readJSONFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try { resolve(JSON.parse(String(reader.result))); }
      catch (err) { reject(err); }
    };
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsText(file);
  });
}

export function readTextFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error("read failed"));
    reader.readAsText(file);
  });
}

export { SCHEMA };
