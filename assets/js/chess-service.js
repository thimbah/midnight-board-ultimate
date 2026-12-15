/* Chess rules facade over chess.js.
 *
 * Everything that decides whether a position or move is legal lives here so
 * that the controllers never talk to chess.js directly. The module is split in
 * three layers:
 *   1. FEN parsing + legality validation (structure, counts, checks, rights).
 *   2. Position identity (board, side, castling rights, usable en passant).
 *   3. Move/SAN/PGN helpers used by the board and the review pipeline. */
import { Chess, validateFen as chessValidateFen } from "../chess/chess.js";

export { Chess };

export const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"];
export const RANKS = [1, 2, 3, 4, 5, 6, 7, 8];
export const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

export const VALUE = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
export const PIECE_CHARS = "prnbqkPRNBQK";

const SQUARE_RE = /^[a-h][1-8]$/;
const CASTLING_ORDER = ["K", "Q", "k", "q"];

const colorOf = (ch) => (ch === ch.toUpperCase() ? "w" : "b");
const fileIndex = (file) => FILES.indexOf(file);
const rankIndex = (sq) => Number(sq[1]);

/* ── FEN: parsing ───────────────────────────────────────── */

/* Expand the piece placement into a square→piece map without any rule check.
   Returns { ok, squares, errors } where squares is a Map. */
export function parsePlacement(placement) {
  const errors = [];
  const squares = new Map();
  if (typeof placement !== "string" || !placement) {
    return { ok: false, squares, errors: [{ code: "placement-empty", message: "FEN has no piece placement" }] };
  }
  const rows = placement.split("/");
  if (rows.length !== 8) {
    errors.push({ code: "placement-rows", message: `FEN must have 8 ranks, found ${rows.length}` });
  }
  rows.forEach((row, rowIndex) => {
    const rank = 8 - rowIndex;
    let file = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) {
        const n = Number(ch);
        if (n < 1 || n > 8) errors.push({ code: "placement-digit", message: `Invalid empty-square count "${ch}" on rank ${rank}` });
        file += n;
        if (file > 8) errors.push({ code: "placement-overflow", message: `Rank ${rank} has more than 8 squares` });
        continue;
      }
      if (!PIECE_CHARS.includes(ch)) {
        errors.push({ code: "placement-piece", message: `Unknown piece "${ch}" on rank ${rank}` });
        file += 1;
        continue;
      }
      if (file >= 8) {
        errors.push({ code: "placement-overflow", message: `Rank ${rank} has more than 8 squares` });
        continue;
      }
      squares.set(FILES[file] + rank, ch);
      file += 1;
    }
    if (file !== 8) errors.push({ code: "placement-width", message: `Rank ${rank} covers ${file} squares instead of 8` });
  });
  return { ok: errors.length === 0, squares, errors };
}

export function normalizeFen(fen) {
  return String(fen || "").replace(/\s+/g, " ").trim();
}

/* Full legality validation. Accepts 4–6 field FENs and normalises the missing
   counters, so a position pasted from a book still loads. Never throws. */
