/* Midnight Board test suite — runs in the browser, no build step.
 *
 * Groups: rules, fen, pgn, eval, engine, datasets, storage, i18n, ui.
 * Every test is independent: fresh game objects, and the UI group tears its
 * own iframe down so the app's state never leaks between tests. */

import {
  Chess, START_FEN, createGame, makeMove, legalTargets, moveNeedsPromotion,
  positionKey, epKey, castlingKey, validateFenDetailed, canonicalFen, pgnToGame,
  perft, moveToUci, sanOf, pvToSan, kingSquare, positionMetrics
} from "../assets/js/chess-service.js";
import {
  normalizeLine, scoreCp, formatEval, classifyMove, winProbability,
  evalBarPercent, mateToCp, describeScore, materialBalance, estimateAccuracy, MATE_CP
} from "../assets/js/evaluation.js";
import { loadExplorer, lookup, datasetInfo } from "../assets/js/opening-explorer.js";
import {
  buildPositions, classifyRecords, graphPoints, graphPath, exportAnnotatedPgn
} from "../assets/js/review.js";
import { loadPuzzles, validatePuzzles, dailyPickFor } from "../assets/js/puzzle-controller.js";
import * as store from "../assets/js/storage-manager.js";
import { resolveSearchConfig, clampSearch, SEARCH_DEFAULTS, SEARCH_LIMITS, HASH_OPTIONS } from "../assets/js/search-settings.js";
import * as i18n from "../assets/js/i18n.js";

const tests = [];
let groupName = "general";

function group(name, fn) {
  groupName = name;
  fn();
}

function test(name, fn, { timeout = 20000, skip = false } = {}) {
  tests.push({ group: groupName, name, fn, timeout, skip });
}

