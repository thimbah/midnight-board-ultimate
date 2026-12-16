/* PGN review: parses a game (tolerantly), analyses every position with the
 * engine in a serialised queue, classifies moves with mate-aware thresholds,
 * draws the evaluation graph and exports an annotated PGN.
 *
 * The parse happens before any state is replaced: an invalid game leaves the
 * previous review intact. A stopped analysis keeps its partial results and can
 * be resumed from the first position that has no evaluation. */
import { t } from "./i18n.js";
import { $, $$, toast, formatNumber, escapeHtml, copyText, downloadText } from "./ui.js";
import { BoardView } from "./board-view.js";
import {
  Chess, START_FEN, piecesMap, pgnToGame, positionAt, pvToSan, kingSquare, canonicalFen
} from "./chess-service.js";
import { formatEval, normalizeLine, scoreCp, MATE_CP } from "./evaluation.js";
import {
  buildPositions, classifyRecords, graphPoints, graphPath, exportAnnotatedPgn
} from "./review.js";
import { loadExplorer, nameForSequence } from "./opening-explorer.js";
import { resolveSearchConfig } from "./search-settings.js";

const LABEL_ICON = {
  best: "★", excellent: "✦", good: "✓", book: "📖", inaccuracy: "?!", mistake: "?",
  blunder: "??", forced: "=", lost: "✕", unanalysed: "…"
};

