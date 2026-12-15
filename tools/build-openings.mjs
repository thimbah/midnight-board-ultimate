// Builds data/openings/openings.json from the Lichess chess-openings TSV set.
// Usage: node tools/build-openings.mjs <dir-with-a.tsv..e.tsv>
import { readFileSync, writeFileSync } from "node:fs";
import { Chess } from "/tmp/dl/chess.mjs";

const dir = process.argv[2] || "/tmp/dl";
const openings = [];
const bySeq = new Map(); // "e2e4 d7d5" -> { n, e }

const keyOf = (chess) => {
  const f = chess.fen().split(" ");
  return f[0] + " " + f[1];
};

for (const letter of ["a", "b", "c", "d", "e"]) {
  const text = readFileSync(`${dir}/open-${letter}.tsv`, "utf8");
  const lines = text.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const [eco, name, pgn] = line.split("\t");
    if (!pgn) continue;
    const chess = new Chess();
    const uci = [];
    try {
      const tokens = pgn.replace(/\d+\.(\.\.)?/g, " ").split(/\s+/).filter(Boolean);
      for (const san of tokens) {
        const move = chess.move(san);
        if (!move) throw new Error("illegal " + san);
        uci.push(move.from + move.to + (move.promotion || ""));
      }
    } catch (err) {
      console.error("skip", name, err.message);
      continue;
    }
    openings.push({ e: eco, n: name, m: uci });
    const seq = uci.join(" ");
    if (!bySeq.has(seq)) bySeq.set(seq, { n: name, e: eco });
  }
}

// Explorer: for every position, list the moves played from it, named by the
// shortest opening that reaches the resulting position.
const index = new Map();
for (const opening of openings) {
  const replay = new Chess();
  opening.m.forEach((u, i) => {
    const k = keyOf(replay);
    let list = index.get(k);
    if (!list) { list = new Map(); index.set(k, list); }
    const nextSeq = opening.m.slice(0, i + 1).join(" ");
    const named = bySeq.get(nextSeq);
    const entry = list.get(u);
    if (entry) {
      entry.w += 1;
      if (named && named.n.length < entry.n.length) { entry.n = named.n; entry.e = named.e; }
    } else {
      list.set(u, { u, n: named ? named.n : opening.n, e: named ? named.e : opening.e, w: 1 });
    }
    replay.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  });
}

const explorer = {};
for (const [k, list] of index) {
  if (list.size < 2) continue;
  explorer[k] = [...list.values()]
    .sort((a, b) => b.w - a.w)
    .map((m) => [m.u, m.n, m.e, m.w]);
}

const out = { generated: new Date().toISOString().slice(0, 10), source: "lichess-org/chess-openings (CC0)", openings, explorer };
writeFileSync(new URL("../data/openings/openings.json", import.meta.url), JSON.stringify(out));
console.log("openings", openings.length, "explorer keys", Object.keys(explorer).length,
  "bytes", JSON.stringify(out).length);
