#!/usr/bin/env python3
"""Extracts a stratified, popularity-ranked puzzle set from the Lichess
puzzle database dump. Output: data/puzzles/puzzles.json (CC0 data)."""
import csv, io, json, sys, heapq
import zstandard as zstd

SRC = sys.argv[1] if len(sys.argv) > 1 else "/tmp/dl/puzzles.csv.zst"
OUT = sys.argv[2] if len(sys.argv) > 2 else "data/puzzles/puzzles.json"
PER_BAND = int(sys.argv[3]) if len(sys.argv) > 3 else 900

bands = {}  # band_index -> heap of (popularity, id, record)
MIN_POP, MIN_PLAYS = 70, 400

dctx = zstd.ZstdDecompressor()
with open(SRC, "rb") as fh, dctx.stream_reader(fh) as reader:
    text = io.TextIOWrapper(reader, encoding="utf-8", newline="")
    rows = csv.reader(text)
    header = next(rows)
    idx = {name: i for i, name in enumerate(header)}
    for row in rows:
        try:
            pid = row[idx["PuzzleId"]]
            fen = row[idx["FEN"]]
            moves = row[idx["Moves"]].split()
            rating = int(row[idx["Rating"]])
            pop = int(row[idx["Popularity"]])
            plays = int(row[idx["NbPlays"]])
        except (ValueError, KeyError, IndexError):
            continue
        if pop < MIN_POP or plays < MIN_PLAYS:
            continue
        if len(moves) < 2 or len(moves) % 2 != 0:
            continue
        solution = moves[1:]
        if len(solution) > 9:
            continue
        band = max(0, min(11, (rating - 600) // 200))
        rec = {
            "id": pid,
            "fen": fen,
            "moves": moves,
            "rating": rating,
            "themes": row[idx["Themes"]].split(),
            "url": row[idx["GameUrl"]],
            "pop": pop,
        }
        bucket = bands.setdefault(band, [])
        item = (pop, pid, rec)
        if len(bucket) < PER_BAND:
            heapq.heappush(bucket, item)
        elif item[:2] > bucket[0][:2]:
            heapq.heapreplace(bucket, item)

records = []
for band in sorted(bands):
    records.extend(rec for _, _, rec in bands[band])
records.sort(key=lambda r: r["id"])

themes = {}
for rec in records:
    for t in rec["themes"]:
        themes[t] = themes.get(t, 0) + 1

payload = {
    "source": "https://database.lichess.org/#puzzles (CC0)",
    "count": len(records),
    "themes": dict(sorted(themes.items(), key=lambda kv: -kv[1])),
    "puzzles": records,
}
with open(OUT, "w", encoding="utf-8") as out:
    json.dump(payload, out, ensure_ascii=False, separators=(",", ":"))
print("bands", {b: len(v) for b, v in sorted(bands.items())})
print("total", len(records), "themes", len(themes))
