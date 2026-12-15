/* Opening explorer backed by the bundled Lichess chess-openings set (CC0).
 *
 * The dataset keys positions by board + side only, which used to merge
 * positions whose castling rights or en passant state differ. This module
 * never trusts those keys: it replays every opening once and indexes the
 * positions it reaches with the full identity from chess-service
 * (board, side, castling rights, usable en passant). Dataset continuity keys
 * are matched against the replayed board+side and attached to the full key.
 *
 * The dataset is fetched only when the explorer is first used. */
import { Chess, START_FEN, positionKey, canonicalFen, pvToSan } from "./chess-service.js";

const DATASET_URL = new URL("../../data/openings/openings.json", import.meta.url).href;

const state = {
  loaded: false,
  loading: null,
  error: null,
  dataset: null,
  byKey: new Map(),      // full position key → { name, eco, moves, continuations }
  bySeq: new Map(),      // uci sequence → { name, eco, eco }
  names: [],             // [{ name, eco, moves, searchText }]
  unmatchedExplorerKeys: 0,
  illegalContinuations: 0
};

const norm = (s) => String(s || "").toLowerCase();

function replay(moves) {
  const game = new Chess(START_FEN);
  for (const uci of moves) {
    try {
      const move = game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
      if (!move) return null;
    } catch (err) {
      return null;
    }
  }
  return game;
}

function buildIndex(dataset) {
  const byKey = new Map();
  const bySeq = new Map();
  const names = [];
  let illegal = 0;
  const openings = Array.isArray(dataset.openings) ? dataset.openings : [];
  const explorer = dataset.explorer && typeof dataset.explorer === "object" ? dataset.explorer : {};
  const boardKeyOf = (game) => {
    const fen = game.fen().split(" ");
    return `${fen[0]} ${fen[1]}`;
  };
  const seenRawKeys = new Set();
  const keyCache = new Map();
  const keyOf = (game) => {
    const fen = game.fen();
    let key = keyCache.get(fen);
    if (key === undefined) {
      key = positionKey(game);
      keyCache.set(fen, key);
    }
    return key;
  };
  /* Explorer rows are [uci, name, eco, games]; the same move must not appear
     twice in one position's list. */
  const dedupeRows = (rows) => {
    const out = [];
    const seen = new Set();
    for (const row of rows || []) {
      const uci = Array.isArray(row) ? row[0] : null;
      if (!uci || seen.has(uci)) continue;
      seen.add(uci);
      out.push(row);
    }
    return out;
  };
  const startKey = positionKey(new Chess(START_FEN));
  byKey.set(startKey, { name: "Starting position", eco: "", moves: [], continuations: [] });

  for (const opening of openings) {
    const seq = (opening.m || []).join(" ");
    if (!seq) continue;
    const record = { name: opening.n || "Unnamed opening", eco: opening.e || "", moves: opening.m.slice() };
    const cursor = new Chess(START_FEN);
    let legal = true;
    for (const uci of opening.m) {
      const move = cursor.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
      if (!move) { legal = false; break; }
      const key = keyOf(cursor);
      const boardKey = boardKeyOf(cursor);
      const existing = byKey.get(key);
      if (!existing || opening.m.length < existing.moves.length) {
        byKey.set(key, { name: record.name, eco: record.eco, moves: opening.m.slice(), continuations: existing ? existing.continuations : [] });
      }
      if (explorer[boardKey]) {
        seenRawKeys.add(boardKey);
        const target = byKey.get(key);
        if (target) target.continuations = dedupeRows(explorer[boardKey]);
      }
    }
    if (!legal) { illegal += 1; continue; }
    bySeq.set(seq, record);
    names.push({ ...record, searchText: norm(`${record.name} ${record.eco} ${seq}`) });
  }

  /* The start position is in the explorer too, but no opening line reaches it
     *after* a move, so it never picked up its rows: attach them explicitly or
     the explorer has no suggestions from move one. */
  const startBoardKey = boardKeyOf(new Chess(START_FEN));
  if (explorer[startBoardKey]) {
    seenRawKeys.add(startBoardKey);
    const startEntry = byKey.get(startKey);
    if (startEntry) startEntry.continuations = dedupeRows(explorer[startBoardKey]);
  }

  /* Explorer keys that no listed opening line reaches are reported, not
     silently dropped: that is a dataset integrity signal. */
  let unmatched = 0;
  for (const rawKey of Object.keys(explorer)) {
    if (!seenRawKeys.has(rawKey)) unmatched += 1;
  }
  state.byKey = byKey;
  state.bySeq = bySeq;
  state.names = names;
  state.unmatchedExplorerKeys = unmatched;
  state.illegalContinuations = illegal;
}

export function loadExplorer() {
  if (state.loaded) return Promise.resolve(state);
  if (state.loading) return state.loading;
  state.loading = fetch(DATASET_URL, { cache: "force-cache" })
    .then((res) => {
      if (!res.ok) throw new Error(`openings dataset: HTTP ${res.status}`);
      return res.json();
    })
    .then((data) => {
      state.dataset = data;
      buildIndex(data);
      state.loaded = true;
      state.error = null;
      state.loading = null;
      return state;
    })
    .catch((err) => {
      state.error = err.message || String(err);
      state.loading = null;
      throw err;
    });
  return state.loading;
}

