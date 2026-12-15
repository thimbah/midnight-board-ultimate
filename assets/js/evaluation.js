/* Evaluation model shared by the analysis workspace and the game review.
 *
 * Engine lines are kept in White's point of view at the boundary of this
 * module: `cp` is centipedes (White positive), `mate` is moves-to-mate (White
 * positive). Mate scores are never squeezed into an ordinary centipawn value
 * without keeping the distance, otherwise "mate in 2" and "mate in 9" would
 * compare equal and the review would call a missed mate a positional slip. */

export const MATE_CP = 30000;
export const THRESHOLDS = Object.freeze({ excellent: 10, inaccuracy: 50, mistake: 100, blunder: 250 });
export const CLASSIFICATIONS = ["best", "excellent", "good", "book", "inaccuracy", "mistake", "blunder", "forced", "lost"];

/* Plies to mate for a signed move count. mate=+1 (White mates on the next move)
   is one ply; mate=+2 is three plies. */
export function matePlies(mate) {
  const n = Math.abs(Number(mate) || 0);
  if (!n) return 0;
  return 2 * n - 1;
}

/* Centipawn value with distance preserved: mate in 1 beats mate in 5. */
export function mateToCp(mate) {
  const sign = Math.sign(Number(mate) || 0);
  if (!sign) return 0;
  return sign * (MATE_CP - matePlies(mate) * 10);
}

/* Normalises an engine line. `pov` is the side the engine reported for ("w"
   or "b"); the returned object is always White's point of view. */
export function normalizeLine(line, pov = "w") {
  if (!line) return null;
  const sign = pov === "b" ? -1 : 1;
  return {
    multipv: line.multipv || 1,
    depth: line.depth || 0,
    cp: line.cp == null ? null : line.cp * sign,
    mate: line.mate == null ? null : line.mate * sign,
    mated: line.mated === "w" || line.mated === "b" ? line.mated : null,
    pv: line.pv || [],
    bestmove: line.bestmove || (line.pv && line.pv[0]) || null
  };
}

export function scoreCp(line) {
  if (!line) return null;
  /* mate 0 marks a position where the side to move is already mated: it has no
     distance to play with. The mated side decides: it is the end of the scale,
     not a zero evaluation. */
  if (line.mate === 0) {
    if (line.mated === "w") return -MATE_CP;
    if (line.mated === "b") return MATE_CP;
    return line.cp != null ? line.cp : 0;
  }
  if (line.mate != null) return mateToCp(line.mate);
  if (line.cp != null) return line.cp;
  return null;
}

/* Win probability from White's point of view, 0..100. This is a logistic fit,
   not a tablebase result. */
export function winProbability(cp) {
  if (cp == null) return 50;
  if (cp >= MATE_CP - 1000) return 100;
  if (cp <= -MATE_CP + 1000) return 0;
  const clamped = Math.max(-1500, Math.min(1500, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamped)) - 1);
}

export function winProbabilityFor(line, color) {
  const cp = scoreCp(line);
  if (cp == null) return 50;
  const w = winProbability(cp);
  return color === "b" ? 100 - w : w;
}

export function formatEval(line, { showMateDistance = true } = {}) {
  if (!line) return "—";
  if (line.mate != null) {
    if (line.mate === 0) return "#";
    const sign = line.mate > 0 ? "+" : "−";
    return showMateDistance ? `${sign}M${Math.abs(line.mate)}` : sign === "+" ? "+#" : "−#";
  }
  if (line.cp == null) return "—";
  const pawns = line.cp / 100;
  return `${pawns > 0 ? "+" : pawns < 0 ? "−" : ""}${Math.abs(pawns).toFixed(2)}`;
}

export function evalBarPercent(line) {
  if (!line) return 50;
  if (line.mate != null && line.mate !== 0) return line.mate > 0 ? 100 : 0;
  /* A mated position (mate 0) is decided by the signed score, not by the sign of
     a zero distance. */
  const cp = scoreCp(line);
  if (cp == null) return 50;
  if (Math.abs(cp) >= MATE_CP) return cp > 0 ? 100 : 0;
  return Math.max(2, Math.min(98, winProbability(cp)));
}

