/* The one place that turns stored settings and on-screen controls into the
 * limits the engine is actually sent.
 *
 * Priority, highest first: the panel control the user is looking at, the saved
 * setting, the safe default. Every search request (Analysis and PGN) resolves
 * its depth, MultiPV and movetime here, so a select left at an old value can
 * never silently win over the value the Settings dialog shows, and a stored
 * value the engine would reject is clamped instead of breaking the UCI stream. */

export const SEARCH_DEFAULTS = { depth: 14, movetime: 0, multipv: 3, hash: 32 };

/* The single authoritative definition of the Hash setting: the same list feeds
 * the Settings dialog options, the clamp below and the value handed to
 * Stockfish, so the UI can never offer — or the engine receive — a size the
 * other side does not know about. */
export const HASH_OPTIONS = [16, 32, 64, 128, 256];

export const SEARCH_LIMITS = {
  depth: { min: 10, max: 26 },
  movetime: { min: 0, max: 30000 },
  multipv: { min: 1, max: 5 },
  hash: { min: 16, max: 256 }
};

function numeric(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return NaN;
  return Number(value);
}

export function clampSearch(key, value) {
  const limits = SEARCH_LIMITS[key];
  const fallback = SEARCH_DEFAULTS[key];
  if (!limits) return fallback;
  const n = numeric(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(limits.max, Math.max(limits.min, Math.round(n)));
}

function pick(panelValue, storedValue) {
  const fromPanel = numeric(panelValue);
  if (Number.isFinite(fromPanel)) return fromPanel;
  return storedValue;
}

export function resolveSearchConfig({ panelDepth, panelLines, panelMovetime, settings = {} } = {}) {
  const source = settings || {};
  return {
    depth: clampSearch("depth", pick(panelDepth, source.depth)),
    multipv: clampSearch("multipv", pick(panelLines, source.multipv)),
    movetime: clampSearch("movetime", pick(panelMovetime, source.movetime)),
    hash: clampSearch("hash", source.hash)
  };
}
