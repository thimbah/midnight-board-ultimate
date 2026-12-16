/* Analysis workspace: position editing, legal moves, engine review,
   evaluation bar, best-move arrows, breakdown, opening book and tablebase.
 *
 * Session rule: every analysis carries a token. A result is only rendered when
 * its token is still the current one, so a stopped or superseded search can
 * never overwrite the board it was not asked about. The engine itself
 * serialises searches; this controller only decides what to display. */
import { t } from "./i18n.js";
import { $, $$, toast, squareLabel, askPromotion, escapeHtml, formatNumber, copyText } from "./ui.js";
import { pieceSVG } from "./pieces.js";
import { BoardView } from "./board-view.js";
import {
  Chess, START_FEN, piecesMap, legalTargets, legalMovesFromTo, moveNeedsPromotion,
  kingSquare, positionMetrics, makeMove, pvToSan, pgnToGame, validateFenDetailed,
  canonicalFen
} from "./chess-service.js";
import { formatEval, evalBarPercent, normalizeLine, scoreCp } from "./evaluation.js";
import { loadExplorer, continuationsFor, nameFor, isLoaded } from "./opening-explorer.js";
import { resolveSearchConfig } from "./search-settings.js";
import * as tablebase from "./tablebase.js";

const MAX_HISTORY = 400;

