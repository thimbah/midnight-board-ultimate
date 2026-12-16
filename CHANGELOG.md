# Changelog

## Unreleased — Verified on-demand Stockfish loading

- **Lite is the default engine.** The app and `EngineManager` now start with
  the single-threaded Stockfish 19 Lite build (~1.8 MB). Full (~95 MB) is
  opt-in in Settings and is never downloaded automatically; stored legacy
  `"auto"` choices migrate to lite.
- **Verified CDN + Cache Storage loader.** New `engine-assets.js` and
  `engine-loader.js`: pinned `stockfish@19.0.2` files with exact byte sizes
  and SHA-256 digests, jsDelivr HTTPS CDN first with same-origin fallback,
  streaming progress with speed/ETA, size and hash rejection of corrupt
  responses, cache writes only after full verification, cache-first reuse that
  works offline, deduplicated concurrent loads, `AbortSignal` cancellation,
  and pruning of obsolete `midnight-engine-*` caches without touching the app
  cache, localStorage or saved positions.
- **Worker and service worker hardening.** Verified bytes reach the Web Worker
  as Blob URLs (worker hash carries wasm + script URLs), so the worker never
  fetches an unverified copy; Blob URLs are revoked after `readyok` to free
  memory. `sw.js` serves verified engine cache entries cache-first, never
  caches raw engine network responses, and caches same-origin app files
  network-first for offline reload.
- **Download progress and cancel.** Progress shows downloading, SHA-256
  verification, cache-hit, and initialization phases with a real progress
  fill; `#engineProgressCancel` is wired to `EngineManager.cancelInit()` and
  returns to idle without an error banner. Network/download and integrity
  failures show distinct bilingual messages.

## 2.1.2 — Final verification & polish

### Engine lifecycle: release lock

- **Failed startup leaked the session.** `_failInit`'s final path rejected the
  caller but never terminated the worker or closed the progress `MessagePort`,
  so a full build that failed to start (or lite after it) left a dead worker
  and an open channel behind. The final path now settles the init promise, the
  active search and every queued request exactly once, terminates the worker,
  closes the port, clears the timers and only then reports `error`.
- **A full crash during analysis was reported as an error.** In auto mode the
  build is chosen as "the best one that runs", but a worker that died after
  `readyok` simply failed the search and restarted full. The interrupted
  request — its original depth, MultiPV and movetime — is now carried to lite
  and re-run exactly once; an explicit "full" choice still reports the error
  instead of downgrading silently.
- **The restart budget could never be spent.** Every successful handshake reset
  the counter, so a build that booted and crashed in a loop restarted forever.
  It is now reset only by a completed search or a user-requested start, and a
  crash loop ends in the terminal `error` state with a clear reason.
- **The hard-timeout grace timer was unowned.** The 3 s timer that waits for
  `bestmove` after `stop` was an anonymous `setTimeout` that outlived its
  search. It is stored on the search context and cleared when the search
  finishes, fails, is cancelled or the session is torn down, so it can never
  fire into a later search.
- **A send failure could re-enter the session.** `_send` reports a broken
  worker synchronously; `_pump` now stops before `position`/`go` if the teardown
  already replaced the active search.
- **Engine switches downloaded 95 MB unasked.** `setEngine` tore the session
  down and then booted the new build on the next tick, even with no analysis
  running. It now only records the choice and keeps the engine idle; the first
  `ensureEngine()`/analysis boots the new build. A restart that was already
  pending is cancelled, and a stale init promise is never reused.
- **A stale `ensureEngine` promise survived a terminal error.** The cached
  promise is dropped when the session is no longer ready, the early failure
  path no longer resolves a new boot, and a switch during the boot does not
  leave the old promise cached.
- **Progress numbers survived the box.** Hiding the download box now clears the
  percentage and meta text, so the next session cannot flash a stale 100%.
- **Chrome 109 compatibility.** The two `color-mix()` backgrounds (top bar,
  variation preview) now start from fixed token values (`--chrome-bg`,
  `--gold-wash`) and upgrade through `@supports`; nothing else in the stylesheets
  needs a feature newer than Chrome 109.

### PGN analysis: pause/resume edge cases

- Resuming during "pausing" (the stop request is still in flight) now clears the
  `interrupted` flag, so the engine's late stopped result can never be mistaken
  for a user stop: the run continues where it was instead of unwinding.
- A stopped result whose pause was released while the search was shutting down
  simply re-searches its position, instead of ending the run with "stopped".
- An engine error while paused or pausing now clears the pause state and its
  waiters with the error banner, so the controls can never stick on "paused"
  after a dead run.

### Game review classification

