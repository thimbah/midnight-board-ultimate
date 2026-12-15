# Third-party components

Midnight Board Ultimate itself (everything under `assets/js/`, `assets/css/` and
`index.html` except the bundled engine and chess rules) is first-party code and
is not covered by the license texts below. Each bundled component, its license
text and its upstream source:

- **Stockfish.js 19** (single-threaded WebAssembly builds by Chess.com) —
  - **Full NNUE build**: `assets/engines/stockfish-full/` (`stockfish-19-full-single.js`
    + `stockfish-19-full-single.wasm`, npm package `stockfish@19.0.2`,
    `bin/stockfish-19-single.*`). The NNUE net is embedded in the `.wasm` at
    build time; there are no separate net files. Strongest analysis; first
    download is ~95 MB.
  - **Lite build**: `assets/engines/stockfish-lite/` (`stockfish-19-lite-single.js`
    + `stockfish-19-lite-single.wasm`, same package, `bin/stockfish-19-lite-single.*`).
    Hand-crafted evaluation, ~1.8 MB; fallback when the full build cannot start.
  - Both are unmodified official builds of the same release (Stockfish 19,
    stockfish.js 19.0.2), licensed under the GNU General Public License v3.0.
    License text: `licenses/GPL-3.0.txt` (the package ships the same text as
    `Copying.txt`). The worker in `assets/workers/` is first-party glue and
    loads these builds; it carries no engine code.
  - Source: https://github.com/nmrugg/stockfish.js (build scripts and release
    19.0.2) and https://github.com/official-stockfish/Stockfish (engine source).
    Build provenance: the npm tarball
    https://registry.npmjs.org/stockfish/-/stockfish-19.0.2.tgz.
- **chess.js** 1.4.0 — `assets/chess/chess.js`. BSD-2-Clause. License text:
  `licenses/BSD-2-Clause.txt` (the same notice is carried inline in the file).
  Source: https://github.com/jhlywa/chess.js.
- **Lichess puzzle database** — `data/puzzles/puzzles.json`, derived from the
  public Lichess puzzle set. CC0 1.0. License text: `licenses/CC0-1.0.txt`.
  Source: https://database.lichess.org/#puzzles.
- **chess-openings** — `data/openings/openings.json`, derived from the
  lichess-org/chess-openings dataset. CC0 1.0. License text: `licenses/CC0-1.0.txt`.
  Source: https://github.com/lichess-org/chess-openings.

GPL-3.0 compliance note: Stockfish and the stockfish.js WASM builds are
distributed under GPLv3. The builds above are the unmodified official binaries
from the `stockfish` npm package (19.0.2) — the corresponding sources, build
scripts and the `Copying.txt` shipped with that package are available at
https://github.com/nmrugg/stockfish.js (release 19.0.2) and
https://github.com/official-stockfish/Stockfish. No modifications were made to
the engine, so no additional source offer is required beyond pointing at those
sources; this file and `licenses/GPL-3.0.txt` keep the notice with the
distribution as the license requires.