export function validateFenDetailed(rawFen) {
  const errors = [];
  const warnings = [];
  const fen = normalizeFen(rawFen);
  const out = { ok: false, fen, pieces: null, errors, warnings, parts: null };
  if (!fen) {
    errors.push({ code: "empty", message: "FEN is empty" });
    return out;
  }
  const parts = fen.split(" ");
  if (parts.length < 4 || parts.length > 6) {
    errors.push({ code: "fields", message: `FEN must have 4 to 6 fields, found ${parts.length}` });
    return out;
  }
  const [placement, turn, castling, ep, halfmove = "0", fullmove = "1"] = parts;
  if (turn !== "w" && turn !== "b") errors.push({ code: "turn", message: "Side to move must be w or b" });
  if (!/^\d+$/.test(halfmove)) errors.push({ code: "halfmove", message: "Half-move clock must be a non-negative integer" });
  if (!/^\d+$/.test(fullmove) || Number(fullmove) < 1) errors.push({ code: "fullmove", message: "Full-move number must be a positive integer" });

  const parsed = parsePlacement(placement);
  errors.push(...parsed.errors);
  const pieces = parsed.squares;
  out.pieces = pieces;

  const count = { w: {}, b: {} };
  let kings = { w: 0, b: 0 };
  for (const [sq, ch] of pieces) {
    const color = colorOf(ch);
    const type = ch.toLowerCase();
    count[color][type] = (count[color][type] || 0) + 1;
    if (type === "k") kings[color] += 1;
    if (type === "p") {
      const rank = rankIndex(sq);
      if (rank === 1 || rank === 8) errors.push({ code: "pawn-rank", message: `Pawn on ${sq} sits on the first or last rank` });
    }
    const max = { p: 8, q: 9, r: 10, b: 10, n: 10 }[type];
    if (max && count[color][type] > max) {
      errors.push({ code: "piece-count", message: `Too many ${color === "w" ? "white" : "black"} ${type}s (${count[color][type]} > ${max})` });
    }
  }
  if (kings.w !== 1) errors.push({ code: "king-count", message: `White must have exactly one king, found ${kings.w}` });
  if (kings.b !== 1) errors.push({ code: "king-count", message: `Black must have exactly one king, found ${kings.b}` });
  for (const color of ["w", "b"]) {
    const total = Object.values(count[color]).reduce((a, b) => a + b, 0);
    if (total > 16) errors.push({ code: "piece-total", message: `${color === "w" ? "White" : "Black"} has ${total} pieces (max 16)` });
  }

  /* Castling field: canonical subset, rights only when king and rook stand on
     their original squares, otherwise the move would be impossible. */
  if (castling !== "-") {
    if (!/^[KQkq]{1,4}$/.test(castling)) {
      errors.push({ code: "castling-syntax", message: "Castling field must be '-' or a subset of KQkq" });
    } else {
      const chars = castling.split("");
      if (new Set(chars).size !== chars.length) errors.push({ code: "castling-dup", message: "Castling field repeats a right" });
      const sorted = [...chars].sort((a, b) => CASTLING_ORDER.indexOf(a) - CASTLING_ORDER.indexOf(b));
      if (sorted.join("") !== chars.join("")) warnings.push({ code: "castling-order", message: "Castling rights are not in the conventional KQkq order" });
      const need = { K: ["e1", "h1", "R", "w"], Q: ["e1", "a1", "R", "w"], k: ["e8", "h8", "r", "b"], q: ["e8", "a8", "r", "b"] };
      for (const ch of chars) {
        const [kingSq, rookSq, rook, color] = need[ch];
        if (pieces.get(kingSq) !== (color === "w" ? "K" : "k")) errors.push({ code: "castling-king", message: `Castling right "${ch}" needs the ${color === "w" ? "white" : "black"} king on ${kingSq}` });
        if (pieces.get(rookSq) !== rook) errors.push({ code: "castling-rook", message: `Castling right "${ch}" needs a rook on ${rookSq}` });
      }
    }
  }

  /* En passant: square must sit on the right rank and the double-pushed pawn
     must be in front of it, otherwise the field is inconsistent. */
  if (ep !== "-") {
    if (!SQUARE_RE.test(ep)) {
      errors.push({ code: "ep-square", message: `Invalid en passant square "${ep}"` });
    } else if (turn === "w" || turn === "b") {
      const expectedRank = turn === "w" ? 6 : 3;
      if (rankIndex(ep) !== expectedRank) {
        errors.push({ code: "ep-rank", message: `En passant square ${ep} must be on rank ${expectedRank} when ${turn === "w" ? "White" : "Black"} moves` });
      } else {
        const target = ep[0] + (turn === "w" ? 5 : 4);
        const pawn = turn === "w" ? "p" : "P";
        if (pieces.get(ep)) errors.push({ code: "ep-occupied", message: `En passant target ${ep} is occupied` });
        if (pieces.get(target) !== pawn) {
          errors.push({ code: "ep-pawn", message: `En passant target ${ep} needs a ${turn === "w" ? "black" : "white"} pawn on ${target}` });
        }
      }
    }
  }

  out.parts = { placement, turn, castling, ep, halfmove, fullmove };
  out.ok = errors.length === 0;
  if (!out.ok) return out;

  /* Rule-level checks need a board. chess.js refuses structurally illegal FENs
     itself; use it for the last word and add the checks it does not make.
     chess.js only understands the six-field form, so pad the counters we
     defaulted above before handing it anything. */
  const padded = [placement, turn, castling, ep, halfmove, fullmove].join(" ");
  out.fen = padded;
  const cli = chessValidateFen(padded);
  if (!cli.ok) {
    errors.push({ code: "engine", message: cli.error || "Position rejected by the rules engine" });
    out.ok = false;
    return out;
  }
  let game;
  try {
    game = new Chess(padded);
  } catch (err) {
    errors.push({ code: "load", message: err.message || "Position could not be loaded" });
    out.ok = false;
    return out;
  }
  const enemy = turn === "w" ? "b" : "w";
  const kingSq = kingSquare(game, enemy);
  if (kingSq && game.isAttacked(kingSq, turn)) {
    errors.push({ code: "check", message: "The side that just moved is left in check" });
  }
  const myKing = kingSquare(game, turn);
  if (myKing && kingSq) {
    const df = Math.abs(fileIndex(myKing[0]) - fileIndex(kingSq[0]));
    const dr = Math.abs(Number(myKing[1]) - Number(kingSq[1]));
    if (df <= 1 && dr <= 1) errors.push({ code: "king-adjacent", message: "The two kings are adjacent" });
  }
  const half = Number(halfmove);
  const full = Number(fullmove);
  if (half > 100) warnings.push({ code: "halfmove-long", message: "Half-move clock is above 100; the game is drawn by the fifty-move rule" });
  if (full * 2 > 12000) warnings.push({ code: "fullmove-long", message: "Full-move number is unusually high" });
  out.ok = errors.length === 0;
  return out;
}

