/* BoardView: renders 64 squares, pieces, highlights, arrows and pointer
   interaction (tap + drag). It owns no chess rules: the caller supplies the
   position, the legal targets and receives square activation / move attempts.
 *
 * Interaction rules (the source of the previous double-move and stuck-ghost
 * bugs was two handlers reacting to the same gesture):
 *   · one pointerdown handler starts a press record, nothing else;
 *   · a press that never travels more than DRAG_THRESHOLD is a tap and calls
 *     onSquare once on pointerup;
 *   · a press that travels is a drag and calls onMove once on pointerup;
 *   · pointer capture is taken on the board root and the window also listens,
 *     so a release outside the board cannot leave a ghost behind;
 *   · keyboard users get a roving tabindex over the same onSquare callback. */
import { pieceSVG } from "./pieces.js";
import { FILES } from "./chess-service.js";

const DRAG_THRESHOLD = 4;
const PIECE_NAMES = {
  P: "white pawn", N: "white knight", B: "white bishop", R: "white rook", Q: "white queen", K: "white king",
  p: "black pawn", n: "black knight", b: "black bishop", r: "black rook", q: "black queen", k: "black king"
};

const squareName = (fileIndex, rank) => FILES[fileIndex] + rank;

export class BoardView {
  constructor(root, options = {}) {
    this.root = root;
    this.options = options;
    this.onMove = options.onMove || (() => {});
    this.onSquare = options.onSquare || (() => {});
    this.onCancel = options.onCancel || (() => {});
    this.describeSquare = options.describeSquare || null;
    this.pieces = new Map();
    this.targets = new Set();
    this.selected = null;
    this.lastMove = null;
    this.check = null;
    this.hint = [];
    this.solution = [];
    this.arrows = [];
    this.interactive = true;
    this.orientation = options.orientation === "b" ? "b" : "w";
    this.press = null;
    this.ghost = null;
    this.ghostRaf = 0;
    this.focusSq = options.startSquare || "e4";
    this.squares = new Map();

    this._buildGrid();
    this._bindPointer();
    this._bindKeyboard();
    this._boundMove = (ev) => this._onPointerMove(ev);
    this._boundUp = (ev) => this._onPointerUp(ev);
    this._boundCancel = (ev) => this._cancelPress(ev);
    window.addEventListener("pointermove", this._boundMove, { passive: true });
    window.addEventListener("pointerup", this._boundUp);
    window.addEventListener("pointercancel", this._boundCancel);
  }

  destroy() {
    window.removeEventListener("pointermove", this._boundMove);
    window.removeEventListener("pointerup", this._boundUp);
    window.removeEventListener("pointercancel", this._boundCancel);
    this._removeGhost();
    this.root.innerHTML = "";
  }

  _buildGrid() {
    const frag = document.createDocumentFragment();
    this.root.setAttribute("role", "group");
    this.root.setAttribute("aria-label", this.root.getAttribute("aria-label") || "Chess board");
    for (let rank = 8; rank >= 1; rank--) {
      for (let file = 0; file < 8; file++) {
        const sq = squareName(file, rank);
        const cell = document.createElement("button");
        cell.type = "button";
        cell.className = "sq";
        cell.dataset.square = sq;
        cell.dataset.color = (file + rank) % 2 === 0 ? "l" : "d";
        cell.setAttribute("aria-pressed", "false");
        cell.setAttribute("tabindex", "-1");
        cell.setAttribute("aria-label", sq);
        const piece = document.createElement("span");
        piece.className = "sq__piece";
        piece.setAttribute("aria-hidden", "true");
        cell.appendChild(piece);
        const rankBadge = document.createElement("span");
        rankBadge.className = "sq__coord sq__coord--rank";
        rankBadge.textContent = String(rank);
        rankBadge.setAttribute("aria-hidden", "true");
        cell.appendChild(rankBadge);
        const fileBadge = document.createElement("span");
        fileBadge.className = "sq__coord sq__coord--file";
        fileBadge.textContent = FILES[file];
        fileBadge.setAttribute("aria-hidden", "true");
        cell.appendChild(fileBadge);
        this.squares.set(sq, { cell, piece, rankBadge, fileBadge });
        frag.appendChild(cell);
      }
    }
    this.root.classList.add("board--grid");
    this.root.replaceChildren(frag);
    this.root.dataset.orientation = this.orientation;
    this._applyOrder();
  }