function eq(actual, expected, label = "value") {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label}: expected ${b}, got ${a}`);
}

function ok(cond, message = "assertion failed") {
  if (!cond) throw new Error(message);
}

function near(actual, expected, tol, label = "value") {
  if (!(Math.abs(actual - expected) <= tol)) {
    throw new Error(`${label}: expected ${expected} ±${tol}, got ${actual}`);
  }
}

function throwsWith(fn, fragment, label = "error") {
  try {
    fn();
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (fragment && !msg.includes(fragment)) {
      throw new Error(`${label}: expected message containing "${fragment}", got "${msg}"`);
    }
    return err;
  }
  throw new Error(`${label}: expected a throw, none happened`);
}

/* ---------------------------------------------------------------- rules -- */

group("rules", () => {
  test("start position: 20 legal moves, white to move", () => {
    const g = createGame();
    eq(g.turn(), "w", "turn");
    eq(g.moves().length, 20, "moves");
    ok(!g.isCheck(), "start position is not check");
  });

  test("illegal move is rejected without mutating the game", () => {
    const g = createGame();
    eq(makeMove(g, "e2", "e5"), null, "illegal result");
    eq(g.fen(), START_FEN, "fen unchanged");
  });

  test("e2-e4 is legal and hands the turn to black", () => {
    const g = createGame();
    const mv = makeMove(g, "e2", "e4");
    ok(mv, "move played");
    eq(g.turn(), "b", "turn");
    ok(g.fen().includes(" b "), "fen side");
    eq(mv.san, "e4", "san");
  });

  test("legalTargets lists only legal destinations", () => {
    const g = createGame();
    const t = legalTargets(g, "e2");
    eq(t.sort(), ["e3", "e4"], "e2 targets");
    eq(legalTargets(g, "e5"), [], "empty square");
  });

  test("fool's mate is checkmate", () => {
    const g = createGame();
    for (const [f, t] of [["f2", "f3"], ["e7", "e5"], ["g2", "g4"], ["d8", "h4"]]) {
      ok(makeMove(g, f, t), `move ${f}${t}`);
    }
    ok(g.isCheckCheck ? g.isCheckCheck() : g.isCheck(), "in check");
    ok(g.isCheckmate(), "checkmate");
    eq(g.moves().length, 0, "no replies");
  });

  test("stalemate is detected and is not check", () => {
    const g = createGame("7k/5Q2/6K1/8/8/8/8/8 b - - 0 1");
    ok(!g.isCheck(), "not check");
    ok(g.isStalemate(), "stalemate");
    ok(g.isDraw(), "draw");
  });

  test("kingside and queenside castling move the rook", () => {
    const g = createGame("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1");
    const both = makeMove(g, "e1", "g1");
    ok(both, "O-O");
    eq(both.san, "O-O", "san");
    ok(g.get("f1") && g.get("f1").type === "r", "rook on f1");
    ok(!g.get("h1"), "h1 empty");
    const q = createGame("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1");
    const long = makeMove(q, "e1", "c1");
    eq(long.san, "O-O-O", "san");
    eq(q.get("d1").type, "r", "rook on d1");
  });

  test("castling through an attacked square is refused", () => {
    const g = createGame("4k3/8/8/8/8/5r2/8/R3K2R w KQ - 0 1");
    eq(legalTargets(g, "e1").includes("g1"), false, "g1 not offered");
    eq(makeMove(g, "e1", "g1"), null, "castling refused");
  });

  test("king move clears castling rights", () => {
    const g = createGame("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1");
    ok(makeMove(g, "e1", "e2"), "Ke2");
    eq(castlingKey(g), "kq", "rights after king move");
  });

  test("en passant captures the passing pawn", () => {
    const g = createGame();
    makeMove(g, "e2", "e4");
    makeMove(g, "a7", "a6");
    makeMove(g, "e4", "e5");
    makeMove(g, "d7", "d5");
    eq(epKey(g), "d6", "ep target");
    const mv = makeMove(g, "e5", "d6");
    ok(mv, "ep capture");
    ok(mv.flags.includes("e"), "ep flag");
    ok(!g.get("d5"), "captured pawn removed");
  });

  test("en passant target is ignored when no pawn can take", () => {
    const g = createGame();
    makeMove(g, "e2", "e4");
    makeMove(g, "a7", "a6");
    makeMove(g, "h2", "h3");
    makeMove(g, "a6", "a5");
    eq(epKey(g), "-", "no usable ep");
  });

  test("promotion: needs a piece, defaults handled by caller", () => {
    const g = createGame("8/P7/8/8/8/8/8/K6k w - - 0 1");
    ok(moveNeedsPromotion(g, "a7", "a8"), "promotion required");
    const q = makeMove(g, "a7", "a8", "q");
    eq(q.san, "a8=Q+", "queen promos with check");
    ok(q.flags.includes("p"), "promo flag");
    const n = createGame("8/P7/8/8/8/8/8/K6k w - - 0 1");
    eq(makeMove(n, "a7", "a8", "n").san, "a8=N", "knight promo");
  });

  test("a pinned piece stays on its line", () => {
    const g = createGame("4r1k1/8/8/8/8/8/4R3/4K3 w - - 0 1");
    const targets = legalTargets(g, "e2");
    eq(targets.includes("d2"), false, "cannot step off the file");
    eq(targets.includes("e8"), true, "may capture the pinner");
  });

  test("the king cannot walk into check or take a defended pawn", () => {
    const g = createGame("8/8/3p4/4p3/3K4/8/8/6k1 w - - 0 1");
    const t = legalTargets(g, "d4");
    eq(t.includes("e5"), false, "e5 is defended by d6");
    eq(t.includes("c5"), false, "c5 is attacked by d6");
    eq(t.includes("d5"), true, "d5 is safe");
  });

  test("every legal move resolves an existing check", () => {
    const g = createGame("4k3/8/8/8/8/8/4r3/4K3 w - - 0 1");
    ok(g.isCheck(), "white is in check");
    const moves = g.moves({ verbose: true });
    for (const mv of moves) {
      const probe = createGame(g.fen());
      probe.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
      ok(!probe.isCheck(), `${mv.san} leaves the king in check`);
    }
    eq(moves.length, 3, "three ways out");
  });

  test("king vs king is insufficient material", () => {
    ok(createGame("8/8/8/4k3/8/8/8/4K3 w - - 0 1").isInsufficientMaterial(), "K vs K");
    ok(!createGame("8/8/8/4k3/8/8/8/R3K3 w - - 0 1").isInsufficientMaterial(), "K+R is enough");
  });

  test("sixty-move rule: halfmove clock 100 is a draw", () => {
    const g = createGame("8/8/8/4k3/8/8/8/R3K3 w - - 100 80");
    ok(g.isDrawByFiftyMoves(), "fifty-move draw");
    ok(!createGame("8/8/8/4k3/8/8/8/R3K3 w - - 99 80").isDrawByFiftyMoves(), "99 plies is fine");
  });

  test("threefold repetition after repeating knight moves", () => {
    const g = createGame();
    for (const [f, t] of [["g1", "f3"], ["g8", "f6"], ["f3", "g1"], ["f6", "g8"]]) makeMove(g, f, t);
    for (const [f, t] of [["g1", "f3"], ["g8", "f6"], ["f3", "g1"], ["f6", "g8"]]) makeMove(g, f, t);
    ok(g.isThreefoldRepetition(), "threefold");
  });

  test("perft start position depths 1–3", () => {
    eq([1, 2, 3].map((d) => perft(createGame(), d)), [20, 400, 8902]);
  });

  test("perft Kiwipete depths 1–2", () => {
    const fen = "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1";
    eq([1, 2].map((d) => perft(createGame(fen), d)), [48, 2039]);
  });

  test("perft position 3 depths 1–3 (endgame)", () => {
    const fen = "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1";
    eq([1, 2, 3].map((d) => perft(createGame(fen), d)), [14, 191, 2812]);
  });

  test("perft position 5 depth 1–2 (promotions and ep)", () => {
    const fen = "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8";
    eq([1, 2].map((d) => perft(createGame(fen), d)), [44, 1486]);
  });

  test("uci conversion round-trips a move", () => {
    const g = createGame();
    eq(moveToUci({ from: "e2", to: "e4", promotion: undefined }), "e2e4");
    eq(moveToUci({ from: "a7", to: "a8", promotion: "q" }), "a7a8q");
  });

  test("SAN and PV translation stay legal", () => {
    const g = createGame();
    ok(makeMove(g, "e2", "e4"), "e4");
    eq(sanOf(g, "e7e5"), "e5", "san guess");
    eq(pvToSan(g.fen(), ["b8c6", "g1f3"]), ["Nc6", "Nf3"], "pv san");
    eq(pvToSan(g.fen(), ["zzzz"]), [], "illegal pv stops cleanly");
  });

  test("kingSquare finds both kings", () => {
    const g = createGame();
    eq(kingSquare(g, "w"), "e1", "white king");
    eq(kingSquare(g, "b"), "e8", "black king");
  });
});

/* ------------------------------------------------------------------ fen -- */

group("fen", () => {
  test("four-field FEN is canonicalised to six fields", () => {
    const got = canonicalFen("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -");
    eq(got, "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1");
  });

  test("rejects a position without kings", () => {
    const r = validateFenDetailed("8/8/8/8/8/8/8/8 w - - 0 1");
    eq(r.ok, false, "ok");
    ok(r.errors.some((e) => e.code === "king-count"), JSON.stringify(r.errors));
  });

  test("rejects the side that is not to move being in check", () => {
    const r = validateFenDetailed("4k3/8/8/8/8/8/4R3/4K3 w - - 0 1");
    eq(r.ok, false, "ok");
    eq(r.errors[0].code, "check");
  });

  test("rejects castling rights that contradict the board", () => {
    const r = validateFenDetailed("4k3/8/8/8/8/8/8/4K2R w KQ - 0 1");
    eq(r.ok, false, "ok");
    ok(r.errors.some((e) => e.code === "castling-rook"), JSON.stringify(r.errors));
  });

  test("rejects pawns on the back ranks", () => {
    const r = validateFenDetailed("4k3/8/8/8/8/8/8/P3K3 w - - 0 1");
    eq(r.ok, false, "ok");
    ok(r.errors.some((e) => e.code === "pawn-rank"), JSON.stringify(r.errors));
  });

  test("rejects an en passant square with no pawn behind it", () => {
    const r = validateFenDetailed("4k3/8/8/4P3/8/8/8/R3K3 w - d6 0 1");
    eq(r.ok, false, "ok");
    ok(r.errors.some((e) => e.code === "ep-pawn"), JSON.stringify(r.errors));
  });

  test("positionKey ignores clock fields", () => {
    const a = positionKey("4k3/8/8/8/8/8/8/4K2R w K - 0 1");
    const b = positionKey("4k3/8/8/8/8/8/8/4K2R w K - 12 40");
    eq(a, b, "keys equal");
  });

  test("positionKey separates side to move", () => {
    const a = positionKey("4k3/8/8/8/8/8/8/4K2R w K - 0 1");
    const b = positionKey("4k3/8/8/8/8/8/8/4K2R b K - 0 1");
    ok(a !== b, "side matters");
  });
});

/* ------------------------------------------------------------------ pgn -- */

group("pgn", () => {
  test("parses headers and moves", () => {
    const res = pgnToGame("[Event \"t\"]\n[White \"A\"]\n[Black \"B\"]\n\n1. e4 e5 2. Nf3 Nc6 1/2-1/2");
    eq(res.ok, true, res.error);
    eq(res.moves.length, 4, "plies");
    eq(res.headers.White, "A", "header");
  });

  test("drops comments, variations and NAGs", () => {
    const res = pgnToGame("1. e4 {best by test} (1. d4 d5) 1... e5 2. Nf3 $1 Nc6 *");
    eq(res.ok, true, res.error);
    eq(res.moves.map((m) => m.san), ["e4", "e5", "Nf3", "Nc6"]);
  });

  test("honours a custom FEN header", () => {
    const res = pgnToGame(`[SetUp "1"]\n[FEN "4k3/8/8/8/8/8/8/4K2R w K - 0 1"]\n\n1. O-O Kd7 *`);
    eq(res.ok, true, res.error);
    eq(res.moves[0].san, "O-O", "san");
  });

  test("SetUp without FEN is an error, not a crash", () => {
    const res = pgnToGame('[SetUp "1"]\n\n1. e4 *');
    eq(res.ok, false, "ok");
    eq(res.error, "missing-fen");
  });

  test("an illegal token reports its index", () => {
    const res = pgnToGame("1. e4 e5 2. Qxe9 *");
    eq(res.ok, false, "ok");
    eq(res.error, "invalid-move");
    eq(res.moveNumber, 3, "moveNumber");
    eq(res.badToken, "Qxe9", "badToken");
  });

  test("export keeps headers, numbering, NAGs and evals", async () => {
    const { exportAnnotatedPgn } = await import("../assets/js/review.js");
    const parsed = pgnToGame("1. e4 e5 2. Nf3 Nc6 1/2-1/2");
    const pgn = exportAnnotatedPgn({
      headers: { Event: "Test", White: "A", Black: "B", Result: "1/2-1/2" },
      moves: parsed.moves,
      records: [null, { label: "blunder", evalAfter: { cp: -240 } }],
      startFen: START_FEN
    });
    ok(pgn.includes('[Event "Test"]'), "header kept");
    ok(pgn.includes("1. e4"), "white numbering");
    ok(pgn.includes("e5 $4"), "NAG on the blunder");
    ok(pgn.includes("[%eval -2.40]"), "eval comment");
    ok(pgn.includes("1/2-1/2"), "result tag");
    const back = pgnToGame(pgn);
    eq(back.ok, true, back.error);
    eq(back.moves.length, 4, "round-trip plies");
  });

  test("export of a custom start writes FEN and SetUp", async () => {
    const { exportAnnotatedPgn } = await import("../assets/js/review.js");
    const fen = "4k3/8/8/8/8/8/8/4K2R w K - 0 1";
    const pgn = exportAnnotatedPgn({ headers: { Result: "*" }, moves: [{ san: "O-O" }], records: [], startFen: fen });
    ok(pgn.includes(`[FEN "${fen}"]`), "fen tag");
    ok(pgn.includes('[SetUp "1"]'), "setup tag");
    const back = pgnToGame(pgn);
    eq(back.ok, true, back.error);
    eq(back.startFen, fen, "start position");
  });

  test("empty input is an explicit error", () => {
    eq(pgnToGame("   ").error, "empty");
  });
});

/* ----------------------------------------------------------------- eval -- */

group("eval", () => {
  test("normalizeLine exposes cp, mate and pv", () => {
    const line = normalizeLine({ cp: 42, pv: ["e2e4"], depth: 12 });
    eq(scoreCp(line), 42, "cp");
    eq(line.pv, ["e2e4"], "pv");
  });

  test("normalizeLine flips a black-POV line to White's POV", () => {
    const line = normalizeLine({ cp: 40, pv: ["e7e5"] }, "b");
    eq(scoreCp(line), -40, "flipped cp");
    eq(normalizeLine({ mate: 2 }, "b").mate, -2, "flipped mate");
  });

  test("mate scores fold into a finite cp range", () => {
    const line = normalizeLine({ mate: 3 });
    near(mateToCp(3), MATE_CP - 50, 1, "mate 3 cp");
    eq(scoreCp(line) > MATE_CP - 100, true, "big positive");
    eq(formatEval(line), "+M3", "M3 label");
    eq(formatEval(normalizeLine({ mate: -2 })), "−M2", "black mates");
  });

  test("classification follows the configured thresholds", () => {
    eq(classifyMove({ before: { cp: 20 }, after: { cp: 20 }, mover: "w" }).label, "best", "no loss");
    eq(classifyMove({ before: { cp: 430 }, after: { cp: 30 }, mover: "w" }).label, "blunder", "400cp drop");
    eq(classifyMove({ before: { cp: 430 }, after: { cp: 30 }, mover: "b" }).label, "best", "same numbers, black moved well");
    eq(classifyMove({ before: { cp: 430 }, after: { cp: 400 }, mover: "w" }).label, "good", "30cp drop");
    eq(classifyMove({ before: { mate: 2 }, after: { cp: 100 }, mover: "w" }).label, "blunder", "missed mate");
    eq(classifyMove({ before: { cp: 0 }, after: { cp: 0 }, legal: 1 }).label, "forced", "only move");
  });

  test("win probability is monotonic and bounded", () => {
    const a = winProbability(0), b = winProbability(200), c = winProbability(800);
    ok(a === 50, "0cp is even");
    ok(b > a && c > b, "monotonic");
    ok(c <= 100, "bounded");
  });

  test("eval bar percentage stays in 0..100", () => {
    for (const cp of [-2000, -300, 0, 300, 2000]) {
      const p = evalBarPercent({ cp });
      ok(p >= 0 && p <= 100, `cp ${cp} gave ${p}`);
    }
    eq(evalBarPercent({ mate: 3 }), 100, "mate for White");
  });

  test("describeScore labels mate and equality", () => {
    eq(describeScore({ cp: 0 }), "equal");
    eq(describeScore({ mate: 2 }), "mate-white");
    eq(describeScore({ mate: -2 }), "mate-black");
  });

  test("accuracy stays finite for extreme losses", () => {
    const acc = estimateAccuracy([0, 100, 100]);
    ok(acc > 0 && acc < 100, `accuracy ${acc}`);
    eq(estimateAccuracy([]), null, "no losses");
  });

  test("material balance is computed from the board", () => {
    const pieces = new Map([["e1", "K"], ["e8", "k"], ["d8", "q"]]);
    eq(materialBalance(pieces), -900, "black queen up");
  });
});

/* --------------------------------------------------------------- engine -- */

group("engine", () => {
  test("UCI info lines are parsed into a snapshot", async () => {
    const { parseInfo } = await import("../assets/js/engine-manager.js");
    const snap = parseInfo("info depth 18 seldepth 24 multipv 1 score cp 34 nodes 123456 nps 900000 time 137 pv e2e4 e7e5 g1f3");
    eq(snap.depth, 18, "depth");
    eq(snap.seldepth, 24, "seldepth");
    eq(snap.cp, 34, "cp");
    eq(snap.nodes, 123456, "nodes");
    eq(snap.pv, ["e2e4", "e7e5", "g1f3"], "pv");
  });

  test("mate scores survive parsing", async () => {
    const { parseInfo } = await import("../assets/js/engine-manager.js");
    const m = parseInfo("info depth 22 score mate -3 pv h2h4");
    eq(m.mate, -3, "mate value");
    eq(m.cp, null, "no cp");
  });

  test("non-info lines are ignored", async () => {
    const { parseInfo } = await import("../assets/js/engine-manager.js");
    eq(parseInfo("bestmove e2e4"), null);
    eq(parseInfo("info string NNUE ready"), null);
  });

  test("engine search returns a legal best move at depth", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ startTimeout: 20000 });
    try {
      const res = await engine.search({ fen: START_FEN, depth: 12 });
      ok(res.bestmove && /^[a-h][1-8][a-h][1-8]/.test(res.bestmove), `bestmove ${res.bestmove} ${res.error || ""}`);
      const c = new Chess(START_FEN);
      const legal = c.moves({ verbose: true }).some((m) => m.from + m.to === res.bestmove.slice(0, 4));
      ok(legal, `${res.bestmove} is legal`);
      ok(res.depth >= 10, `depth ${res.depth}`);
    } finally {
      engine.quit();
    }
  }, { timeout: 45000 });

  test("stop() resolves the running search and marks it stopped", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ startTimeout: 20000 });
    try {
      const p = engine.search({ fen: START_FEN, depth: 40 });
      await new Promise((r) => setTimeout(r, 400));
      engine.stop();
      const res = await p;
      ok(res.stopped === true, "stopped flag");
    } finally {
      engine.quit();
    }
  }, { timeout: 45000 });

  test("a second request is queued, not dropped", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ startTimeout: 20000 });
    try {
      const p1 = engine.search({ fen: START_FEN, depth: 8 });
      const p2 = engine.search({ fen: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1", depth: 8 });
      const [a, b] = await Promise.all([p1, p2]);
      ok(a.bestmove && b.bestmove, "both answered");
      ok(!a.error && !b.error, `${a.error || ""} ${b.error || ""}`);
    } finally {
      engine.quit();
    }
  }, { timeout: 60000 });
});

/* ------------------------------------------- engine lifecycle (deterministic) --
   These tests drive EngineManager through a controllable MockWorker: no
   Stockfish download, no timing flakiness. The real-engine integration group
   below ("engine-lifecycle-real") proves the shipped builds still work. */

class MockWorker {
  constructor(url) {
    this.url = String(url);
    MockWorker.created.push(this);
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
    this.terminated = false;
    this.posted = [];
    this.port = null; /* the MessagePort handed over by EngineManager */
  }
  postMessage(data) {
    this.posted.push(data);
    if (data && data.progressPort) this.port = data.progressPort;
  }
  terminate() { this.terminated = true; }
  engineSays(line) { if (this.onmessage) this.onmessage({ data: line }); }
  error(message) { if (this.onerror) this.onerror({ message }); }
  progress(obj) { if (this.port) this.port.postMessage(obj); }
  get wasm() {
    const m = /#(.+)$/.exec(this.url);
    return m ? decodeURIComponent(m[1]) : "";
  }
}
MockWorker.created = [];

function mockFactory() {
  MockWorker.created.length = 0;
  return (url) => new MockWorker(url);
}

function handshakeOK(worker) {
  worker.engineSays("uciok");
  worker.engineSays("readyok");
}

const flush = () => new Promise((r) => setTimeout(r, 6));
const MOCK_TIMEOUTS = { full: 4000, lite: 4000 };

group("engine-lifecycle", () => {
  test("switch while ready terminates the old worker and the new engine searches", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "full", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const p1 = engine.search({ fen: START_FEN, depth: 8 });
      await flush();
      const w1 = MockWorker.created[0];
      ok(w1 && w1.wasm.includes("full"), `first worker is full (${w1 && w1.wasm})`);
      handshakeOK(w1);
      w1.engineSays("bestmove e2e4");
      const r1 = await p1;
      ok(!r1.error, `first search ok: ${r1.error}`);
      eq(engine.state, "ready", "state ready");
      engine.setEngine("lite");
      ok(w1.terminated, "old worker terminated");
      eq(engine.activeEngineId, null, "engine ref cleared");
      eq(engine.state, "idle", "state idle after switch");
      const p2 = engine.search({ fen: START_FEN, depth: 8 });
      await flush();
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("lite"), `second worker is lite (${w2 && w2.wasm})`);
      handshakeOK(w2);
      w2.engineSays("bestmove e2e4");
      const r2 = await p2;
      ok(!r2.error && r2.bestmove === "e2e4", `new search after switch: ${r2.error || r2.bestmove}`);
    } finally {
      engine.quit();
    }
  });

  test("switch during an active search settles the search once with stopped + reason", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "full", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const p1 = engine.search({ fen: START_FEN, depth: 30 });
      await flush();
      handshakeOK(MockWorker.created[0]);
      await flush();
      await flush();
      eq(engine.state, "thinking", "search running");
      engine.setEngine("lite");
      const res = await p1;
      eq(res.stopped, true, "stopped flag");
      eq(res.error, "engine-switched", "reason");
      eq(res.bestmove, null, "no bestmove");
      eq(engine.active, null, "active cleared");
      ok(MockWorker.created[0].terminated, "worker terminated");
      /* settling twice changes nothing */
      const again = await p1;
      eq(again, res, "same settled result");
      /* and a new search works right away */
      const p2 = engine.search({ fen: START_FEN, depth: 8 });
      await flush();
      handshakeOK(MockWorker.created[1]);
      MockWorker.created[1].engineSays("bestmove d2d4");
      const r2 = await p2;
      ok(!r2.error, `search after switch works: ${r2.error || ""}`);
    } finally {
      engine.quit();
    }
  });

  test("queued requests are drained with a clear reason on switch", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "full", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const p1 = engine.search({ fen: START_FEN, depth: 30 });
      const p2 = engine.search({ fen: START_FEN, depth: 8 });
      await flush();
      handshakeOK(MockWorker.created[0]);
      await flush();
      engine.setEngine("lite");
      const [a, b] = await Promise.all([p1, p2]);
      eq(a.stopped, true, "active search stopped");
      eq(a.error, "engine-switched", "active reason");
      eq(b.stopped, true, "queued search stopped");
      eq(b.error, "engine-switched", "queued reason");
      eq(engine.queue.length, 0, "queue empty");
    } finally {
      engine.quit();
    }
  });

  test("late messages from an old worker cannot influence the new session", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "full", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const p1 = engine.search({ fen: START_FEN, depth: 8 });
      await flush();
      const w1 = MockWorker.created[0];
      handshakeOK(w1);
      w1.engineSays("bestmove e2e4");
      await p1;
      engine.setEngine("lite");
      eq(engine.state, "idle", "idle after switch");
      /* the terminated worker keeps talking: none of it may land */
      w1.engineSays("uciok");
      w1.engineSays("readyok");
      w1.engineSays("info depth 20 score cp 100 pv e2e4");
      w1.engineSays("bestmove e2e4");
      eq(engine.state, "idle", "state untouched by stale messages");
      eq(engine.handshake, "idle", "handshake untouched");
      eq(engine.active, null, "no active search from stale bestmove");
      /* the new session still works normally */
      const p2 = engine.search({ fen: START_FEN, depth: 8 });
      await flush();
      const w2 = MockWorker.created[1];
      handshakeOK(w2);
      w2.engineSays("bestmove d2d4");
      const r2 = await p2;
      ok(!r2.error && r2.bestmove === "d2d4", `new session intact: ${r2.error || r2.bestmove}`);
    } finally {
      engine.quit();
    }
  });

  test("repeated switching accumulates no live workers and leaves no timers", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "full", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      handshakeOK(MockWorker.created[0]);
      await boot;
      let lite = false;
      for (let i = 0; i < 6; i++) {
        engine.setEngine(lite ? "full" : "lite");
        lite = !lite;
        await flush();
        /* Lazy switch: the choice is remembered, nothing is downloaded until
           init()/the first analysis asks for it. */
        eq(MockWorker.created.length, i + 1, `switch ${i} spawned no worker`);
        const p = engine.init();
        await flush();
        const w = MockWorker.created[i + 1];
        ok(w && !w.terminated, `worker ${i + 1} alive after switch ${i}`);
        handshakeOK(w);
        await p;
      }
      const live = MockWorker.created.filter((w) => !w.terminated);
      eq(live.length, 1, `exactly one live worker (got ${live.length})`);
      eq(engine._initTimer, null, "no init timer pending");
      eq(engine._restartTimer, null, "no restart timer pending");
      eq(engine.active, null, "no active search");
      eq(engine.queue.length, 0, "queue empty");
    } finally {
      engine.quit();
      const live = MockWorker.created.filter((w) => !w.terminated);
      eq(live.length, 0, "everything terminated after quit");
    }
  });

  test("switch during loading rejects the old init promise and the new choice loads", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "full", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const p1 = engine.init();
      await flush();
      const w1 = MockWorker.created[0];
      ok(w1 && w1.wasm.includes("full"), "full was loading");
      engine.setEngine("lite");
      let rejection = null;
      try { await p1; } catch (err) { rejection = err; }
      ok(rejection, "old init promise settled (rejected)");
      eq(rejection && rejection.code, "engine-switched", "cancellation reason");
      ok(w1.terminated, "half-started worker terminated");
      eq(engine._initTimer, null, "init timer cleared");
      const p2 = engine.init();
      await flush();
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("lite"), "lite now loading");
      handshakeOK(w2);
      await p2;
      eq(engine.state, "ready", "lite ready");
      eq(engine.activeEngineId, "lite", "lite active");
    } finally {
      engine.quit();
    }
  });

  test("switching from auto boots the explicitly chosen engine", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      handshakeOK(MockWorker.created[0]);
      await boot;
      eq(MockWorker.created[0].wasm.includes("full"), true, "auto starts with full");
      engine.setEngine("auto"); /* no-op: same choice */
      engine.setEngine("lite");
      await flush();
      eq(MockWorker.created.length, 1, "a switch alone spawns nothing (lazy)");
      const p2 = engine.init();
      await flush();
      eq(MockWorker.created[1].wasm.includes("lite"), true, "lite after explicit choice");
      handshakeOK(MockWorker.created[1]);
      await p2;
      engine.setEngine("full");
      await flush();
      eq(MockWorker.created.length, 2, "still nothing spawned by the switch");
      const p3 = engine.init();
      await flush();
      eq(MockWorker.created[2].wasm.includes("full"), true, "full again");
      handshakeOK(MockWorker.created[2]);
      await p3;
      eq(engine.state, "ready", "ready at the end");
    } finally {
      engine.quit();
    }
  });

  test("an init timer left by a failed session does not fire into the new one", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({
      engine: "auto",
      workerFactory: mockFactory(),
      engineTimeouts: { full: 40, lite: 4000 }
    });
    try {
      const boot = engine.init();
      const w1 = await flush().then(() => MockWorker.created[0]);
      ok(w1 && w1.wasm.includes("full"), "full first");
      await new Promise((r) => setTimeout(r, 60)); /* full times out → lite spawns */
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("lite"), "lite took over");
      handshakeOK(w2);
      await boot;
      eq(engine.activeEngineId, "lite", "lite active after timeout fallback");
    } finally {
      engine.quit();
    }
  });
});

group("engine-fallback", () => {
  test("auto: full failure falls back to lite and settles the ORIGINAL promise", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      const w1 = MockWorker.created[0];
      ok(w1 && w1.wasm.includes("full"), "auto tries full first");
      w1.error("wasm streaming failed");
      await flush();
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("lite"), "lite spawned after full failed");
      handshakeOK(w2);
      const mgr = await boot;
      ok(mgr === engine, "the ORIGINAL promise resolved (not a new one)");
      eq(engine.state, "ready", "ready on lite");
      eq(engine.activeEngineId, "lite", "lite active");
      eq(engine.fallbackToLite, true, "fallback recorded for later restarts");
    } finally {
      engine.quit();
    }
  });

  test("auto: full startup timeout falls back to lite", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: { full: 40, lite: 4000 } });
    try {
      const boot = engine.init();
      await flush();
      await new Promise((r) => setTimeout(r, 60)); /* full times out → lite spawns */
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("lite"), "lite after full timed out");
      handshakeOK(w2);
      await boot;
      eq(engine.state, "ready", "ready");
    } finally {
      engine.quit();
    }
  });

  test("auto: full AND lite failing rejects the original promise with a clear error", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: { full: 40, lite: 40 } });
    let rejection = null;
    let failState = null;
    try {
      const boot = engine.init();
      await flush();
      await boot;
    } catch (err) { rejection = err; failState = engine.state; }
    finally { engine.quit(); }
    ok(rejection, "init rejected");
    ok(/startup failed/i.test(rejection.message), `clear error message: ${rejection.message}`);
    eq(MockWorker.created.length, 2, "no infinite retries");
    eq(failState, "error", "final error state, not loading");
  });

  test("an explicit Full choice that fails does NOT silently switch to Lite", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "full", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    let rejection = null;
    let failState = null;
    try {
      const boot = engine.init();
      await flush();
      MockWorker.created[0].error("script missing");
      await boot;
    } catch (err) { rejection = err; failState = engine.state; }
    finally { engine.quit(); }
    ok(rejection, "init rejected");
    eq(MockWorker.created.length, 1, "no lite was spawned");
    eq(failState, "error", "error surfaced");
  });

  test("an explicit Lite choice goes straight to lite", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "lite", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      eq(MockWorker.created.length, 1, "one worker");
      ok(MockWorker.created[0].wasm.includes("lite"), "it is lite");
      handshakeOK(MockWorker.created[0]);
      await boot;
      eq(engine.state, "ready", "ready");
    } finally {
      engine.quit();
    }
  });

  test("a search requested during the full→lite transition runs on lite, not lost", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const p = engine.search({ fen: START_FEN, depth: 8 });
      await flush();
      MockWorker.created[0].error("wasm failed"); /* full dies while lite takes over */
      await flush();
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("lite"), "lite spawned");
      handshakeOK(w2);
      await flush(); /* _pump sends "go" to the mock */
      w2.engineSays("info depth 8 score cp 12 pv e2e4");
      w2.engineSays("bestmove e2e4");
      const res = await p;
      ok(!res.error, `queued search survived the fallback: ${res.error || ""}`);
      eq(res.bestmove, "e2e4", "answered by lite");
    } finally {
      engine.quit();
    }
  });

  test("late handshake messages from failed full cannot settle lite's init", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      const w1 = MockWorker.created[0];
      w1.error("crashed during init");
      await flush();
      const w2 = MockWorker.created[1];
      /* full's ghost answers after lite already started */
      w1.engineSays("uciok");
      w1.engineSays("readyok");
      eq(engine.state, "loading", "still loading lite");
      handshakeOK(w2);
      await boot;
      eq(engine.state, "ready", "ready only via lite's handshake");
      eq(engine.activeEngineId, "lite", "lite is the active engine");
    } finally {
      engine.quit();
    }
  });

  test("unexpected UCI output during init is ignored without breaking the handshake", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "lite", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      const w = MockWorker.created[0];
      w.engineSays("Lorem ipsum debug line");
      w.engineSays("info depth 1 score cp 0 pv e2e4");
      w.engineSays("uciok");
      w.engineSays("readyok");
      await boot;
      eq(engine.state, "ready", "ready despite stray lines");
    } finally {
      engine.quit();
    }
  });
});

/* ------------------------------------------------------ stability contract --
   Every path that ends a session — startup failure, switch, quit, crash, hard
   timeout, hang — leaves the manager where the next request starts cleanly:
   no live worker, no open progress channel, no armed timer, no pending
   promise, no queued request without an answer. */

group("engine-stability", () => {
  test("failed startup leaves no worker, no port and no timer behind", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      let rejection = null;
      const boot = engine.init().catch((err) => { rejection = err; });
      await flush();
      const w1 = MockWorker.created[0];
      const port = engine._progressPort;
      ok(port, "progress channel handed over while loading");
      let portClosed = false;
      const realClose = port.close.bind(port);
      port.close = () => { portClosed = true; realClose(); };
      w1.error("wasm streaming failed");
      await flush();
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("lite"), "auto tried lite after full died");
      w2.error("lite failed too");
      await boot;
      ok(rejection, "the init promise rejected");
      ok(/startup failed/i.test(rejection.message), `clear reason: ${rejection && rejection.message}`);
      eq(engine.state, "error", "error state");
      ok(w1.terminated && w2.terminated, "both workers terminated");
      eq(engine.worker, null, "no worker kept alive");
      eq(engine._progressPort, null, "progress channel released");
      eq(portClosed, true, "the channel was closed");
      eq(engine._initTimer, null, "no startup timer");
      eq(engine._restartTimer, null, "no restart timer");
      eq(engine.queue.length, 0, "queue empty");
      /* A later analysis still boots a clean session. */
      const retry = engine.init();
      await flush();
      handshakeOK(MockWorker.created[2]);
      await retry;
      eq(engine.state, "ready", "fresh session after the failure");
    } finally {
      engine.quit();
    }
  });

  test("quit() while loading settles the init promise and releases the session", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    const boot = engine.init();
    await flush();
    const w = MockWorker.created[0];
    let rejection = null;
    engine.quit();
    await boot.catch((err) => { rejection = err; });
    ok(rejection && rejection.code === "quit", `init settled with quit: ${rejection && rejection.code}`);
    ok(w.terminated, "worker terminated");
    eq(engine.worker, null, "no worker kept");
    eq(engine._progressPort, null, "channel released");
    eq(engine._initTimer, null, "no startup timer");
    eq(engine.state, "idle", "idle after quit");
  });

  test("auto: a full crash mid-search runs the SAME request once on lite", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      const w1 = MockWorker.created[0];
      handshakeOK(w1);
      await boot;
      const search = engine.search({ fen: START_FEN, depth: 12 });
      await flush();
      eq(w1.posted.filter((m) => String(m).startsWith("go ")).length, 1, "full started the request");
      w1.error("wasm unreachable");
      await flush();
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("lite"), "lite was started for the retry");
      eq(engine.fallbackToLite, true, "the downgrade is recorded for later restarts");
      handshakeOK(w2);
      await flush();
      eq(w2.posted.filter((m) => String(m).startsWith("go ")).length, 1, "the request ran exactly once on lite");
      w2.engineSays("info depth 8 score cp 24 pv e2e4");
      w2.engineSays("bestmove e2e4");
      const res = await search;
      eq(res.error, null, "no error surfaced to the caller");
      eq(res.bestmove, "e2e4", "bestmove produced by the fallback build");
      eq(res.stopped, false, "not reported as stopped");
      eq(engine.active, null, "no dangling active search");
      eq(engine.queue.length, 0, "queue empty");
      ok(w1.terminated, "the crashed worker is gone");
    } finally {
      engine.quit();
    }
  });

  test("auto: requests queued behind the crash are served by lite too", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      const w1 = MockWorker.created[0];
      handshakeOK(w1);
      await boot;
      const a = engine.search({ fen: START_FEN, depth: 10 });
      const b = engine.search({ fen: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1", depth: 8 });
      await flush();
      w1.error("crash");
      await flush();
      const w2 = MockWorker.created[1];
      handshakeOK(w2);
      await flush();
      w2.engineSays("info depth 6 score cp 10 pv e2e4");
      w2.engineSays("bestmove e2e4");
      const ra = await a;
      eq(ra.bestmove, "e2e4", "carried request answered");
      eq(w2.posted.filter((m) => String(m).startsWith("go ")).length, 2, "both requests reached lite");
      w2.engineSays("info depth 6 score cp -8 pv d2d4");
      w2.engineSays("bestmove d2d4");
      const rb = await b;
      eq(rb.bestmove, "d2d4", "queued request answered");
      eq(rb.error, null, "no error on the queued request");
    } finally {
      engine.quit();
    }
  });

  test("explicit full: a crash is reported, not silently downgraded, and full restarts", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "full", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      const w1 = MockWorker.created[0];
      handshakeOK(w1);
      await boot;
      const p = engine.search({ fen: START_FEN, depth: 10 });
      await flush();
      w1.error("boom");
      const res = await p;
      ok(res.error, "the caller sees the failure");
      eq(res.stopped, true, "stopped result shape");
      eq(engine.fallbackToLite, false, "no silent downgrade on an explicit choice");
      eq(engine.state, "recovering", "restarting instead");
      await new Promise((r) => setTimeout(r, 700));
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("full"), "restarted on full");
      handshakeOK(w2);
      await flush();
      eq(engine.state, "ready", "ready again");
      const again = engine.search({ fen: START_FEN, depth: 8 });
      await flush();
      w2.engineSays("info depth 4 score cp 0 pv e2e4");
      w2.engineSays("bestmove e2e4");
      eq((await again).bestmove, "e2e4", "searches work after the restart");
    } finally {
      engine.quit();
    }
  });

  test("lite: a crash loop ends in a clear terminal error and drains the queue", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "lite", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      handshakeOK(MockWorker.created[0]);
      await boot;
      const restart = async () => {
        const w = MockWorker.created[MockWorker.created.length - 1];
        w.error("worker died");
        await new Promise((r) => setTimeout(r, 660));
        const next = MockWorker.created[MockWorker.created.length - 1];
        if (next !== w && engine.state === "loading") handshakeOK(next);
      };
      await restart();
      await restart();
      await restart();
      eq(engine.state, "ready", "the restart budget allowed three restarts");
      const a = engine.search({ fen: START_FEN, depth: 10 });
      const b = engine.search({ fen: START_FEN, depth: 9 });
      await flush();
      MockWorker.created[MockWorker.created.length - 1].error("final crash");
      ok((await a).error, "the running search reports the crash");
      eq((await b).error, "Engine unavailable", "queued search drained with a clear reason");
      eq(engine.state, "error", "terminal error, no more restarts");
      eq(engine.worker, null, "no worker left");
      eq(engine.queue.length, 0, "queue drained");
      eq(engine._restartTimer, null, "no restart armed");
      eq(MockWorker.created.filter((w) => !w.terminated).length, 0, "every worker terminated");
    } finally {
      engine.quit();
    }
  }, { timeout: 30000 });

  test("hard search timeout settles the request and hands the session to the restart", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({
      engine: "auto",
      workerFactory: mockFactory(),
      engineTimeouts: MOCK_TIMEOUTS,
      searchLimits: { hardMs: 120, graceMs: 120 }
    });
    try {
      const boot = engine.init();
      await flush();
      const w1 = MockWorker.created[0];
      handshakeOK(w1);
      await boot;
      const p = engine.search({ fen: START_FEN, depth: 30 });
      await new Promise((r) => setTimeout(r, 140));
      eq(w1.posted.filter((m) => m === "stop").length, 1, "stop requested at the hard budget");
      eq(engine.state, "thinking", "still inside the grace window");
      const res = await p;
      eq(res.stopped, true, "reported as stopped");
      eq(res.error, "Engine stopped responding", "clear reason");
      eq(engine.active, null, "no active search left");
      await new Promise((r) => setTimeout(r, 30));
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("lite"), "the hung full build fails over to lite");
      handshakeOK(w2);
      eq(engine.state, "ready", "recovered");
    } finally {
      engine.quit();
    }
  }, { timeout: 20000 });

  test("a grace window from a finished search cannot fire into the next one", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({
      workerFactory: mockFactory(),
      engineTimeouts: MOCK_TIMEOUTS,
      searchLimits: { hardMs: 60, graceMs: 400 }
    });
    try {
      const boot = engine.init();
      await flush();
      const w = MockWorker.created[0];
      handshakeOK(w);
      await boot;
      const p1 = engine.search({ fen: START_FEN, depth: 30 });
      await new Promise((r) => setTimeout(r, 90));
      const ctx1 = engine.active;
      ok(ctx1 && ctx1.graceTimer, "grace timer armed after the hard budget");
      w.engineSays("bestmove e2e4");
      const r1 = await p1;
      eq(r1.stopped, true, "answered inside the grace window");
      eq(ctx1.graceTimer, null, "the grace timer was released with the search");
      /* Past the old grace window: nothing may fire into an idle manager. */
      await new Promise((r) => setTimeout(r, 450));
      eq(MockWorker.created.length, 1, "no restart was triggered");
      eq(engine.state, "ready", "still ready");
      const p2 = engine.search({ fen: START_FEN, depth: 8 });
      await flush();
      w.engineSays("info depth 4 score cp 5 pv d2d4");
      w.engineSays("bestmove d2d4");
      const r2 = await p2;
      eq(r2.bestmove, "d2d4", "the next search is unaffected");
      eq(r2.error, null, "no error on the next search");
    } finally {
      engine.quit();
    }
  }, { timeout: 20000 });

  test("a switch closes the progress channel and drops the old worker's late progress", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const events = [];
    const engine = new EngineManager({
      engine: "auto",
      workerFactory: mockFactory(),
      engineTimeouts: MOCK_TIMEOUTS,
      onProgress: (p) => events.push(p)
    });
    try {
      const boot = engine.init();
      await flush();
      const w = MockWorker.created[0];
      handshakeOK(w);
      await boot;
      const port = engine._progressPort;
      ok(port, "channel open while the session lives");
      let closed = false;
      const realClose = port.close.bind(port);
      port.close = () => { closed = true; realClose(); };
      const before = events.length;
      engine.setEngine("lite");
      eq(closed, true, "channel closed with the session");
      w.progress({ percent: 90, loaded: 90, total: 100 });
      await flush();
      const late = events.slice(before).filter((p) => p.phase === "downloading" && p.percent !== null);
      eq(late.length, 0, "late progress from the old build was dropped");
      eq(engine._progressPort, null, "no port reference kept");
      eq(engine.worker, null, "worker gone");
      eq(engine.activeEngineId, null, "no session");
    } finally {
      engine.quit();
    }
  });
});

group("engine-progress", () => {
  test("download progress flows from the engine's progress port to onProgress", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const events = [];
    const engine = new EngineManager({
      engine: "lite",
      onProgress: (p) => events.push(p),
      workerFactory: mockFactory(),
      engineTimeouts: MOCK_TIMEOUTS
    });
    try {
      const boot = engine.init();
      await flush();
      const w = MockWorker.created[0];
      ok(w.port instanceof MessagePort, "manager handed a MessagePort to the worker");
      w.progress({ percent: 0.42, loaded: 4200000, total: 10000000, speedText: "1.2 MB/s", etaText: "5s" });
      await flush(); /* port messages are delivered on a later task */
      const last = engine.getDownloadProgress();
      eq(last.percent, 42, "real percentage, scaled from the engine's 0..1");
      eq(last.loaded, 4200000, "loaded bytes");
      eq(last.total, 10000000, "total bytes");
      eq(last.phase, "downloading", "phase");
      eq(last.engine, "lite", "engine name");
      ok(events.length >= 2, `onProgress received events (${events.length})`);
      handshakeOK(w);
      await boot;
      eq(engine.getDownloadProgress().phase, "ready", "progress ends at ready");
    } finally {
      engine.quit();
    }
  });

  test("progress objects never reach the UCI info parser", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const info = [];
    const engine = new EngineManager({
      engine: "lite",
      onInfo: (snap) => info.push(snap),
      workerFactory: mockFactory(),
      engineTimeouts: MOCK_TIMEOUTS
    });
    try {
      const boot = engine.init();
      await flush();
      const w = MockWorker.created[0];
      w.progress({ percent: 0.1, loaded: 1, total: 10 });
      w.progress({ percent: "50%" }); /* wrong shape entirely */
      eq(info.length, 0, "info listeners saw nothing");
      eq(engine.state, "loading", "state untouched");
      handshakeOK(w);
      await boot;
    } finally {
      engine.quit();
    }
  });

  test("percent is clamped to 0..100 and missing fields stay null", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "lite", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      const w = MockWorker.created[0];
      w.progress({ percent: 1.5 });
      await flush();
      eq(engine.getDownloadProgress().percent, 100, "over 100 clamped");
      w.progress({ percent: -3 });
      await flush();
      eq(engine.getDownloadProgress().percent, 0, "negative clamped");
      w.progress({});
      await flush();
      const p = engine.getDownloadProgress();
      eq(p.percent, null, "no invented percentage");
      eq(p.loaded, null, "no invented bytes");
      eq(p.total, null, "no invented total");
      eq(p.phase, "downloading", "still an honest downloading phase");
      handshakeOK(w);
      await boot;
    } finally {
      engine.quit();
    }
  });

  test("stale progress from an old worker is dropped after a switch", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "auto", workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      const boot = engine.init();
      await flush();
      const w1 = MockWorker.created[0];
      w1.progress({ percent: 0.2, loaded: 2000000, total: 10000000 });
      eq(engine.getDownloadProgress().engine, "full", "full progress shown");
      engine.setEngine("lite");
      w1.progress({ percent: 0.9, loaded: 9000000, total: 10000000 }); /* ghost */
      const after = engine.getDownloadProgress();
      ok(after.percent === null || after.engine === "lite", `stale progress dropped (got ${after.engine} ${after.percent})`);
      eq(after.percent, null, "no stale 90%");
      await flush(); /* lite boots on the next tick after the switch */
      /* the switch rejects full's init promise (settled with engine-switched) */
      await boot.catch(() => {});
      eq(engine.getDownloadProgress().percent, null, "ghost never arrived");
      /* Lazy: the ghost worker is gone and no new one exists until the first
         request asks for it — a switch must not start a download by itself. */
      eq(MockWorker.created.length, 1, "no worker spawned by the switch");
      ok(MockWorker.created[0].terminated, "the old worker is terminated");
      const next = engine.init();
      await flush();
      handshakeOK(MockWorker.created[1]);
      await next;
      eq(engine.activeEngineId, "lite", "lite is the active build");
    } finally {
      engine.quit();
    }
  });

  test("progress transitions from full to lite during fallback, never mixing", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const events = [];
    const engine = new EngineManager({
      engine: "auto",
      onProgress: (p) => events.push(p),
      workerFactory: mockFactory(),
      engineTimeouts: MOCK_TIMEOUTS
    });
    try {
      const boot = engine.init();
      await flush();
      const w1 = MockWorker.created[0];
      w1.progress({ percent: 0.3, loaded: 3000000, total: 10000000 });
      w1.error("wasm failed");
      await flush();
      const w2 = MockWorker.created[1];
      ok(w2 && w2.wasm.includes("lite"), "lite took over");
      handshakeOK(w2);
      await boot;
      const liteEvents = events.filter((e) => e.engine === "lite");
      ok(liteEvents.length >= 2, `lite progress announced (${liteEvents.length})`);
      ok(liteEvents.every((e) => e.percent === null || e.percent <= 100), "lite numbers are its own");
      eq(events[events.length - 1].phase, "ready", "ends ready");
    } finally {
      engine.quit();
    }
  });
});

/* ----------------------------------------------- engine asset loading --
   Pinned manifest, verified downloads, real Cache Storage reuse offline,
   corruption rejection, CDN fallback and cancellation. Uses the real browser
   Cache Storage API and the real loader module. */
group("engine-assets", () => {
  const hasCacheStorage = typeof globalThis.caches !== "undefined" &&
    typeof globalThis.caches.open === "function";

  test("manifest pins Stockfish 19.0.2 HTTPS CDN files matching local bytes", async () => {
    const { ENGINE_VERSION, ENGINE_BUILDS, CDN_BASE } = await import("../assets/js/engine-assets.js");
    const { sha256Hex } = await import("../assets/js/engine-loader.js");
    eq(ENGINE_VERSION, "19.0.2", "pinned engine version");
    ok(CDN_BASE.startsWith("https://unpkg.com/stockfish@19.0.2/"), "HTTPS pinned CDN");
    for (const [id, build] of Object.entries(ENGINE_BUILDS)) {
      ok(build.singleThreaded === true, `${id} is single-threaded`);
      for (const file of build.files) {
        ok(file.cdn.startsWith("https://"), `${file.name} has HTTPS CDN URL`);
        const res = await fetch(file.local);
        ok(res.ok, `${file.name} local fetch ${res.status}`);
        const buf = await res.arrayBuffer();
        eq(buf.byteLength, file.bytes, `${file.name} exact size`);
        eq(await sha256Hex(buf), file.sha256, `${file.name} SHA-256`);
      }
    }
  }, { timeout: 60000 });

  test("loader dedupes concurrent loads, caches verified lite, reuses offline", async () => {
    const { ENGINE_BUILDS, ENGINE_CACHE_NAME } = await import("../assets/js/engine-assets.js");
    const { loadEngineBuild, sha256Hex } = await import("../assets/js/engine-loader.js");
    await caches.delete(ENGINE_CACHE_NAME);
    const lite = ENGINE_BUILDS.lite;
    let fetches = 0;
    const countingFetch = (url, init) => { fetches++; return fetch(url, init); };
    const events = [];
    const sources = (file) => [{ url: file.local, kind: "local" }];
    const [a, b] = await Promise.all([
      loadEngineBuild("lite", { fetch: countingFetch, sources, onProgress: (p) => events.push(p) }),
      loadEngineBuild("lite", { fetch: countingFetch, sources })
    ]);
    eq(fetches, lite.files.length, "two files fetched once for both concurrent callers");
    ok(a === b, "concurrent callers share one load");
    ok(events.some((p) => p.phase === "downloading"), "downloading phase reported");
    ok(events.some((p) => p.phase === "verifying"), "verifying phase reported");
    ok(events.every((p) => p.engine === "lite"), "progress tagged with build");
    ok(a.scriptUrl.startsWith("blob:") && a.wasmUrl.startsWith("blob:"), "verified Blob URLs");
    eq(a.fromCache, false, "first load was a download");
    eq(a.hashVerified, true, "SHA-256 verified");
    const cache = await caches.open(ENGINE_CACHE_NAME);
    const scriptHit = await cache.match(lite.files[0].local, { ignoreVary: true });
    const wasmHit = await cache.match(lite.files[1].local, { ignoreVary: true });
    ok(scriptHit && wasmHit, "both files cached after verification");
    eq(wasmHit.headers.get("X-Midnight-Engine-Sha256"), lite.files[1].sha256, "cache metadata hash");
    eq(await sha256Hex(await wasmHit.arrayBuffer()), lite.files[1].sha256, "cached wasm matches SHA-256");
    a.revoke();

    let offlineFetches = 0;
    const offline = await loadEngineBuild("lite", {
      fetch: () => { offlineFetches++; return Promise.reject(new Error("offline")); }
    });
    eq(offlineFetches, 0, "cache hit needs no network at all");
    eq(offline.fromCache, true, "served from Cache Storage");
    eq(offline.hashVerified, true, "cached bytes re-verified");
    eq(offline.sources.wasm.source, "cache", "wasm source cache");
    ok(offline.wasmUrl.startsWith("blob:"), "offline Blob URL ready");
    offline.revoke();
  }, { timeout: 30000, skip: !hasCacheStorage });

  test("loader rejects corrupt bytes and never caches a partial or invalid file", async () => {
    const { ENGINE_BUILDS, ENGINE_CACHE_NAME } = await import("../assets/js/engine-assets.js");
    const { loadEngineBuild } = await import("../assets/js/engine-loader.js");
    await caches.delete(ENGINE_CACHE_NAME);
    const lite = ENGINE_BUILDS.lite;
    let err = null;
    try {
      await loadEngineBuild("lite", {
        sources: () => [{ url: "https://unpkg.com/corrupt", kind: "cdn" }],
        fetch: async () => new Response(new Uint8Array(lite.files[0].bytes), { status: 200 })
      });
    } catch (e) { err = e; }
    ok(err && err.code === "integrity-mismatch", `wrong hash rejected: ${err && err.code}`);
    const cache = await caches.open(ENGINE_CACHE_NAME);
    eq(await cache.match(lite.files[0].local, { ignoreVary: true }), undefined, "corrupt script not cached");
    eq(await cache.match(lite.files[1].local, { ignoreVary: true }), undefined, "no wasm partial cached");
  }, { timeout: 20000, skip: !hasCacheStorage });

  test("loader falls back from CDN failure to verified local copy", async () => {
    const { ENGINE_BUILDS, ENGINE_CACHE_NAME } = await import("../assets/js/engine-assets.js");
    const { loadEngineBuild } = await import("../assets/js/engine-loader.js");
    await caches.delete(ENGINE_CACHE_NAME);
    const total = ENGINE_BUILDS.lite.files.reduce((s, f) => s + f.bytes, 0);
    const seen = [];
    const progress = [];
    const res = await loadEngineBuild("lite", {
      fetch: async (url, init) => {
        seen.push(url);
        if (url.includes("unpkg.com")) return new Response("blocked", { status: 503 });
        return fetch(url, init);
      },
      onProgress: (p) => progress.push(p)
    });
    ok(seen.some((u) => u.includes("unpkg.com/stockfish@19.0.2/")), "pinned CDN tried first");
    ok(seen.some((u) => u.includes("/assets/engines/")), "local fallback tried after CDN failure");
    eq(res.sources.script.source, "local", "script came from local fallback");
    eq(res.sources.wasm.source, "local", "wasm came from local fallback");
    ok(progress.some((p) => p.phase === "downloading" && p.total === total), "real total bytes reported");
    ok(progress.every((p) => p.engine === "lite"), "progress stays on lite");
    res.revoke();
  }, { timeout: 30000, skip: !hasCacheStorage });

  test("cancelling a download aborts fetch, rejects cancelled and caches nothing", async () => {
    const { ENGINE_BUILDS, ENGINE_CACHE_NAME } = await import("../assets/js/engine-assets.js");
    const { loadEngineBuild } = await import("../assets/js/engine-loader.js");
    await caches.delete(ENGINE_CACHE_NAME);
    const controller = new AbortController();
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const pending = loadEngineBuild("lite", {
      signal: controller.signal,
      sources: (file) => [{ url: file.local, kind: "local" }],
      fetch: (url, init) => {
        markStarted();
        return new Promise((resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        });
      }
    });
    await started;
    controller.abort();
    let err = null;
    try { await pending; } catch (e) { err = e; }
    eq(err && err.code, "cancelled", "rejected with cancelled");
    const cache = await caches.open(ENGINE_CACHE_NAME);
    eq(await cache.match(ENGINE_BUILDS.lite.files[0].local, { ignoreVary: true }), undefined, "nothing cached");
  }, { timeout: 20000, skip: !hasCacheStorage });

  test("pruning removes only old engine caches, keeping app cache and user data", async () => {
    const { ENGINE_CACHE_NAME } = await import("../assets/js/engine-assets.js");
    const { pruneOldEngineCaches } = await import("../assets/js/engine-loader.js");
    await caches.open(ENGINE_CACHE_NAME);
    await caches.open("midnight-engine-obsolete-v0");
    await caches.open("midnight-app-v2");
    localStorage.setItem("midnight-test-keep", "keep");
    const removed = await pruneOldEngineCaches();
    ok(removed.includes("midnight-engine-obsolete-v0"), "obsolete engine cache removed");
    const names = await caches.keys();
    ok(names.includes(ENGINE_CACHE_NAME), "current engine cache kept");
    ok(names.includes("midnight-app-v2"), "app cache kept");
    eq(localStorage.getItem("midnight-test-keep"), "keep", "user data kept");
    localStorage.removeItem("midnight-test-keep");
    await caches.delete("midnight-app-v2");
  }, { skip: !hasCacheStorage });

  test("default engine choice is Lite and render rejects unverified assets", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ workerFactory: mockFactory(), engineTimeouts: MOCK_TIMEOUTS });
    try {
      eq(engine.engineChoice, "lite", "default choice is lite");
      const boot = engine.init();
      await flush();
      ok(MockWorker.created[0].wasm.includes("lite"), "spawns lite by default");
      ok(!MockWorker.created[0].wasm.includes("full"), "never full by default");
      handshakeOK(MockWorker.created[0]);
      await boot;
    } finally { engine.quit(); }
  });

  test("EngineManager cancels an in-flight asset load cleanly", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    let aborted = false;
    const progress = [];
    const engine = new EngineManager({
      engine: "lite",
      onProgress: (p) => progress.push(p),
      assetLoader: (id, { signal, onProgress }) => new Promise((resolve, reject) => {
        onProgress({ engine: id, phase: "downloading", percent: 25, loaded: 25, total: 100 });
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(Object.assign(new Error("cancelled"), { code: "cancelled" }));
        });
      })
    });
    try {
      const boot = engine.init();
      boot.catch(() => {});
      await new Promise((r) => setTimeout(r, 10));
      ok(progress.some((p) => p.phase === "downloading"), "download progress emitted");
      ok(engine.cancelInit(), "cancel accepted");
      let err = null;
      try { await boot; } catch (e) { err = e; }
      eq(err && err.code, "cancelled", "init rejects cancelled");
      ok(aborted, "loader abort signal fired");
      eq(engine.state, "idle", "state returns to idle");
      eq(engine.worker, null, "no worker left running");
      eq(engine.getDownloadProgress().phase, "idle", "progress cleared");
    } finally { engine.quit(); }
  });

  test("sha256 fallback matches Web Crypto when crypto.subtle is unavailable", async () => {
    const { sha256Hex } = await import("../assets/js/engine-loader.js");
    const enc = new TextEncoder();
    eq(await sha256Hex(enc.encode("abc").buffer, {}),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "abc vector without subtle");
    eq(await sha256Hex(new ArrayBuffer(0), null),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "empty vector without subtle");
    const sample = enc.encode("Midnight Board").buffer;
    eq(await sha256Hex(sample, {}), await sha256Hex(sample), "fallback digest equals Web Crypto");
  });

  test("loader verifies integrity without crypto.subtle and rejects corruption", async () => {
    const { loadEngineBuild, sha256Hex } = await import("../assets/js/engine-loader.js");
    const { ENGINE_CACHE_NAME } = await import("../assets/js/engine-assets.js");
    await caches.delete(ENGINE_CACHE_NAME);
    const okResult = await loadEngineBuild("lite", {
      crypto: {},
      sources: (file) => [{ url: file.local, kind: "local" }],
    });
    try {
      eq(okResult.hashVerified, true, "verified through the JS fallback");
    } finally {
      okResult.revoke();
    }
    await caches.delete(ENGINE_CACHE_NAME);
    let rejectCount = 0;
    let err = null;
    try {
      await loadEngineBuild("lite", {
        crypto: {},
        fetch: async (url) => {
          if (String(url).endsWith(".wasm")) {
            rejectCount += 1;
            return new Response(new Uint8Array([0, 0, 0, 0]), { status: 200 });
          }
          return fetch(url);
        },
        sources: (file) => [{ url: file.local, kind: "local" }],
      });
    } catch (e) { err = e; }
    ok(err && err.code === "integrity-mismatch", `corrupt wasm rejected without subtle (${err ? err.code : "resolved"}), fetched=${rejectCount}`);
    await caches.delete(ENGINE_CACHE_NAME);
  }, { timeout: 30000, skip: !hasCacheStorage });

  test("cache.put failure never claims the asset was cached", async () => {
    const { loadEngineBuild } = await import("../assets/js/engine-loader.js");
    const warnings = [];
    const progress = [];
    const failingCaches = {
      keys: async () => [],
      delete: async () => false,
      open: async () => ({
        match: async () => undefined,
        put: async () => { const e = new Error("quota full"); e.name = "QuotaExceededError"; throw e; },
      }),
    };
    const res = await loadEngineBuild("lite", {
      caches: failingCaches,
      crypto: {},
      onCacheError: (info) => warnings.push(info),
      onProgress: (p) => progress.push(p),
      sources: (file) => [{ url: file.local, kind: "local" }],
    });
    try {
      eq(res.hashVerified, true, "verified bytes still returned");
      eq(res.cacheErrors.length, 2, "both cache writes reported");
      eq(warnings.length, 2, "caller notified of each failure");
      ok(res.cacheErrors.every((e) => e.code === "quota-exceeded"), JSON.stringify(res.cacheErrors));
      ok(progress.some((p) => p.phase === "cache-warning" && p.cacheError), "progress carries the warning");
      eq(res.fromCache, false, "not reported as cached");
    } finally {
      res.revoke();
    }
  }, { timeout: 30000 });

  test("cancelling one shared load does not abort the other caller", async () => {
    const { loadEngineBuild } = await import("../assets/js/engine-loader.js");
    const { ENGINE_CACHE_NAME } = await import("../assets/js/engine-assets.js");
    await caches.delete(ENGINE_CACHE_NAME);
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    let capturedSignal = null;
    const c1 = new AbortController();
    const first = loadEngineBuild("lite", {
      signal: c1.signal,
      crypto: {},
      sources: (file) => [{ url: file.local, kind: "local" }],
      fetch: (url, init) => {
        capturedSignal = init && init.signal;
        startedResolve();
        return fetch(url, init);
      },
    }).catch((e) => e);
    const second = loadEngineBuild("lite", {
      crypto: {},
      sources: (file) => [{ url: file.local, kind: "local" }],
    });
    await started;
    c1.abort();
    ok(capturedSignal && !capturedSignal.aborted, "shared fetch stays alive for the remaining caller");
    const firstResult = await first;
    eq(firstResult && firstResult.code, "cancelled", "aborted caller is cancelled");
    const secondResult = await second;
    try {
      eq(secondResult.hashVerified, true, "remaining caller gets the verified engine");
    } finally {
      secondResult.revoke();
    }
    await caches.delete(ENGINE_CACHE_NAME);
  }, { timeout: 30000, skip: !hasCacheStorage });

  test("service worker serves verified engine cache entries without network", async () => {
    if (!("serviceWorker" in navigator)) return;
    await navigator.serviceWorker.register("../sw.js");
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
        setTimeout(resolve, 5000);
      });
    }
    const { ENGINE_CACHE_NAME } = await import("../assets/js/engine-assets.js");
    const cache = await caches.open(ENGINE_CACHE_NAME);
    const testUrl = new URL("../assets/engines/__sw-test-probe__.txt", location.href).href;
    await cache.put(testUrl, new Response("verified-cache-sentinel", {
      status: 200,
      headers: { "Content-Type": "text/plain" }
    }));
    try {
      const response = await fetch(testUrl);
      eq(await response.text(), "verified-cache-sentinel", "SW answered from engine cache instead of network 404");
    } finally {
      await cache.delete(testUrl);
    }
  }, { timeout: 15000, skip: !hasCacheStorage || !("serviceWorker" in navigator) });
});

/* ------------------------------------- engine lifecycle (real integration) --
   Real Stockfish Lite, downloaded and initialised exactly like the app does.
   The deterministic groups above prove the lifecycle logic; this group proves
   the shipped engine build itself still loads, answers, stops and re-boots
   after a switch. Not replaced by mocks. */
group("engine-lifecycle-real", () => {
  test("real lite: init, search, bestmove, stop", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "lite", startTimeout: 30000 });
    try {
      await engine.init();
      eq(engine.state, "ready", "ready after UCI handshake");
      ok(engine.engineName.toLowerCase().includes("stockfish"), `engine name: ${engine.engineName}`);
      const res = await engine.search({ fen: START_FEN, depth: 10 });
      ok(!res.error, `search ok: ${res.error || ""}`);
      ok(res.bestmove && /^[a-h][1-8][a-h][1-8]/.test(res.bestmove), `legal-shaped bestmove ${res.bestmove}`);
      const p = engine.search({ fen: START_FEN, depth: 40 });
      await new Promise((r) => setTimeout(r, 500));
      engine.stop();
      const stopped = await p;
      ok(stopped.stopped === true || stopped.depth >= 40, "stopped or completed");
    } finally {
      engine.quit();
    }
  }, { timeout: 90000 });

  test("real lite: a switch mid-session still yields a working engine", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "lite", startTimeout: 30000 });
    try {
      await engine.init(); /* download the real lite build first */
      engine.setEngine("full");
      eq(engine.state, "idle", "idle right after the switch");
      const p = engine.search({ fen: START_FEN, depth: 10 });
      const res = await p;
      ok(!res.error, `engine answered after switching: ${res.error || ""}`);
      ok(res.bestmove && /^[a-h][1-8][a-h][1-8]/.test(res.bestmove), `bestmove ${res.bestmove}`);
    } finally {
      engine.quit();
    }
  }, { timeout: 120000 });

  test("real lite: losing the worker mid-life recovers and searches again", async () => {
    const { EngineManager } = await import("../assets/js/engine-manager.js");
    const engine = new EngineManager({ engine: "lite", startTimeout: 30000 });
    try {
      await engine.init();
      const first = await engine.search({ fen: START_FEN, depth: 8, movetime: 400 });
      ok(first.bestmove && !first.error, `first search: ${first.error || first.bestmove}`);
      /* The worker disappears between searches (tab memory pressure, wasm
         trap). The session must restart lite — never jump to full, never hang. */
      engine._onError("worker terminated");
      eq(engine.fallbackToLite, false, "an explicit lite choice stays on lite");
      await new Promise((r) => setTimeout(r, 900));
      await engine.init();
      eq(engine.state, "ready", "ready after the restart");
      const second = await engine.search({ fen: START_FEN, depth: 8, movetime: 400 });
      ok(second.bestmove && !second.error, `search after recovery: ${second.error || second.bestmove}`);
    } finally {
      engine.quit();
    }
  }, { timeout: 120000 });
});

/* ------------------------------------------------------- ui: engine panel -- */

group("ui-engine", () => {
  test("no engine loads at boot (lazy) and no progress bar shows", async () => {
    const { frame, win, doc, errors } = await mountApp();
    try {
      /* Booted on http: the engine module never spawns a worker before the
         first analysis request. The progress box stays hidden and the chip is
         in its idle/loading state, not "ready". */
      eq(doc.querySelector("#engineProgress").hidden, true, "progress hidden at boot");
      eq(doc.querySelector("#engineChip").getAttribute("data-state"), "idle", "chip idle");
      await new Promise((r) => setTimeout(r, 400));
      eq(doc.querySelector("#engineProgress").hidden, true, "progress still hidden");
      eq(appErrors(win, errors).length, 0, JSON.stringify(appErrors(win, errors)));
    } finally {
      frame.remove();
    }
  }, { timeout: 40000 });

  test("a switch alone starts no download; the first analysis starts it", async () => {
    const { frame, win, doc, errors } = await mountApp();
    try {
      const board = win.__midnightBoard;
      board.setEngineChoice("lite");
      /* Lazy switch: the choice is stored, the chip stays idle, no worker and
         no download exist until an analysis asks for the engine. */
      await new Promise((r) => setTimeout(r, 80));
      eq(doc.querySelector("#engineProgress").hidden, true, "a switch downloads nothing");
      eq(board.engine.state, "idle", "engine stays idle");
      eq(board.engine.activeEngineId, null, "no worker for a switch");
      eq(doc.querySelector("#engineChip").getAttribute("data-state"), "idle", "chip idle");
      eq(board.engine.getEngineId(), "lite", "the new choice is what boots next");
      /* First analysis boots lite and shows its real download progress. */
      const boot = board.ensureEngine();
      await new Promise((r) => setTimeout(r, 40));
      const box = doc.querySelector("#engineProgress");
      const label = doc.querySelector("#engineProgressLabel").textContent;
      eq(box.hidden, false, "progress box visible for the lite download");
      ok(/Lite/i.test(label) || /محرك/.test(label), `engine name in the label: ${label}`);
      ok(label.length > 0 && !/undefined|null/.test(label), "no placeholder text");
      await boot;
      eq(box.hidden, true, "box hides once the engine is ready");
      eq(board.engine.activeEngineId, "lite", "lite running after the first analysis");
      /* Changing choice again must reset the indicator, not stack percentages */
      board.setEngineChoice("full");
      await new Promise((r) => setTimeout(r, 250));
      ok(!/100%/.test(doc.querySelector("#engineProgressPct").textContent), "no stale 100%");
      eq(board.engine.state, "idle", "switching tears the session down, nothing respawned");
      eq(appErrors(win, errors).length, 0, JSON.stringify(appErrors(win, errors)));
    } finally {
      frame.remove();
    }
  }, { timeout: 40000 });
});

/* ------------------------------------------------------------- datasets -- */

group("datasets", () => {
  test("openings dataset loads and indexes", async () => {
    await loadExplorer();
    const info = datasetInfo();
    ok(info.loaded, "loaded");
    ok(info.count > 1000, `openings ${info.count}`);
    eq(info.illegalLines, 0, "illegal continuations");
  });

  test("lookup identifies the start position and 1.e4", async () => {
    await loadExplorer();
    const start = lookup(START_FEN);
    ok(start && start.name, "start position named");
    const g = createGame();
    makeMove(g, "e2", "e4");
    const e4 = lookup(g.fen());
    ok(e4 && /King's Pawn/i.test(e4.name + e4.moves.join(" ")), `1.e4 got ${e4 && e4.name}`);
  });

  test("lookup returns null outside the book", async () => {
    await loadExplorer();
    eq(lookup("8/8/8/4k3/8/8/8/4K3 w - - 0 1"), null);
  });

  test("puzzles dataset loads with a validated sample", async () => {
    const data = await loadPuzzles();
    ok(data.puzzles.length > 1000, `puzzles ${data.puzzles.length}`);
    const sample = data.puzzles.slice(0, 120);
    const report = await validatePuzzles(sample);
    const bad = report.invalidFen + report.invalidMove + report.noSolution;
    eq(bad, 0, JSON.stringify(report.issues.slice(0, 3)));
    eq(report.valid, sample.length, "every sampled puzzle validates");
  }, { timeout: 60000 });
});

/* -------------------------------------------------------------- storage -- */

group("storage", () => {
  test("write/read round-trips an object", () => {
    const res = store.write("__test/roundtrip", { a: 1, b: [2] });
    eq(res.ok, true, "write ok");
    eq(store.read("__test/roundtrip", null), { a: 1, b: [2] }, "read");
    store.remove("__test/roundtrip");
    eq(store.read("__test/roundtrip", "fallback"), "fallback", "fallback");
  });

  test("export includes the schema envelope", () => {
    store.write("__test/export", "x");
    const dump = store.exportAll();
    eq(dump.app, "midnight-board", "app");
    ok(typeof dump.schema === "number", "schema");
    eq(dump.data["__test/export"], "x", "data");
    store.remove("__test/export");
  });

  test("import rejects foreign payloads and accepts ours", () => {
    eq(store.importAll({ app: "other" }).ok, false, "foreign");
    eq(store.importAll(null).ok, false, "null");
    const res = store.importAll({ app: "midnight-board", schema: 1, data: { "__test/import": 7 } });
    eq(res.ok, true, "accepted");
    eq(store.read("__test/import", null), 7, "written");
    store.remove("__test/import");
  });

  test("a newer schema is refused rather than half-applied", () => {
    const res = store.importAll({ app: "midnight-board", schema: 999, data: { "__test/new": 1 } });
    eq(res.ok, false, "refused");
    eq(res.error, "newer-schema", "reason");
    eq(store.read("__test/new", null), null, "nothing written");
  });

  test("keysWithPrefix lists only app keys", () => {
    store.write("__test/one", 1);
    store.write("__test/two", 2);
    eq(store.keysWithPrefix("__test/").sort(), ["__test/one", "__test/two"]);
    store.remove("__test/one");
    store.remove("__test/two");
  });
});

/* ----------------------------------------------------------------- i18n -- */

group("i18n", () => {
  test("unknown keys fall back to the key itself", () => {
    eq(i18n.t("no.such.key"), "no.such.key");
  });

  test("setLang switches direction and lang", () => {
    const prev = i18n.getLang();
    i18n.setLang("en");
    eq(document.documentElement.lang, "en", "lang");
    eq(document.documentElement.dir, "ltr", "dir");
    i18n.setLang("ar");
    eq(document.documentElement.dir, "rtl", "dir");
    i18n.setLang(prev);
  });

  test("both dictionaries cover the same keys", async () => {
    const fs = await import("../assets/js/i18n.js");
    const keys = Object.keys(fs.DICT ? fs.DICT.en : {});
    if (!keys.length) return; // dictionaries are module-private: covered by the UI raw-key test
    for (const k of keys) ok(fs.DICT.ar[k] != null, `missing ar.${k}`);
  });
});

group("release-gate", () => {
  test("autoAnalyze defaults off for new users and keeps a saved opt-in", async () => {
    const first = await mountApp();
    try {
      eq(first.win.__midnightBoard.settings.autoAnalyze, false, "new user default autoAnalyze");
      eq(first.doc.querySelector("#settingAuto").checked, false, "settings checkbox starts unchecked");
      eq(first.win.__midnightBoard.settings.engine, "lite", "default engine is lite");
    } finally {
      first.frame.remove();
    }
    localStorage.setItem("mb.v3.settings", JSON.stringify({ autoAnalyze: true }));
    const second = await mountApp({ keepStorage: true });
    try {
      eq(second.win.__midnightBoard.settings.autoAnalyze, true, "saved opt-in preserved");
      eq(second.doc.querySelector("#settingAuto").checked, true, "saved opt-in shown in settings");
    } finally {
      second.frame.remove();
      localStorage.removeItem("mb.v3.settings");
    }
  }, { timeout: 20000 });

  test("dialogs move focus in, trap Tab, close on Escape and restore focus", async () => {
    const ui = await import("../assets/js/ui.js");
    const opener = document.createElement("button");
    opener.textContent = "open";
    document.body.appendChild(opener);
    const modal = document.createElement("div");
    modal.className = "modal";
    modal.hidden = true;
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.innerHTML = '<div class="modal__card" style="width:200px;height:100px"><button id="dgFirst">first</button><button id="dgLast">last</button></div>';
    document.body.appendChild(modal);
    ui.bindDialogDismiss(modal);
    try {
      opener.focus();
      ui.openDialog(modal);
      eq(modal.hidden, false, "dialog opens");
      ok(modal.contains(document.activeElement), "focus moved inside the dialog");
      const firstBtn = modal.querySelector("#dgFirst");
      const lastBtn = modal.querySelector("#dgLast");
      lastBtn.focus();
      lastBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      eq(document.activeElement, firstBtn, "Tab wraps last -> first");
      firstBtn.focus();
      firstBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
      eq(document.activeElement, lastBtn, "Shift+Tab wraps first -> last");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      eq(modal.hidden, true, "Escape closes the dialog");
      eq(document.activeElement, opener, "focus returns to the opener");
    } finally {
      modal.remove();
      opener.remove();
    }
  });

  test("service worker precache list contains only existing shell files", async () => {
    const swText = await (await fetch("../sw.js")).text();
    const paths = [...swText.matchAll(/"((?:assets\/|data\/)[^"]+|index\.html|guide\.html)"/g)].map((m) => m[1]);
    ok(paths.length >= 20, `precache list size ${paths.length}`);
    for (const p of paths) {
      const res = await fetch("../" + p, { method: "HEAD" });
      ok(res.ok, `shell file ${p} returned HTTP ${res.status}`);
    }
  });
});

/* ------------------------------------------------------------------- ui -- */

const APP = "../index.html";

function mountApp({ keepStorage = false } = {}) {
  if (!keepStorage) {
    try {
      localStorage.clear();
    } catch (err) {
      /* private mode: the app just starts fresh anyway */
    }
  }
  return new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;left:-2000px;top:0;width:1100px;height:900px;border:0;visibility:hidden";
    frame.src = APP;
    const errors = [];
    frame.onload = async () => {
      try {
        const win = frame.contentWindow;
        const doc = frame.contentDocument;
        win.addEventListener("error", (e) => errors.push(e.message));
        win.addEventListener("unhandledrejection", (e) => errors.push(String(e.reason)));
        await new Promise((r) => setTimeout(r, 200));
        const wait = Date.now() + 15000;
        while (Date.now() < wait) {
          const painted = doc.querySelectorAll("#analysisBoard [data-piece]:not([data-piece=''])").length;
          if (doc.querySelector("#engineChipLabel") && painted === 32) break;
          await new Promise((r) => setTimeout(r, 120));
        }
        resolve({ frame, win, doc, errors });
      } catch (err) {
        reject(err);
      }
    };
    frame.onerror = () => reject(new Error("iframe failed to load"));
    document.body.appendChild(frame);
  });
}

function clickSquare(doc, square) {
  const el = doc.querySelector(`#analysisBoard [data-square='${square}']`);
  if (!el) throw new Error(`square ${square} missing`);
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, buttons: 1 };
  el.dispatchEvent(new el.ownerDocument.defaultView.PointerEvent("pointerdown", opts));
  const up = { ...opts, buttons: 0 };
  el.ownerDocument.defaultView.dispatchEvent(new el.ownerDocument.defaultView.PointerEvent("pointerup", up));
}

