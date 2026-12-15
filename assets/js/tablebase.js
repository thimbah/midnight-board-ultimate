/* Optional endgame tablebase adapter (Lichess public 7-piece Syzygy API).
 *
 * Rules this module enforces so the UI can never show a made-up result:
 *   · disabled by default — the user opts in from Settings; nothing is sent
 *     to the network until then;
 *   · only positions with at most seven pieces are queried;
 *   · requests time out, are cached and are rate limited;
 *   · every failure is reported as a failure, with the HTTP status or the
 *     network error, never rendered as "tablebase win".
 * Results are always labelled remote and cached in memory only. */

const ENDPOINT = "https://tablebase.lichess.ovh/standard";
const MAX_PIECES = 7;
const TIMEOUT_MS = 8000;
const MIN_INTERVAL_MS = 1200;

let enabled = false;
let lastRequest = 0;
let fetchImpl = (...args) => fetch(...args);
const cache = new Map();
const stats = { requests: 0, failures: 0, rateLimited: 0 };

export function configure({ enabled: on = false, } = {}) {
  if (typeof on === "boolean") enabled = on;
}

export function isEnabled() {
  return enabled;
}

export function setFetchImpl(fn) {
  fetchImpl = fn;
}

export function pieceCount(fen) {
  const placement = String(fen || "").split(" ")[0] || "";
  let count = 0;
  for (const ch of placement) if (/[prnbqkPRNBQK]/.test(ch)) count += 1;
  return count;
}

/* Returns { ok, reason } — the UI uses `reason` to tell "too many pieces"
   from "tablebases are turned off". */
export function availableFor(fen) {
  if (!enabled) return { ok: false, reason: "disabled" };
  if (!fen) return { ok: false, reason: "no-position" };
  const n = pieceCount(fen);
  if (n > MAX_PIECES) return { ok: false, reason: "too-many-pieces", pieces: n };
  if (n < 2) return { ok: false, reason: "no-position", pieces: n };
  return { ok: true, pieces: n };
}

export function clearCache() {
  cache.clear();
}

export function statsSnapshot() {
  return { ...stats, cached: cache.size, enabled };
}

/* Queries the tablebase. Resolves with
   { ok:true, wdl, dtz, dtm, moves:[{uci,san?,category,dtz}], source:"remote", cached }
   or { ok:false, reason, error, status? }. Never throws. */
export async function query(fen) {
  const availability = availableFor(fen);
  if (!availability.ok) return availability;
  if (cache.has(fen)) return { ...cache.get(fen), cached: true };
  const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastRequest));
  if (wait) {
    stats.rateLimited += 1;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  lastRequest = Date.now();
  stats.requests += 1;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = setTimeout(() => controller && controller.abort(), TIMEOUT_MS);
  try {
    const url = `${ENDPOINT}?fen=${encodeURIComponent(fen)}`;
    const res = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: controller ? controller.signal : undefined
    });
    if (!res.ok) {
      stats.failures += 1;
      return { ok: false, reason: "http", status: res.status, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    if (!data || !data.category) {
      stats.failures += 1;
      return { ok: false, reason: "bad-response", error: "tablebase returned no category" };
    }
    const result = {
      ok: true,
      wdl: data.category,
      dtz: data.dtz == null ? null : data.dtz,
      dtm: data.dtm == null ? null : data.dtm,
      precise: Boolean(data.precise_dtz),
      moves: (data.moves || []).map((m) => ({
        uci: m.uci,
        san: m.san,
        category: m.category,
        dtz: m.dtz == null ? null : m.dtz,
        dtm: m.dtm == null ? null : m.dtm,
        zeroing: Boolean(m.zeroing)
      })),
      source: "remote",
      cached: false
    };
    cache.set(fen, result);
    return result;
  } catch (err) {
    stats.failures += 1;
    const aborted = err && (err.name === "AbortError" || /abort/i.test(String(err.message)));
    return {
      ok: false,
      reason: aborted ? "timeout" : "network",
      error: aborted ? `No answer within ${TIMEOUT_MS / 1000}s` : (err && err.message) || "network error"
    };
  } finally {
    clearTimeout(timer);
  }
}