  _applyOrder() {
    const order = [];
    for (let rank = 8; rank >= 1; rank--) order.push(rank);
    if (this.orientation === "b") order.reverse();
    let index = 0;
    this.root.style.setProperty("--board-rows", order.map((r) => `${r}`).join(" "));
    for (const rank of order) {
      const files = this.orientation === "b" ? FILES.slice().reverse() : FILES;
      for (const file of files) {
        const entry = this.squares.get(file + rank);
        entry.cell.style.order = String(index++);
        entry.rankBadge.style.display = file === files[0] ? "" : "none";
        entry.fileBadge && (entry.fileBadge.style.display = rank === order[order.length - 1] ? "" : "none");
      }
    }
    this.root.dataset.flipped = this.orientation === "b" ? "true" : "false";
  }

  _bindPointer() {
    this.root.addEventListener("pointerdown", (ev) => {
      if (!this.interactive) return;
      if (ev.pointerType === "mouse" && ev.button !== 0) return;
      const sq = this._squareFromEvent(ev);
      if (!sq) return;
      this.press = { sq, x: ev.clientX, y: ev.clientY, pointerId: ev.pointerId, dragging: false, captured: false };
      try {
        this.root.setPointerCapture(ev.pointerId);
        this.press.captured = true;
      } catch (err) { /* capture is a nicety; window listeners still fire */ }
      ev.preventDefault();
    });
  }

  _squareFromEvent(ev) {
    const el = ev.target && ev.target.closest ? ev.target.closest("[data-square]") : null;
    return el && this.root.contains(el) ? el.dataset.square : null;
  }

  _squareFromPoint(x, y) {
    const el = document.elementFromPoint(x, y);
    const sq = el && el.closest ? el.closest("[data-square]") : null;
    return sq && this.root.contains(sq) ? sq.dataset.square : null;
  }

