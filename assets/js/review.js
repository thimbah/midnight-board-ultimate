/* Pure review pipeline: no DOM, no engine. Given one evaluation per position
 * (White's point of view) it produces per-move records, an estimated accuracy
 * for both players, the evaluation graph and an annotated PGN export.
 *
 * Kept separate from the controller so the logic can be tested directly and
 * so a failed render can never lose the analysed data. */
import { Chess, START_FEN, positionKey } from "./chess-service.js";
import { classifyMove, winLoss, winProbabilityFor, estimateAccuracy, scoreCp, MATE_CP, THRESHOLDS } from "./evaluation.js";

/* Positions for every ply, from the game's own starting position. */
export function buildPositions(startFen, moves) {
  const positions = [];
  const game = new Chess(startFen);
  positions.push({ fen: game.fen(), key: positionKey(game) });
  for (const move of moves) {
    let applied = null;
    try { applied = game.move(move.san); } catch (err) { applied = null; }
    if (!applied) break;
    positions.push({ fen: game.fen(), key: positionKey(game) });
  }
  return positions;
}

export function legalCountAt(fen) {
  try {
    return new Chess(fen).moves().length;
  } catch (err) {
    return 0;
  }
}

/* evals[i] is the best line in positions[i] (White POV) or null when the
   position could not be analysed. Records that lack an evaluation are marked
   `unanalysed` instead of being guessed. */
export function classifyRecords({ startFen = START_FEN, moves, positions, evals, bookSequences, thresholds = THRESHOLDS }) {
  const records = [];
  const book = bookSequences instanceof Set ? bookSequences : new Set(bookSequences || []);
  let uciPrefix = [];
  for (let i = 0; i < moves.length; i++) {
    const move = moves[i];
    const before = evals[i] && !evals[i].partial ? evals[i] : null;
    const after = evals[i + 1] && !evals[i + 1].partial ? evals[i + 1] : null;
    uciPrefix = uciPrefix.concat(`${move.from}${move.to}${move.promotion || ""}`);
    const isBook = book.has(uciPrefix.join(" "));
    const legal = positions && positions[i] ? legalCountAt(positions[i].fen) : 0;
    if (!before || !after) {
      records.push({
        ply: i + 1,
        san: move.san,
        from: move.from,
        to: move.to,
        color: move.color,
        label: "unanalysed",
        loss: null,
        evalBefore: before,
        evalAfter: after,
        bestBefore: before ? before.bestmove : null,
        book: isBook,
        forced: false
      });
      continue;
    }
    const verdict = classifyMove({ before, after, mover: move.color, legal, book: isBook, thresholds });
    records.push({
      ply: i + 1,
      san: move.san,
      from: move.from,
      to: move.to,
      color: move.color,
      label: verdict.label,
      loss: verdict.loss,
      missedMate: Boolean(verdict.missedMate),
      deliveredMate: Boolean(verdict.deliveredMate),
      evalBefore: before,
      evalAfter: after,
      bestBefore: before.bestmove,
      book: isBook,
      forced: verdict.forced
    });
  }
  const accuracy = accuracyFor(records);
  return { records, accuracy, summary: summarize(records), moments: keyMoments(records) };
}

export function accuracyFor(records) {
  const side = (color) => estimateAccuracy(
    records
      .filter((r) => r.color === color && r.evalBefore && r.evalAfter && r.label !== "forced" && r.label !== "lost")
      .map((r) => winLoss(r.evalBefore, r.evalAfter, color))
  );
  return { white: side("w"), black: side("b") };
}

export function summarize(records) {
  const labels = ["best", "excellent", "good", "book", "inaccuracy", "mistake", "blunder", "forced", "lost", "unanalysed"];
  const out = { total: records.length, white: {}, black: {} };
  for (const color of ["white", "black"]) {
    const set = records.filter((r) => r.color === (color === "white" ? "w" : "b"));
    out[color] = Object.fromEntries(labels.map((label) => [label, set.filter((r) => r.label === label).length]));
    out[color].count = set.length;
  }
  return out;
}

export function keyMoments(records, limit = 6) {
  const severity = { blunder: 3, mistake: 2, inaccuracy: 1 };
  return records
    .filter((r) => severity[r.label] || r.missedMate)
    .sort((a, b) => (b.missedMate ? 1 : 0) - (a.missedMate ? 1 : 0) || (severity[b.label] || 0) - (severity[a.label] || 0) || (b.loss || 0) - (a.loss || 0))
    .slice(0, limit)
    .map((r) => ({
      ply: r.ply,
      san: r.san,
      color: r.color,
      label: r.label,
      missedMate: r.missedMate,
      loss: r.loss
    }));
}

