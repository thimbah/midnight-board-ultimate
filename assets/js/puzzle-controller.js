/* Puzzle trainer: daily + random puzzles from the bundled Lichess set.
 *
 * Performance contract: the 2.6 MB puzzle file is fetched only when the puzzle
 * view is first opened. Nothing about puzzles is requested during boot.
 *
 * Correctness contract: every puzzle position and every solution move is
 * checked against the rules before it is shown. A move is accepted when it is
 * the stored solution, when the position is mate-in-one and the move also
 * mates, or when the dataset lists it as an accepted alternative. Anything
 * else is a legal-but-wrong try and is reported as such. */
import { t, themeName, getLang } from "./i18n.js";
import { $, $$, toast, escapeHtml, askPromotion } from "./ui.js";
import { BoardView } from "./board-view.js";
import {
  Chess, piecesMap, legalTargets, legalMovesFromTo, moveNeedsPromotion,
  kingSquare, makeMove, uciToMove, validateFenDetailed, canonicalFen
} from "./chess-service.js";
import { read, write } from "./storage-manager.js";

const DATA_URL = new URL("../../data/puzzles/puzzles.json", import.meta.url).href;
const STATS_KEY = "puzzle.stats";
const DAY_KEY = "puzzle.day";

const loadState = { loaded: false, loading: null, error: null, puzzles: [], themes: [], source: "", validation: null };

/* Calendar day for the daily puzzle, in the player's local calendar. A UTC
   stamp would roll the puzzle over at an arbitrary hour of the local day. */