- A delivered mate (`mate 0` after the mover's move) is flagged `deliveredMate`
  with zero loss and verdict "best", including the case where the mated-side
  label was lost and only the bare mate-0 line survives.
- A missed mate is flagged `missedMate` and scored as a blunder with the full
  mate distance as the loss, for both colours.

### Evaluation graph

- `graphPoints` reads a delivered mate out of the position's FEN when the
  recorded line lost its mated-side label, so the curve pins to the terminal
  value (0 or 100) even when the centipawn sentinel points the wrong way.

### Settings: Hash memory

- The Hash select is rebuilt from `HASH_OPTIONS` — the same list that backs
  `SEARCH_LIMITS.hash` and the value sent to the engine — so the clamp, the
  dialog and the engine can no longer disagree. A stored value outside the
  ladder (say a stale 1024) is clamped to the largest offered option.

### Puzzle trainer

- The level filter's rating ranges were mapped through a vocabulary the select
  does not use (`easy/normal/hard` compared against `"all"`), so with the
  default level the candidate list came back empty and the "new puzzle" button
  silently did nothing. The ranges now match the select's actual values
  (`easy/medium/hard/expert/any`), and every bucket is populated in the bundled
  dataset.

### Tests

- New regression group `2.1.2` (9 tests) covering every fix above, with an
  asynchronous stop stub whose `stopCurrent` settles the pending search on a
  delay, mirroring a real engine's late bestmove.
- Full suite: 96/96 passed.

## 2.1.1 — Final critical bug fixes

### PGN analysis: pause, resume and cancel

- Pause stops the running search for real (`engine.stopCurrent`) and parks the
  run; the paused state is only entered once the engine has actually stopped.
- Resume retries the interrupted position and continues; positions already
  evaluated are neither skipped nor searched twice, and a search that was
  stopped keeps its partial line marked `partial`, never as a finished result.
- Starting a new analysis now cancels the search an older run left in flight, so
  the first position of the new run is not queued behind it.
- Releasing pause while the search is still shutting down returns the controls
  to "analysing" instead of leaving them on "paused".

### Evaluation and review

- Checkmate (`mate 0`) is classified as a terminal position, not as a huge
  centipawn score: mate in N keeps its sign, and a mated side is never reported
  as having "missed" a better line.
- The evaluation graph treats a mating line as a fixed extreme instead of
  dividing by zero.

### Daily puzzle

- The daily puzzle is chosen from the dataset sorted by puzzle id, so starting a
  normal puzzle, reloading or reordering the dataset cannot change today's id.

### Settings: one configuration for every search

- New MultiPV setting in Settings › engine (1–5); the Analysis panel's line
  count follows it.
- `assets/js/search-settings.js` resolves every search request — Analysis and
  PGN — from panel control → saved setting → safe default, and clamps depth
  (10–26), movetime (0–30000 ms), MultiPV (1–5) and hash (16–1024 MB).
- PGN review now honours the configured depth, MultiPV count and movetime
  instead of a hardcoded depth 12 / MultiPV 1 and no time limit.
- Settings are sanitised at load: a corrupted or out-of-range stored value is
  clamped (or replaced by the default) instead of reaching the UCI stream, and
  the depth controls in Analysis and PGN offer the same 10–26 range as Settings.

### Licensing

- `licenses/BSD-2-Clause.txt` added; every component in THIRD-PARTY.md now names
  its license text file.
- `node tools/verify-licenses.mjs` fails on a missing or empty license file or a
  broken reference; the browser suite checks the same files over HTTP.

## 2.1.0 — Critical stability and completion release

### Engine

- UCI handshake is a real state machine (`assets/js/engine-manager.js`): `uci` →
  `uciok` → `Hash`/`Threads` → `isready` → `readyok`. Options are never sent
  before `uciok`, and a stray `readyok` cannot settle startup.
- The search watchdog keys on progress (depth and node count sampled every 2 s,
  20 s without progress = stall) instead of 15 s of silence, so long middlegame
  searches are no longer killed as hangs.
- `setoption` is deferred until no search is running and applied before the next
  `go`; `MultiPV` is set per search.

### Analysis

- Moves, undo and redo now invalidate the running search immediately: the token
  is bumped and the engine stopped, so stale lines cannot be published.
- Clicking a principal-variation move opens a detached preview on a scratch
  board instead of playing the line into the real game; "Return to game"
  restores the live position. The clicked line is used, not always line 1.
- Settings gained a validated search time limit and engine hash size, with
  persistence and "Restore defaults"; MultiPV and depth stay on the panel.

### Puzzles

- Fixed the Lichess setup-move convention: the opponent's `moves[0]` is applied
  before play, so the player's first move, hints, alternatives and opponent
  replies all line up. The board orients to the player, not to the FEN.
- The daily puzzle is picked from the whole dataset with a day seed and stored
  per calendar day, so filters no longer change it.
- Revealing the solution no longer records a failed attempt.
- Accuracy no longer becomes `NaN` once a puzzle history exists (totals are
  summed as numbers).

### PGN

- A paused search no longer stores its partial line as a finished evaluation;
  partial lines are marked and re-analysed on resume, and excluded from
  classification.
- Imported comments (`{…}` and `;`), NAGs (`$n`) and variations (`(…)`) are
  preserved per ply and written back on export, instead of being stripped.
- Leaving the PGN tab cancels the analysis and releases the engine.
- Terminal positions keep their mate/draw meaning (`mate: 0` with a signed
  score) instead of being flattened to a centipawn value.

### Evaluation and openings

- `scoreCp`, `evalBarPercent` and the evaluation graph handle a mated side to
  move correctly instead of treating `mate: 0` as equality.
- The opening explorer attaches the start position's explorer rows and dedupes
  continuations, so suggestions exist from move one.

### Packaging

- English-first README with deployment notes; added `DEPLOYMENT-GUIDE.md`,
  `ARCHITECTURE.md`, `TEST-REPORT.md` and this changelog.
- Test suite extended with a `2.1` regression group (puzzle convention, opening
  start position, PGN annotation round trip, mate-0 scoring).

## 2.0.0

Browser-only chess workspace: Stockfish 19 lite WASM, analysis board and editor,
10,800 Lichess puzzles, 3,865 openings, PGN review, saved positions, Arabic and
English UI, local storage only.
