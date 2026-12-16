/* Pinned Stockfish builds shipped by Midnight Board.
 *
 * Every file is identified by its exact byte length and SHA-256 digest from
 * the published stockfish@19.0.2 npm package (the same bits as the jsDelivr
 * CDN URL below). The loader refuses any response that does not match both,
 * so a CDN mirror or proxy can never swap a different engine build in.
 *
 * The local copies under assets/engines/ are the offline fallback used when
 * the CDN is unreachable; they are verified with the same hashes.
 */
export const ENGINE_VERSION = "19.0.2";
export const ENGINE_CACHE_PREFIX = "midnight-engine-";
export const ENGINE_CACHE_NAME = `${ENGINE_CACHE_PREFIX}stockfish-${ENGINE_VERSION}-v1`;
export const CDN_BASE = `https://cdn.jsdelivr.net/npm/stockfish@${ENGINE_VERSION}/bin/`;

const here = (relativePath) => new URL(relativePath, import.meta.url).href;
const cdn = (fileName) => `${CDN_BASE}${fileName}`;

export const ENGINE_BUILDS = {
  lite: {
    id: "lite",
    label: "Stockfish 19 Lite",
    singleThreaded: true,
    startTimeout: 30000,
    files: [
      {
        role: "script",
        name: "stockfish-19-lite-single.js",
        bytes: 28360,
        sha256: "2ecba87750dc4dbd47085c1975610980f0cedba87ebab2e47a91f43ba5c3404c",
        local: here("../engines/stockfish-lite/stockfish-19-lite-single.js"),
        cdn: cdn("stockfish-19-lite-single.js"),
      },
      {
        role: "wasm",
        name: "stockfish-19-lite-single.wasm",
        bytes: 1845971,
        sha256: "ee4f115bdb2d32cadf96cada104a05b5ec257d7ad6f57582190b49bc71f096de",
        local: here("../engines/stockfish-lite/stockfish-19-lite-single.wasm"),
        cdn: cdn("stockfish-19-lite-single.wasm"),
      },
    ],
  },
  full: {
    id: "full",
    label: "Stockfish 19 Full (NNUE)",
    singleThreaded: true,
    startTimeout: 180000,
    files: [
      {
        role: "script",
        name: "stockfish-19-full-single.js",
        bytes: 28260,
        sha256: "e0e7d840d43fdd3070ff90390573dc75f89ff36798ac94b9daf1e5a83343fd08",
        local: here("../engines/stockfish-full/stockfish-19-full-single.js"),
        cdn: cdn("stockfish-19-single.js"),
      },
      {
        role: "wasm",
        name: "stockfish-19-full-single.wasm",
        bytes: 99169054,
        sha256: "991bede2f253ebb08ff01fcc48270f4b9c8e66b12d5bd5f8d6f52eb3e3b3a740",
        local: here("../engines/stockfish-full/stockfish-19-full-single.wasm"),
        cdn: cdn("stockfish-19-single.wasm"),
      },
    ],
  },
};

export function getEngineBuild(id) {
  return Object.prototype.hasOwnProperty.call(ENGINE_BUILDS, id) ? ENGINE_BUILDS[id] : null;
}

export function totalBuildBytes(build) {
  return build.files.reduce((sum, file) => sum + file.bytes, 0);
}