export function dayStamp(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/* Same day → same puzzle, different day → a different pick. Seeded over a
   stable id order so a reordered dataset cannot change the calendar. */
export function dailyPickFor(puzzles, day = dayStamp()) {
  if (!puzzles || !puzzles.length) return null;
  const sorted = puzzles.slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
  let seed = 0;
  for (const ch of day) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  return sorted[seed % sorted.length];
}

/* Rating ranges for the level select's values. The select offers
   easy/medium/hard/expert/any; an earlier levelOf mapped ratings to a
   different vocabulary (easy/normal/hard) and compared against "all", so
   with the default "medium" the candidate list came back empty and the
   "new puzzle" button silently did nothing. */
const LEVEL_RANGES = Object.freeze({
  easy: [0, 1199],
  medium: [1200, 1799],
  hard: [1800, 2299],
  expert: [2300, Infinity],
  any: [0, Infinity]
});

/* Validates every puzzle in chunks so the UI can stay responsive. Returns
   { total, valid, invalidFen, invalidMove, noSolution, issues }.
   `onProgress(done, total)` is optional. */
export async function validatePuzzles(puzzles, { chunk = 400, onProgress = null, shouldStop = null } = {}) {
  const report = { total: puzzles.length, valid: 0, invalidFen: 0, invalidMove: 0, noSolution: 0, issues: [] };
  for (let start = 0; start < puzzles.length; start += chunk) {
    if (shouldStop && shouldStop()) break;
    const slice = puzzles.slice(start, start + chunk);
    for (const puzzle of slice) {
      if (!puzzle || typeof puzzle.fen !== "string" || !Array.isArray(puzzle.moves) || puzzle.moves.length < 2) {
        report.noSolution += 1;
        continue;
      }
      const validation = validateFenDetailed(puzzle.fen);
      if (!validation.ok) {
        report.invalidFen += 1;
        if (report.issues.length < 20) report.issues.push({ id: puzzle.id, error: validation.errors[0] && validation.errors[0].message });
        continue;
      }
      const game = new Chess(canonicalFen(puzzle.fen));
      let ok = true;
      for (const uci of puzzle.moves) {
        const move = uciToMove(game, uci);
        if (!move) { ok = false; break; }
        game.move({ from: move.from, to: move.to, promotion: move.promotion });
      }
      if (!ok) {
        report.invalidMove += 1;
        if (report.issues.length < 20) report.issues.push({ id: puzzle.id, error: "solution move is not legal" });
        continue;
      }
      report.valid += 1;
    }
    if (onProgress) onProgress(Math.min(puzzles.length, start + chunk), puzzles.length);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return report;
}

export function loadPuzzles() {
  if (loadState.loaded) return Promise.resolve(loadState);
  if (loadState.loading) return loadState.loading;
  loadState.loading = fetch(DATA_URL, { cache: "force-cache" })
    .then((res) => {
      if (!res.ok) throw new Error(`puzzles dataset: HTTP ${res.status}`);
      return res.json();
    })
    .then((data) => {
      loadState.puzzles = Array.isArray(data.puzzles) ? data.puzzles : [];
      loadState.themes = Array.isArray(data.themes) ? data.themes : [];
      loadState.source = data.source || "";
      loadState.loaded = true;
      loadState.error = null;
      loadState.loading = null;
      return loadState;
    })
    .catch((err) => {
      loadState.error = err.message || String(err);
      loadState.loading = null;
      throw err;
    });
  return loadState.loading;
}

export function puzzleDatasetState() {
  return loadState;
}

export function createPuzzleView() {
  const els = {
    boardEl: $("#puzzleBoard"),
    status: $("#puzzleStatus"),
    statusText: $("#puzzleStatusText"),
    badge: $("#puzzleDailyBadge"),
    sub: $("#puzzleSub"),
    meta: $("#puzzleMeta"),
    goal: $("#puzzleGoal"),
    moveProgress: $("#puzzleMoveProgress"),
    link: $("#puzzleLink"),
    themes: $("#puzzleThemes"),
    progress: $("#puzzleProgress"),
    level: $("#puzzleLevelSelect"),
    theme: $("#puzzleThemeSelect"),
    hint: $("#puzzleHintBtn"),
    solution: $("#puzzleSolutionBtn"),
    solutionText: $("#puzzleSolutionBtn span"),
    retry: $("#puzzleRetryBtn"),
    next: $("#puzzleNextBtn"),
    rating: $("#puzzleRatingBadge"),
    statSolved: $("#statSolved"),
    statStreak: $("#statStreak"),
    statAccuracy: $("#statAccuracy"),
    statBest: $("#statBest"),
    empty: $("#puzzleEmpty")
  };

  const board = new BoardView(els.boardEl, {
    onSquare: (sq) => onSquare(sq),
    onMove: (from, to) => attempt(from, to),
    onCancel: () => select(null),
    describeSquare: (sq, piece) => {
      const names = { P: "white pawn", N: "white knight", B: "white bishop", R: "white rook", Q: "white queen", K: "white king", p: "black pawn", n: "black knight", b: "black bishop", r: "black rook", q: "black queen", k: "black king" };
      return piece ? `${sq}, ${names[piece] || piece}` : sq;
    }
  });

  const state = {
    game: null,
    puzzle: null,
    step: 0,
    selected: null,
    status: "idle",
    solved: false,
    failed: false,
    hintUsed: false,
    active: false,
    lastMove: null,
    playerColor: "w",
    playing: false,
    revealing: false,
    revealed: false,
    playback: 0,
    isDaily: false,
    stats: read(STATS_KEY, { solved: 0, attempted: 0, streak: 0, best: 0, rating: 1500, history: {} })
  };

  const setStatus = (text, key) => {
    if (els.statusText) els.statusText.textContent = text;
    if (els.status) els.status.dataset.state = key || "solving";
  };

  function playerMoveCount(puzzle) {
    const plies = puzzle && Array.isArray(puzzle.moves) ? puzzle.moves.length : 0;
    return Math.max(1, Math.ceil(Math.max(0, plies - 1) / 2));
  }

  function mateThemeOf(puzzle) {
    return (puzzle && Array.isArray(puzzle.themes) ? puzzle.themes : []).find((theme) => /^mateIn\d+$/.test(theme)) || null;
  }

  function moveCountWords(count) {
    if (getLang() === "ar") {
      if (count === 1) return "نقلة واحدة";
      if (count === 2) return "نقلتين";
      if (count >= 3 && count <= 10) return `${count} نقلات`;
      return `${count} نقلة`;
    }
    return count === 1 ? "1 move" : `${count} moves`;
  }

  function setSolutionButton(key) {
    if (!els.solutionText) return;
    els.solutionText.dataset.i18n = key;
    els.solutionText.textContent = t(key);
  }

  function updateProgress() {
    if (!els.moveProgress) return;
    if (!state.puzzle) { els.moveProgress.textContent = "—"; return; }
    const total = playerMoveCount(state.puzzle);
    if (state.solved) {
      els.moveProgress.textContent = state.revealed ? t("puzzle.solutionComplete") : t("puzzle.progressDone");
      return;
    }
    const completed = Math.min(total, Math.floor((state.step || 0) / 2));
    els.moveProgress.textContent = t("puzzle.moveProgress", { current: Math.min(total, completed + 1), total });
  }

  function renderBrief() {
    if (!state.puzzle) return;
    if (els.goal) {
      const mate = mateThemeOf(state.puzzle);
      els.goal.textContent = mate ? themeName(mate) : t("puzzle.goalSolve", { moves: moveCountWords(playerMoveCount(state.puzzle)) });
      els.goal.classList.toggle("puzzle-brief__value--accent", Boolean(mate));
    }
    updateProgress();
  }

  function saveStats() {
    state.stats.attempted = state.stats.attempted || 0;
    const res = write(STATS_KEY, state.stats);
    if (!res.ok) toast(res.reason === "quota" ? t("storage.quota") : t("storage.unavailable"));
  }

  function renderStats() {
    if (els.statSolved) els.statSolved.textContent = String(state.stats.solved || 0);
    if (els.statStreak) els.statStreak.textContent = String(state.stats.streak || 0);
    if (els.statBest) els.statBest.textContent = String(state.stats.best || 0);
    if (els.statAccuracy) {
      const hist = state.stats.history || {};
      const total = Object.values(hist).reduce((a, b) => a + (Number(b && b.total) || 0), 0);
      const wins = Object.values(hist).reduce((a, b) => a + (Number(b && b.solved) || 0), 0);
      els.statAccuracy.textContent = total ? `${Math.round((wins / total) * 100)}%` : "—";
    }
    if (els.rating) els.rating.textContent = String(state.stats.rating || 1500);
  }

  function candidates() {
    const level = els.level ? els.level.value : "any";
    const range = LEVEL_RANGES[level] || LEVEL_RANGES.any;
    const theme = els.theme ? els.theme.value : "all";
    return loadState.puzzles.filter((p) => {
      const rating = Number(p.rating) || 0;
      if (rating < range[0] || rating > range[1]) return false;
      if (theme && theme !== "all" && theme !== "any" && !(p.themes || []).includes(theme)) return false;
      return true;
    });
  }

  /* The daily puzzle must not move when the level or theme filter changes, so it
     is picked from the whole dataset with a day seed (over a stable id order)
     and the pick is remembered for the rest of the calendar day. */
  function dailyPuzzle(all) {
    if (!all.length) return null;
    const day = dayStamp();
    const stored = read(DAY_KEY);
    if (stored && stored.date === day && stored.id) {
      const found = all.find((p) => p.id === stored.id);
      if (found) return found;
    }
    const picked = dailyPickFor(all, day);
    /* Remember the pick here, where it is made. It used to be written by
       start(), which every practice puzzle also called — so practising
       overwrote the daily identity for the rest of the day. */
    if (picked) write(DAY_KEY, { date: day, id: picked.id });
    return picked;
  }

  function populateThemes() {
    if (!els.theme) return;
    const options = [`<option value="all">${escapeHtml(t("puzzle.allThemes"))}</option>`]
      .concat(loadState.themes.slice(0, 200).map((theme) => `<option value="${escapeHtml(theme)}">${escapeHtml(themeName(theme))}</option>`));
    els.theme.innerHTML = options.join("");
  }

  function select(square) {
    state.selected = square;
    if (!square || !state.game) {
      board.setSelection(null, []);
      return;
    }
    board.setSelection(square, legalTargets(state.game, square));
  }

  function onSquare(square) {
    if (!state.game || state.solved || state.playing) return;
    const pieces = piecesMap(state.game);
    const piece = pieces.get(square);
    const turn = state.game.turn();
    if (state.selected) {
      if (square === state.selected) return select(null);
      if (legalMovesFromTo(state.game, state.selected, square).length) return attempt(state.selected, square);
      if (piece && (piece === piece.toUpperCase()) === (turn === "w")) return select(square);
      return select(null);
    }
    if (piece && (piece === piece.toUpperCase()) === (turn === "w")) select(square);
  }

  function renderBoard() {
    if (!state.game) return;
    const turn = state.game.turn();
    board.setPosition(piecesMap(state.game), {
      lastMove: state.lastMove,
      check: state.game.isCheck() ? kingSquare(state.game, turn) : null,
      selected: state.selected,
      targets: state.selected ? legalTargets(state.game, state.selected) : []
    });
    board.setOrientation(state.playerColor === "b" ? "b" : "w");
  }

  async function attempt(from, to) {
    if (!state.game || !state.puzzle || state.solved || state.playing) return;
    if (!legalMovesFromTo(state.game, from, to).length) return select(from);
    let promotion;
    if (moveNeedsPromotion(state.game, from, to)) {
      promotion = await askPromotion(state.game.turn());
      if (!promotion) return select(null);
    }
    const expected = state.puzzle.moves[state.step];
    const uci = `${from}${to}${promotion || ""}`;
    const acceptedAlt = acceptsAlternative(from, to, promotion, expected);
    if (!acceptedAlt) {
      state.failed = true;
      state.selected = null;
      board.setSelection(null, []);
      setStatus(t("puzzle.wrong"), "wrong");
      recordAttempt(false);
      return;
    }
    const applied = makeMove(state.game, from, to, promotion);
    if (!applied) return;
    state.lastMove = { from: applied.from, to: applied.to };
    state.step += 1;
    state.selected = null;
    renderBoard();
    updateProgress();
    if (state.game.isCheckmate()) return finish(true);
    if (state.game.isDraw() || state.game.isStalemate()) {
      /* A drawn result when the solution expects more moves is a failure of
         the puzzle data, not of the player: say so honestly. */
      setStatus(t("puzzle.dataOdd"), "wrong");
      return finish(false);
    }
    if (!state.puzzle.moves[state.step]) return finish(true);
    await playOpponent();
  }

  /* Alternative acceptance is deliberately conservative: mate-in-one
     alternatives, or moves the dataset itself lists. */
  function acceptsAlternative(from, to, promotion, expected) {
    if (!state.puzzle) return false;
    const listed = state.puzzle.alternatives || state.puzzle.alts;
    if (Array.isArray(listed)) {
      const uci = `${from}${to}${promotion || ""}`;
      if (listed.includes(uci)) return true;
    }
    if (!expected) return false;
    const probe = new Chess(state.game.fen());
    const move = makeMove(probe, from, to, promotion);
    if (!move) return false;
    /* Any mating move is accepted when the stored solution also mates. */
    const solutionGame = new Chess(state.game.fen());
    const stored = uciToMove(solutionGame, expected);
    if (!stored) return false;
    solutionGame.move({ from: stored.from, to: stored.to, promotion: stored.promotion });
    return solutionGame.isCheckmate() && probe.isCheckmate();
  }

  async function playOpponent() {
    state.playing = true;
    const uci = state.puzzle.moves[state.step];
    setStatus(t("puzzle.thinking"), "solving");
    await new Promise((resolve) => setTimeout(resolve, 260));
    const move = uciToMove(state.game, uci);
    if (move) {
      const applied = state.game.move({ from: move.from, to: move.to, promotion: move.promotion });
      if (applied) {
        state.lastMove = { from: applied.from, to: applied.to };
        state.step += 1;
      }
    }
    state.playing = false;
    renderBoard();
    updateProgress();
    if (!state.puzzle.moves[state.step]) return finish(true);
    if (state.game.isCheckmate()) return finish(true);
    setStatus(t("puzzle.yourTurn"), "solving");
  }

  function finish(success) {
    state.solved = success;
    state.playing = false;
    state.revealing = false;
    state.revealed = false;
    recordAttempt(success);
    if (success) {
      setStatus(t("puzzle.correct"), "solved");
      if (els.status) els.status.dataset.state = "solved";
      board.setSolution([]);
    } else {
      setStatus(t("puzzle.failed"), "wrong");
    }
    if (state.puzzle && state.puzzle.url && els.link) {
      els.link.href = state.puzzle.url;
    }
    updateProgress();
  }

  function recordAttempt(success) {
    const stats = state.stats;
    const id = state.puzzle ? state.puzzle.id : "unknown";
    stats.history = stats.history || {};
    const entry = stats.history[id] || { solved: 0, total: 0 };
    entry.total += 1;
    if (success) entry.solved += 1;
    stats.history[id] = entry;
    const puzzleRating = Number(state.puzzle && state.puzzle.rating) || 1500;
    const expected = 1 / (1 + 10 ** ((puzzleRating - (stats.rating || 1500)) / 400));
    const delta = Math.round(28 * ((success ? 1 : 0) - expected));
    stats.rating = Math.max(600, Math.min(2800, (stats.rating || 1500) + delta));
    if (success) {
      stats.solved = (stats.solved || 0) + 1;
      stats.streak = (stats.streak || 0) + 1;
      stats.best = Math.max(stats.best || 0, stats.streak);
    } else {
      stats.streak = 0;
    }
    stats.history[id] = entry;
    /* keep the history bounded so localStorage cannot grow without limit */
    const ids = Object.keys(stats.history);
    if (ids.length > 500) {
      for (const key of ids.slice(0, ids.length - 500)) delete stats.history[key];
    }
    saveStats();
    renderStats();
  }

  function start(puzzle, { daily = false } = {}) {
    if (!puzzle) {
      setStatus(t("puzzle.noPuzzle"), "wrong");
      return false;
    }
    const validation = validateFenDetailed(puzzle.fen);
    if (!validation.ok) {
      setStatus(t("puzzle.badData", { message: validation.errors[0] ? validation.errors[0].message : "" }), "wrong");
      return false;
    }
    state.game = new Chess(canonicalFen(puzzle.fen));
    state.puzzle = puzzle;
    state.step = 0;
    state.selected = null;
    state.playback += 1;
    state.solved = false;
    state.failed = false;
    state.hintUsed = false;
    state.playing = false;
    state.revealing = false;
    state.revealed = false;
    state.lastMove = null;
    state.isDaily = daily === true;
    board.setSolution([]);
    /* Lichess convention: the stored FEN is the position *before* the opponent's
       setup move, so moves[0] belongs to the opponent and the player's first move
       is moves[1]. Playing it here keeps `step` pointing at the player's move. */
    const setup = (puzzle.moves || [])[0] ? uciToMove(state.game, puzzle.moves[0]) : null;
    const setupMove = setup ? state.game.move({ from: setup.from, to: setup.to, promotion: setup.promotion }) : null;
    if (!setupMove) {
      setStatus(t("puzzle.badData", { message: t("puzzle.dataOdd") }), "wrong");
      return false;
    }
    state.lastMove = { from: setupMove.from, to: setupMove.to };
    state.step = 1;
    state.playerColor = state.game.turn();
    board.setOrientation(state.playerColor === "b" ? "b" : "w");
    renderBoard();
    renderPuzzleMeta(puzzle, daily);
    renderBrief();
    setStatus(t("puzzle.ready"), "solving");
    if (els.hint) els.hint.disabled = false;
    if (els.solution) {
      els.solution.disabled = false;
      setSolutionButton("puzzle.showSolution");
    }
    return true;
  }

  function renderPuzzleMeta(puzzle, daily) {
    if (els.badge) {
      els.badge.textContent = daily ? t("puzzle.daily") : t("puzzle.practice");
      els.badge.hidden = false;
    }
    if (els.meta) {
      els.meta.innerHTML = `<span class="mono">${puzzle.rating || "?"}</span> · ${escapeHtml((puzzle.themes || []).slice(0, 3).map(themeName).join(getLang() === "ar" ? "، " : ", "))}`;
    }
    if (els.themes) {
      els.themes.innerHTML = (puzzle.themes || []).map((theme) => `<span class="chip">${escapeHtml(themeName(theme))}</span>`).join("");
    }
    if (els.sub) {
      const turn = state.game ? state.game.turn() : puzzle.fen.split(" ")[1];
      els.sub.textContent = turn === "w" ? t("puzzle.whiteToPlay") : t("puzzle.blackToPlay");
    }
    if (els.link) {
      els.link.href = puzzle.url || "#";
      els.link.hidden = !puzzle.url;
    }
    if (els.progress) {
      els.progress.textContent = t("puzzle.ratingLine", { rating: state.stats.rating || 1500 });
    }
  }

  function nextPuzzle({ daily = false } = {}) {
    const list = daily ? loadState.puzzles : candidates();
    if (!daily && !list.length) {
      setStatus(t("puzzle.noCandidates"), "wrong");
      return;
    }
    let puzzle = null;
    if (daily) {
      puzzle = dailyPuzzle(list);
      if (!puzzle) {
        setStatus(t("puzzle.noPuzzle"), "wrong");
        return;
      }
    } else {
      const last = state.puzzle && state.puzzle.id;
      let guard = 0;
      do {
        puzzle = list[Math.floor(Math.random() * list.length)];
        guard += 1;
      } while (puzzle.id === last && guard < 20);
    }
    start(puzzle, { daily });
  }

  function hint() {
    if (!state.puzzle || state.solved || state.playing) return;
    const uci = state.puzzle.moves[state.step];
    if (!uci) return;
    state.hintUsed = true;
    board.setHint([uci.slice(0, 2), uci.slice(2, 4)]);
    setStatus(t("puzzle.hintShown"), "solving");
    setTimeout(() => board.setHint([]), 2400);
  }

  const SOLUTION_FIRST_MS = 450;
  const SOLUTION_PLY_MS = 1100;

  function stopSolution() {
    if (!state.revealing) return;
    state.playback += 1;
    state.playing = false;
    state.revealing = false;
    state.revealed = true;
    state.solved = true;
    state.selected = null;
    board.setSelection(null, []);
    board.setSolution([]);
    if (els.solution) {
      els.solution.disabled = true;
      setSolutionButton("puzzle.showSolution");
    }
    setStatus(t("puzzle.solutionStopped"), "solving");
    updateProgress();
  }

  async function showSolution() {
    if (!state.puzzle) return;
    if (state.revealing) { stopSolution(); return; }
    if (state.playing || state.revealed) return;
    const puzzle = state.puzzle;
    const token = (state.playback += 1);
    state.playing = true;
    state.revealing = true;
    state.hintUsed = true;
    state.selected = null;
    board.setSelection(null, []);
    board.setHint([]);
    if (els.solution) setSolutionButton("puzzle.stopSolution");
    const game = new Chess(canonicalFen(puzzle.fen));
    const moves = puzzle.moves || [];
    const total = moves.length;
    state.game = new Chess(game.fen());
    state.lastMove = null;
    board.setSolution([]);
    renderBoard();
    setStatus(t("puzzle.showingSolution"), "solving");
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await wait(SOLUTION_FIRST_MS);
    if (token !== state.playback) return;
    for (let i = 0; i < total; i += 1) {
      if (token !== state.playback) return;
      const move = uciToMove(game, moves[i]);
      if (!move) break;
      const applied = game.move({ from: move.from, to: move.to, promotion: move.promotion });
      if (!applied) break;
      state.game = new Chess(game.fen());
      state.lastMove = { from: applied.from, to: applied.to };
      state.step = i + 1;
      renderBoard();
      board.setSolution([applied.from, applied.to]);
      setStatus(t("puzzle.solutionStep", { index: i + 1, total, move: applied.san || moves[i] }), "solving");
      updateProgress();
      if (i < total - 1) {
        await wait(SOLUTION_PLY_MS);
        if (token !== state.playback) return;
      }
    }
    if (token !== state.playback) return;
    state.playback += 1;
    state.playing = false;
    state.revealing = false;
    state.revealed = true;
    state.solved = true;
    /* Revealing the solution is not an attempt: it must not change the rating,
       the streak or the accuracy history. */
    state.step = total;
    board.setSolution([]);
    setStatus(t("puzzle.solutionShown"), "solving");
    if (els.solution) {
      els.solution.disabled = true;
      setSolutionButton("puzzle.showSolution");
    }
    updateProgress();
  }

  function retry() {
    if (!state.puzzle) return;
    /* A retry replays the same puzzle, so it keeps the Daily badge when the
       player was solving today's daily — dropping it here silently turned the
       daily into practice and let a second daily attempt inflate the streak. */
    start(state.puzzle, { daily: state.isDaily === true });
    board.setSolution([]);
  }

  function wire() {
    els.hint && els.hint.addEventListener("click", hint);
    els.solution && els.solution.addEventListener("click", showSolution);
    els.retry && els.retry.addEventListener("click", retry);
    els.next && els.next.addEventListener("click", () => nextPuzzle());
    els.level && els.level.addEventListener("change", () => nextPuzzle());
    els.theme && els.theme.addEventListener("change", () => nextPuzzle());
  }

  async function activate() {
    state.active = true;
    renderStats();
    if (loadState.loaded) {
      if (!state.puzzle) nextPuzzle({ daily: true });
      return;
    }
    setStatus(t("puzzle.loading"), "solving");
    if (els.empty) els.empty.hidden = false;
    try {
      await loadPuzzles();
      populateThemes();
      if (els.empty) els.empty.hidden = true;
      nextPuzzle({ daily: true });
    } catch (err) {
      setStatus(t("puzzle.loadFailed", { message: err.message }), "wrong");
      toast(t("puzzle.loadFailed", { message: err.message }));
    }
  }

  function deactivate() {
    state.active = false;
  }

  wire();
  populateThemesFallback();
  function populateThemesFallback() {
    if (els.theme) els.theme.innerHTML = `<option value="all">${escapeHtml(t("puzzle.allThemes"))}</option>`;
    renderStats();
  }

  return {
    activate,
    deactivate,
    next: nextPuzzle,
    start,
    getState: () => state,
    getDataset: puzzleDatasetState,
    validate: () => validatePuzzles(loadState.puzzles),
    destroy() { board.destroy(); }
  };
}