export function createPgnView({ engine, getSettings, ensureEngine }) {
  const els = {
    boardEl: $("#pgnBoard"),
    badge: $("#pgnBadge"),
    message: $("#pgnMessage"),
    input: $("#pgnInput"),
    file: $("#pgnFile"),
    progressWrap: $("#pgnProgressWrap"),
    progress: $("#pgnProgress"),
    analyzeBtn: $("#analyzePgnBtn"),
    stopBtn: $("#stopPgnBtn"),
    pauseBtn: $("#pausePgnBtn"),
    copyBtn: $("#copyPgnBtn"),
    exportBtn: $("#exportPgnBtn"),
    depth: $("#pgnDepthSelect"),
    moveList: $("#pgnMoveList"),
    moments: $("#pgnMoments"),
    graph: $("#pgnGraph"),
    graphEmpty: $("#pgnGraphEmpty"),
    accWhite: $("#accWhite"),
    accBlack: $("#accBlack"),
    accWhiteBar: $("#accWhiteBar"),
    accBlackBar: $("#accBlackBar"),
    accWhiteName: $("#accWhiteName"),
    accBlackName: $("#accBlackName"),
    sub: $("#pgnSub")
  };

  const board = new BoardView(els.boardEl, {
    onSquare: () => {},
    onMove: () => {},
    describeSquare: (sq, piece) => {
      const names = { P: "white pawn", N: "white knight", B: "white bishop", R: "white rook", Q: "white queen", K: "white king", p: "black pawn", n: "black knight", b: "black bishop", r: "black rook", q: "black queen", k: "black king" };
      return piece ? `${sq}, ${names[piece] || piece}` : sq;
    }
  });
  board.setInteractive(false);

  const state = {
    game: null,
    headers: {},
    annotations: null,
    startFen: START_FEN,
    moves: [],
    positions: [],
    evals: [],
    records: [],
    accuracy: { white: null, black: null },
    summary: null,
    moments: [],
    ply: 0,
    token: 0,
    mode: "idle",
    paused: false,
    interrupted: false,
    searching: false,
    resumeWaiters: [],
    sourceText: "",
    active: false,
    disposed: false,
    bookSequences: new Set(),
    openingName: ""
  };

  function setBadge(text, tone = "") {
    if (!els.badge) return;
    els.badge.textContent = text;
    els.badge.dataset.tone = tone;
  }

  function message(text, tone = "") {
    if (!els.message) return;
    els.message.textContent = text || "";
    els.message.dataset.tone = tone;
  }

  /* ── import ─────────────────────────────────────────── */

  function loadText(text, { announce = true } = {}) {
    const parsed = pgnToGame(text);
    if (!parsed.ok) {
      const detail = parsed.moveNumber ? ` (${t("pgn.moveNumber")} ${parsed.moveNumber}: ${parsed.badToken || ""})` : "";
      message(t(`pgn.error.${parsed.error}`) + detail, "error");
      setBadge(t("pgn.failed"), "error");
      /* previous review is intentionally untouched */
      return false;
    }
    if (!parsed.moves.length) {
      message(t("pgn.error.noMoves"), "error");
      setBadge(t("pgn.failed"), "error");
      return false;
    }
    cancelRun();
    state.sourceText = text;
    state.headers = parsed.headers;
    state.startFen = parsed.startFen;
    state.moves = parsed.moves;
    state.positions = buildPositions(parsed.startFen, parsed.moves);
    state.evals = new Array(state.positions.length).fill(null);
    state.records = [];
    state.accuracy = { white: null, black: null };
    state.summary = null;
    state.moments = [];
    state.bookSequences = new Set();
    state.openingName = "";
    state.ply = 0;
    state.mode = "loaded";
    state.paused = false;
    state.annotations = parsed.annotations || null;
    state.game = parsed.game;
    const white = parsed.headers.White || t("pgn.white");
    const black = parsed.headers.Black || t("pgn.black");
    els.accWhiteName.textContent = white;
    els.accBlackName.textContent = black;
    els.accWhite.textContent = "—";
    els.accBlack.textContent = "—";
    els.accWhiteBar.style.width = "0%";
    els.accBlackBar.style.width = "0%";
    els.graph.innerHTML = "";
    if (els.graphEmpty) els.graphEmpty.hidden = false;
    els.moments.innerHTML = `<li class="empty-state">${escapeHtml(t("pgn.noMoments"))}</li>`;
    setBadge(t("pgn.loaded"), "ok");
    message(t("pgn.parsed", { count: parsed.moves.length }), "ok");
    renderPosition();
    renderMoveList();
    return true;
  }

  async function loadFile(file) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      message(t("pgn.error.tooLarge"), "error");
      return;
    }
    try {
      const text = await file.text();
      loadText(text);
    } catch (err) {
      message(t("pgn.error.unreadable", { message: err.message }), "error");
    }
  }

  /* ── analysis run ───────────────────────────────────── */

  /* Limits for every position search. The panel select wins over the saved
     setting; the shared helper clamps both, so PGN analysis honours the
     configured depth, MultiPV count and movetime like normal analysis. */
  function searchConfig() {
    return resolveSearchConfig({
      panelDepth: els.depth && els.depth.value,
      settings: getSettings()
    });
  }

  function waitForResume() {
    if (!state.paused) return Promise.resolve();
    return new Promise((resolve) => state.resumeWaiters.push(resolve));
  }

  function cancelRun() {
    state.token += 1;
    state.paused = false;
    state.resumeWaiters.splice(0).forEach((resolve) => resolve());
    state.mode = state.mode === "analyzing" || state.mode === "pausing" || state.mode === "paused" ? "stopped" : state.mode;
    if (engine) engine.stop();
  }

  function setControls(mode) {
    const busy = mode === "analyzing" || mode === "pausing" || mode === "paused";
    els.analyzeBtn.disabled = busy;
    els.stopBtn.disabled = !busy;
    if (els.pauseBtn) {
      els.pauseBtn.disabled = !busy;
      els.pauseBtn.textContent = state.paused ? t("pgn.resume") : t("pgn.pause");
    }
  }

  async function analyze() {
    const raw = els.input && els.input.value ? els.input.value.trim() : "";
    if (raw && raw !== state.sourceText && !loadText(raw)) return;
    if (!state.moves.length) {
      message(t("pgn.error.noGame"), "error");
      return;
    }
    if (!engine) {
      message(t("engine.failedHint"), "error");
      return;
    }
    /* A new run supersedes any earlier one, including one parked on the pause
       promise: release those waiters so the stale loop sees the new token and
       exits instead of sleeping forever. Only one analysis loop ever runs. */
    state.resumeWaiters.splice(0).forEach((resolve) => resolve());
    const token = ++state.token;
    /* Stop whatever an older run left in flight: a queued search behind it
       would otherwise delay the first position of this run. */
    if (engine && typeof engine.stopCurrent === "function") engine.stopCurrent();
    /* Lazy loading: the first review boots the engine (download + UCI
       handshake) here; later runs reuse it. */
    if (engine.state !== "ready" && engine.state !== "thinking") {
      setBadge(t("engine.loading"), "busy");
      message(t("pgn.analyzingHint"));
      try {
        if (typeof ensureEngine === "function") await ensureEngine();
        else await engine.init();
      } catch (err) {
        const code = err && err.code;
        if (code === "cancelled" || code === "engine-switched") {
          message("");
          setBadge(t("analysis.stopped"));
          setControls("idle");
          return;
        }
        let text = t("engine.failedHint");
        if (code === "integrity-mismatch") text = t("engine.integrityFailed");
        else if (code === "download-failed" || code === "timeout") text = t("engine.downloadFailed");
        message(text, "error");
        setBadge(t("engine.error"), "error");
        setControls("idle");
        return;
      }
    }
    const { depth, multipv, movetime } = searchConfig();
    state.mode = "analyzing";
    state.paused = false;
    state.interrupted = false;
    setControls("analyzing");
    setBadge(t("pgn.analyzing"), "busy");
    message(t("pgn.analyzingHint"));
    els.progressWrap.hidden = false;
    let analysed = 0;
    try {
      for (let i = 0; i < state.positions.length; i++) {
        if (token !== state.token) return;
        await waitForResume();
        if (token !== state.token) return;
        if (state.evals[i] && !state.evals[i].partial) { analysed += 1; updateProgress(analysed, state.positions.length); continue; }
        const fen = state.positions[i].fen;
        const game = new Chess(fen);
        const terminal = game.moves().length === 0 || game.isDraw();
        if (terminal) {
          const whiteToMove = fen.split(" ")[1] === "w";
          /* Terminal positions keep their mate/draw meaning: mate 0 means the
             side to move is already mated, so the evaluation is not reduced to
             a bare centipawn number. */
          state.evals[i] = game.isCheckmate()
            ? { cp: whiteToMove ? -MATE_CP : MATE_CP, mate: 0, terminal: "checkmate", pv: [], depth: 0, multipv: 1, bestmove: null }
            : { cp: 0, mate: null, terminal: "draw", pv: [], depth: 0, multipv: 1, bestmove: null };
          analysed += 1;
          updateProgress(analysed, state.positions.length);
          continue;
        }
        state.searching = true;
        const result = await engine.search({ fen, depth, multipv, movetime, id: `p${token}:${i}` });
        state.searching = false;
        if (token !== state.token) return;
        if (result.error && result.error !== "cancelled") throw new Error(result.error);
        const line = result.lines && result.lines.length ? normalizeLine(result.lines[0], "w") : null;
        const pausedByUser = state.interrupted;
        state.interrupted = false;
        if (result.stopped || !line) {
          /* A stopped search only produced a partial line: keep it for display
             but mark it so the position is analysed again on resume and never
             classified as if it had been evaluated to depth. */
          if (line) state.evals[i] = Object.assign(line, { partial: true });
          if (pausedByUser) {
            /* Pause is not the end of the run: the interrupted position is
               redone once the user resumes, so it is neither skipped nor
               counted twice. Waiting here (instead of returning) is what makes
               the resume button continue an analysis instead of doing nothing. */
            updateProgress(analysed, state.positions.length);
            if (state.paused) {
              /* The engine has now confirmed the stop with its final bestmove:
                 only from here on is the run actually paused. */
              state.mode = "paused";
              setBadge(t("pgn.paused"), "");
              message(t("pgn.pausedHint"));
              setControls("paused");
            } else {
              /* Pause was released while the search was stopping: the run is
                 still going, so the controls must not claim it is paused. */
              state.mode = "analyzing";
              setBadge(t("pgn.analyzing"), "busy");
              setControls("analyzing");
            }
            await waitForResume();
            if (token !== state.token) return;
            i -= 1;
            continue;
          }
          if (result.stopped && !state.paused) {
            /* A stop whose pause was released while it was in flight (resume
               during "pausing" clears the interrupted flag): the run was never
               cancelled, so this position is simply searched again. A user
               stop cannot reach this branch — cancelRun retires the token. */
            await waitForResume();
            if (token !== state.token) return;
            i -= 1;
            continue;
          }
          state.mode = state.paused ? "paused" : "stopped";
          finishAnalysis();
          if (state.mode === "stopped") {
            setControls("stopped");
            setBadge(t("pgn.stopped"), "");
            message(t("pgn.stoppedHint"));
          }
          return;
        }
        state.evals[i] = line;
        analysed += 1;
        updateProgress(analysed, state.positions.length);
      }
      if (token !== state.token) return;
      state.mode = "done";
      finishAnalysis();
      setBadge(t("pgn.done"), "ok");
      message(t("pgn.doneHint", { count: state.records.length }), "ok");
      els.progressWrap.hidden = true;
    } catch (err) {
      if (token !== state.token) return;
      state.mode = "error";
      /* An engine failure ends the run outright: a pause left engaged here
         would make the next start skip its own reset or the resume button
         wait on a run that is already dead. */
      state.paused = false;
      state.interrupted = false;
      state.resumeWaiters.splice(0).forEach((resolve) => resolve());
      setBadge(t("pgn.interrupted"), "error");
      message(t("pgn.interruptedHint", { message: err.message }), "error");
      finishAnalysis();
    } finally {
      if (token === state.token) setControls(state.mode);
    }
  }

  function updateProgress(done, total) {
    const pct = total ? Math.round((done / total) * 100) : 0;
    els.progress.style.width = `${pct}%`;
    els.progressWrap.setAttribute("aria-valuenow", String(pct));
    setBadge(t("pgn.progress", { done, total }), "busy");
  }

  function pauseResume() {
    if (state.mode !== "analyzing" && state.mode !== "pausing" && state.mode !== "paused") return;
    if (state.paused) {
      state.paused = false;
      state.mode = "analyzing";
      /* The stop request may still be in flight: forgetting it here keeps the
         late stopped result from being read as a user stop (which would undo
         a cancel or retry a position that was never interrupted). */
      state.interrupted = false;
      state.resumeWaiters.splice(0).forEach((resolve) => resolve());
      setBadge(t("pgn.analyzing"), "busy");
    } else {
      state.paused = true;
      /* Marks the running search as interrupted by the user, so its stopped
         result is retried on resume instead of ending the run. */
      state.interrupted = true;
      if (engine) engine.stopCurrent();
      if (state.searching) {
        /* Sending UCI stop only requests the stop: the run is not paused until
           the engine confirms with its final bestmove, which the analysis loop
           reports when the search settles ("pausing" in between). */
        state.mode = "pausing";
        setBadge(t("pgn.pausing"), "busy");
      } else {
        /* Between searches there is nothing to wait for: the loop is already
           held at the resume gate, so the paused state is factual now. */
        state.mode = "paused";
        setBadge(t("pgn.paused"), "");
        message(t("pgn.pausedHint"));
      }
    }
    setControls(state.mode);
  }

  function stop() {
    if (state.mode !== "analyzing" && state.mode !== "pausing" && state.mode !== "paused") return;
    cancelRun();
    state.mode = "stopped";
    setControls("stopped");
    setBadge(t("pgn.stopped"), "");
    message(t("pgn.stoppedHint"));
    finishAnalysis();
  }

  /* Classifies whatever has been evaluated so far. Missing evaluations stay
     "unanalysed" — they are never replaced by a guess. */
  function finishAnalysis() {
    const { records, accuracy, summary, moments } = classifyRecords({
      startFen: state.startFen,
      moves: state.moves,
      positions: state.positions,
      evals: state.evals
    });
    state.records = records;
    state.accuracy = accuracy;
    state.summary = summary;
    state.moments = moments;
    renderMoveList();
    renderAccuracy();
    renderGraph();
    renderMoments();
    renderPosition();
    void applyBook();
  }

  /* Book identification is metadata: it marks moves but never changes a
     genuine error classification. */
  async function applyBook() {
    try {
      await loadExplorer();
      const book = new Set();
      let prefix = [];
      for (const move of state.moves) {
        prefix = prefix.concat(`${move.from}${move.to}${move.promotion || ""}`);
        if (nameForSequence(prefix)) book.add(prefix.join(" "));
      }
      state.bookSequences = book;
      const longest = [...book].pop() || "";
      const name = longest ? nameForSequence(longest.split(" ")) : null;
      state.openingName = name ? `${name.eco ? name.eco + " · " : ""}${name.name}` : "";
      rebuildWithBook();
      if (state.moves.length) {
        renderMoveList();
        renderAccuracy();
        renderGraph();
        renderMoments();
      }
      if (els.sub) els.sub.textContent = state.openingName || t("pgn.subtitle");
    } catch (err) {
      state.openingName = "";
    }
  }

  /* Re-runs classification with book metadata once known. */
  function rebuildWithBook() {
    const { records, accuracy, summary, moments } = classifyRecords({
      startFen: state.startFen,
      moves: state.moves,
      positions: state.positions,
      evals: state.evals,
      bookSequences: state.bookSequences
    });
    state.records = records;
    state.accuracy = accuracy;
    state.summary = summary;
    state.moments = moments;
  }

  /* ── navigation ─────────────────────────────────────── */

  function go(ply) {
    const target = Math.max(0, Math.min(state.moves.length, Number(ply) || 0));
    state.ply = target;
    renderPosition();
    highlightMove(ply);
  }

  function renderPosition() {
    if (!state.positions.length) {
      board.setPosition(new Map(), {});
      return;
    }
    const position = state.positions[Math.min(state.ply, state.positions.length - 1)];
    let game;
    try { game = new Chess(position.fen); } catch (err) { return; }
    const last = state.ply > 0 ? state.moves[state.ply - 1] : null;
    const checkSq = game.isCheck() ? kingSquare(game, game.turn()) : null;
    board.setPosition(piecesMap(game), {
      lastMove: last ? { from: last.from, to: last.to } : null,
      check: checkSq
    });
    const record = state.records[state.ply];
    const best = record && record.bestBefore ? record.bestBefore : null;
    board.setArrows(currentSettings().arrows !== false && best ? [{ from: best.slice(0, 2), to: best.slice(2, 4), color: "gold" }] : []);
    if (els.accWhiteName) {
      els.accWhiteName.textContent = state.headers.White || t("pgn.white");
      els.accBlackName.textContent = state.headers.Black || t("pgn.black");
    }
  }

  function currentSettings() {
    return typeof getSettings === "function" ? getSettings() : {};
  }

  function highlightMove() {
    $$(".move-cell", els.moveList).forEach((cell) => {
      cell.classList.toggle("is-active", Number(cell.dataset.ply) === state.ply);
    });
  }

  /* ── rendering ──────────────────────────────────────── */

  function evalTextFor(ply) {
    const record = state.records[ply];
    const line = record ? record.evalAfter : state.evals[ply];
    if (!line) return "";
    if (record && record.label === "unanalysed") return "";
    return formatEval(line);
  }

  function renderMoveList() {
    if (!state.moves.length) {
      els.moveList.innerHTML = `<p class="empty-state">${escapeHtml(t("pgn.empty"))}</p>`;
      return;
    }
    const rows = [];
    const startWhite = (state.startFen.split(" ")[1] || "w") === "w";
    const startNo = Number(state.startFen.split(" ")[5] || "1") || 1;
    const cellFor = (index) => {
      const move = state.moves[index];
      const record = state.records[index];
      const label = record ? record.label : "unanalysed";
      const evalText = evalTextFor(index + 1);
      return `<button type="button" class="move-cell move--${label}" data-ply="${index + 1}" title="${escapeHtml(t("pgn.label." + label))}">
          <span class="move-cell__san">${escapeHtml(move.san)}</span>
          <span class="move-cell__eval">${escapeHtml(evalText)}</span>
          <span class="move-cell__icon" aria-hidden="true">${LABEL_ICON[label] || ""}</span>
        </button>`;
    };
    let index = 0;
    let moveNo = startNo;
    if (!startWhite) {
      rows.push(`<div class="move-row" role="listitem"><span class="move-num">${moveNo}…</span>${cellFor(index)}</div>`);
      index += 1;
      moveNo += 1;
    }
    while (index < state.moves.length) {
      const white = cellFor(index);
      index += 1;
      const black = index < state.moves.length ? cellFor(index) : "";
      if (black) index += 1;
      rows.push(`<div class="move-row" role="listitem"><span class="move-num">${moveNo}.</span>${white}${black}</div>`);
      moveNo += 1;
    }
    els.moveList.innerHTML = rows.join("");
    $$(".move-cell", els.moveList).forEach((cell) => {
      cell.addEventListener("click", () => go(Number(cell.dataset.ply)));
      cell.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          go(Number(cell.dataset.ply));
        }
      });
    });
    highlightMove();
  }

  function renderAccuracy() {
    const { white, black } = state.accuracy;
    const show = (el, bar, value) => {
      if (!el) return;
      el.textContent = value == null ? "—" : `${value.toFixed(1)}%`;
      if (bar) bar.style.width = `${value == null ? 0 : value}%`;
    };
    show(els.accWhite, els.accWhiteBar, white);
    show(els.accBlack, els.accBlackBar, black);
  }

  function renderGraph() {
    if (!state.positions.length) {
      els.graph.innerHTML = "";
      if (els.graphEmpty) els.graphEmpty.hidden = false;
      return;
    }
    if (els.graphEmpty) els.graphEmpty.hidden = true;
    const points = graphPoints(state.positions, state.evals);
    const path = graphPath(points);
    const width = 600;
    const height = 160;
    const pad = 6;
    const step = points.length > 1 ? (width - pad * 2) / (points.length - 1) : 0;
    const markers = [];
    state.records.forEach((record, i) => {
      if (!["blunder", "mistake"].includes(record.label)) return;
      const p = points[i + 1];
      if (!p) return;
      const x = (pad + (i + 1) * step).toFixed(1);
      const y = (height - pad - (p.y / 100) * (height - pad * 2)).toFixed(1);
      markers.push(`<circle class="graph__dot graph__dot--${record.label}" cx="${x}" cy="${y}" r="3.2"><title>${escapeHtml(record.san)} — ${escapeHtml(t("pgn.label." + record.label))}</title></circle>`);
    });
    els.graph.innerHTML = `
      <line class="graph__zero" x1="0" y1="${height / 2}" x2="${width}" y2="${height / 2}"/>
      <path class="graph__line" d="${path}"/>
      <path class="graph__area" d="${path ? path + ` L${width - pad},${height - pad} L${pad},${height - pad} Z` : ""}"/>
      ${markers.join("")}`;
  }

  function renderMoments() {
    if (!state.moments.length) {
      els.moments.innerHTML = `<li class="empty-state">${escapeHtml(t("pgn.noMoments"))}</li>`;
      return;
    }
    els.moments.innerHTML = state.moments.map((m) => `
      <li class="moment moment--${m.label}">
        <button type="button" class="moment__btn" data-ply="${m.ply}">
          <span class="moment__ply mono">${m.color === "w" ? "" : "…"}${Math.ceil(m.ply / 2)}${m.color === "w" ? "." : ""}</span>
          <strong>${escapeHtml(m.san)}</strong>
          <span class="moment__label">${escapeHtml(t("pgn.label." + m.label))}${m.missedMate ? " · " + escapeHtml(t("pgn.missedMate")) : ""}</span>
        </button>
      </li>`).join("");
    $$(".moment__btn", els.moments).forEach((btn) => {
      btn.addEventListener("click", () => go(Number(btn.dataset.ply)));
    });
  }

  /* ── export & copy ─────────────────────────────────── */

  function annotatedPgn() {
    if (state.bookSequences.size && !state.records.some((r) => r.book)) rebuildWithBook();
    return exportAnnotatedPgn({
      headers: state.headers,
      moves: state.moves,
      records: state.records,
      startFen: state.startFen,
      annotations: state.annotations
    });
  }

  async function copyPgn() {
    if (!state.moves.length) {
      message(t("pgn.error.noGame"), "error");
      return;
    }
    try {
      await copyText(annotatedPgn());
      toast(t("pgn.copied"));
    } catch (err) {
      message(t("pgn.copyFailed", { message: err.message }), "error");
    }
  }

  function exportPgn() {
    if (!state.moves.length) {
      message(t("pgn.error.noGame"), "error");
      return;
    }
    const base = (state.headers.White || "white").replace(/[^\w-]+/g, "_") + "-vs-" + (state.headers.Black || "black").replace(/[^\w-]+/g, "_");
    downloadText(`${base}-review.pgn`, annotatedPgn(), "application/x-chess-pgn");
    toast(t("pgn.exported"));
  }

  /* ── wiring ────────────────────────────────────────── */

  function bind() {
    const sampleBtn = $("#pgnSampleBtn");
    if (sampleBtn) {
      sampleBtn.addEventListener("click", () => {
        const sample = `[Event "Paris Opera"]
[Site "Paris FRA"]
[Date "1858.??.??"]
[White "Paul Morphy"]
[Black "Duke Karl / Count Isouard"]
[Result "1-0"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 4. dxe5 Bxf3 5. Qxf3 dxe5 6. Bc4 Nf6 7. Qb3 Qe7 8. Nc3 c6 9. Bg5 b5 10. Nxb5 cxb5 11. Bxb5+ Nbd7 12. O-O-O Rd8 13. Rxd7 Rxd7 14. Rd1 Qe6 15. Bxd7+ Nxd7 16. Qb8+ Nxb8 17. Rd8# 1-0`;
        els.input.value = sample;
        loadText(sample);
      });
    }
    els.analyzeBtn.addEventListener("click", analyze);
    els.stopBtn.addEventListener("click", stop);
    els.pauseBtn && els.pauseBtn.addEventListener("click", pauseResume);
    els.copyBtn.addEventListener("click", copyPgn);
    els.exportBtn && els.exportBtn.addEventListener("click", exportPgn);
    $("#pgnStartBtn").addEventListener("click", () => go(0));
    $("#pgnPrevBtn").addEventListener("click", () => go(state.ply - 1));
    $("#pgnNextBtn").addEventListener("click", () => go(state.ply + 1));
    $("#pgnEndBtn").addEventListener("click", () => go(state.moves.length));
    $("#pgnFlipBtn").addEventListener("click", () => board.flip());
    if (els.file) {
      els.file.addEventListener("change", () => loadFile(els.file.files && els.file.files[0]));
      els.file.parentElement && els.file.parentElement.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          els.file.click();
        }
      });
    }
    document.addEventListener("keydown", (ev) => {
      if (!state.active) return;
      const tag = ev.target && ev.target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (ev.key === "ArrowLeft") { ev.preventDefault(); go(state.ply - 1); }
      else if (ev.key === "ArrowRight") { ev.preventDefault(); go(state.ply + 1); }
      else if (ev.key === "Home") { ev.preventDefault(); go(0); }
      else if (ev.key === "End") { ev.preventDefault(); go(state.moves.length); }
    });
  }

  function activate() {
    state.active = true;
    renderPosition();
  }

  function deactivate() {
    state.active = false;
    /* Leaving the tab must free the engine too: a hidden analysis that keeps
       running would starve the editor and the other views. */
    cancelRun();
    if (state.mode === "paused" || state.mode === "pausing" || state.mode === "analyzing") {
      state.mode = "stopped";
      setControls("stopped");
    }
  }

  bind();

  return {
    activate,
    deactivate,
    loadText,
    analyze,
    pause: pauseResume,
    stop,
    go,
    getState: () => state,
    getAnnotatedPgn: annotatedPgn,
    exportPgn,
    destroy() {
      state.disposed = true;
      cancelRun();
      board.destroy();
    }
  };
}