export function isLoaded() {
  return state.loaded;
}

export function datasetInfo() {
  return {
    loaded: state.loaded,
    error: state.error,
    count: state.names.length,
    source: state.dataset ? state.dataset.source : null,
    generated: state.dataset ? state.dataset.generated : null,
    unmatchedExplorerKeys: state.unmatchedExplorerKeys,
    illegalLines: state.illegalContinuations
  };
}

/* Position lookup with the full identity. Returns null when outside the book. */
export function lookup(fenOrKey, { withContinuations = true } = {}) {
  if (!state.loaded) return null;
  let key = fenOrKey;
  if (String(fenOrKey).split(" ").length >= 4 || String(fenOrKey).includes("/")) {
    const canonical = canonicalFen(fenOrKey);
    if (!canonical) return null;
    key = positionKey(canonical);
  }
  const hit = state.byKey.get(key);
  if (!hit) return null;
  const out = { name: hit.name, eco: hit.eco, moves: hit.moves.slice(), continuations: [] };
  if (withContinuations && hit.continuations) {
    out.continuations = toContinuations(fenToFen(key), hit.continuations);
  }
  return out;
}

/* Rebuilds a FEN from a position key (the key holds only fields 1–4). */
export function fenToFen(key) {
  const parts = String(key).split(" ");
  if (parts.length < 4) return null;
  return `${parts[0]} ${parts[1]} ${parts[2]} ${parts[3]} 0 1`;
}

function toContinuations(fen, raw) {
  if (!fen) return [];
  const out = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const uci = row[0];
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) continue;
    const game = new Chess(fen);
    let applied = null;
    try {
      applied = game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
    } catch (err) {
      applied = null;
    }
    if (!applied) {
      state.illegalContinuations += 1;
      continue;
    }
    out.push({ uci, san: applied.san, name: row[1] || "", eco: row[2] || "", count: Number(row[3]) || 0 });
  }
  return out.sort((a, b) => b.count - a.count);
}

/* Continuations that are actually legal in the live position, with SAN. */
export function continuationsFor(game, limit = 8) {
  if (!state.loaded) return [];
  const key = positionKey(game);
  const hit = state.byKey.get(key);
  if (!hit || !hit.continuations) return [];
  return toContinuations(game.fen(), hit.continuations).slice(0, limit);
}

export function nameFor(game) {
  if (!state.loaded) return null;
  const hit = state.byKey.get(positionKey(game));
  return hit ? { name: hit.name, eco: hit.eco } : null;
}

export function nameForSequence(uciMoves) {
  if (!state.loaded) return null;
  const hit = state.bySeq.get(uciMoves.join(" "));
  return hit ? { name: hit.name, eco: hit.eco } : null;
}

/* Free-text search by opening name, ECO code or move sequence (UCI or SAN). */
export function search(query, limit = 20) {
  if (!state.loaded) return [];
  const q = norm(query).trim();
  if (!q) return [];
  const game = new Chess(START_FEN);
  const sanQuery = [];
  const parts = q.replace(/[0-9]+\./g, " ").split(/\s+/).filter(Boolean);
  for (const part of parts) {
    let applied = null;
    try {
      applied = game.move(part);
    } catch (err) {
      applied = null;
    }
    if (!applied) break;
    sanQuery.push(applied.san);
  }
  const sanJoined = sanQuery.join(" ");
  const results = [];
  for (const item of state.names) {
    let score = 0;
    if (sanJoined) {
      const prefixSan = pvToSan(START_FEN, item.moves, item.moves.length).join(" ");
      if (prefixSan.startsWith(sanJoined)) score = 100 - item.moves.length;
    }
    if (!score && norm(item.eco) === q) score = 80;
    if (!score && item.searchText.includes(q)) score = 50 - item.moves.length;
    if (score > 0) results.push({ ...item, score });
  }
  results.sort((a, b) => b.score - a.score || a.moves.length - b.moves.length);
  return results.slice(0, limit).map(({ name, eco, moves }) => ({ name, eco, moves }));
}

/* Dataset integrity report used by the tests and the "data" line in the UI. */
export function validateDataset() {
  const issues = [];
  if (!state.dataset) return { ok: false, issues: ["dataset not loaded"], total: 0 };
  const openings = Array.isArray(state.dataset.openings) ? state.dataset.openings : [];
  if (!openings.length) issues.push("no openings in dataset");
  let empty = 0;
  let bad = 0;
  const seen = new Set();
  for (const o of openings) {
    const key = `${o.n}|${(o.m || []).join("")}`;
    if (seen.has(key)) issues.push(`duplicate opening ${o.n}`);
    seen.add(key);
    if (!o.n || !o.e) bad += 1;
    if (!o.m || !o.m.length) empty += 1;
    if (o.m && !replay(o.m)) issues.push(`illegal move sequence in ${o.n}`);
  }
  if (empty) issues.push(`${empty} openings have no moves`);
  if (bad) issues.push(`${bad} openings missing a name or ECO code`);
  if (state.unmatchedExplorerKeys) issues.push(`${state.unmatchedExplorerKeys} explorer keys unreachable from listed lines`);
  return { ok: issues.length === 0, issues, total: openings.length };
}