  _onPointerMove(ev) {
    const press = this.press;
    if (!press || ev.pointerId !== press.pointerId) return;
    const dx = ev.clientX - press.x;
    const dy = ev.clientY - press.y;
    if (!press.dragging && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    if (!press.dragging) {
      const piece = this.pieces.get(press.sq);
      if (!piece || !this.interactive) {
        this.press = null;
        return;
      }
      press.dragging = true;
      this._startGhost(press.sq, piece, ev.clientX, ev.clientY);
    }
    this._moveGhost(ev.clientX, ev.clientY);
  }

  _onPointerUp(ev) {
    const press = this.press;
    if (!press || ev.pointerId !== press.pointerId) return;
    this.press = null;
    if (press.captured) {
      try { this.root.releasePointerCapture(ev.pointerId); } catch (err) { /* ignore */ }
    }
    if (!press.dragging) {
      this._hideGhost();
      this.onSquare(press.sq);
      return;
    }
    const dx = ev.clientX - press.x;
    const dy = ev.clientY - press.y;
    const target = Math.hypot(dx, dy) < DRAG_THRESHOLD ? press.sq : this._squareFromPoint(ev.clientX, ev.clientY);
    this._hideGhost();
    if (!target || target === press.sq) {
      this.onSquare(press.sq);
      return;
    }
    this.onMove(press.sq, target);
  }

  _cancelPress() {
    if (!this.press) return;
    this.press = null;
    this._hideGhost();
  }

  _startGhost(square, piece, x, y) {
    this._removeGhost();
    const cell = this.squares.get(square);
    if (!cell) return;
    const rect = cell.cell.getBoundingClientRect();
    const ghost = document.createElement("div");
    ghost.className = "board__ghost";
    ghost.style.width = rect.width + "px";
    ghost.style.height = rect.height + "px";
    ghost.innerHTML = pieceSVG(piece);
    document.body.appendChild(ghost);
    this.ghost = ghost;
    this.ghostSize = rect.width;
    this.root.classList.add("is-dragging");
    cell.piece.classList.add("is-picked");
    this._moveGhostAt(x - rect.width / 2, y - rect.height / 2);
  }

  _moveGhost(x, y) {
    if (!this.ghost) return;
    const half = this.ghostSize / 2;
    if (!this.ghostRaf) {
      this.ghostRaf = requestAnimationFrame(() => {
        this.ghostRaf = 0;
        if (this.ghost) this._moveGhostAt(this.ghostX - half, this.ghostY - half);
      });
    }
    this.ghostX = x;
    this.ghostY = y;
  }

  _moveGhostAt(x, y) {
    if (!this.ghost) return;
    this.ghost.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }

  _removeGhost() {
    if (this.ghost && this.ghost.parentNode) this.ghost.parentNode.removeChild(this.ghost);
    this.ghost = null;
    this.ghostSize = 0;
    this.root.classList.remove("is-dragging");
    for (const entry of this.squares.values()) entry.piece.classList.remove("is-picked");
  }

  _hideGhost() {
    if (this.ghostRaf) cancelAnimationFrame(this.ghostRaf);
    this.ghostRaf = 0;
    this._removeGhost();
  }

  _bindKeyboard() {
    this.root.addEventListener("keydown", (ev) => {
      const active = document.activeElement;
      const current = active && active.dataset ? active.dataset.square : this.focusSq;
      if (!current) return;
      const fileIndex = FILES.indexOf(current[0]);
      const rank = Number(current[1]);
      let next = null;
      const up = this.orientation === "b" ? 1 : -1;
      switch (ev.key) {
        case "ArrowUp": next = this._offset(current, 0, up); break;
        case "ArrowDown": next = this._offset(current, 0, -up); break;
        case "ArrowLeft": next = this._offset(current, this.orientation === "b" ? 1 : -1, 0); break;
        case "ArrowRight": next = this._offset(current, this.orientation === "b" ? -1 : 1, 0); break;
        case "Home": next = squareName(0, 8); break;
        case "End": next = squareName(7, 1); break;
        case "Enter":
        case " ":
          ev.preventDefault();
          if (this.interactive) this.onSquare(current);
          return;
        case "Escape":
          ev.preventDefault();
          this.onCancel(current);
          return;
        default:
          return;
      }
      ev.preventDefault();
      if (next) this.focusSquare(next);
    });
  }

  _offset(square, df, dr) {
    const file = FILES.indexOf(square[0]) + df;
    const rank = Number(square[1]) + dr;
    if (file < 0 || file > 7 || rank < 1 || rank > 8) return null;
    return squareName(file, rank);
  }

  _setRoving(square) {
    if (this.roving === square) return;
    if (this.roving && this.squares.get(this.roving)) this.squares.get(this.roving).cell.tabIndex = -1;
    this.roving = square;
    const entry = this.squares.get(square);
    if (entry) entry.cell.tabIndex = 0;
  }

  focusSquare(square) {
    this.focusSq = square;
    this._setRoving(square);
    const entry = this.squares.get(square);
    if (entry) entry.cell.focus({ preventScroll: false });
  }

  /* ── rendering ──────────────────────────────────────────── */

  _labelFor(sq) {
    const piece = this.pieces.get(sq);
    let label = sq;
    if (this.describeSquare) {
      label = this.describeSquare(sq, piece) || label;
    } else if (piece) {
      label = `${sq}, ${PIECE_NAMES[piece] || piece}`;
    }
    if (this.targets.has(sq)) label += ", legal target";
    if (this.selected === sq) label += ", selected";
    if (this.check === sq) label += ", in check";
    return label;
  }

  _paintSquare(sq) {
    const entry = this.squares.get(sq);
    if (!entry) return;
    const { cell, piece } = entry;
    const ch = this.pieces.get(sq);
    cell.classList.toggle("sq--sel", this.selected === sq);
    cell.classList.toggle("sq--move", this.targets.has(sq) && !ch);
    cell.classList.toggle("sq--capture", this.targets.has(sq) && !!ch);
    cell.classList.toggle("sq--last", !!this.lastMove && (this.lastMove.from === sq || this.lastMove.to === sq));
    cell.classList.toggle("sq--check", this.check === sq);
    cell.classList.toggle("sq--hint", this.hint.includes(sq));
    cell.classList.toggle("sq--solution", this.solution.includes(sq));
    const current = piece.dataset.piece || "";
    if (current !== (ch || "")) {
      piece.dataset.piece = ch || "";
      piece.innerHTML = ch ? pieceSVG(ch) : "";
    }
    cell.setAttribute("aria-label", this._labelFor(sq));
    cell.setAttribute("aria-pressed", this.selected === sq ? "true" : "false");
  }

  _paintAll() {
    for (const entry of this.squares.values()) {
      const sq = entry.cell.dataset.square;
      this._paintSquare(sq);
    }
  }

  setPosition(pieces, opts = {}) {
    this.pieces = pieces instanceof Map ? pieces : new Map(Object.entries(pieces || {}));
    if (opts.lastMove !== undefined) this.lastMove = opts.lastMove;
    if (opts.check !== undefined) this.check = opts.check;
    if (opts.selected !== undefined) this.selected = opts.selected;
    if (opts.targets !== undefined) this.targets = new Set(opts.targets || []);
    if (opts.hint !== undefined) this.hint = opts.hint || [];
    if (opts.solution !== undefined) this.solution = opts.solution || [];
    if (opts.orientation) this.setOrientation(opts.orientation);
    this._paintAll();
    if (!this.roving || !this.squares.has(this.roving)) this._setRoving(this.focusSq);
  }

  setSelection(square, targets = []) {
    this.selected = square || null;
    this.targets = new Set(targets || []);
    this._paintAll();
  }

  setArrows(arrows = []) {
    this.arrows = arrows.filter((a) => a && a.from && a.to && a.from !== a.to);
    const existing = this.root.querySelector(":scope > .board__arrows");
    if (existing) existing.remove();
    if (!this.arrows.length) return;
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "board__arrows");
    svg.setAttribute("viewBox", "0 0 8 8");
    svg.setAttribute("aria-hidden", "true");
    const pct = (sq) => {
      const file = FILES.indexOf(sq[0]);
      const rank = Number(sq[1]);
      const x = this.orientation === "b" ? 7 - file : file;
      const y = this.orientation === "b" ? rank - 1 : 8 - rank;
      return { x: x + 0.5, y: y + 0.5 };
    };
    const colors = { gold: "#e2c16d", blue: "#7fb2ff", green: "#7fd18b", red: "#ff8a8a" };
    const f = (n) => n.toFixed(3);
    this.arrows.forEach((arrow) => {
      const from = pct(arrow.from);
      const to = pct(arrow.to);
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const len = Math.hypot(dx, dy);
      if (len < 0.01) return;
      const ux = dx / len;
      const uy = dy / len;
      const px = -uy;
      const py = ux;
      const color = colors[arrow.color] || arrow.color || colors.gold;
      const width = arrow.width || 0.16;
      const opacity = arrow.opacity || 0.92;
      const headLen = Math.min(0.48, Math.max(0.36, len * 0.32));
      const headHalf = Math.max(0.2, width * 1.15);
      const startIn = Math.min(0.32, len * 0.22);
      const endIn = Math.min(0.26, len * 0.2);
      const sx = from.x + ux * startIn;
      const sy = from.y + uy * startIn;
      const tipX = to.x - ux * endIn;
      const tipY = to.y - uy * endIn;
      const baseX = tipX - ux * headLen;
      const baseY = tipY - uy * headLen;
      const shaftEndX = baseX + ux * 0.05;
      const shaftEndY = baseY + uy * 0.05;
      const points = [
        `${f(tipX)},${f(tipY)}`,
        `${f(baseX + px * headHalf)},${f(baseY + py * headHalf)}`,
        `${f(baseX - px * headHalf)},${f(baseY - py * headHalf)}`
      ].join(" ");

      const g = document.createElementNS(NS, "g");
      g.setAttribute("class", "board-arrow");
      g.setAttribute("data-from", arrow.from);
      g.setAttribute("data-to", arrow.to);
      g.style.setProperty("--arrow-opacity", String(opacity));

      const shadow = document.createElementNS(NS, "g");
      shadow.setAttribute("class", "board-arrow__shadow");
      shadow.setAttribute("transform", "translate(0.035 0.05)");
      const shShaft = document.createElementNS(NS, "line");
      shShaft.setAttribute("x1", f(sx));
      shShaft.setAttribute("y1", f(sy));
      shShaft.setAttribute("x2", f(shaftEndX));
      shShaft.setAttribute("y2", f(shaftEndY));
      shShaft.setAttribute("stroke", "#02050c");
      shShaft.setAttribute("stroke-width", f(width + 0.09));
      shShaft.setAttribute("stroke-linecap", "round");
      const shHead = document.createElementNS(NS, "polygon");
      shHead.setAttribute("points", points);
      shHead.setAttribute("fill", "#02050c");
      shHead.setAttribute("stroke", "#02050c");
      shHead.setAttribute("stroke-width", "0.03");
      shHead.setAttribute("stroke-linejoin", "round");
      shadow.append(shShaft, shHead);

      const shaft = document.createElementNS(NS, "line");
      shaft.setAttribute("x1", f(sx));
      shaft.setAttribute("y1", f(sy));
      shaft.setAttribute("x2", f(shaftEndX));
      shaft.setAttribute("y2", f(shaftEndY));
      shaft.setAttribute("stroke", color);
      shaft.setAttribute("stroke-width", f(width));
      shaft.setAttribute("stroke-linecap", "round");

      const head = document.createElementNS(NS, "polygon");
      head.setAttribute("points", points);
      head.setAttribute("fill", color);
      head.setAttribute("stroke", color);
      head.setAttribute("stroke-width", "0.025");
      head.setAttribute("stroke-linejoin", "round");

      g.append(shadow, shaft, head);
      svg.appendChild(g);
    });
    if (svg.childNodes.length) this.root.appendChild(svg);
  }

