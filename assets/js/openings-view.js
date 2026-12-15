/* Dedicated opening explorer view: search by name, ECO or moves; walk the
 * book on its own board; show the continuations that are legal in the position
 * on screen. Positions are matched with the full identity (castling rights and
 * usable en passant included), never by board layout alone. */
import { t } from "./i18n.js";
import { $, $$, escapeHtml, formatNumber } from "./ui.js";
import { BoardView } from "./board-view.js";
import {
  Chess, START_FEN, piecesMap, legalTargets, legalMovesFromTo, moveNeedsPromotion,
  kingSquare, makeMove, positionKey, pvToSan
} from "./chess-service.js";
import {
  loadExplorer, search, datasetInfo, isLoaded, continuationsFor, nameFor
} from "./opening-explorer.js";

export function createOpeningsView() {
  const els = {
    boardEl: $("#openingsBoard"),
    search: $("#openingSearch"),
    results: $("#openingResults"),
    current: $("#openingCurrent"),
    eco: $("#openingEco"),
    line: $("#openingLine"),
    status: $("#openingsStatus"),
    tree: $("#openingTree"),
    startBtn: $("#openingsStartBtn"),
    backBtn: $("#openingsBackBtn"),
    count: $("#openingsCount")
  };

  const board = new BoardView(els.boardEl, {
    onSquare: (sq) => onSquare(sq),
    onMove: (from, to) => play(from, to),
    onCancel: () => select(null),
    describeSquare: (sq, piece) => {
      const names = { P: "white pawn", N: "white knight", B: "white bishop", R: "white rook", Q: "white queen", K: "white king", p: "black pawn", n: "black knight", b: "black bishop", r: "black rook", q: "black queen", k: "black king" };
      return piece ? `${sq}, ${names[piece] || piece}` : sq;
    }
  });

  const state = {
    game: new Chess(START_FEN),
    line: [],
    selected: null,
    active: false,
    loaded: false
  };

  function select(square) {
    state.selected = square;
    if (!square) return board.setSelection(null, []);
    board.setSelection(square, legalTargets(state.game, square));
  }

  function onSquare(square) {
    const piece = piecesMap(state.game).get(square);
    const turn = state.game.turn();
    if (state.selected) {
      if (square === state.selected) return select(null);
      if (legalMovesFromTo(state.game, state.selected, square).length) return play(state.selected, square);
    }
    if (piece && (piece === piece.toUpperCase()) === (turn === "w")) select(square);
  }

  function play(from, to) {
    let promotion;
    if (moveNeedsPromotion(state.game, from, to)) promotion = "q";
    const applied = makeMove(state.game, from, to, promotion);
    if (!applied) return;
    state.line.push(applied.san);
    state.selected = null;
    if (state.line.length > 40) state.line.shift();
    render();
  }

  function undo() {
    if (!state.line.length) return;
    state.game.undo();
    state.line.pop();
    select(null);
    render();
  }

  function start() {
    state.game = new Chess(START_FEN);
    state.line = [];
    select(null);
    render();
  }

  function applySequence(moves) {
    state.game = new Chess(START_FEN);
    state.line = [];
    for (const uci of moves) {
      const move = makeMove(state.game, uci.slice(0, 2), uci.slice(2, 4), uci[4] || undefined);
      if (!move) break;
      state.line.push(move.san);
    }
    state.selected = null;
    render();
  }

  function render() {
    const turn = state.game.turn();
    board.setPosition(piecesMap(state.game), {
      lastMove: null,
      check: state.game.isCheck() ? kingSquare(state.game, turn) : null,
      selected: state.selected,
      targets: state.selected ? legalTargets(state.game, state.selected) : []
    });
    const info = isLoaded() ? nameFor(state.game) : null;
    if (els.current) els.current.textContent = info ? info.name : t("openings.outOfBook");
    if (els.eco) els.eco.textContent = info ? info.eco : "";
    if (els.line) {
      els.line.innerHTML = state.line.length
        ? `<ol class="openings-line">${state.line.map((san, i) => `<li><button type="button" class="link-btn" data-ply="${i + 1}">${escapeHtml(san)}</button></li>`).join("")}</ol>`
        : `<span class="fine-print">${escapeHtml(t("openings.start"))}</span>`;
      $$(".link-btn", els.line).forEach((btn) => {
        btn.addEventListener("click", () => {
          const target = Number(btn.dataset.ply);
          while (state.line.length > target) {
            state.game.undo();
            state.line.pop();
          }
          render();
        });
      });
    }
    if (!isLoaded()) {
      if (els.tree) els.tree.innerHTML = `<p class="empty-state">${escapeHtml(t("openings.loading"))}</p>`;
      return;
    }
    const continuations = continuationsFor(state.game, 10);
    if (els.tree) {
      els.tree.innerHTML = continuations.length
        ? continuations.map((c) => `<button type="button" class="opening__move" data-uci="${c.uci}">
            <strong>${escapeHtml(c.san)}</strong><span>${escapeHtml(c.name)}</span>${c.count ? `<em class="mono">${formatNumber(c.count)}</em>` : ""}
          </button>`).join("")
        : `<p class="empty-state">${escapeHtml(t("openings.noContinuations"))}</p>`;
      $$(".opening__move", els.tree).forEach((btn) => {
        btn.addEventListener("click", () => {
          const uci = btn.dataset.uci;
          play(uci.slice(0, 2), uci.slice(2, 4));
        });
      });
    }
    const info2 = datasetInfo();
    if (els.count) els.count.textContent = t("openings.count", { n: info2.count });
  }

  function renderResults(results) {
    if (!els.results) return;
    if (!results.length) {
      els.results.innerHTML = `<p class="empty-state">${escapeHtml(t("openings.noResults"))}</p>`;
      return;
    }
    els.results.innerHTML = results.map((item) => {
      const san = pvToSan(START_FEN, item.moves, 10).join(" ");
      return `<button type="button" class="opening-result" data-moves="${item.moves.join(",")}">
        <span class="opening-result__eco mono">${escapeHtml(item.eco)}</span>
        <span class="opening-result__name">${escapeHtml(item.name)}</span>
        <span class="opening-result__moves mono">${escapeHtml(san)}</span>
      </button>`;
    }).join("");
    $$(".opening-result", els.results).forEach((btn) => {
      btn.addEventListener("click", () => {
        const moves = btn.dataset.moves ? btn.dataset.moves.split(",") : [];
        applySequence(moves);
        if (window.matchMedia && window.matchMedia("(max-width: 720px)").matches) {
          els.results.setAttribute("hidden", "hidden");
        }
      });
    });
  }

  function doSearch() {
    if (!isLoaded()) return;
    const query = els.search.value;
    if (!query.trim()) {
      els.results.innerHTML = "";
      return;
    }
    renderResults(search(query, 30));
  }

  async function activate() {
    state.active = true;
    render();
    if (state.loaded) return;
    if (els.status) els.status.textContent = t("openings.loading");
    try {
      await loadExplorer();
      state.loaded = true;
      if (els.status) {
        const info = datasetInfo();
        els.status.textContent = t("openings.loaded", { n: info.count, source: info.source ? "Lichess" : "" });
        if (info.unmatchedExplorerKeys) {
          els.status.textContent += " · " + t("openings.integrity", { n: info.unmatchedExplorerKeys });
        }
      }
      render();
    } catch (err) {
      if (els.status) els.status.textContent = t("openings.failed", { message: err.message });
    }
  }

  function wire() {
    els.search && els.search.addEventListener("input", doSearch);
    els.startBtn && els.startBtn.addEventListener("click", start);
    els.backBtn && els.backBtn.addEventListener("click", undo);
    if (els.boardEl) {
      els.boardEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Backspace") {
          ev.preventDefault();
          undo();
        }
      });
    }
  }

  wire();

  return { activate, deactivate() { state.active = false; }, play, undo, start, getGame: () => state.game, render, destroy() { board.destroy(); } };
}