/* Sequence of {ply, san, city} points for the evaluation graph. Y is White's
   win probability in percent; mate scores are clamped so the curve stays in
   the box. */
export function graphPoints(positions, evals) {
  const points = [];
  for (let i = 0; i < positions.length; i++) {
    let line = evals[i];
    let y = 50;
    if (line && line.mate === 0 && line.mated == null) {
      /* A `mate: 0` line that lost its mated-side label is resolved from the
         board itself — the FEN is authoritative, never a centipawn sentinel.
         Without this the final position of a delivered mate would read as a
         plain 50% node and the graph would show a live, undecided game. */
      try {
        const finalGame = new Chess(positions[i].fen);
        if (finalGame.isCheckmate()) line = { ...line, mated: finalGame.turn() };
      } catch (err) { /* keep the raw line */ }
    }
    if (line && line.mate === 0 && (line.mated === "w" || line.mated === "b")) {
      /* The game is over: pin the curve to the terminal value instead of the
         3–97 clamp, which is for live mate-in-N evaluations. */
      y = line.mated === "w" ? 0 : 100;
    } else if (line) {
      /* Mate scores go through the same White-POV scale as centipawns: a
         delivered mate (`mate: 0` for the side to move, i.e. Black mated by
         White) must read as a White win, not as `line.mate > 0` suggests. */
      y = Math.max(3, Math.min(97, winProbabilityFor(line, "w")));
    }
    points.push({ ply: i, y });
  }
  return points;
}

/* SVG path for the graph, padded into a 600×160 viewBox. */
export function graphPath(points, width = 600, height = 160, pad = 6) {
  if (!points.length) return "";
  const step = points.length > 1 ? (width - pad * 2) / (points.length - 1) : 0;
  return points
    .map((p, i) => `${i === 0 ? "M" : "L"}${(pad + i * step).toFixed(2)},${(height - pad - (p.y / 100) * (height - pad * 2)).toFixed(2)}`)
    .join(" ");
}

/* Annotated PGN: keeps the imported headers plus the source comments, NAGs and
   variations, then adds the review's own NAGs and eval comments. */
export function exportAnnotatedPgn({ headers = {}, moves = [], records = [], startFen = START_FEN, annotations = null }) {
  const head = { ...headers };
  if (startFen && startFen !== START_FEN) {
    head.FEN = startFen;
    head.SetUp = "1";
  } else {
    delete head.FEN;
    delete head.SetUp;
  }
  const nag = { inaccuracy: "$6", mistake: "$2", blunder: "$4", best: "$1" };
  const fields = startFen.split(" ");
  let moveNo = Number(fields[5] || "1") || 1;
  let whiteToMove = (fields[1] || "w") === "w";
  const out = [];
  const kept = annotations && annotations.byPly ? annotations.byPly : {};
  if (annotations && annotations.start && annotations.start.comments && annotations.start.comments.length) {
    out.push(annotations.start.comments.map((text) => `{${text}}`).join(" "));
  }
  moves.forEach((move, index) => {
    const record = records[index];
    if (whiteToMove) out.push(`${moveNo}.`);
    else if (out.length === 0) out.push(`${moveNo}...`);
    const comment = [];
    if (record && record.label && record.evalAfter) {
      const evalText = record.evalAfter.mate != null
        ? `#${record.evalAfter.mate}`
        : ((scoreCp(record.evalAfter) || 0) / 100).toFixed(2);
      comment.push(`[%eval ${evalText}]`);
    }
    const source = kept[index] || null;
    let token = move.san;
    if (source && source.variations && source.variations.length) {
      token += " " + source.variations.map((text) => `(${text})`).join(" ");
    }
    const sourceNags = source && source.nags ? source.nags : [];
    if (sourceNags.length) token += " " + sourceNags.join(" ");
    if (source && source.comments && source.comments.length) {
      token += " " + source.comments.map((text) => `{${text}}`).join(" ");
    }
    if (record && nag[record.label] && !sourceNags.includes(nag[record.label])) {
      token += " " + nag[record.label];
    }
    if (comment.length) token += ` {${comment.join(" ")}}`;
    out.push(token);
    if (whiteToMove) {
      whiteToMove = false;
    } else {
      moveNo += 1;
      whiteToMove = true;
    }
  });
  const result = head.Result || "*";
  const headerText = Object.keys(head)
    .filter((key) => head[key] != null && head[key] !== "")
    .map((key) => `[${key} "${String(head[key]).replace(/"/g, "'")}"]`)
    .join("\n");
  return `${headerText ? headerText + "\n\n" : ""}${out.join(" ")} ${result}`.trim();
}

export { MATE_CP };