  setLastMove(move) {
    this.lastMove = move || null;
    this._paintAll();
  }

  setCheck(square) {
    this.check = square || null;
    this._paintAll();
  }

  setHint(squares = []) {
    this.hint = squares;
    this._paintAll();
  }

  setSolution(squares = []) {
    this.solution = squares;
    this._paintAll();
  }

  setInteractive(value) {
    this.interactive = Boolean(value);
    this.root.classList.toggle("is-locked", !this.interactive);
  }

  setOrientation(color) {
    this.orientation = color === "b" ? "b" : "w";
    this.root.dataset.orientation = this.orientation;
    this._applyOrder();
    this.setArrows(this.arrows);
  }

  flip() {
    this.setOrientation(this.orientation === "w" ? "b" : "w");
  }
}

/* Static miniature used by saved-position cards. */
export function miniBoardMarkup(pieces, { flipped = false, size = 120 } = {}) {
  const squares = [];
  const ranks = flipped ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
  const files = flipped ? FILES.slice().reverse() : FILES;
  for (const rank of ranks) {
    for (const file of files) {
      const sq = file + rank;
      const ch = pieces.get ? pieces.get(sq) : pieces[sq];
      squares.push(`<div class="mini-sq" data-color="${(FILES.indexOf(file) + rank) % 2 === 0 ? "l" : "d"}">${ch ? pieceSVG(ch) : ""}</div>`);
    }
  }
  return `<div class="mini-board" style="--mini-size:${size}px" aria-hidden="true">${squares.join("")}</div>`;
}