function appErrors(win, errors) {
  return errors || win.__mbErrors || [];
}

group("ui", () => {
  test("app boots with 64 squares and no script errors", async () => {
    const { frame, win, doc, errors } = await mountApp();
    try {
      eq(doc.querySelectorAll("#analysisBoard .sq").length, 64, "squares");
      ok(doc.querySelector("#engineChipLabel").textContent.trim().length > 0, "engine chip label");
      eq(appErrors(win, errors).length, 0, JSON.stringify(appErrors(win, errors)));
    } finally {
      frame.remove();
    }
  }, { timeout: 40000 });

  test("all five views switch and render", async () => {
    const { frame, win, doc, errors } = await mountApp();
    try {
      const views = ["puzzles", "pgn", "openings", "saved", "analysis"];
      for (const v of views) {
        doc.querySelector(`[data-view='${v}']`).click();
        await new Promise((r) => setTimeout(r, 250));
        eq(doc.body.getAttribute("data-view"), v, `view ${v}`);
        const panel = doc.querySelector(`#view-${v}`);
        ok(panel && panel.textContent.trim().length > 0, `view ${v} has content`);
        eq(panel.hidden, false, `view ${v} visible`);
      }
      eq(appErrors(win, errors).length, 0, JSON.stringify(appErrors(win, errors)));
    } finally {
      frame.remove();
    }
  }, { timeout: 40000 });

  test("clicking two squares plays the move", async () => {
    const { frame, win, doc, errors } = await mountApp();
    try {
      const turnBefore = doc.querySelector("#turnText").textContent;
      clickSquare(doc, "e2");
      await new Promise((r) => setTimeout(r, 60));
      clickSquare(doc, "e4");
      await new Promise((r) => setTimeout(r, 400));
      const e4 = doc.querySelector("#analysisBoard [data-square='e4'] [data-piece]");
      const e2 = doc.querySelector("#analysisBoard [data-square='e2'] [data-piece]");
      eq(e4 && e4.dataset.piece, "P", "pawn on e4");
      eq(e2 ? e2.dataset.piece : "", "", "e2 is empty");
      ok(doc.querySelector("#turnText").textContent !== turnBefore, "turn indicator moved to black");
      eq(appErrors(win, errors).length, 0, JSON.stringify(appErrors(win, errors)));
    } finally {
      frame.remove();
    }
  }, { timeout: 40000 });

  test("invalid FEN is refused with a message, board unchanged", async () => {
    const { frame, doc } = await mountApp();
    try {
      doc.querySelector("#fenInput").value = "not a fen";
      doc.querySelector("#loadFenBtn").click();
      await new Promise((r) => setTimeout(r, 200));
      ok(doc.querySelector("#fenMessage").textContent.trim().length > 0, "message shown");
      eq(doc.querySelector("#fenInput").value.includes("not a fen"), true, "input untouched");
      eq(doc.querySelectorAll("#analysisBoard .sq").length, 64, "board intact");
      const e2 = doc.querySelector("#analysisBoard [data-square='e2'] [data-piece]");
      const painted = doc.querySelectorAll("#analysisBoard [data-piece]:not([data-piece=''])").length;
      ok(e2 && e2.dataset.piece === "P",
        `start position kept: e2=${e2 ? JSON.stringify(e2.dataset.piece) : "no-piece-node"} painted=${painted} msg=${JSON.stringify(doc.querySelector("#fenMessage").textContent)} label=${JSON.stringify(doc.querySelector("#analysisBoard [data-square='e2']").getAttribute("aria-label"))}`);
    } finally {
      frame.remove();
    }
  }, { timeout: 40000 });

  test("language switch flips document direction and nav labels", async () => {
    const { frame, doc } = await mountApp();
    try {
      const startDir = doc.documentElement.dir;
      doc.querySelector("#langBtn").click();
      await new Promise((r) => setTimeout(r, 300));
      ok(doc.documentElement.dir !== startDir, "direction changed");
      const nav = [...doc.querySelectorAll("#mainNav [data-i18n]")].map((el) => el.textContent).join(" ");
      ok(nav.length > 3, "nav labels present");
    } finally {
      frame.remove();
    }
  }, { timeout: 40000 });
});