export function isValidFen(fen) {
  return validateFenDetailed(fen).ok;
}

/* Converts any accepted FEN (4–6 fields) to the canonical six-field form. */
export function canonicalFen(fen) {
  const res = validateFenDetailed(fen);
  if (!res.ok) return null;
  const { placement, turn, castling, ep, halfmove, fullmove } = res.parts;
  return [placement, turn, castling, ep, halfmove, fullmove].join(" ");
}

/* Throwing constructor used by every controller. The message is taken from the
   validator so the UI can show something actionable. */
export function createGame(fen = START_FEN, { allowPartial = false } = {}) {
  const raw = fen == null ? START_FEN : fen;
  const validation = validateFenDetailed(raw);
  if (!validation.ok) {
    const first = validation.errors[0];
    const err = new Error(`Invalid FEN: ${first ? first.message : "unknown error"}`);
    err.code = first ? first.code : "invalid-fen";
    err.details = validation;
    throw err;
  }
  const canonical = canonicalFen(raw) || raw;
  const game = new Chess(allowPartial ? validation.fen : canonical);
  game.__fen = validation.fen;
  return game;
}

/* ── position identity ──────────────────────────────────── */

/* Castling rights that are actually playable: the right is kept only when the
   king and the rook are on their original squares. */
export function castlingKey(game) {
  const fen = typeof game === "string" ? canonicalFen(game) || normalizeFen(game) : game.fen();
  const parts = fen.split(" ");
  const rights = parts[2] && parts[2] !== "-" ? parts[2] : "";
  const pieces = parsePlacement(parts[0]).squares;
  let out = "";
  if (rights.includes("K") && pieces.get("e1") === "K" && pieces.get("h1") === "R") out += "K";
  if (rights.includes("Q") && pieces.get("e1") === "K" && pieces.get("a1") === "R") out += "Q";
  if (rights.includes("k") && pieces.get("e8") === "k" && pieces.get("h8") === "r") out += "k";
  if (rights.includes("q") && pieces.get("e8") === "k" && pieces.get("a8") === "r") out += "q";
  return out || "-";
}

/* The en passant file is part of the identity only when a capture is actually
   available; a pawn push that cannot be answered is not a different position. */
export function epKey(gameOrFen) {
  let fen;
  if (typeof gameOrFen === "string") fen = canonicalFen(gameOrFen) || gameOrFen;
  else fen = gameOrFen.fen();
  const parts = fen.split(" ");
  const ep = parts[3];
  if (!ep || ep === "-") return "-";
  let game = gameOrFen;
  if (typeof gameOrFen === "string" || !(gameOrFen instanceof Chess)) {
    try {
      game = new Chess(fen);
    } catch (err) {
      return "-";
    }
  }
  const moves = game.moves({ verbose: true }).filter((m) => (m.flags || "").includes("e") && m.to === ep);
  return moves.length ? ep : "-";
}

