# Test report — 2.1.2

Date: 15 December 2026. Everything below was run on the delivered tree.

## How the checks run

- `tests/index.html` loads `tests/suite.js` in a real browser; no build step, no
  backend. Serve the project root over HTTP and open the page. Filter a group
  with `?only=<text>`, for example `?only=2.1.2`.
- The engine tests load the bundled Stockfish WASM build and speak UCI to it, so
  they cover the worker, the handshake, queueing, stop and recovery behaviour.
  The lifecycle, fallback and stability groups drive `EngineManager` through a
  controllable mock worker instead, with short startup and search budgets, so
  timeouts and crash loops are covered in milliseconds rather than minutes.
- The 2.1.1 and 2.1.2 UI tests drive the real app in an iframe and replace
  `engine.search` with a queue the test holds open, so pause, stop and restart
  are exercised on the real PGN controller instead of a mock of it. In 2.1.2 the
  stop stub settles asynchronously (150 ms after `stopCurrent`), mirroring a
  real engine that answers `stop` with its bestmove some time later.
- `node tools/verify-licenses.mjs` checks that every declared license text
  exists and is not empty.

## Result

```
RESULT: PASS — 131/131 passed (66187ms)
```

Groups (browser, Chromium, 1440x900): the classic rules/fen/pgn/eval groups,
the engine mock groups (engine, engine-lifecycle, engine-fallback,
engine-stability, engine-progress), the three real-engine lifecycle tests,
datasets, storage, i18n and the UI groups, plus the 2.1 / 2.1.1 / 2.1.2
regression groups. No page errors, no console errors, no failed requests.

`node tools/verify-licenses.mjs`:

```
license check: 3 referenced license file(s) verified, 3 on disk, no broken references
```

## The engine stability group (2.1.2 release lock)

Nine tests on a controllable mock worker, each asserting the *state after* a
session ends as well as the result handed to the caller:

- Failed startup (auto: full then lite): the init promise rejects once with a
  clear reason, both workers are terminated, the progress channel is closed and
  no startup/restart timer is left armed; a later `init()` boots a clean
  session.
- `quit()` while loading: the pending init settles with `quit`, the worker is
  terminated, the port released, the state idle.
- Auto, full crashes mid-search: the same request (same depth, MultiPV and
  movetime) runs exactly once on lite and resolves with lite's bestmove and no
  error; the crashed worker is gone and `fallbackToLite` is recorded.
- Requests queued behind that crash are served by lite, in order.
- Explicit "full": a crash is reported to the caller and the session restarts
  on full — no silent downgrade — and searches work again afterwards.
- Lite crash loop: three restarts are allowed, the fourth crash ends in the
  terminal `error` state with a clear reason, the running search reports the
  crash and the queued one is drained instead of hanging.
- Hard search timeout: `stop` is sent at the budget, the request settles inside
  the grace window with `"Engine stopped responding"`, and the session fails
  over to lite.
- A finished search's grace timer cannot fire into the next search: past the old
  window nothing restarts and the next request answers normally.
- A switch closes the progress channel and drops the old worker's late progress
  event.

The lifecycle tests were rewritten for the lazy contract: `setEngine()` spawns
nothing (asserted per iteration of a six-way switch), and the first
`init()`/analysis after the switch is what boots the new build. The UI test now
asserts the same for the real app: a switch leaves the chip idle with no
download, the first `ensureEngine()` shows the lite download and hides it when
ready, and no stale "100%" survives the next switch.

## Release-lock browser checks (2.1.2)

- The app at `/` was rendered at 390, 768 and 1440 px: no page errors, no console
  errors, no failed requests, no horizontal overflow, no clipped or overlapping
  text, no low-contrast text. Only advisory finding: 17 labels under 12 px on
  the phone (the existing 10 px move-control captions).
- Boot makes no engine request: the chip reads "engine not loaded" until an
  analysis starts.
- The bundled WASM is served as `Content-Type: application/wasm`.
- Subpath deployment (GitHub Pages project site): a copy of the tree under
  `/subpath/index.html` boots with zero errors, and the real-lite test
  ("a switch mid-session still yields a working engine") passes there in
  1683 ms, so worker script, module URLs and the wasm path all resolve
  relative to the page.

## The 2.1.2 regression group

- Delivered mate: `mate 0` after the mover's move classifies as "best" with
  zero loss and the `deliveredMate` flag, for both colours, including the bare
  line whose mated-side label was lost.