export function createAnalysisView({ engine, getSettings, savePosition, ensureEngine }) {
  const root = $("#view-analysis");
  const els = {
    board: $("#analysisBoard"),
    turn: $("#turnText"),
    evalBar: $("#evalBar"),
    evalWhite: $("#evalWhite"),
    evalReadout: $("#evalReadout"),
    nodes: $("#nodesReadout"),
    badge: $("#analysisBadge"),
    banner: $("#engineBanner"),
    lines: $("#bestMoves"),
    breakdown: $("#breakdown"),
    openingName: $("#openingName"),
    openingList: $("#openingList"),
    openingBox: $("#openingBox"),
    fenInput: $("#fenInput"),
    fenMessage: $("#fenMessage"),
    status: $("#analysisStatus"),
    analyzeBtn: $("#analyzeBtn"),
    stopBtn: $("#stopBtn"),
    depth: $("#depthSelect"),
    linesSelect: $("#linesSelect"),
    editor: $("#editorPanel"),
    editToggle: $("#editToggle"),
    paletteWhite: $("#paletteWhite"),
    paletteBlack: $("#paletteBlack"),
    editTurn: $("#editTurnBtn"),
    editApply: $("#editApplyBtn"),
    tablebase: $("#tablebaseBox"),
    shareBtn: $("#shareBtn"),
    previewBar: $("#pvPreviewBar"),
    previewText: $("#pvPreviewText"),
    previewReturn: $("#pvReturnBtn")
  };

  const state = {
    game: new Chess(START_FEN),
    startFen: START_FEN,
    history: [],
    redo: [],
    selected: null,
    editing: { active: false, brush: null, turn: "w", pieces: new Map(), baseline: null },
    token: 0,
    searching: false,
    last: null,
    resultFen: null,
    /* Detached variation playback: a scratch game seeded with the analysed FEN,
       shown instead of the live position so the game history, undo stack and
       PGN are never touched by previewing a line. */
    preview: null,
    explorerReady: false,
    explorerLoading: false,
    autoTimer: 0,
    disposed: false
  };

  const board = new BoardView(els.board, {
    onSquare: (sq) => onSquare(sq),
    onMove: (from, to) => attemptMove(from, to),
    onCancel: () => select(null),
    describeSquare: (sq, piece) => squareLabel(sq, piece)
  });

  function currentSettings() {
    return typeof getSettings === "function" ? getSettings() : {};
  }

  function announce(message) {
    if (els.status) els.status.textContent = message;
  }

  function setBadge(text, tone = "") {
    els.badge.textContent = text;
    els.badge.dataset.tone = tone;
  }

  function showBanner(message) {
    if (!els.banner) return;
    els.banner.hidden = !message;
    els.banner.textContent = message || "";
  }

  /* ── board state ─────────────────────────────────────── */

  function legalFor(square) {
    if (state.editing.active) return [];
    if (!square) return [];
    return legalTargets(state.game, square);
  }

  function select(square) {
    state.selected = square;
    if (!square) {
      board.setSelection(null, []);
      return;
    }
    board.setSelection(square, legalFor(square));
    const piece = piecesMap(state.game).get(square);
    announce(squareLabel(square, piece));
  }

  function onSquare(square) {
    if (state.editing.active) {
      paintSquare(square);
      return;
    }
    if (!square) return select(null);
    const pieces = piecesMap(state.game);
    const piece = pieces.get(square);
    const turn = state.game.turn();
    if (state.selected) {
      if (square === state.selected) return select(null);
      const candidates = legalMovesFromTo(state.game, state.selected, square);
      if (candidates.length) return attemptMove(state.selected, square);
      if (piece && (piece === piece.toUpperCase()) === (turn === "w")) return select(square);
      return select(null);
    }
    if (piece && (piece === piece.toUpperCase()) === (turn === "w")) {
      return select(square);
    }
    announce(squareLabel(square, piece));
  }

  async function attemptMove(from, to) {
    if (state.editing.active) return;
    if (!from || !to) return;
    const candidates = legalMovesFromTo(state.game, from, to);
    if (!candidates.length) {
      select(from);
      return;
    }
    let promotion = candidates[0].promotion;
    if (moveNeedsPromotion(state.game, from, to)) {
      promotion = await askPromotion(state.game.turn());
      if (!promotion) {
        select(null);
        return;
      }
    }
    playMove({ from, to, promotion });
  }

  /* Any change to the live position invalidates the running search: bumping the
     token stops its results from being published, and stopping the engine frees
     the worker at once instead of at the next analyze() call. */
  function invalidateSearch() {
    state.token += 1;
    if (state.searching) {
      state.searching = false;
      engine.stop();
      if (els.analyzeBtn) els.analyzeBtn.disabled = false;
    }
  }

  /* Plays a move on the live position, records history and schedules review.
     A move may arrive as from/to or as SAN (principal-variation steps). */
  function playMove(move, { fromPv = false } = {}) {
    let applied = null;
    if (move.san) {
      try { applied = state.game.move(move.san); } catch (err) { applied = null; }
    } else {
      applied = makeMove(state.game, move.from, move.to, move.promotion);
    }
    if (!applied) {
      announce(t("analysis.illegalMove"));
      return null;
    }
    invalidateSearch();
    if (state.redo.length) state.redo = [];
    state.history.push({
      san: applied.san,
      from: applied.from,
      to: applied.to,
      promotion: applied.promotion || null,
      fenAfter: state.game.fen()
    });
    if (state.history.length > MAX_HISTORY) state.history.shift();
    select(null);
    state.last = null;
    state.resultFen = null;
    render();
    if (!fromPv) scheduleAutoAnalyze();
    return applied;
  }

  function undo() {
    if (state.preview) return exitPreview();
    if (!state.history.length) return;
    invalidateSearch();
    const last = state.history.pop();
    state.game.undo();
    state.redo.push(last);
    state.last = null;
    state.resultFen = null;
    select(null);
    render();
    announce(t("analysis.undoDone", { san: last.san }));
    scheduleAutoAnalyze(80);
  }

  function redoMove() {
    if (state.preview) return exitPreview();
    if (!state.redo.length) return;
    invalidateSearch();
    const next = state.redo.pop();
    const applied = state.game.move(next.san);
    if (!applied) return;
    state.history.push(next);
    state.last = null;
    state.resultFen = null;
    select(null);
    render();
    announce(t("analysis.redoDone", { san: next.san }));
    scheduleAutoAnalyze(80);
  }

  function goToPly(ply) {
    const target = Math.max(0, Math.min(state.history.length, ply));
    while (state.history.length > target) undo();
  }

  /* ── rendering ───────────────────────────────────────── */

  function render() {
    if (state.disposed) return;
    if (state.preview) return renderPreview();
    const pieces = state.editing.active ? state.editing.pieces : piecesMap(state.game);
    const turn = state.editing.active ? state.editing.turn : state.game.turn();
    const checkSq = state.game.isCheck() && !state.editing.active ? kingSquare(state.game, turn) : null;
    const lastEntry = state.history[state.history.length - 1];
    board.setPosition(pieces, {
      lastMove: lastEntry && !state.editing.active ? { from: lastEntry.from, to: lastEntry.to } : null,
      check: checkSq,
      selected: state.selected,
      targets: state.selected ? legalFor(state.selected) : []
    });
    board.setArrows([]);
    if (els.turn) {
      els.turn.textContent = state.editing.active
        ? (state.editing.turn === "w" ? t("analysis.whiteToMove") : t("analysis.blackToMove"))
        : (turn === "w" ? t("analysis.whiteToMove") : t("analysis.blackToMove"));
      els.turn.parentElement.dataset.turn = turn;
    }
    if (!state.editing.active) {
      const gameOver = state.game.isGameOver && state.game.isGameOver();
      if (gameOver) {
        els.turn.textContent = state.game.isCheckmate()
          ? t("analysis.checkmate")
          : state.game.isDraw()
            ? t("analysis.draw")
            : t("analysis.gameOver");
      }
    }
    renderEval();
    renderLines();
    renderBreakdown();
    renderNavigation();
    void renderOpening();
    void renderTablebase();
  }

  function renderEval() {
    const best = state.last && state.last.lines ? state.last.lines[0] : null;
    const percent = evalBarPercent(best);
    els.evalWhite.style.height = `${percent}%`;
    els.evalBar.classList.toggle("is-mate", Boolean(best && best.mate != null));
    els.evalReadout.textContent = best ? formatEval(best) : "0.00";
    els.evalReadout.dataset.tone = best && scoreCp(best) > 40 ? "white" : best && scoreCp(best) < -40 ? "black" : "level";
    els.nodes.textContent = state.last ? `${formatNumber(state.last.nodes || 0)} ${t("analysis.nodes")}` : `0 ${t("analysis.nodes")}`;
  }

  function renderNavigation() {
    const undoBtn = $("#undoBtn");
    const redoBtn = $("#redoBtn");
    if (undoBtn) undoBtn.disabled = !state.history.length;
    if (redoBtn) redoBtn.disabled = !state.redo.length;
  }

  /* ── variation playback (detached) ───────────────────── */

  function enterPreview(line, upto) {
    if (state.editing.active || !line || !line.pv || !line.pv.length || !upto) return;
    const baseFen = state.last && state.last.fen ? state.last.fen : state.game.fen();
    if (baseFen !== state.game.fen()) {
      announce(t("analysis.pvStale"));
      return;
    }
    const san = pvToSan(baseFen, line.pv, 14);
    const game = new Chess(baseFen);
    let lastMove = null;
    const played = [];
    for (let i = 0; i < Math.min(upto, san.length); i++) {
      let applied = null;
      try { applied = game.move(san[i]); } catch (err) { applied = null; }
      if (!applied) break;
      played.push(applied.san);
      lastMove = { from: applied.from, to: applied.to };
    }
    if (!played.length) return;
    clearTimeout(state.autoTimer);
    invalidateSearch();
    state.preview = { game, baseFen, lastMove, san: played };
    select(null);
    board.setInteractive(false);
    render();
    announce(`${t("analysis.pvPreview")} ${played.join(" ")}`);
  }

  function exitPreview() {
    if (!state.preview) return;
    state.preview = null;
    board.setInteractive(true);
    if (els.previewBar) els.previewBar.hidden = true;
    if (els.analyzeBtn) els.analyzeBtn.disabled = false;
    render();
    announce(t("analysis.pvReturned"));
  }

  function renderPreview() {
    const preview = state.preview;
    board.setPosition(piecesMap(preview.game), {
      lastMove: preview.lastMove,
      check: preview.game.isCheck() ? kingSquare(preview.game, preview.game.turn()) : null,
      selected: null,
      targets: []
    });
    board.setArrows([]);
    if (els.turn) {
      els.turn.textContent = preview.game.turn() === "w" ? t("analysis.whiteToMove") : t("analysis.blackToMove");
      els.turn.parentElement.dataset.turn = preview.game.turn();
    }
    els.evalWhite.style.height = "50%";
    els.evalBar.classList.remove("is-mate");
    els.evalReadout.textContent = "0.00";
    els.evalReadout.dataset.tone = "";
    els.nodes.textContent = `0 ${t("analysis.nodes")}`;
    els.lines.innerHTML = `<p class="empty-state">${escapeHtml(t("analysis.pvPreview"))} ${escapeHtml(preview.san.join(" "))}</p>`;
    els.breakdown.innerHTML = "";
    if (els.openingName) els.openingName.textContent = t("analysis.openingNone");
    if (els.openingList) els.openingList.innerHTML = "";
    if (els.tablebase) els.tablebase.innerHTML = "";
    if (els.previewBar) {
      els.previewBar.hidden = false;
      if (els.previewText) els.previewText.textContent = `${t("analysis.pvPreview")} ${preview.san.join(" ")}`;
    }
    if (els.analyzeBtn) els.analyzeBtn.disabled = true;
    const undoBtn = $("#undoBtn");
    const redoBtn = $("#redoBtn");
    if (undoBtn) undoBtn.disabled = true;
    if (redoBtn) redoBtn.disabled = true;
  }

  function renderLines() {
    const result = state.last;
    if (!result || !result.lines || !result.lines.length) {
      if (!state.searching) {
        els.lines.innerHTML = `<p class="empty-state">${escapeHtml(t("analysis.empty"))}</p>`;
      }
      return;
    }
    const arrows = currentSettings().arrows && result.lines[0] && result.lines[0].pv && result.lines[0].pv[0] !== undefined
      ? [{
          from: result.lines[0].pv[0].slice(0, 2),
          to: result.lines[0].pv[0].slice(2, 4),
          color: "gold"
        }]
      : [];
    board.setArrows(arrows);
    const fen = result.fen || state.game.fen();
    els.lines.innerHTML = result.lines.map((line, lineIndex) => {
      const san = pvToSan(fen, line.pv, 14);
      const moves = san.map((token, index) => `<button type="button" class="pv-move" data-ply="${index + 1}">${escapeHtml(token)}</button>`).join(" ");
      return `<div class="line" data-index="${lineIndex}">
        <span class="line__rank">${line.multipv}</span>
        <span class="line__eval${line.mate != null ? " is-mate" : ""}">${escapeHtml(formatEval(line))}</span>
        <span class="line__pv">${moves || escapeHtml(t("analysis.evalHint"))}
          <span class="lines__meta">· ${t("analysis.depth")} ${line.depth || 0}</span></span>
      </div>`;
    }).join("");
    $$(".pv-move", els.lines).forEach((btn) => {
      btn.addEventListener("click", () => {
        const lineEl = btn.closest(".line");
        const lineIndex = Number(lineEl ? lineEl.dataset.index : 0);
        const line = result.lines[lineIndex];
        if (!line) return;
        enterPreview(line, Number(btn.dataset.ply));
      });
    });
  }

  function renderBreakdown() {
    const metrics = positionMetrics(state.game);
    els.breakdown.innerHTML = metrics.map((row) => `
      <div class="brk">
        <span class="brk__label">${escapeHtml(t(`break.${row.key}`))}</span>
        <span class="brk__track"><span class="brk__fill" style="width:${Number(row.value) || 0}%"></span></span>
        <span class="brk__value mono">${row.value}</span>
      </div>`).join("");
  }

  function ensureExplorer() {
    if (state.explorerReady || state.explorerLoading) return;
    state.explorerLoading = true;
    loadExplorer().then(() => {
      state.explorerReady = true;
      state.explorerLoading = false;
      void renderOpening();
    }).catch((err) => {
      state.explorerLoading = false;
      if (els.openingName) els.openingName.textContent = t("analysis.openingUnavailable");
      announce(t("analysis.openingError", { message: err.message }));
    });
  }

  async function renderOpening() {
    if (!els.openingName) return;
    if (state.editing.active) {
      els.openingName.textContent = t("analysis.openingNone");
      els.openingList.innerHTML = "";
      return;
    }
    if (!isLoaded()) {
      els.openingName.textContent = t("analysis.openingIdle");
      els.openingList.innerHTML = "";
      return;
    }
    const info = nameFor(state.game);
    els.openingName.textContent = info ? `${info.eco ? info.eco + " · " : ""}${info.name}` : t("analysis.openingNone");
    const continuations = continuationsFor(state.game, 6);
    els.openingList.innerHTML = continuations.map((c) => `
      <button type="button" class="opening__move" data-uci="${c.uci}">
        <strong>${escapeHtml(c.san)}</strong>
        <span>${escapeHtml(c.name)}</span>
        ${c.count ? `<em class="mono">${formatNumber(c.count)}</em>` : ""}
      </button>`).join("");
    $$(".opening__move", els.openingList).forEach((btn) => {
      btn.addEventListener("click", () => {
        const uci = btn.dataset.uci;
        playMove({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      });
    });
  }

  async function renderTablebase() {
    if (!els.tablebase) return;
    const labelEl = $("#tablebaseLabel");
    const availability = tablebase.availableFor(state.game.fen());
    if (!availability.ok) {
      els.tablebase.hidden = true;
      if (labelEl) labelEl.hidden = true;
      return;
    }
    els.tablebase.hidden = false;
    if (labelEl) labelEl.hidden = false;
    els.tablebase.innerHTML = `<p class="fine-print">${escapeHtml(t("tablebase.loading"))}</p>`;
    const fen = state.game.fen();
    const result = await tablebase.query(fen);
    if (state.disposed || state.game.fen() !== fen) return;
    if (!result.ok) {
      els.tablebase.innerHTML = `<p class="fine-print is-warn">${escapeHtml(t("tablebase.failed", { reason: result.error || result.reason }))}</p>`;
      return;
    }
    const label = {
      win: t("tablebase.win"), loss: t("tablebase.loss"), draw: t("tablebase.draw"),
      "cursed-win": t("tablebase.cursedWin"), "blessed-loss": t("tablebase.blessedLoss"),
      "maybe-win": t("tablebase.maybeWin"), "maybe-loss": t("tablebase.maybeLoss")
    }[result.wdl] || result.wdl;
    els.tablebase.innerHTML = `
      <div class="tb__head">
        <strong>${escapeHtml(label)}</strong>
        <span class="badge badge--soft">${escapeHtml(t("tablebase.remote"))}</span>
      </div>
      <p class="fine-print">DTZ ${result.dtz ?? "—"} · DTM ${result.dtm ?? "—"}${result.precise ? "" : " · " + escapeHtml(t("tablebase.approximate"))}</p>
      <div class="tb__moves">${result.moves.slice(0, 6).map((m) => `
        <button type="button" class="opening__move" data-uci="${m.uci}">
          <strong>${escapeHtml(m.san || m.uci)}</strong><span>${escapeHtml(m.category)}</span>
        </button>`).join("")}</div>`;
    $$(".opening__move", els.tablebase).forEach((btn) => {
      btn.addEventListener("click", () => {
        const uci = btn.dataset.uci;
        playMove({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      });
    });
  }

  /* ── engine ──────────────────────────────────────────── */

  /* Search limits: resolved by the shared helper, where the panel select wins
     over the saved setting (the shell keeps both synced) and out-of-range
     values are clamped instead of reaching the UCI stream. */
  function searchConfig() {
    return resolveSearchConfig({
      panelDepth: els.depth && els.depth.value,
      panelLines: els.linesSelect && els.linesSelect.value,
      settings: currentSettings()
    });
  }

  /* Settings that shape a search changed (depth, movetime, MultiPV). The shell
     has already synced the panel selects; restart an idle auto-analyse view so
     the lines on screen match the new limits instead of keeping the old result
     that looks as if the new settings had been applied. */
  function settingsChanged() {
    if (state.disposed || state.editing.active || !isActive()) return;
    if (currentSettings().autoAnalyze === false) return;
    scheduleAutoAnalyze(0);
  }

  function scheduleAutoAnalyze(delay = 220) {
    clearTimeout(state.autoTimer);
    const settings = currentSettings();
    if (settings.autoAnalyze === false) return;
    state.autoTimer = setTimeout(() => analyze(), delay);
  }

  async function analyze({ fromButton = false } = {}) {
    if (state.editing.active) {
      showBanner(t("analysis.applyFirst"));
      return;
    }
    if (!engine) return;
    ensureExplorer();
    const fen = state.game.fen();
    const { depth, multipv, movetime } = searchConfig();
    /* Cancel the search in flight (and anything queued) before queueing the
       new one: a stale search must not delay the one the user asked for. */
    engine.stopCurrent();
    state.token += 1;
    const token = state.token;
    state.searchId = "a" + token;
    state.searching = true;
    setBadge(t("engine.thinking"), "busy");
    els.analyzeBtn.disabled = true;
    els.stopBtn.disabled = false;
    showBanner("");
    try {
      /* Lazy loading: the first analysis request is what starts the engine
         download and UCI handshake. Later requests reuse the running engine
         without any further loading. */
      if (engine.state !== "ready" && engine.state !== "thinking") {
        setBadge(t("engine.loading"), "busy");
        if (typeof ensureEngine === "function") await ensureEngine();
        else await engine.init();
      }
      const result = await engine.search({ fen, depth, multipv, movetime, id: state.searchId });
      if (state.disposed || token !== state.token) return;
      state.searching = false;
      els.analyzeBtn.disabled = false;
      els.stopBtn.disabled = true;
      if (result.error && result.error !== "cancelled") {
        /* A worker crash or hang also reports `stopped`; showing "stopped
           early" for it would hide a real engine failure. */
        setBadge(t("engine.error"), "error");
        showBanner(t("engine.failedHint"));
        return;
      }
      if (!result.lines || !result.lines.length) {
        setBadge(result.stopped ? t("analysis.stopped") : t("analysis.noLines"), result.stopped ? "" : "warn");
        return;
      }
      state.last = {
        fen,
        lines: result.lines.map((line) => normalizeLine(line, "w")),
        depth: result.depth,
        nodes: result.nodes
      };
      state.resultFen = fen;
      setBadge(result.stopped ? t("analysis.stoppedEarly") : t("analysis.done"), result.stopped ? "" : "ok");
      if (fromButton) announce(t("analysis.doneAnnounce"));
      render();
    } catch (err) {
      if (token !== state.token) return;
      state.searching = false;
      els.analyzeBtn.disabled = false;
      els.stopBtn.disabled = true;
      const code = err && err.code;
      if (code === "cancelled" || code === "engine-switched") {
        setBadge(t("analysis.stopped"));
        showBanner("");
        return;
      }
      setBadge(t("engine.error"), "error");
      let message = err && err.message ? err.message : t("engine.failedHint");
      if (code === "integrity-mismatch") message = t("engine.integrityFailed");
      else if (code === "download-failed" || code === "timeout") message = t("engine.downloadFailed");
      showBanner(message);
    }
  }

  function stop() {
    state.token += 1;
    state.searching = false;
    engine.stop();
    els.analyzeBtn.disabled = false;
    els.stopBtn.disabled = true;
    setBadge(t("analysis.stopped"));
    announce(t("analysis.stopped"));
  }

  /* ── FEN / PGN loading ───────────────────────────────── */

  function message(text, tone = "") {
    if (!els.fenMessage) return;
    els.fenMessage.textContent = text || "";
    els.fenMessage.dataset.tone = tone;
    if (tone === "error") announce(text);
  }

  function loadPosition(fen, { announce: say = true } = {}) {
    const validation = validateFenDetailed(fen);
    if (!validation.ok) {
      const first = validation.errors[0];
      message(t("analysis.invalidFen", { message: first ? first.message : "" }), "error");
      return false;
    }
    state.preview = null;
    if (els.previewBar) els.previewBar.hidden = true;
    state.game = new Chess(canonicalFen(fen));
    state.startFen = state.game.fen();
    state.history = [];
    state.redo = [];
    state.last = null;
    state.resultFen = null;
    state.token += 1;
    state.selected = null;
    state.editing.active = false;
    board.setInteractive(true);
    els.editor.hidden = true;
    els.editToggle.setAttribute("aria-pressed", "false");
    message("");
    render();
    if (say) announce(t("analysis.loaded"));
    return true;
  }

  function loadPgnOrFen(text) {
    const value = String(text || "").trim();
    if (!value) {
      message(t("analysis.emptyInput"), "error");
      return false;
    }
    const looksLikePgn = /\[(Event|Site|Date|White|Black|Result|FEN)\s+"/i.test(value) || /(^|\s)1\.[^\d]/.test(value);
    if (looksLikePgn) {
      const parsed = pgnToGame(value);
      if (!parsed.ok) {
        message(t("analysis.pgnError", { message: t(`pgn.error.${parsed.error}`) }), "error");
        return false;
      }
      if (!loadPosition(parsed.startFen, { announce: false })) return false;
      for (const move of parsed.moves) {
        if (!makeMove(state.game, move.from, move.to, move.promotion)) break;
        state.history.push({ san: move.san, from: move.from, to: move.to, promotion: move.promotion, fenAfter: state.game.fen() });
      }
      state.startFen = parsed.startFen;
      state.last = null;
      render();
      message(t("analysis.pgnLoaded", { count: parsed.moves.length }), "ok");
      scheduleAutoAnalyze(120);
      return true;
    }
    const ok = loadPosition(value);
    if (ok) scheduleAutoAnalyze(120);
    return ok;
  }

  async function share() {
    const fen = state.game.fen();
    const url = new URL(location.href);
    url.hash = "analysis";
    url.searchParams.set("fen", fen);
    try {
      await copyText(url.toString());
      toast(t("board.shareCopied"));
    } catch (err) {
      message(url.toString(), "ok");
    }
    announce(t("board.shareCopied"));
  }

  /* ── position editor ─────────────────────────────────── */

  const BRUSHES = ["K", "Q", "R", "B", "N", "P", "k", "q", "r", "b", "n", "p"];

  function buildPalette() {
    const rows = [[els.paletteWhite, "w"], [els.paletteBlack, "b"]];
    for (const [row, color] of rows) {
      if (!row) continue;
      row.innerHTML = BRUSHES.filter((p) => (p === p.toUpperCase()) === (color === "w"))
        .map((p) => `<button type="button" class="palette__piece" data-piece="${p}" aria-label="${escapeHtml(squareLabel("", p))}"><span data-piece="${p}"></span></button>`)
        .join("");
      row.querySelectorAll("[data-piece]").forEach((btn) => {
        const slot = btn.querySelector("span");
        if (slot) slot.innerHTML = pieceSVG(btn.dataset.piece);
        btn.addEventListener("click", () => {
          state.editing.brush = state.editing.brush === btn.dataset.piece ? null : btn.dataset.piece;
          $$(".palette__piece").forEach((b) => b.classList.toggle("is-active", b.dataset.piece === state.editing.brush));
          announce(state.editing.brush ? t("editor.brushSelected", { piece: btn.dataset.piece }) : t("editor.brushCleared"));
        });
      });
    }
  }

  function beginEditing() {
    state.editing.active = true;
    state.editing.pieces = piecesMap(state.game);
    state.editing.turn = state.game.turn();
    state.editing.baseline = state.game.fen();
    state.editing.brush = null;
    els.editor.hidden = false;
    els.editToggle.setAttribute("aria-pressed", "true");
    els.editTurn.textContent = state.editing.turn === "w" ? t("editor.turnWhite") : t("editor.turnBlack");
    els.fenMessage.textContent = "";
    select(null);
    render();
    announce(t("editor.opened"));
  }

  function endEditing(apply = false) {
    state.editing.active = false;
    els.editor.hidden = true;
    els.editToggle.setAttribute("aria-pressed", "false");
    if (!apply) {
      state.editing.pieces = new Map();
    }
    render();
  }

  function paintSquare(square) {
    if (!state.editing.active) return;
    if (state.editing.brush) state.editing.pieces.set(square, state.editing.brush);
    else state.editing.pieces.delete(square);
    board.setPosition(state.editing.pieces, { selected: null, targets: [] });
    renderTurnText();
  }

  function renderTurnText() {
    if (!els.turn) return;
    els.turn.textContent = state.editing.turn === "w" ? t("analysis.whiteToMove") : t("analysis.blackToMove");
  }

  function editorFen() {
    const rows = [];
    for (let rank = 8; rank >= 1; rank--) {
      let row = "";
      let empty = 0;
      for (let file = 0; file < 8; file++) {
        const ch = state.editing.pieces.get("abcdefgh"[file] + rank);
        if (!ch) { empty += 1; continue; }
        if (empty) { row += empty; empty = 0; }
        row += ch;
      }
      if (empty) row += empty;
      rows.push(row);
    }
    const placement = rows.join("/");
    const has = (sq, ch) => state.editing.pieces.get(sq) === ch;
    let castling = "";
    if (has("e1", "K") && has("h1", "R")) castling += "K";
    if (has("e1", "K") && has("a1", "R")) castling += "Q";
    if (has("e8", "k") && has("h8", "r")) castling += "k";
    if (has("e8", "k") && has("a8", "r")) castling += "q";
    return `${placement} ${state.editing.turn} ${castling || "-"} - 0 1`;
  }

  function applyEditing() {
    const fen = editorFen();
    const validation = validateFenDetailed(fen);
    if (!validation.ok) {
      const first = validation.errors[0];
      message(t("editor.invalid", { message: first ? first.message : "" }), "error");
      return;
    }
    /* Only now is the live position replaced. */
    if (loadPosition(fen, { announce: false })) {
      endEditing(true);
      message(t("editor.applied"), "ok");
      scheduleAutoAnalyze(150);
    }
  }

  /* ── wiring ──────────────────────────────────────────── */

  function bind() {
    $("#flipBtn").addEventListener("click", () => { board.flip(); announce(t("board.flipped")); });
    $("#undoBtn").addEventListener("click", undo);
    const redoBtn = $("#redoBtn");
    if (redoBtn) redoBtn.addEventListener("click", redoMove);
    $("#resetBtn").addEventListener("click", () => {
      endEditing(false);
      loadPosition(START_FEN);
      scheduleAutoAnalyze(120);
    });
    $("#copyFenBtn").addEventListener("click", async () => {
      await copyText(state.game.fen());
      toast(t("board.fenCopied"));
    });
    els.shareBtn && els.shareBtn.addEventListener("click", share);
    els.editToggle.addEventListener("click", () => {
      if (state.editing.active) endEditing(false);
      else beginEditing();
    });
    $("#savePositionBtn").addEventListener("click", () => {
      if (typeof savePosition === "function") savePosition({ fen: state.editing.active ? editorFen() : state.game.fen() });
    });
    els.editApply && els.editApply.addEventListener("click", applyEditing);
    els.editTurn && els.editTurn.addEventListener("click", () => {
      state.editing.turn = state.editing.turn === "w" ? "b" : "w";
      els.editTurn.textContent = state.editing.turn === "w" ? t("editor.turnWhite") : t("editor.turnBlack");
      renderTurnText();
    });
    $("#editClearBtn").addEventListener("click", () => {
      state.editing.pieces = new Map();
      board.setPosition(new Map(), {});
    });
    $("#editStartBtn").addEventListener("click", () => {
      const g = new Chess(START_FEN);
      state.editing.pieces = piecesMap(g);
      state.editing.turn = "w";
      els.editTurn.textContent = t("editor.turnWhite");
      renderTurnText();
      board.setPosition(state.editing.pieces, {});
    });
    els.analyzeBtn.addEventListener("click", () => analyze({ fromButton: true }));
    els.stopBtn.addEventListener("click", stop);
    if (els.previewReturn) els.previewReturn.addEventListener("click", exitPreview);
    $("#loadFenBtn").addEventListener("click", () => loadPgnOrFen(els.fenInput.value));
    els.fenInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        loadPgnOrFen(els.fenInput.value);
      }
    });
    els.openingBox && els.openingBox.addEventListener("click", () => {
      if (!isLoaded()) ensureExplorer();
    });
    document.addEventListener("keydown", (ev) => {
      if (!isActive()) return;
      const tag = ev.target && ev.target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (ev.key === "ArrowLeft") { ev.preventDefault(); undo(); }
      else if (ev.key === "ArrowRight") { ev.preventDefault(); redoMove(); }
      else if (ev.key === " " && ev.target === document.body) {
        ev.preventDefault();
        if (state.searching) stop();
        else analyze({ fromButton: true });
      }
    });
    document.addEventListener("pointerdown", () => ensureExplorer(), { once: true, capture: true });
    if (engine && typeof engine.onInfo === "function") {
      engine.onInfo((snap) => {
        if (!state.searching || !snap || snap.id !== state.searchId) return;
        if (snap.fen !== state.game.fen()) return;
        if (!snap.lines || !snap.lines.length) return;
        state.last = {
          fen: snap.fen,
          lines: snap.lines.map((line) => normalizeLine(line, "w")),
          depth: snap.depth,
          nodes: snap.nodes
        };
        renderEval();
        renderLines();
      });
    }
    buildPalette();
  }

  let active = false;
  function isActive() {
    return active && !root.hidden;
  }

  function activate() {
    active = true;
    render();
    if (isLoaded()) renderOpening();
  }

  function deactivate() {
    active = false;
    clearTimeout(state.autoTimer);
  }

  bind();

  return {
    activate,
    deactivate,
    loadFen: (fen, opts) => loadPosition(fen, opts),
    loadPgnOrFen,
    analyze,
    stop,
    share,
    undo,
    redo: redoMove,
    getFen: () => state.game.fen(),
    getGame: () => state.game,
    getState: () => state,
    render,
    settingsChanged,
    destroy() {
      state.disposed = true;
      board.destroy();
    }
  };
}