export function positionKey(gameOrFen) {
  let game;
  if (typeof gameOrFen === "string") {
    const fen = canonicalFen(gameOrFen) || normalizeFen(gameOrFen);
    try { game = new Chess(fen); } catch (err) { return normalizeFen(gameOrFen); }
  } else {
    game = gameOrFen;
  }
  const fen = game.fen();
  const [placement, turn] = fen.split(" ");
  return `${placement} ${turn} ${castlingKey(game)} ${epKey(game)}`;
}

/* ── move helpers ───────────────────────────────────────── */

export function piecesMap(game) {
  const map = new Map();
  for (const row of game.board()) {
    for (const sq of row) {
      if (sq && sq.square) map.set(sq.square, sq.color === "w" ? sq.type.toUpperCase() : sq.type);
    }
  }
  return map;
}

export function kingSquare(game, color) {
  for (const row of game.board()) {
    for (const sq of row) {
      if (sq && sq.type === "k" && sq.color === color) return sq.square;
    }
  }
  return null;
}

export function legalTargets(game, square) {
  if (!square) return [];
  const moves = game.moves({ square, verbose: true });
  const seen = new Set();
  for (const m of moves) seen.add(m.to);
  return [...seen];
}

export function legalMovesFromTo(game, from, to) {
  return game.moves({ square: from, verbose: true }).filter((m) => m.to === to);
}

export function moveNeedsPromotion(game, from, to) {
  if (!from || !to) return false;
  const piece = piecesMap(game).get(from);
  if (!piece || piece.toLowerCase() !== "p") return false;
  const targetRank = Number(to[1]);
  return targetRank === 8 || targetRank === 1;
}

/* Applies one move, returning the chess.js move object or null when illegal. */
export function makeMove(game, from, to, promotion) {
  try {
    return game.move({ from, to, promotion: promotion || undefined });
  } catch (err) {
    return null;
  }
}

export function moveToUci(move) {
  if (!move) return null;
  return `${move.from}${move.to}${move.promotion || ""}`;
}

export function uciToMove(game, uci) {
  if (!uci || uci.length < 4) return null;
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promotion = uci[4] || undefined;
  const legal = legalMovesFromTo(game, from, to).filter((m) => (promotion ? m.promotion === promotion : true));
  return legal[0] || null;
}

export function sanOf(game, uci) {
  const copy = new Chess(game.fen());
  const move = uciToMove(copy, uci);
  if (!move) return null;
  const applied = copy.move({ from: move.from, to: move.to, promotion: move.promotion });
  return applied ? applied.san : null;
}

export function pvToSan(fen, pv, max = 12) {
  const out = [];
  let game;
  try { game = new Chess(fen); } catch (err) { return out; }
  for (const uci of (pv || []).slice(0, max)) {
    const move = uciToMove(game, uci);
    if (!move) break;
    let applied;
    try { applied = game.move({ from: move.from, to: move.to, promotion: move.promotion }); } catch (err) { break; }
    if (!applied) break;
    out.push(applied.san);
  }
  return out;
}

/* ── PGN ────────────────────────────────────────────────── */

const PGN_HEADER_RE = /^\s*\[([A-Za-z0-9_]+)\s+"([^"]*)"\]\s*$/;

/* Collects brace/semicolon comments, NAGs and variations in source order and
   attaches each to the ply it follows (key -1 / `start` = before the first
   move), so an import → export round trip keeps the original annotations. */
export function readAnnotations(rawBody) {
  const byPly = {};
  const start = { comments: [], nags: [], variations: [] };
  let ply = -1;
  const slot = () => {
    if (ply < 0) return start;
    if (!byPly[ply]) byPly[ply] = { comments: [], nags: [], variations: [] };
    return byPly[ply];
  };
  let i = 0;
  while (i < rawBody.length) {
    const ch = rawBody[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "{") {
      const end = rawBody.indexOf("}", i + 1);
      const stop = end < 0 ? rawBody.length : end;
      const text = rawBody.slice(i + 1, stop).trim();
      if (text) slot().comments.push(text);
      i = stop + 1;
      continue;
    }
    if (ch === ";") {
      const end = rawBody.indexOf("\n", i + 1);
      const stop = end < 0 ? rawBody.length : end;
      const text = rawBody.slice(i + 1, stop).trim();
      if (text) slot().comments.push(text);
      i = stop;
      continue;
    }
    if (ch === "(") {
      let depth = 1;
      let j = i + 1;
      while (j < rawBody.length && depth > 0) {
        if (rawBody[j] === "(") depth += 1;
        else if (rawBody[j] === ")") depth -= 1;
        j += 1;
      }
      const text = rawBody.slice(i + 1, depth === 0 ? j - 1 : j).trim();
      if (text) slot().variations.push(text);
      i = j;
      continue;
    }
    if (ch === "$") {
      let j = i + 1;
      while (j < rawBody.length && /\d/.test(rawBody[j])) j += 1;
      slot().nags.push(rawBody.slice(i, j));
      i = j;
      continue;
    }
    let j = i;
    while (j < rawBody.length && !/[\s{}();$]/.test(rawBody[j])) j += 1;
    const word = rawBody.slice(i, j);
    i = j;
    if (!word) {
      i += 1;
      continue;
    }
    const bare = word.replace(/^\d+\.+/, "");
    if (!bare) continue;
    if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(bare)) continue;
    ply += 1;
  }
  return { start, byPly };
}

