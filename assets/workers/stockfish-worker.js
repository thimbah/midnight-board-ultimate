/*
 * Stockfish worker entry point.
 * Loads one of the repository's Stockfish 19 WASM builds inside this worker —
 * the full NNUE build or the lite build — and leaves UCI handling to the
 * engine itself. The engine speaks plain UCI text over postMessage, which
 * EngineManager (assets/js/engine-manager.js) parses.
 *
 * Which build runs is decided by EngineManager: the worker URL carries the
 * absolute path of the engine's .wasm file in the location hash
 *   stockfish-worker.js#<encoded wasm URL>
 * and the engine build resolves its wasm (and, for full, the embedded NNUE
 * net) from that hash. The URL is computed by EngineManager from its own
 * module URL, so it stays correct under a GitHub Pages subpath and needs no
 * server configuration.
 *
 * The engine script itself is imported from a path relative to this file
 * (../engines/<build>/<file>.js) — importScripts resolves relative paths
 * against the worker script's own URL, never against the page, so the same
 * two files work at the domain root and inside a repository subpath.
 */
const hash = self.location.hash.replace(/^#/, "");
const wasmUrl = hash ? decodeURIComponent(hash) : "";

const LITE_SCRIPT = "../engines/stockfish-lite/stockfish-19-lite-single.js";
const FULL_SCRIPT = "../engines/stockfish-full/stockfish-19-full-single.js";

let script = LITE_SCRIPT;
if (/stockfish-19-full-single\.wasm/i.test(wasmUrl)) script = FULL_SCRIPT;

try {
  self.importScripts(script);
} catch (err) {
  self.postMessage("error: engine-script-failed " + (err && err.message ? err.message : String(err)));
}