/* Classifies one played move.
 *
 * `before`  best line in the position before the move (White POV)
 * `after`   best line in the position after the move (White POV)
 * `mover`   "w" | "b"
 * `legal`   number of legal moves available before the move
 * `book`    boolean, metadata only — an opening-book hit never hides an error
 *
 * Returns { label, loss, forced, book, deliveredMate?, missedMate? }. */
export function classifyMove({ before, after, mover = "w", legal = 99, book = false, thresholds = THRESHOLDS } = {}) {
  const sign = mover === "b" ? -1 : 1;
  const toMover = (line) => {
    const cp = scoreCp(line);
    return cp == null ? null : cp * sign;
  };
  const beforeMover = toMover(before);
  const afterMover = toMover(after);
  const forced = legal === 1;
  const mateForMoverBefore = before && before.mate != null && before.mate * sign > 0;
  /* A mated mover (`mate: 0` with the mover to move, or a negative mate) has
     lost the game whatever the centipawn value says. */
  const mateAgainstBefore = before && before.mate != null
    && (before.mate * sign < 0 || (before.mate === 0 && before.mated === mover));
  /* `mate: 0` means the side to move in that position is already mated. After
     the mover's move that side is the opponent, so mate 0 is a mate the mover
     delivered — it is the end of the scale for that side, not its absence. */
  const mateDelivered = !!after && after.mate === 0 && (!after.mated || after.mated !== mover);
  const mateForMoverAfter = !!after && after.mate != null
    && (after.mate * sign > 0 || after.mate === 0);

  if (forced) return { label: "forced", loss: 0, forced: true, book };
  if (mateAgainstBefore) return { label: "lost", loss: 0, forced: false, book };
  if (mateDelivered) {
    return { label: book ? "book" : "best", loss: 0, forced: false, book, deliveredMate: true };
  }
  if (beforeMover == null || afterMover == null) {
    return { label: book ? "book" : "good", loss: null, forced: false, book };
  }
  if (mateForMoverBefore && !mateForMoverAfter) {
    return { label: "blunder", loss: MATE_CP, forced: false, book, missedMate: true };
  }
  const loss = Math.max(0, beforeMover - afterMover);
  if (loss === 0) {
    return { label: book ? "book" : "best", loss: 0, forced: false, book };
  }
  if (loss <= thresholds.excellent) return { label: "excellent", loss, forced: false, book };
  if (loss < thresholds.inaccuracy) return { label: "good", loss, forced: false, book };
  if (loss < thresholds.mistake) return { label: "inaccuracy", loss, forced: false, book };
  if (loss < thresholds.blunder) return { label: "mistake", loss, forced: false, book };
  return { label: "blunder", loss, forced: false, book };
}

/* Estimated accuracy for one side from the win-probability drop of each move.
   The label "estimated" is intentional: this is a model, not a measurement of
   the player's true strength. */
export function estimateAccuracy(losses) {
  const usable = losses.filter((l) => Number.isFinite(l) && l >= 0);
  if (!usable.length) return null;
  const mean = usable.reduce((a, b) => a + b, 0) / usable.length;
  const accuracy = 100 * (1 - mean / 100) * 0.985 + 1.5; // keeps 0/100 losses finite
  return Math.max(0, Math.min(100, Number(accuracy.toFixed(1))));
}

/* Win-probability drop in percentage points, used for the accuracy estimate
   and the evaluation graph. */
export function winLoss(before, after, mover) {
  const b = winProbabilityFor(before, mover);
  const a = winProbabilityFor(after, mover);
  return Math.max(0, b - a);
}

/* Material balance in centipedes, derived from the board (not from the PV). */
export function materialBalance(pieces, values = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 }) {
  let total = 0;
  for (const [, ch] of pieces) {
    const type = ch.toLowerCase();
    const v = values[type] || 0;
    total += ch === ch.toUpperCase() ? v : -v;
  }
  return total;
}

/* Static breakdown, clamped 0..100, each row flagged as an estimate. */
export function describeScore(line) {
  const cp = scoreCp(line);
  if (cp == null) return "unknown";
  if (Math.abs(cp) >= MATE_CP - 1000) return cp > 0 ? "mate-white" : "mate-black";
  if (Math.abs(cp) < 30) return "equal";
  if (Math.abs(cp) < 100) return cp > 0 ? "slightly-white" : "slightly-black";
  if (Math.abs(cp) < 250) return cp > 0 ? "white-better" : "black-better";
  return cp > 0 ? "white-winning" : "black-winning";
}