/* Tolerant PGN reader: missing optional headers, BOM, CRLF, comments, NAGs,
   SetUp/FEN start positions. Returns { ok, headers, startFen, moves, error,
   annotations }. */
export function pgnToGame(text) {
  const result = { ok: false, headers: {}, startFen: START_FEN, moves: [], error: null, game: null };
  const raw = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!raw.trim()) {
    result.error = "empty";
    return result;
  }
  const headerLines = [];
  const bodyLines = [];
  let inHeaders = true;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (inHeaders && !trimmed) continue;
    if (inHeaders && PGN_HEADER_RE.test(line)) {
      headerLines.push(trimmed);
      continue;
    }
    if (inHeaders && trimmed.startsWith("[")) {
      result.error = "malformed-header";
      result.badLine = trimmed;
      return result;
    }
    inHeaders = false;
    bodyLines.push(line);
  }
  for (const line of headerLines) {
    const m = line.match(PGN_HEADER_RE);
    if (m) result.headers[m[1]] = m[2];
  }
  const fenHeader = result.headers.FEN || result.headers.Fen || result.headers.fen;
  const setUp = String(result.headers.SetUp || result.headers.Setup || "").toLowerCase();
  if (fenHeader) {
    const validation = validateFenDetailed(fenHeader);
    if (!validation.ok) {
      result.error = "invalid-start-fen";
      result.fenError = validation.errors[0];
      return result;
    }
    result.startFen = canonicalFen(fenHeader);
  } else if (setUp === "1") {
    result.error = "missing-fen";
    return result;
  }

  const game = new Chess(result.startFen);
  let body = bodyLines.join("\n");
  body = body.replace(/\{[^}]*\}/g, " ").replace(/;[^\n]*/g, " ").replace(/\$\d+/g, " ");
  body = body.replace(/\([^()]*\)/g, " ").replace(/\([^()]*\)/g, " ");
  /* Black's move number is written "1..." — collapse it to "1." before the
     generic ellipsis rule eats it and leaves a bare number behind. */
  body = body.replace(/(\d+)\.{2,}/g, "$1. ");
  body = body.replace(/\u2026/g, " ");
  const tokens = body.split(/\s+/).filter(Boolean);
  const moves = [];
  for (const token of tokens) {
    if (/^\d+\.+$/.test(token)) continue;
    if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(token)) break;
    const clean = token.replace(/^\d+\.+/, "");
    if (!clean) continue;
    let applied = null;
    try {
      applied = game.move(clean);
    } catch (err) {
      applied = null;
    }
    if (!applied) {
      result.error = "invalid-move";
      result.badToken = clean;
      result.moveNumber = moves.length + 1;
      return result;
    }
    moves.push({
      san: applied.san,
      from: applied.from,
      to: applied.to,
      promotion: applied.promotion || null,
      color: applied.color,
      before: applied.before,
      after: applied.after
    });
  }
  result.ok = true;
  result.moves = moves;
  result.annotations = readAnnotations(bodyLines.join("\n"));
  result.game = game;
  if (result.startFen !== START_FEN) {
    result.headers.FEN = result.startFen;
    result.headers.SetUp = "1";
  } else {
    delete result.headers.FEN;
    delete result.headers.SetUp;
  }
  return result;
}