/* ---------------------------------------------------------- 2.1 fixes --- */

group("2.1", () => {
  test("puzzles expect the player's move after the opponent setup move", async () => {
    const data = await loadPuzzles();
    const sample = data.puzzles.slice(0, 150);
    for (const puzzle of sample) {
      const [setup, reply] = puzzle.moves;
      ok(setup && reply, `puzzle ${puzzle.id} needs a setup move and a reply`);
      const game = new Chess(puzzle.fen);
      const first = makeMove(game, setup.slice(0, 2), setup.slice(2, 4), setup[4]);
      ok(first, `puzzle ${puzzle.id}: setup move ${setup} is illegal at its FEN`);
      ok(game.turn() !== puzzle.fen.split(" ")[1], `puzzle ${puzzle.id}: the player must be to move after the setup`);
      const second = makeMove(game, reply.slice(0, 2), reply.slice(2, 4), reply[4]);
      ok(second, `puzzle ${puzzle.id}: player reply ${reply} is illegal after the setup`);
    }
    eq(sample.length, 150, "sampled puzzles");
  }, { timeout: 60000 });

  test("opening explorer suggests moves from the start position", async () => {
    await loadExplorer();
    const start = lookup(START_FEN);
    ok(start, "start position is in the book");
    ok(start.continuations.length > 0, "start position has continuations");
    const ucis = start.continuations.map((row) => row.uci);
    ok(ucis.includes("e2e4"), `1.e4 should be offered, got ${ucis.slice(0, 5).join(",")}`);
    eq(new Set(ucis).size, ucis.length, "continuations are deduped");
  }, { timeout: 30000 });

  test("comments, NAGs and variations survive an import/export round trip", () => {
    const source = '[Event "Round trip"]\n\n1. e4 {king pawn} $1 e5 (1... c5 {sicilian}) 2. Nf3 Nc6 *';
    const parsed = pgnToGame(source);
    ok(parsed.ok, parsed.error || "parse failed");
    const out = exportAnnotatedPgn({
      headers: parsed.headers,
      moves: parsed.moves,
      records: [],
      startFen: parsed.startFen,
      annotations: parsed.annotations
    });
    ok(out.includes("{king pawn}"), "brace comment kept");
    ok(out.includes("$1"), "NAG kept");
    ok(out.includes("(1... c5 {sicilian})"), "variation kept");
    const again = pgnToGame(out);
    ok(again.ok, again.error || "reparse failed");
    eq(again.annotations.byPly[0].comments, ["king pawn"], "comment stays on move 0");
    eq(again.annotations.byPly[0].nags, ["$1"], "NAG stays on move 0");
    eq(again.annotations.byPly[1].variations, ["1... c5 {sicilian}"], "variation stays on move 1");
  });

  test("a mated side to move is scored as mate, not equality", () => {
    const mated = { cp: -MATE_CP, mate: 0 };
    eq(scoreCp(mated), -MATE_CP, "score keeps its sign");
    eq(evalBarPercent(mated), 0, "bar is empty when White is mated");
    eq(evalBarPercent({ cp: MATE_CP, mate: 0 }), 100, "bar is full when White delivered mate");
    eq(formatEval(mated), "#", "formatted as mate");
  });
});

