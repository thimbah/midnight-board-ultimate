# Architecture

Midnight Board Ultimate 2.1 is a static, framework-free browser application.
ES modules are loaded directly by the browser; there is no build step. All state
is in memory or in `localStorage`; no request leaves the page unless the user
enables the optional remote tablebase.

## Boot

`index.html` loads `assets/js/app.js`, which owns the shell:

- reads settings (`settings` storage key) and applies them (board coordinates,
  animation, tablebase, engine hash);
- creates `EngineManager` and wires the engine badge. Nothing engine-related is
  fetched at boot: the build starts on the first analysis (`ensureEngine()`),
  and a settings change only records the new choice;
- switches views by tab, importing the heavier controllers on first use
  (`analysis-controller.js`, `puzzle-controller.js`, `pgn-controller.js`,
  `openings-view.js`, `saved-positions.js`).

## Modules (`assets/js/`)

| Module | Responsibility |
| --- | --- |
| `app.js` | shell, settings, routing, engine lifecycle |
| `engine-manager.js` | worker ownership, UCI protocol, search queue |
| `engine-assets.js` | pinned Stockfish 19.0.2 manifest: CDN/local URLs, exact sizes and SHA-256 digests |
| `engine-loader.js` | cache-first verified loader: CDN download, size + SHA-256 check, Cache Storage, cancellation, dedupe |
| `search-settings.js` | resolves and clamps depth, movetime, MultiPV and hash for every search |
| `analysis-controller.js` | live analysis, editor, evaluation panel, shuffle |
| `board-view.js` | board rendering, drag/drop, keyboard navigation |
| `chess-service.js` | rules helpers: FEN validation, SAN/UCI, PGN reader |
| `evaluation.js` | score model, formatting, move classification |
| `review.js` | game review records, accuracy, graph, annotated PGN export |
| `pgn-controller.js` | PGN import, batch analysis, pause/resume, export |
| `puzzle-controller.js` | puzzle trainer, daily puzzle, stats |
| `opening-explorer.js` | opening dataset index and explorer rows |
| `openings-view.js` | openings browser UI |
| `saved-positions.js` | local saved positions |
| `storage-manager.js` | namespaced local storage, export/import |
| `tablebase.js` | optional opt-in Lichess 7-piece tablebase adapter |
| `i18n.js` | Arabic/English dictionaries and direction switching |
| `ui.js` | toasts, announcements, small helpers |
| `pieces.js` | piece art |

## Engine protocol

`engine-manager.js` wraps `assets/workers/stockfish-worker.js`, which loads one
of the single-threaded Stockfish 19 WASM builds. **Lite (~1.8 MB) is the
default**; Full (embedded NNUE net, ~95 MB) is opt-in in Settings and is never
fetched automatically. Loading is lazy: nothing engine-related is requested at
boot or while browsing — only `ensureEngine()` (the first analysis request, or
automatic analysis once enabled) starts a load, and only after the user
explicitly clicks analyze for a position.

`engine-assets.js` pins `stockfish@19.0.2` with exact byte sizes and SHA-256
digests and HTTPS jsDelivr URLs plus same-origin fallbacks. `engine-loader.js`
loads cache-first from the versioned Cache Storage cache
(`midnight-engine-stockfish-19.0.2-v1`), re-verifying every cached hit. On a
miss it tries the CDN, then the local copy, streaming bytes for real progress,
rejecting size/hash mismatches, and writing to Cache Storage only after full
verification (never partial or corrupt files; valid entries are never
replaced). Concurrent loads are deduplicated; an AbortSignal cancels a load
without caching partial data. Old `midnight-engine-*` caches are pruned
without touching the app cache, localStorage or saved positions. Verified bytes
are handed to the worker as Blob URLs (worker hash carries wasm + script URLs),
so the worker never fetches an unverified copy; the Blob URLs are revoked once
`readyok` arrives. `sw.js` serves verified engine cache entries cache-first
without ever caching unverified network engine responses, and caches
same-origin app files network-first for offline reload. `setEngine()` records
the choice and tears the current session down; it never starts a download by
itself. `cancelInit()` aborts an in-flight download/handshake and returns the
engine to idle without an error banner.

- Handshake is a state machine: `uci` → `uciok` → `Hash`/`Threads` options →
  `isready` → `readyok` → ready. Init is settled only by that final `readyok`.
- Exactly one search runs at a time; requests are queued and served in order.
- A watchdog stops a search only when it makes no progress: depth and node
  count are sampled every 2 s and 20 s without either means a stall. Deep
  middlegame searches that merely go quiet are not killed.
- `setoption` is never sent during a search; option changes are queued and
  applied before the next `go`, and `MultiPV` is set per search.
- A search has a hard wall-clock cap (120 s, or four times `movetime` plus 5 s).
  At the cap the engine is sent `stop`, and a grace window waits for the
  `bestmove`; the grace timer belongs to that search and is cleared with it.
