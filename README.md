# Midnight Board Ultimate 2.1.2

A complete chess workspace that runs entirely in the browser: no server, no
account, no tracking. Stockfish 19 (single-threaded WASM) analyses locally, next
to daily puzzles, an opening book and PGN game review.

The interface ships in Arabic and English (RTL/LTR), dark and light.

## Run it

The deployed app is plain static files and needs no Python, Node, Docker,
database or paid API. Only local development needs a static file server, because
ES modules and the WASM engine cannot load from `file://`.

- XAMPP/WAMP: copy the folder into `htdocs` and open `http://localhost/midnight-board/`.
- Or any static server, for example `php -S localhost:8000` or `npx serve .`.
- Do not double-click `index.html`: the engine will not start.

Deployment for GitHub Pages, Blogger, Netlify/Cloudflare and Windows 7 Apache is
covered in [DEPLOYMENT-GUIDE.md](DEPLOYMENT-GUIDE.md).

## Features

- Live analysis with adjustable depth, search time limit, MultiPV lines and
  engine hash size; evaluation bar, best-move arrows and position breakdown.
  Depth, MultiPV and the time limit are set once in Settings › engine and the
  panel controls in Analysis and PGN follow that value.
- The engine downloads only when an analysis starts, never at boot or while
  browsing. The default is the single-threaded Stockfish 19 Lite build
  (~1.8 MB); the ~95 MB Full NNUE build is opt-in in Settings and never
  downloaded automatically. Engine files are fetched from a pinned jsDelivr
  CDN (`stockfish@19.0.2`) with a local fallback, checked for exact byte size
  and SHA-256 before use, and kept in Cache Storage so later visits and
  offline use start without downloading again. Downloads show real progress
  and can be cancelled.
- Detached variation viewer: previewing an engine line never edits the game,
  the undo stack or the PGN.
- Position editor, drag-and-drop board, keyboard access, promotion picker.
- Puzzle trainer over 10,800 validated Lichess puzzles: daily puzzle that is
  stable per calendar day, random play, hints, solutions, rating and streaks.
- PGN review: per-move classification, accuracy for both players, pause/resume
  of long analyses, and import/export that preserves comments, NAGs and
  variations.
- Opening explorer over 3,865 openings with move-popularity weights.
- Local saved positions, export and import; JSON storage in the browser.

## Testing

Open `tests/index.html` from the project root through the same static server
(`tests/index.html?only=ui` filters by name). The suite runs in the browser with
no build step; see [TEST-REPORT.md](TEST-REPORT.md) for the current result and
[tests/perf.html](tests/perf.html) for the timing page.

## Project layout

```
index.html                 markup and views
assets/css/                main.css, board.css, panels.css
assets/js/                 17 modules: shell, engine, analysis, puzzles, PGN, storage…
assets/workers/            UCI worker around the engine
assets/engine/             legacy Stockfish 19 lite copy kept for the 2.1.2 tag (superseded)
assets/engines/            stockfish-full/ and stockfish-lite/ (Stockfish 19, stockfish.js 19.0.2)
assets/chess/              chess.js rules engine
data/puzzles/              10,800 Lichess puzzles, validated
data/openings/             3,865 openings plus explorer continuations
tests/                     browser suite and perf page
tools/                     dataset rebuild scripts and license check (dev only)
licenses/                  license texts
```

Architecture and the engine protocol are documented in
[ARCHITECTURE.md](ARCHITECTURE.md); changes are listed in
[CHANGELOG.md](CHANGELOG.md).

## Customising the support links

The Patreon, Buy me a coffee and PayPal links in `index.html` (support section)
are placeholders: replace `USERNAME` with your own handle.

Licenses live in `licenses/`; third-party attributions are in
[THIRD-PARTY.md](THIRD-PARTY.md). `node tools/verify-licenses.mjs` fails when a
declared license file is missing or empty.