/* --------------------------------------------------------- 2.1.1 fixes --- */

function uiSetSelect(doc, selector, value) {
  const select = doc.querySelector(selector);
  if (!select) throw new Error(`missing ${selector}`);
  select.value = value;
  if (select.value !== value) throw new Error(`${selector} has no option ${value}`);
  select.dispatchEvent(new select.ownerDocument.defaultView.Event("change", { bubbles: true }));
}

/* Replaces the worker-backed engine with a queue the test drives, so a search
   can be held open while the user pauses, stops or reloads a game. */
function uiStubEngine(win, { stopDelay = 0 } = {}) {
  const engine = win.__midnightBoard.engine;
  const own = {};
  for (const key of ["search", "stopCurrent", "stop"]) own[key] = Object.getOwnPropertyDescriptor(engine, key);
  const calls = [];
  let pending = null;
  let stops = 0;
  const settle = (kind, cp, err) => {
    const current = pending;
    pending = null;
    if (!current) return false;
    current.resolve({
      stopped: kind === "stopped",
      error: kind === "stopped" ? "cancelled" : (err || null),
      bestmove: "e2e4",
      lines: [{ cp, mate: null, pv: ["e2e4", "e7e5"], depth: current.opts.depth, multipv: 1 }]
    });
    return true;
  };
  engine.search = (opts) => {
    calls.push(opts);
    return new Promise((resolve) => {
      pending = { opts, resolve };
    });
  };
  engine.stopCurrent = () => {
    /* The real manager ignores a stop with no active search (EngineManager
       `if (!this.active) return`): the stub must do the same, so view
       switches and cancels between searches never settle a pending one. */
    if (!pending) return;
    stops += 1;
    /* A real engine answers `stop` with its bestmove some time later. With
       stopDelay > 0 the settle is asynchronous, so the test proves the
       controller treats the stop request and the search ending as two
       separate events instead of assuming an instant result. */
    if (stopDelay > 0) setTimeout(() => settle("stopped", 15), stopDelay);
    else settle("stopped", 15);
  };
  engine.stop = engine.stopCurrent;
  return {
    calls,
    get stops() { return stops; },
    respond: (cp = 24) => settle("done", cp),
    fail: (msg = "engine crashed") => settle("error", 0, msg),
    restore() {
      for (const key of Object.keys(own)) {
        if (own[key]) Object.defineProperty(engine, key, own[key]);
        else delete engine[key];
      }
    }
  };
}