/* Rebuilds the position after `ply` moves from a parsed game. */
export function positionAt(startFen, moves, ply) {
  const game = new Chess(startFen);
  for (let i = 0; i < ply && i < moves.length; i++) {
    game.move(moves[i].san);
  }
  return game;
}

export function formatPgn(headers = {}, moves = []) {
  const keys = Object.keys(headers).filter((k) => headers[k] != null && headers[k] !== "");
  const head = keys.map((k) => `[${k} "${String(headers[k]).replace(/"/g, "'")}"]`).join("\n");
  return head ? `${head}\n\n${moves.join(" ")}` : moves.join(" ");
}

/* ── heuristics used by the breakdown panel ─────────────── */

function pawnInfo(chess, color) {
  const pawns = [];
  for (const row of chess.board()) {
    for (const sq of row) {
      if (sq && sq.type === "p" && sq.color === color) pawns.push(sq.square);
    }
  }
  const byFile = new Map();
  for (const sq of pawns) byFile.set(sq[0], (byFile.get(sq[0]) || 0) + 1);
  let doubled = 0;
  let isolated = 0;
  let advanced = 0;
  for (const [file, n] of byFile) {
    if (n > 1) doubled += n - 1;
    const left = FILES[fileIndex(file) - 1];
    const right = FILES[fileIndex(file) + 1];
    if (!byFile.has(left) && !byFile.has(right)) isolated += 1;
  }
  for (const sq of pawns) advanced += color === "w" ? rankIndex(sq) - 2 : 7 - rankIndex(sq);
  return { doubled, isolated, advanced };
}

function mobility(chess, color) {
  const fen = chess.fen();
  const parts = fen.split(" ");
  if (parts[1] === color) return chess.moves().length;
  try {
    const copy = new Chess([parts[0], color, ...parts.slice(2)].join(" "));
    return copy.moves().length;
  } catch (err) {
    return 0;
  }
}

function kingSafety(chess, color) {
  const king = kingSquare(chess, color);
  if (!king) return 0;
  const files = [fileIndex(king[0]) - 1, fileIndex(king[0]), fileIndex(king[0]) + 1].filter((f) => f >= 0 && f < 8);
  const enemy = color === "w" ? "b" : "w";
  let score = 0;
  for (const f of files) {
    const sq = FILES[f] + king[1];
    if (chess.isAttacked(sq, enemy)) score -= 6;
  }
  const pawnRank = color === "w" ? Number(king[1]) + 1 : Number(king[1]) - 1;
  if (pawnRank >= 1 && pawnRank <= 8) {
    for (const f of files) {
      const guard = chess.get(FILES[f] + pawnRank);
      if (guard && guard.type === "p" && guard.color === color) score += 4;
    }
  }
  return score;
}

/* Deliberately simple, clearly-labelled heuristics. They are not Stockfish's
   neural evaluation and the UI says so. */
export function positionMetrics(chess) {
  let material = 0;
  for (const row of chess.board()) {
    for (const sq of row) {
      if (!sq) continue;
      const value = VALUE[sq.type] || 0;
      material += sq.color === "w" ? value : -value;
    }
  }
  const pw = pawnInfo(chess, "w");
  const pb = pawnInfo(chess, "b");
  const pawnScore = (pb.doubled + pb.isolated) - (pw.doubled + pw.isolated) + (pw.advanced - pb.advanced) * 0.5;
  const mw = mobility(chess, "w");
  const mb = mobility(chess, "b");
  const kw = kingSafety(chess, "w");
  const kb = kingSafety(chess, "b");
  const clamp = (v) => Math.max(6, Math.min(94, Math.round(v)));
  return [
    { key: "material", value: clamp(50 + material * 0.07), detail: material, label: "material" },
    { key: "structure", value: clamp(50 + pawnScore * 7), detail: pawnScore, label: "structure" },
    { key: "king", value: clamp(50 + (kw - kb) * 0.9), detail: kw - kb, label: "king" },
    { key: "activity", value: clamp(50 + (mw - mb) * 1.1), detail: mw - mb, label: "activity" }
  ];
}

/* Perft: the canonical legality check for a move generator. */
export function perft(game, depth) {
  if (depth === 0) return 1;
  const moves = game.moves({ verbose: true });
  if (depth === 1) return moves.length;
  let total = 0;
  for (const m of moves) {
    game.move(m);
    total += perft(game, depth - 1);
    game.undo();
  }
  return total;
}

export { colorOf, fileIndex, rankIndex };