- Every way a session can end — startup failure, switch, `quit()`, crash, hard
  timeout, hang — goes through `_teardownWorker`: the active search settles once
  with `stopped: true` and a reason, queued requests are drained with the same
  reason, the worker is terminated and the progress `MessagePort` is closed.
  The UCI handler checks a session generation, so a late message from a dead
  worker is ignored.
- A full build that dies *after* it is ready, in auto mode, is not reported as
  an error: the interrupted request (with its original depth/MultiPV/movetime)
  is re-queued once and runs on lite. An explicit "full" choice reports the
  error instead of downgrading silently.
- A dead worker is restarted up to three times. The budget survives successful
  handshakes and is reset by a completed search or by a user-requested start, so
  a build that keeps crashing ends in a terminal `error` instead of a loop.
- Failed startup leaves nothing behind: the init promise rejects once, the
  active and queued requests settle, the worker is terminated and the port is
  closed before the state becomes `error`.

## Search settings

`search-settings.js` is the only place that decides what limits a search gets.
Priority is panel control → saved setting → safe default, and every value is
clamped before it reaches UCI: depth 10–26, movetime 0–30000 ms, MultiPV 1–5,
hash 16–1024 MB. `app.js` sanitises the stored settings once at load and keeps
the Analysis depth control, the PGN depth control and the line-count control in
step with Settings, so a control never shows a value the engine will not get.
Both `analysis-controller.js` and `pgn-controller.js` resolve their `depth`,
`multipv` and `movetime` through this module.

## Analysis workspace

Every analysis carries a token. A result is rendered only when its token is
still current, and any change to the live position (move, undo, redo, position
load) bumps the token and stops the running search, so a stale line can never be
published.

Principal-variation playback is detached: a click seeds a scratch `Chess`
instance with the analysed FEN, replays the clicked line and renders that,
without touching the game history, undo stack or PGN. "Return to game" restores
the live position. The preview refuses to run when the position has changed
since the analysis (`pvStale`).

Search limits come from settings: depth and MultiPV from the panel, `movetime`
and `Hash` from Settings (validated ranges, persisted, restorable).

## Evaluation model

`evaluation.js` normalises everything to White's point of view: `cp` in
centipawns, `mate` in moves to mate. `mate: 0` marks a position where the side to
move is already mated; its sign then comes from `cp` (±`MATE_CP`), so it is never
compared as a draw. Terminal draws store `{ cp: 0, terminal: "draw" }`.

Move classification compares the mover's score before and after the move and
applies mate-aware thresholds.

## Puzzles

The dataset follows the Lichess convention: the stored FEN is the position
*before* the opponent's setup move, `moves[0]` is the opponent's setup move and
the player's first move is `moves[1]`. `start()` applies the setup move and sets
`step = 1`, so hints, accepted alternatives and the opponent's replies all index
the player's moves.

The daily puzzle is chosen from the whole dataset with a day seed over a stable
id order and remembered under `puzzle.day`, so changing level/theme filters
never changes it. Revealing a solution does not count as an attempt. Stats live
under `puzzle.stats`; accuracy is computed from numeric totals.

## PGN pipeline

`pgnToGame` returns `{ headers, startFen, moves, annotations }`. Each move keeps
SAN, from, to and promotion; `annotations` holds comments, NAGs and variations
keyed by the ply they follow (`byPly`, plus `start` for a comment before move
one). Variations are preserved verbatim, not re-validated: they are rewritten on
export only for the moves that still carry them.

Batch review stores one evaluation per position (`state.evals`). A search that
was stopped leaves a line marked `partial: true`; that position is analysed
again on resume and is excluded from classification. Leaving the tab cancels the
run so a hidden analysis cannot hold the engine. `exportAnnotatedPgn` writes the
preserved annotations back, then adds review NAGs (without duplicating an
imported one) and `[%eval]` comments.

## Openings

`buildIndex()` hashes each opening by FEN key (position plus side to move). The
explorer rows from `data/openings/openings.json` are attached to the matching
opening and deduplicated by UCI move. The start position has no opening line
*before* a move, so its explorer rows are attached explicitly; without that the
explorer had no suggestions from move one.

## Storage keys

`settings`, `savedPositions`, `puzzle.stats`, `puzzle.day`. Writes report
failures (quota, private mode) instead of failing silently.

## Testing

`tests/index.html` runs `tests/suite.js` in the browser. Groups: rules, fen, pgn,
eval, engine, engine-lifecycle, engine-fallback, engine-stability,
engine-progress, engine-lifecycle-real, datasets, storage, i18n, ui, and the
`2.1`, `2.1.1`, `2.1.2` regression groups. A group can be filtered with
`?only=<text>`. `tests/perf.html` measures render timings.