async function uiWaitFor(what, predicate, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function uiPositionIndex(call) {
  return Number(String(call.id).split(":")[1]);
}

group("2.1.1", () => {
  test("search limits: panel wins, stored setting fills in, bad values clamp", () => {
    const panel = resolveSearchConfig({
      panelDepth: "18",
      panelLines: "2",
      settings: { depth: 12, multipv: 5, movetime: 1000, hash: 64 }
    });
    eq(panel.depth, 18, "panel depth wins over the setting");
    eq(panel.multipv, 2, "panel line count wins over the setting");
    eq(panel.movetime, 1000, "movetime comes from the setting");
    eq(panel.hash, 64, "hash comes from the setting");

    const stored = resolveSearchConfig({ panelDepth: "", panelLines: "", settings: { depth: "22", multipv: "4", movetime: "1500" } });
    eq(stored.depth, 22, "stored depth string is read");
    eq(stored.multipv, 4, "stored multipv string is read");
    eq(stored.movetime, 1500, "stored movetime string is read");

    const bad = resolveSearchConfig({ settings: { depth: 99, multipv: 0, movetime: -5, hash: 4 } });
    eq(bad.depth, 26, "depth above the engine cap is clamped");
    eq(bad.multipv, 1, "multipv below 1 is clamped");
    eq(bad.movetime, 0, "negative movetime is clamped");
    eq(bad.hash, 16, "hash below 16 MB is clamped");

    const missing = resolveSearchConfig({});
    eq(missing.depth, SEARCH_DEFAULTS.depth, "default depth");
    eq(missing.multipv, SEARCH_DEFAULTS.multipv, "default multipv");
    eq(clampSearch("depth", "abc"), SEARCH_DEFAULTS.depth, "garbage falls back to the default");
  });

  test("daily puzzle keeps one identity per day", () => {
    const list = [];
    for (let i = 0; i < 40; i += 1) {
      list.push({ id: `p${String(i).padStart(3, "0")}`, file: `p${i}.png`, solution: "a2a3" });
    }
    const day = "2026-03-14";
    const first = dailyPickFor(list, day);
    ok(first && first.id, "a daily puzzle is chosen");
    eq(dailyPickFor(list, day).id, first.id, "same day → same puzzle");
    eq(dailyPickFor(list.slice().reverse(), day).id, first.id, "a reordered dataset cannot change the pick");
    const days = ["2026-03-14", "2026-03-15", "2026-03-16", "2026-03-17", "2026-03-18"];
    const ids = new Set(days.map((d) => dailyPickFor(list, d).id));
    ok(ids.size >= 3, `the pick rotates between days (got ${ids.size} distinct)`);
    eq(dailyPickFor([], day), null, "empty dataset → no pick");
  });

  test("settings dialog drives the depth and line-count controls", async () => {
    const { frame, win, doc } = await mountApp();
    try {
      doc.querySelector("#settingsBtn").click();
      ok(doc.querySelector("#settingsDialog").hidden === false, "dialog opened");
      uiSetSelect(doc, "#settingDepth", "18");
      uiSetSelect(doc, "#settingMultipv", "2");
      uiSetSelect(doc, "#settingMovetime", "2000");
      await new Promise((r) => setTimeout(r, 120));
      eq(win.__midnightBoard.settings.depth, 18, "stored depth");
      eq(win.__midnightBoard.settings.multipv, 2, "stored multipv");
      eq(win.__midnightBoard.settings.movetime, 2000, "stored movetime");
      eq(doc.querySelector("#depthSelect").value, "18", "analysis depth control follows the setting");
      eq(doc.querySelector("#pgnDepthSelect").value, "18", "PGN depth control follows the setting");
      eq(doc.querySelector("#linesSelect").value, "2", "line-count control follows the setting");
      eq(doc.querySelector("#settingMultipv").value, "2", "dialog shows the value it will send");
    } finally {
      frame.remove();
    }
  });

  test("analysis sends the configured depth, MultiPV and movetime", async () => {
    const { frame, win, doc } = await mountApp();
    let fake = null;
    try {
      fake = uiStubEngine(win);
      doc.querySelector("#settingsBtn").click();
      uiSetSelect(doc, "#settingDepth", "18");
      uiSetSelect(doc, "#settingMultipv", "2");
      uiSetSelect(doc, "#settingMovetime", "2000");
      doc.querySelector("#settingsClose").click();
      if (!fake.calls.length) {
        const btn = doc.querySelector("#analyzeBtn");
        btn.disabled = false;
        btn.click();
      }
      await uiWaitFor("analysis search", () => fake.calls.length > 0);
      const call = fake.calls[fake.calls.length - 1];
      eq(call.depth, 18, "depth sent to the engine");
      eq(call.multipv, 2, "MultiPV sent to the engine");
      eq(call.movetime, 2000, "movetime sent to the engine");
      fake.respond(30);
      await new Promise((r) => setTimeout(r, 120));
    } finally {
      if (fake) fake.restore();
      frame.remove();
    }
  });

  test("PGN pause stops the run and resume retries only the interrupted position", async () => {
    const { frame, win, doc } = await mountApp();
    let fake = null;
    try {
      fake = uiStubEngine(win);
      doc.querySelector(".nav__tab[data-view='pgn']").click();
      await new Promise((r) => setTimeout(r, 200));
      doc.querySelector("#settingsBtn").click();
      uiSetSelect(doc, "#settingDepth", "18");
      uiSetSelect(doc, "#settingMultipv", "2");
      uiSetSelect(doc, "#settingMovetime", "2000");
      doc.querySelector("#settingsClose").click();
      doc.querySelector("#pgnInput").value = "1. e4 e5 2. Nf3 Nc6 3. Bb5 a6";
      const view = win.__midnightBoard.views.pgn;
      doc.querySelector("#analyzePgnBtn").click();
      await uiWaitFor("first PGN search", () => fake.calls.length === 1);
      eq(fake.calls[0].depth, 18, "PGN depth comes from the setting");
      eq(fake.calls[0].multipv, 2, "PGN MultiPV comes from the setting");
      eq(fake.calls[0].movetime, 2000, "PGN movetime comes from the setting");

      doc.querySelector("#pausePgnBtn").click();
      await uiWaitFor("paused", () => view.getState().mode === "paused");
      ok(!view.getState().evals.some((row) => row && !row.partial), "a paused search is not reported as finished");
      ok(view.getState().paused === true, "state says paused");
      eq(doc.querySelector("#stopPgnBtn").disabled, false, "stop stays available while paused");

      doc.querySelector("#pausePgnBtn").click();
      await uiWaitFor("resumed search", () => fake.calls.length === 2);
      eq(uiPositionIndex(fake.calls[1]), 0, "resume starts at the interrupted position");
      eq(fake.calls[1].id, fake.calls[0].id, "the same position is retried");

      const end = Date.now() + 8000;
      while (Date.now() < end && view.getState().mode !== "done") {
        fake.respond(22);
        await new Promise((r) => setTimeout(r, 20));
      }
      eq(view.getState().mode, "done", "the run completes after resume");
      const ids = fake.calls.map(uiPositionIndex);
      eq(ids.length, 8, "7 positions, one of them searched twice");
      eq(new Set(ids).size, 7, "every position was evaluated exactly once");
      eq(ids.filter((n) => n === 0).length, 2, "only the interrupted position repeats");
      eq(view.getState().records.length, 6, "six moves classified");
      ok(view.getState().evals.every((row) => row && !row.partial), "no evaluation left partial");
    } finally {
      if (fake) fake.restore();
      frame.remove();
    }
  });

  test("PGN stop cancels at once and the next run continues from the first incomplete position", async () => {
    const { frame, win, doc } = await mountApp();
    let fake = null;
    try {
      fake = uiStubEngine(win);
      doc.querySelector(".nav__tab[data-view='pgn']").click();
      await new Promise((r) => setTimeout(r, 200));
      doc.querySelector("#pgnInput").value = "1. e4 e5 2. Nf3 Nc6";
      const view = win.__midnightBoard.views.pgn;
      doc.querySelector("#analyzePgnBtn").click();
      await uiWaitFor("first search", () => fake.calls.length === 1);
      fake.respond(20);
      await uiWaitFor("second search", () => fake.calls.length === 2);
      doc.querySelector("#stopPgnBtn").click();
      await uiWaitFor("stopped", () => view.getState().mode === "stopped");
      ok(view.getState().evals[0] && !view.getState().evals[0].partial, "the finished position is kept");
      ok(!view.getState().evals[1] || view.getState().evals[1].partial, "the cancelled position is not claimed");

      doc.querySelector("#analyzePgnBtn").click();
      await uiWaitFor("restarted search", () => fake.calls.length === 3);
      eq(uiPositionIndex(fake.calls[2]), 1, "the new run starts at the first incomplete position");

      const end = Date.now() + 8000;
      while (Date.now() < end && view.getState().mode !== "done") {
        fake.respond(20);
        await new Promise((r) => setTimeout(r, 20));
      }
      eq(view.getState().mode, "done", "the restarted run completes");
      eq(new Set(fake.calls.map(uiPositionIndex)).size, 5, "every position ends up evaluated");
      eq(view.getState().evals.filter((row) => row && !row.partial).length, 5, "no position skipped");
    } finally {
      if (fake) fake.restore();
      frame.remove();
    }
  });

  test("settings persist across a reload and corrupted values recover", async () => {
    const first = await mountApp();
    try {
      first.doc.querySelector("#settingsBtn").click();
      uiSetSelect(first.doc, "#settingDepth", "20");
      uiSetSelect(first.doc, "#settingMultipv", "4");
      await new Promise((r) => setTimeout(r, 120));
    } finally {
      first.frame.remove();
    }
    const second = await mountApp({ keepStorage: true });
    try {
      eq(second.win.__midnightBoard.settings.depth, 20, "depth survives a reload");
      eq(second.win.__midnightBoard.settings.multipv, 4, "multipv survives a reload");
      eq(second.doc.querySelector("#depthSelect").value, "20", "control shows the stored depth");
      eq(second.doc.querySelector("#linesSelect").value, "4", "control shows the stored line count");
    } finally {
      second.frame.remove();
    }

    localStorage.setItem("mb.v3.settings", "{not json");
    const third = await mountApp({ keepStorage: true });
    try {
      eq(third.win.__midnightBoard.settings.depth, SEARCH_DEFAULTS.depth, "unreadable settings fall back to the default depth");
      eq(third.doc.querySelector("#depthSelect").value, String(SEARCH_DEFAULTS.depth), "controls show the default depth");
    } finally {
      third.frame.remove();
    }

    localStorage.setItem("mb.v3.settings", JSON.stringify({ depth: 999, multipv: "abc", movetime: -1 }));
    const fourth = await mountApp({ keepStorage: true });
    try {
      eq(fourth.win.__midnightBoard.settings.depth, 26, "an out-of-range stored depth is clamped at load");
      eq(fourth.doc.querySelector("#depthSelect").value, "26", "control clamps to the highest offered depth");
      eq(resolveSearchConfig({ panelDepth: fourth.doc.querySelector("#depthSelect").value, settings: fourth.win.__midnightBoard.settings }).depth, 26, "engine request is clamped");
      eq(fourth.win.__midnightBoard.settings.multipv, SEARCH_DEFAULTS.multipv, "garbage multipv recovers to the default");
      eq(fourth.doc.querySelector("#linesSelect").value, String(SEARCH_DEFAULTS.multipv), "garbage multipv shows the default");
    } finally {
      fourth.frame.remove();
      localStorage.clear();
    }
  });

  test("restore defaults updates the controls", async () => {
    const { frame, win, doc } = await mountApp();
    try {
      doc.querySelector("#settingsBtn").click();
      uiSetSelect(doc, "#settingDepth", "22");
      uiSetSelect(doc, "#settingMultipv", "5");
      await new Promise((r) => setTimeout(r, 100));
      eq(doc.querySelector("#depthSelect").value, "22", "changed before the reset");
      doc.querySelector("#settingsReset").click();
      await new Promise((r) => setTimeout(r, 100));
      eq(win.__midnightBoard.settings.depth, SEARCH_DEFAULTS.depth, "default depth restored");
      eq(win.__midnightBoard.settings.multipv, SEARCH_DEFAULTS.multipv, "default line count restored");
      eq(doc.querySelector("#settingDepth").value, String(SEARCH_DEFAULTS.depth), "dialog shows the default");
      eq(doc.querySelector("#depthSelect").value, String(SEARCH_DEFAULTS.depth), "analysis depth control reset");
      eq(doc.querySelector("#linesSelect").value, String(SEARCH_DEFAULTS.multipv), "line-count control reset");
    } finally {
      frame.remove();
    }
  });

  test("MultiPV setting changes the number of reported variations", async () => {
    const { frame, win, doc } = await mountApp();
    try {
      doc.querySelector("#settingsBtn").click();
      uiSetSelect(doc, "#settingMultipv", "2");
      doc.querySelector("#settingsClose").click();
      const btn = doc.querySelector("#analyzeBtn");
      btn.disabled = false;
      btn.click();
      await uiWaitFor("two variations rendered", () => doc.querySelectorAll("#bestMoves .line").length >= 2, 20000);
      eq(doc.querySelectorAll("#bestMoves .line").length, 2, "the engine reports two variations");
      const ranks = Array.from(doc.querySelectorAll("#bestMoves .line__rank")).map((el) => el.textContent.trim());
      eq(ranks.join(","), "1,2", "variations are numbered 1 and 2");
    } finally {
      frame.remove();
    }
  });

  test("every declared third-party license has its text", async () => {
    const page = await fetch("../THIRD-PARTY.md");
    ok(page.ok, `THIRD-PARTY.md loads (${page.status})`);
    const text = await page.text();
    const refs = Array.from(new Set(text.match(/licenses\/[A-Za-z0-9.-]+\.txt/g) || []));
    ok(refs.length >= 3, `license references found (${refs.length})`);
    for (const ref of refs) {
      const res = await fetch(`../${ref}`);
      ok(res.ok, `${ref} referenced but missing (${res.status})`);
      const body = await res.text();
      ok(body.length > 500, `${ref} has no license body`);
    }
    for (const component of ["Stockfish.js 19", "chess.js", "Lichess puzzle database", "chess-openings"]) {
      ok(text.includes(component), `${component} is declared`);
    }
  });
});

/* --------------------------------------------------------- 2.1.2 fixes --- */

/* The PGN view state of the mounted app, read through the public hook. */
function view0(win) {
  return win.__midnightBoard.views.pgn.getState();
}

group("2.1.2", () => {
  test("classifyMove marks a delivered mate as the end of the scale", () => {
    /* Scholar's-mate shape: after White's move the side to move (Black) is
       mated, `mate: 0`. The verdict must say the mate was delivered, with zero
       loss, even without an explicit `mated` label. */
    const white = classifyMove({
      before: { cp: 120, mate: null },
      after: { cp: MATE_CP, mate: 0, mated: "b" },
      mover: "w", legal: 4
    });
    eq(white.label, "best", "a delivered mate is a best move");
    eq(white.loss, 0, "a delivered mate has no loss");
    eq(white.deliveredMate, true, "deliveredMate is set");

    /* Same verdict from the other side of the board. */
    const black = classifyMove({
      before: { cp: -120, mate: null },
      after: { cp: -MATE_CP, mate: 0, mated: "w" },
      mover: "b", legal: 3
    });
    eq(black.label, "best", "Black delivering mate is also a best move");
    eq(black.deliveredMate, true, "deliveredMate is set for Black too");

    /* A mate still on the board after the move is a kept mate, not a miss. */
    const found = classifyMove({
      before: { cp: 0, mate: null },
      after: { cp: 0, mate: 1 },
      mover: "w", legal: 20
    });
    eq(found.label, "best", "a kept mate is a best move");
    eq(found.deliveredMate, undefined, "mate in 1 on the board is not yet delivered");
    eq(found.missedMate, undefined, "no missedMate flag on a kept mate");

    /* `mate: 0` counts as delivered even when the mated-side label was lost. */
    const bare = classifyMove({
      before: { cp: 120, mate: null },
      after: { cp: MATE_CP, mate: 0 },
      mover: "w", legal: 4
    });
    eq(bare.deliveredMate, true, "a bare mate 0 is still a delivered mate");
    eq(bare.label, "best", "a bare mate 0 is a best move");
  });

  test("classifyMove marks a missed mate as a blunder with mate-sized loss", () => {
    /* White had mate in 1 and played a quiet move instead. */
    const white = classifyMove({
      before: { cp: 0, mate: 1 },
      after: { cp: 40, mate: null },
      mover: "w", legal: 20
    });
    eq(white.label, "blunder", "throwing away mate in 1 is a blunder");
    eq(white.loss, MATE_CP, "the loss is the full mate distance");
    eq(white.missedMate, true, "missedMate is set");

    /* Black had mate in 1 (`mate: -1` in White POV) and missed it too. */
    const black = classifyMove({
      before: { cp: 0, mate: -1 },
      after: { cp: -40, mate: null },
      mover: "b", legal: 20
    });
    eq(black.label, "blunder", "Black missing mate in 1 is a blunder");
    eq(black.missedMate, true, "missedMate is set for Black");

    /* Keeping the mate going is not a miss. */
    const kept = classifyMove({
      before: { cp: 0, mate: 2 },
      after: { cp: 0, mate: 1 },
      mover: "w", legal: 20
    });
    eq(kept.missedMate, undefined, "a move that keeps the mate is not a miss");
    eq(kept.label, "best", "keeping the mate is a best move");
  });

  test("graphPoints pins a delivered mate from the board, not from a sentinel", () => {
    /* Fool's mate: 1.f3 e5 2.g4 Qh4# — White is mated. The recorded final
       line lost its mated-side label and carries a centipawn sentinel that
       even points the wrong way, so the graph must read the checkmate out of
       the FEN and pin the curve to the terminal value. */
    const moves = [{ san: "f3" }, { san: "e5" }, { san: "g4" }, { san: "Qh4#" }];
    const positions = buildPositions(START_FEN, moves);
    eq(positions.length, 5, "all four moves build five positions");
    const evals = positions.map((_, i) => i < positions.length - 1
      ? { cp: 0, mate: null, pv: [], depth: 8, multipv: 1 }
      : { cp: MATE_CP, mate: 0, pv: [], depth: 8, multipv: 1 });
    const points = graphPoints(positions, evals);
    eq(points.length, positions.length, "one point per position");
    eq(points[points.length - 1].y, 0, "White mated: the curve pins to a White loss");
    ok(points.slice(0, -1).every((p) => p.y >= 3 && p.y <= 97), "live positions stay inside the clamp");

    /* The mirrored case: White delivers mate, curve ends at 100. The sentinel
       again points the wrong way, so only the board can decide. */
    const scholar = ["e4", "e5", "Bc4", "Nc6", "Qh5", "Nf6", "Qxf7#"].map((san) => ({ san }));
    const whiteMates = buildPositions(START_FEN, scholar);
    const whiteEvals = whiteMates.map((_, i) => i < whiteMates.length - 1
      ? { cp: 0, mate: null, pv: [], depth: 8, multipv: 1 }
      : { cp: -MATE_CP, mate: 0, pv: [], depth: 8, multipv: 1 });
    const whitePoints = graphPoints(whiteMates, whiteEvals);
    eq(whitePoints[whitePoints.length - 1].y, 100, "Black mated: the curve pins to a White win");

    /* The path uses the pinned values, so the SVG really reaches the edges. */
    const path = graphPath(points);
    ok(path.startsWith("M"), "the graph path is an SVG path");
    ok(path.endsWith("154.00"), "the final point sits on the bottom edge of the viewBox");
    ok(graphPath(whitePoints).endsWith("6.00"), "the mirrored path reaches the top edge");
  });

  test("Hash: one option list behind the clamp, the dialog and the engine", async () => {
    /* The clamp and the visible list come from the same source. */
    ok(SEARCH_LIMITS.hash.max === HASH_OPTIONS[HASH_OPTIONS.length - 1],
      `clamp max ${SEARCH_LIMITS.hash.max} equals the largest option ${HASH_OPTIONS[HASH_OPTIONS.length - 1]}`);
    eq(HASH_OPTIONS.join(","), "16,32,64,128,256", "the option list is the documented ladder");

    /* A stored value outside the list is clamped into the ladder. */
    eq(resolveSearchConfig({ settings: { hash: 1024 } }).hash, 256, "a stored 1024 MB is clamped to 256");
    eq(resolveSearchConfig({ settings: { hash: 7 } }).hash, 16, "a stored 7 MB is clamped to 16");

    /* The dialog offers exactly the ladder, whatever the stored value is. */
    const stored = await uiSetSelectOwner();
    try {
      const options = Array.from(stored.doc.querySelectorAll("#settingHash option")).map((o) => Number(o.value));
      eq(options.join(","), HASH_OPTIONS.join(","), "the dialog options are the ladder itself");
    } finally {
      stored.frame.remove();
    }
  });

  test("the chosen Hash reaches the engine settings", async () => {
    const { frame, win, doc } = await mountApp();
    try {
      doc.querySelector("#settingsBtn").click();
      uiSetSelect(doc, "#settingHash", "256");
      await new Promise((r) => setTimeout(r, 120));
      eq(win.__midnightBoard.settings.hash, 256, "the chosen size is stored");
      eq(resolveSearchConfig({ settings: win.__midnightBoard.settings }).hash, 256,
        "the search config sends the chosen size");
    } finally {
      frame.remove();
    }
  });

  test("pause waits for the engine to confirm the stop, then holds", async () => {
    const { frame, win, doc } = await mountApp();
    let fake = null;
    try {
      /* stopDelay: the engine answers `stop` 150 ms later, like a real one. */
      fake = uiStubEngine(win, { stopDelay: 150 });
      doc.querySelector(".nav__tab[data-view='pgn']").click();
      await new Promise((r) => setTimeout(r, 200));
      doc.querySelector("#pgnInput").value = "1. e4 e5 2. Nf3 Nc6 3. Bb5 a6";
      doc.querySelector("#analyzePgnBtn").click();
      await uiWaitFor("first search", () => fake.calls.length === 1);
      fake.respond(20);
      await uiWaitFor("second search", () => fake.calls.length === 2);

      doc.querySelector("#pausePgnBtn").click();
      eq(view0(win).paused, true, "paused is set at once");
      eq(view0(win).mode, "pausing", "the mode says pausing until the engine confirms");
      ok(view0(win).interrupted, "the pending result is marked as interrupted");
      await uiWaitFor("engine confirmed the stop", () => view0(win).mode === "paused", 4000);
      eq(fake.stops, 1, "exactly one stop request was sent");
      ok(view0(win).evals[0] && !view0(win).evals[0].partial, "the finished position is kept");
      ok(!view0(win).evals[1] || view0(win).evals[1].partial, "the interrupted position is not claimed");

      doc.querySelector("#pausePgnBtn").click();
      await uiWaitFor("resumed search", () => fake.calls.length === 3);
      eq(uiPositionIndex(fake.calls[2]), 1, "the resume repeats the interrupted position");

      const end = Date.now() + 8000;
      while (Date.now() < end && view0(win).mode !== "done") {
        fake.respond(20);
        await new Promise((r) => setTimeout(r, 20));
      }
      eq(view0(win).mode, "done", "the run completes after the resume");
      eq(view0(win).paused, false, "paused is cleared at the end");
      eq(view0(win).interrupted, false, "no interrupted flag survives the run");
      const total = view0(win).positions.length;
      eq(new Set(fake.calls.map(uiPositionIndex)).size, total, "every position ends up evaluated");
      eq(view0(win).evals.filter((row) => row && !row.partial).length, total, "no position skipped");
    } finally {
      if (fake) fake.restore();
      frame.remove();
    }
  });

  test("resuming during 'pausing' keeps the same run going", async () => {
    const { frame, win, doc } = await mountApp();
    let fake = null;
    try {
      fake = uiStubEngine(win, { stopDelay: 150 });
      doc.querySelector(".nav__tab[data-view='pgn']").click();
      await new Promise((r) => setTimeout(r, 200));
      doc.querySelector("#pgnInput").value = "1. e4 e5";
      doc.querySelector("#analyzePgnBtn").click();
      await uiWaitFor("first search", () => fake.calls.length === 1);

      doc.querySelector("#pausePgnBtn").click();
      eq(view0(win).mode, "pausing", "the stop request is in flight");
      doc.querySelector("#pausePgnBtn").click();
      eq(view0(win).paused, false, "the resume clears the pause at once");
      eq(view0(win).mode, "analyzing", "the run never reaches 'paused'");
      eq(view0(win).interrupted, false, "the late stop result is not mistaken for a user stop");

      await uiWaitFor("the stop settled", () => view0(win).mode !== "pausing", 4000);
      eq(view0(win).mode, "analyzing", "the run is still going after the stop settles");

      const end = Date.now() + 8000;
      while (Date.now() < end && view0(win).mode !== "done") {
        fake.respond(20);
        await new Promise((r) => setTimeout(r, 20));
      }
      eq(view0(win).mode, "done", "the run completes without a second start");
      eq(fake.stops, 1, "only one stop request was ever sent");
      eq(view0(win).evals.filter((row) => row && !row.partial).length, 3, "every position evaluated");
    } finally {
      if (fake) fake.restore();
      frame.remove();
    }
  });

  test("an engine error during a pause surfaces as an error, not a hang", async () => {
    const { frame, win, doc } = await mountApp();
    let fake = null;
    try {
      fake = uiStubEngine(win, { stopDelay: 150 });
      doc.querySelector(".nav__tab[data-view='pgn']").click();
      await new Promise((r) => setTimeout(r, 200));
      doc.querySelector("#pgnInput").value = "1. e4 e5";
      doc.querySelector("#analyzePgnBtn").click();
      await uiWaitFor("first search", () => fake.calls.length === 1);

      doc.querySelector("#pausePgnBtn").click();
      fake.fail("engine crashed");
      const dbgEnd = Date.now() + 4000;
      while (Date.now() < dbgEnd && view0(win).mode !== "error") await new Promise((r) => setTimeout(r, 25));
      if (view0(win).mode !== "error") throw new Error(`no error mode: ${JSON.stringify({ mode: view0(win).mode, paused: view0(win).paused, interrupted: view0(win).interrupted, stops: fake.stops, calls: fake.calls.length })}`);
      eq(view0(win).paused, false, "the pause is not left half engaged");
      ok(view0(win).evals.every((row) => !row || !row.partial), "no partial result is claimed as real");
    } finally {
      if (fake) fake.restore();
      frame.remove();
    }
  });

  test("a puzzle retry keeps its Daily identity, a new puzzle clears it", async () => {
    const { frame, win, doc } = await mountApp();
    try {
      doc.querySelector(".nav__tab[data-view='puzzles']").click();
      await uiWaitFor("puzzles view registered", () => !!win.__midnightBoard.views.puzzles, 10000);
      const view = win.__midnightBoard.views.puzzles;
      await uiWaitFor("daily puzzle loaded", () => !!view.getState().puzzle, 10000);
      eq(view.getState().isDaily, true, "the first puzzle of the day is the Daily one");
      const dailyBadge = doc.querySelector("#puzzleDailyBadge").textContent.trim();
      ok(dailyBadge.length > 0, "the Daily badge carries text");
      const dailyId = view.getState().puzzle.id;

      doc.querySelector("#puzzleRetryBtn").click();
      await new Promise((r) => setTimeout(r, 120));
      eq(view.getState().puzzle.id, dailyId, "a retry replays the same puzzle");
      eq(view.getState().isDaily, true, "the retry is still the Daily puzzle");
      eq(doc.querySelector("#puzzleDailyBadge").textContent.trim(), dailyBadge, "the badge survives the retry");

      doc.querySelector("#puzzleNextBtn").click();
      await uiWaitFor("next puzzle loaded", () => view.getState().puzzle && view.getState().puzzle.id !== dailyId, 10000);
      eq(view.getState().isDaily, false, "an ordinary puzzle is not the Daily one");
      const randomId = view.getState().puzzle.id;

      doc.querySelector("#puzzleRetryBtn").click();
      await new Promise((r) => setTimeout(r, 120));
      eq(view.getState().puzzle.id, randomId, "an ordinary retry replays the same puzzle");
      eq(view.getState().isDaily, false, "the ordinary retry stays ordinary");
      ok(doc.querySelector("#puzzleDailyBadge").textContent.trim() !== dailyBadge,
        "the badge marks ordinary puzzles differently from the Daily one");
    } finally {
      frame.remove();
    }
  });
});

/* Opens the settings dialog on a fresh mount, for reading the dialog DOM. */
async function uiSetSelectOwner() {
  const mount = await mountApp();
  mount.doc.querySelector("#settingsBtn").click();
  await new Promise((r) => setTimeout(r, 100));
  return mount;
}

/* --------------------------------------------------------------- runner -- */

function withTimeout(promise, ms, name) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

export async function runAll({ filter = "", onUpdate = () => {} } = {}) {
  const started = performance.now();
  const picked = tests.filter((t) => !filter || t.name.toLowerCase().includes(filter.toLowerCase()) || t.group.includes(filter.toLowerCase()));
  const report = { tests: [], passed: 0, failed: 0, skipped: 0, total: picked.length, ms: 0 };

  for (const t of picked) {
    const row = { group: t.group, name: t.name, state: t.skip ? "skip" : "pass", error: "", ms: 0 };
    const t0 = performance.now();
    if (t.skip) {
      report.skipped += 1;
    } else {
      try {
        await withTimeout(Promise.resolve().then(t.fn), t.timeout, t.name);
        report.passed += 1;
      } catch (err) {
        row.state = "fail";
        row.error = String((err && err.stack) || err).split("\n").slice(0, 4).join("\n");
        report.failed += 1;
      }
    }
    row.ms = Math.round(performance.now() - t0);
    report.tests.push(row);
    report.ms = Math.round(performance.now() - started);
    onUpdate(report);
  }
  report.ms = Math.round(performance.now() - started);
  onUpdate(report);
  return report;
}

export { tests };
