/*
 * Stockfish worker entry point.
 * Loads a Stockfish 19 WASM build inside this worker and leaves UCI handling
 * to the engine itself. The engine speaks plain UCI text over postMessage,
 * which EngineManager (assets/js/engine-manager.js) parses.
 *
 * Worker URL hash format (two URI-encoded segments separated by a comma):
 *   stockfish-worker.js#<wasm URL>,<script URL>
 * The first segment is read by the Stockfish loader itself as the .wasm URL;
 * the second is the loader script URL prepared by engine-loader.js (verified
 * Blob URLs in the app). When the second segment is absent the worker falls
 * back to the repository copy matching the wasm path.
 */
const hash = self.location.hash.replace(/^#/, "");
const parts = hash ? hash.split(",") : [];
const wasmUrl = parts[0] ? decodeURIComponent(parts[0]) : "";

function defaultScriptFor(wasm) {
  return /stockfish-full/i.test(wasm)
    ? "../engines/stockfish-full/stockfish-19-full-single.js"
    : "../engines/stockfish-lite/stockfish-19-lite-single.js";
}

let scriptUrl = parts[1] ? decodeURIComponent(parts[1]) : defaultScriptFor(wasmUrl);

try {
  self.importScripts(scriptUrl);
} catch (err) {
  self.postMessage("error: engine-script-failed " + (err && err.message ? err.message : String(err)));
}