- Missed mate: mate in 1 thrown away classifies as a blunder with the full mate
  distance as the loss and the `missedMate` flag; keeping the mate going is
  neither.
- Evaluation graph: a mating final position recorded without its mated-side
  label (the centipawn sentinel even pointing the wrong way) is pinned to the
  terminal value by reading the checkmate out of the FEN; the SVG path reaches
  the matching edge.
- Hash: `SEARCH_LIMITS.hash.max` equals the largest `HASH_OPTIONS` entry, a
  stored 1024 MB clamps to 256, and the settings dialog offers exactly the
  ladder. A chosen size is stored and flows into the search config.
- Pause with an asynchronous engine stop: `paused` and "pausing" engage at
  once, the run enters "paused" only when the engine confirms, exactly one stop
  request is sent, finished positions are kept, the interrupted one is not
  claimed, and resume re-searches it and runs to "done" with every position
  evaluated.
- Resume during "pausing": the pause is cleared at once, the late stop result
  is not mistaken for a user stop, and the same run completes without a second
  start or a second stop request.
- Engine error during a pause: the run surfaces as "error", the pause does not
  stick, and no partial result is claimed as real.
- Puzzle retry: a retry replays the same puzzle and keeps the Daily identity and
  badge; a new puzzle clears both, and an ordinary retry stays ordinary.

## The 2.1.1 regression group

- Search limits: the panel control wins over the saved setting, stored strings
  are read, and out-of-range depth, movetime, MultiPV and hash are clamped.
- Daily puzzle: same calendar day → same id, a reordered dataset cannot change
  the pick, the pick rotates between days, an empty dataset returns nothing.
- Settings dialog changes depth to 18, MultiPV to 2 and movetime to 2000: the
  values are stored and the Analysis depth control, the PGN depth control and
  the line-count control all show them.
- Analysis sends depth 18, MultiPV 2 and movetime 2000 to the engine.
- PGN pause: the paused state is only shown once the engine stopped, no paused
  search is reported as finished, resume retries the interrupted position (same
  search id), the seven positions are each evaluated exactly once, six moves are
  classified and nothing is left `partial`.
- PGN stop: cancels at once, keeps the finished position, the next run starts at
  the first incomplete position and all five positions end up evaluated.
- Settings persist across a reload; unreadable storage falls back to the default
  depth and a stored 999 is clamped to 26 before it reaches the engine.
- Restore defaults resets the stored values and both panel controls.
- MultiPV 2 renders exactly two numbered variations in the real engine.
- Every `licenses/*.txt` referenced by THIRD-PARTY.md exists over HTTP with a
  non-empty body, and the four bundled components are still declared.

## App checks

- Layout at 390 / 768 / 1440 px: no horizontal overflow, no clipped text, no
  overlapping text, no low-contrast text; zero page errors, console errors and
  failed requests. Advisory only: 17 labels on the phone render below 12px
  (pre-existing compact labels in the panel header).
- The Analysis panel shows depth 10–26 and lines 1–5 after the change, the same
  ranges the Settings dialog offers.
- The engine badge reached "engine ready" and a real search returned two numbered
  variations for MultiPV 2 (see the suite's `2.1.1` group).

## Environment

- Linux, Node 24.23.0 (syntax checks and the license script only), headless
  Chromium (the built-in browser check) at 1440x900 for the suite, and
  390x844 / 768x1024 / 1440x900 for the layout checks.
- The tree is served from the project root by a plain static server
  (`python3 -m http.server 3000`), the same way the site is deployed; no build
  step runs.
- No CI runner is configured; run the suite manually before publishing.

## Not run

- No build or type check exists to run: the project has no bundler, no
  `package.json` and no TypeScript, so the browser suite is the only test entry
  point. `node --check` on every changed module was used as a syntax gate.
- Leaving the PGN tab mid-run is implemented (`deactivate` cancels the run) but
  is not driven by an automated test.
- The optional remote tablebase path needs network access and was not exercised;
  it is disabled by default.
- The suite was not run in Firefox or Safari.

## Manual verification required

None for the fixes themselves: every fixed behaviour has an automated test in
the `2.1.1` group. One of them, the depth control after a reload, failed on its
first run and exposed a real gap (the Analysis depth select stopped at 18 while
Settings offered 26); the range is now identical and the test passes. A human
should still open the site once on the target host (steps in
DEPLOYMENT-GUIDE.md, "Checks after deploying").
