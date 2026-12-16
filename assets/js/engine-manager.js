/* EngineManager — owns the Stockfish worker and speaks UCI with it.
 *
 * Design rules that the previous version broke:
 *   · exactly one search may be running; requests are queued and served in
 *     order, so a second analysis can never interleave with the first;
 *   · stopping a search resolves its promise with `stopped: true` instead of
 *     leaving a promise pending forever;
 *   · a worker crash, a silent engine or a startup timeout always resolves or
 *     rejects the affected request, respawns the worker at most three times
 *     and reports the state to the UI.
 *
 * All scores crossing this boundary are White's point of view. */

import { ENGINE_BUILDS } from "./engine-assets.js";
import { loadEngineBuild } from "./engine-loader.js";
import { SEARCH_DEFAULTS } from "./search-settings.js";

const WORKER_PATH = new URL("../workers/stockfish-worker.js", import.meta.url);

/* Engine registry derived from the pinned manifest (engine-assets.js).
   Both are official single-threaded Stockfish 19 builds (stockfish.js 19.0.2).
   Lite (~1.8 MB) is the default; Full (~95 MB, embedded NNUE net) is opt-in.
   Production loads the verified CDN/local assets through engine-loader.js;
   the local paths below remain the canonical keys for the deterministic mock
   worker tests and for the worker's own legacy fallback. */
const ENGINES = Object.fromEntries(
  Object.values(ENGINE_BUILDS).map((build) => {
    const script = build.files.find((file) => file.role === "script");
    const wasm = build.files.find((file) => file.role === "wasm");
    return [build.id, {
      id: build.id,
      label: build.label,
      script: script.local,
      wasm: wasm.local,
      startTimeout: build.startTimeout
    }];
  })
);

const START_TIMEOUT = 20000;
const HARD_SEARCH_MS = 120000;
/* A search is considered stalled only when the engine stops making progress
   (depth and node count frozen), never because it went quiet: a deep middlegame
   search legitimately emits no score line for a long time. */
const STALL_SEARCH_MS = 20000;
const PROGRESS_CHECK_MS = 2000;
const MAX_RESTARTS = 3;

export class EngineManager {
  constructor({ onStatus = () => {}, onInfo = null, onProgress = null, startTimeout = START_TIMEOUT, engine = "lite", engineTimeouts = null, workerFactory = null, assetLoader = undefined, searchLimits = null } = {}) {
    this.onStatus = onStatus;
    this.onProgress = onProgress || null;
    /* Test hook: overrides the per-engine startup timeouts (ENGINES specs).
       Never set by the app; the shipped timeouts stay authoritative. */
    this.engineTimeouts = engineTimeouts || null;
    /* Test hook: overrides the hard search budget and the "stop" grace window.
       Never set by the app; production keeps 120 s and 3 s. */
    this.searchLimits = { hardMs: HARD_SEARCH_MS, graceMs: 3000, ...(searchLimits || {}) };
    /* Test hook: replaces `new Worker(...)` so the deterministic tests can
       drive the lifecycle without downloading Stockfish. Null in the app. */
    this.workerFactory = workerFactory || null;
    /* Verified, cache-first asset loader (engine-loader.js). Mock-worker unit
       tests use canonical repository URLs and skip download/cache work. */
    this.assetLoader = assetLoader === undefined ? (this.workerFactory ? null : loadEngineBuild) : assetLoader;
    this._loadAbort = null;
    this._loadedAssets = null;
    this._spawnToken = 0;
    this.infoListeners = new Set();
    if (onInfo) this.infoListeners.add(onInfo);
    this.startTimeout = startTimeout;
    /* Which build to run: "auto" prefers full and uses lite only after full
       has failed once this session; an explicit "full"/"lite" is honoured as
       chosen. Auto never measures CPU, RAM or network speed. */
    this.engineChoice = engine === "full" || engine === "lite" ? engine : "auto";
    this.activeEngineId = null;
    /* Set after full failed once in auto mode, so restarts and later searches
       keep using lite instead of retrying the 95 MB download forever. */
    this.fallbackToLite = false;
    this.state = "idle";
    this.detail = "";
    this.worker = null;
    this.ready = null;
    this.readyResolve = null;
    this.readyReject = null;
    /* One init operation covers the whole startup, including the auto-mode
       full→lite transition: the promise the caller awaits is resolved by
       whichever build eventually succeeds and rejected only when no build
       can. _initOp guards settle-once; _initToken invalidates UI-layer
       references when a session is aborted (engine switch / quit). */
    this._initOp = null;
    this._initToken = 0;
    /* Session generation: incremented every time the current worker session
       is closed (switch, quit, failover). Message handlers capture the session
       they were created for and drop anything from an older one, so a late
       uciok / readyok / bestmove from a terminated worker can never leak into
       the new session's state. */
    this.session = 0;
    /* Download-progress channel (MessagePort) and the last snapshot seen. */
    this._progressPort = null;
    this.progressSupported = false;
    this._lastProgress = null;
    this._restartTimer = null;
    this.restarts = 0;
    this.queue = [];
    this.active = null;
    this.options = new Map([
      ["Hash", SEARCH_DEFAULTS.hash],
      ["Threads", 1]
    ]);
    this.engineOptions = new Map();
    this.engineName = "";
    /* UCI handshake stage: "uci" → "ready" → "done". Options and isready are
       only sent after uciok, and a stray readyok cannot settle init early. */
    this.handshake = "idle";
    this.pendingOptions = new Map();
    this._initTimer = null;
  }

  onInfo(fn) {
    this.infoListeners.add(fn);
    return () => this.infoListeners.delete(fn);
  }

  _emitInfo(snapshot) {
    for (const fn of this.infoListeners) {
      try { fn(snapshot); } catch (err) { /* listener errors must not break search */ }
    }
  }

  _setState(state, detail = "") {
    this.state = state;
    this.detail = detail;
    try { this.onStatus(state, detail); } catch (err) { /* ignore */ }
  }

  _emitProgress(snapshot) {
    this._lastProgress = snapshot;
    if (!this.onProgress) return;
    try { this.onProgress(snapshot); } catch (err) { /* listener errors must not break loading */ }
  }

  _closeProgressPort() {
    if (this._progressPort) {
      try {
        /* Drop the handler first: a queued progress event must not reach a
           session that is already gone. */
        this._progressPort.onmessage = null;
        this._progressPort.close();
      } catch (err) { /* ignore */ }
      this._progressPort = null;
    }
    this.progressSupported = false;
  }

  /* Last download-progress snapshot, for the UI and the tests. */
  getDownloadProgress() {
    return this._lastProgress;
  }

  /* The engine to use for the next spawn: the explicit choice, or in auto mode
     lite only after full has failed in this session. Auto never probes memory
     or CPU counts or the network — it only avoids repeating a startup that is
     known to be impossible (no WebAssembly surfaces as a spawn failure). */
  _nextEngineId() {
    if (this.engineChoice === "lite") return "lite";
    if (this.engineChoice === "full") return "full";
    return this.fallbackToLite ? "lite" : "full";
  }

  /* True when the browser cannot run any WASM build at all. */
  static wasmSupported() {
    try {
      return typeof WebAssembly === "object" && typeof WebAssembly.instantiate === "function";
    } catch (err) {
      return false;
    }
  }

  _spawn(engineId, { script, wasm, viaLoader = false } = {}) {
    const spec = ENGINES[engineId] || ENGINES.lite;
    if (!EngineManager.wasmSupported()) {
      throw Object.assign(new Error("webassembly-unsupported"), { code: "webassembly-unsupported" });
    }
    if (this.worker) {
      try { this.worker.terminate(); } catch (err) { /* ignore */ }
      this.worker = null;
    }
    /* A port left over from the previous session would keep its handler (and
       its channel) alive while the new worker opens another one. */
    this._closeProgressPort();
    this.activeEngineId = spec.id;
    /* A new session generation: every handler below captures `sess` and drops
       messages from any older worker, so a terminated build can never touch
       the state of the one that replaced it. */
    const sess = ++this.session;
    this.progressSupported = false;
    const scriptUrl = script || spec.script;
    const wasmUrl = wasm || spec.wasm;
    /* Worker hash: "<wasm>,<script>". Stockfish reads the first segment as its
       .wasm URL; the worker entry reads the second segment as the loader
       script. Through the verified loader both are Blob URLs of the exact
       bytes that passed size + SHA-256 checks. */
    const workerUrl = `${WORKER_PATH.href}#${encodeURIComponent(wasmUrl)},${encodeURIComponent(scriptUrl)}`;
    const worker = this.workerFactory
      ? this.workerFactory(workerUrl)
      : new Worker(workerUrl);
    worker.onmessage = (ev) => {
      if (sess !== this.session) return; /* stale worker: ignore */
      this._onMessage(ev.data, sess);
    };
    worker.onerror = (ev) => {
      if (sess !== this.session) return; /* stale worker: ignore */
      this._onError(ev.message || "worker error");
    };
    worker.onmessageerror = () => {
      if (sess !== this.session) return;
      this._onError("worker message error");
    };
    this.worker = worker;
    /* The verified loader already reported real download progress; the
       Stockfish progress port is only used by the direct/mock path (no
       network fetch inside the worker once assets are verified Blobs). */
    if (!viaLoader && typeof MessageChannel === "function") {
      try {
        const channel = new MessageChannel();
        channel.port1.onmessage = (ev) => {
          if (sess !== this.session) return; /* stale progress: ignore */
          this._onDownloadProgress(ev.data, spec.id);
        };
        channel.port1.start();
        this._progressPort = channel.port1;
        worker.postMessage({ progressPort: channel.port2 }, [channel.port2]);
      } catch (err) {
        this._closeProgressPort(); /* progress is optional; UCI is not */
      }
    }
    if (!viaLoader) {
      /* No event may have arrived yet: report an honest, indeterminate
         "downloading" phase the UI can show until real numbers arrive. */
      this._emitProgress({ engine: spec.id, phase: "downloading", percent: null, loaded: null, total: null, speedText: null, etaText: null });
    }
    return worker;
  }

  _send(cmd) {
    if (!this.worker) return false;
    try {
      this.worker.postMessage(cmd);
      return true;
    } catch (err) {
      this._onError(String(err));
      return false;
    }
  }

  init() {
    if (this.state === "ready") return Promise.resolve(this);
    if (this.ready) return this.ready;
    /* A start requested after a terminal error is a new attempt: the crash
       budget must not make the very next failure final. The automatic restart
       path calls init() from "recovering" and keeps the remaining budget. */
    if (this.state === "error") this.restarts = 0;
    this._setState("loading");
    /* One init operation object owns the whole startup. The promise stored in
       this.ready settles exactly once — when the chosen build (or, in auto
       mode, the lite fallback) finishes its UCI handshake, or when no build
       can start. The full→lite transition happens inside this operation, so
       the promise a caller awaited in the full attempt is the same promise
       resolved by the lite attempt. */
    const op = { settled: false, resolve: null, reject: null };
    const ready = new Promise((resolve, reject) => {
      op.resolve = (value) => {
        if (op.settled) return;
        op.settled = true;
        this.readyResolve = null;
        this.readyReject = null;
        resolve(value);
      };
      op.reject = (err) => {
        if (op.settled) return;
        op.settled = true;
        this.readyResolve = null;
        this.readyReject = null;
        reject(err);
      };
    });
    this.ready = ready;
    this.readyResolve = op.resolve;
    this.readyReject = op.reject;
    this._initOp = op;
    ready.catch(() => {});
    this._beginEngine();
    return ready;
  }

  /* Completes the CURRENT init operation: the UCI handshake of whichever
     build succeeded reached readyok. Settles the caller promise exactly once
     and then serves the queue. */
  _finishInit() {
    clearTimeout(this._initTimer);
    this._initTimer = null;
    const op = this._initOp;
    if (!op || op.settled) return;
    this._initOp = null;
    const resolve = this.readyResolve;
    this.readyResolve = null;
    this.readyReject = null;
    /* The worker has fetched and instantiated the verified script + wasm:
       release the Blob URLs so a 95 MB Full build is not held twice in memory. */
    this._abortLoad();
    if (this._loadedAssets) {
      try { this._loadedAssets.revoke(); } catch (err) { /* ignore */ }
      this._loadedAssets = null;
    }
    /* The restart budget is NOT reset here: a build that boots and then
       crashes again is exactly the loop the budget has to stop. It is reset by
       a completed search or by a user-initiated start. */
    this._setState("ready");
    this._emitProgress({
      engine: this.activeEngineId,
      phase: "ready",
      percent: null, loaded: null, total: null, speedText: null, etaText: null
    });
    if (resolve) resolve(this);
    this._pump();
  }

  /* Download progress from the engine's progress port (MessageChannel).
     Objects posted by the Stockfish 19 builds look like
     { percent, loaded, total, speedText, etaText }; missing fields are passed
     through as null and the percentage is clamped to 0..100 or dropped when
     absent — nothing is ever invented. */
  _onDownloadProgress(data, engineId) {
    if (!data || typeof data !== "object") return;
    let percent = null;
    if (typeof data.percent === "number" && isFinite(data.percent)) {
      percent = Math.max(0, Math.min(100, Math.round(data.percent * 1000) / 10));
    }
    const loaded = typeof data.loaded === "number" && isFinite(data.loaded) && data.loaded >= 0 ? data.loaded : null;
    const total = typeof data.total === "number" && isFinite(data.total) && data.total > 0 ? data.total : null;
    this._emitProgress({
      engine: engineId || this.activeEngineId,
      phase: "downloading",
      percent,
      loaded,
      total,
      speedText: typeof data.speedText === "string" ? data.speedText : null,
      etaText: typeof data.etaText === "string" ? data.etaText : null
    });
  }

  /* Spawns the next engine for the CURRENT init operation and starts the UCI
     handshake. Called once per attempt: the first spawn and, in auto mode,
     again from _failInit when full could not start. */
  _beginEngine() {
    /* A fresh attempt is always a loading attempt: the recovering detail set
       by a full→lite fallback is replaced the moment lite actually starts. */
    this._setState("loading");
    const spawnId = this._nextEngineId();
    const spec = ENGINES[spawnId];
    /* The timeout covers download + verification + initialization: Lite is
       ~1.8 MB, Full is ~95 MB on first download. engineTimeouts exists for
       the deterministic tests. */
    const timeout = (this.engineTimeouts && this.engineTimeouts[spawnId]) || spec.startTimeout || this.startTimeout;
    clearTimeout(this._initTimer);
    this._initTimer = setTimeout(() => {
      this._failInit("startup-timeout");
    }, timeout);
    this.handshake = "uci";
    const token = ++this._spawnToken;
    this._abortLoad();

    /* Mock-worker tests (and callers that pass assetLoader: null) spawn
       directly from canonical URLs without touching the network or cache. */
    if (!this.assetLoader) {
      try {
        this._spawn(spawnId);
      } catch (err) {
        this._failInit(String(err && err.message ? err.message : err));
        return;
      }
      this._startUci();
      return;
    }

    const abort = new AbortController();
    this._loadAbort = abort;
    /* Show the loading state immediately, before the first byte arrives. */
    this._emitProgress({
      engine: spawnId,
      phase: "downloading",
      percent: null,
      loaded: null,
      total: null,
      speedText: null,
      etaText: null
    });

    Promise.resolve()
      .then(() => this.assetLoader(spawnId, {
        signal: abort.signal,
        onProgress: (p) => {
          if (token !== this._spawnToken || !this._initOp || this._initOp.settled) return;
          const valid = p && typeof p === "object";
          this._emitProgress({
            engine: spawnId,
            phase: valid && typeof p.phase === "string" ? p.phase : "downloading",
            percent: valid && typeof p.percent === "number" && isFinite(p.percent)
              ? Math.max(0, Math.min(100, p.percent))
              : null,
            loaded: valid && typeof p.loaded === "number" ? p.loaded : null,
            total: valid && typeof p.total === "number" ? p.total : null,
            speedText: valid && typeof p.speedText === "string" ? p.speedText : null,
            etaText: valid && typeof p.etaText === "string" ? p.etaText : null,
            fromCache: !!(valid && p.fromCache)
          });
        }
      }))
      .then((assets) => {
        if (token !== this._spawnToken || !this._initOp || this._initOp.settled) {
          try { if (assets && assets.revoke) assets.revoke(); } catch (err) { /* ignore */ }
          return;
        }
        this._loadAbort = null;
        if (this._loadedAssets) {
          try { this._loadedAssets.revoke(); } catch (err) { /* ignore */ }
        }
        this._loadedAssets = assets || null;
        try {
          this._spawn(spawnId, {
            script: assets && assets.scriptUrl,
            wasm: assets && assets.wasmUrl,
            viaLoader: true
          });
        } catch (err) {
          try { if (assets && assets.revoke) assets.revoke(); } catch (e) { /* ignore */ }
          this._loadedAssets = null;
          this._failInit(String(err && err.message ? err.message : err));
          return;
        }
        this._emitProgress({
          engine: spawnId,
          phase: "initializing",
          percent: 100,
          loaded: null,
          total: null,
          speedText: null,
          etaText: null,
          fromCache: !!(assets && assets.fromCache)
        });
        this._startUci();
      })
      .catch((err) => {
        if (token !== this._spawnToken || !this._initOp || this._initOp.settled) return;
        this._loadAbort = null;
        if (err && (err.code === "cancelled" || err.name === "AbortError")) {
          this._failInit("cancelled");
          return;
        }
        const reason = err && err.code ? err.code : String(err && err.message ? err.message : err);
        this._failInit(reason);
      });
  }

  _startUci() {
    /* Capability probe defined by the shipped Stockfish builds: the engine
       answers on the UCI channel with "info WillOutputEngineDownloadProgress"
       when it supports download-progress reporting. Harmless for builds that
       do not know it. */
    this._send("setoption name CanOutputEngineDownloadProgress");
    this._send("uci");
  }

  _abortLoad() {
    if (!this._loadAbort) return;
    const abort = this._loadAbort;
    this._loadAbort = null;
    try { abort.abort(); } catch (err) { /* ignore */ }
  }

  _failInit(reason) {
    clearTimeout(this._initTimer);
    this._initTimer = null;
    this._abortLoad();
    this._spawnToken++;
    const op = this._initOp;
    /* Auto mode falls back to lite when full could not start (missing file,
       wasm failure, timeout, out-of-memory). The SAME init operation and the
       SAME caller promise continue on lite — nothing is left pending. An
       explicit "full" choice stays on full so the user sees the real error
       instead of a silent switch. */
    const canFallback = !!op && !op.settled
      && this.engineChoice === "auto"
      && !this.fallbackToLite
      && !/cancelled|engine-switched/.test(reason);
    if (canFallback) {
      this.fallbackToLite = true;
      /* Tear the failed full session down completely before lite starts: its
         worker dies, its timers die, its (possibly late) messages can no
         longer influence anything because the session generation moves.
         Searches queued while full was loading are kept — they run on lite
         once it is ready. */
      this._teardownWorker("engine-switched", { keepQueue: true });
      this._setState("recovering", "engine-full-failed:" + reason);
      this._emitProgress({ engine: "lite", phase: "downloading", percent: null, loaded: null, total: null, speedText: null, etaText: null });
      this._beginEngine();
      return;
    }
    /* Final failure: no build can start. This is the last stop of the startup
       ladder, so it must leave no session behind — a failed full build is a
       95 MB worker, and an open MessagePort keeps its channel alive. The init
       promise, the active search and every queued search settle here exactly
       once; only then is the session torn down and "error" published. */
    const failedEngine = this.activeEngineId;
    const err = Object.assign(new Error("Engine startup failed: " + reason), { code: reason });
    this._initOp = null;
    this.ready = null;
    this.readyResolve = null;
    this.readyReject = null;
    if (op && !op.settled) op.reject(err);
    this._setState("error", reason);
    this._failActive(err);
    this._drainQueue(err);
    this._teardownWorker(reason, { keepQueue: true });
    this._emitProgress({ engine: failedEngine, phase: "error", percent: null, loaded: null, total: null, speedText: null, etaText: null });
  }

  _onError(message) {
    /* Startup failures climb the auto-mode ladder inside _failInit; anything
       else is a worker that died or stopped answering after it was ready. */
    if (this._initOp && !this._initOp.settled) {
      this._setState("error", message);
      this._failInit(message);
      return;
    }
    const crashedId = this.activeEngineId;
    /* A full build that dies mid-search in auto mode is exactly the case the
       auto choice exists for: the interrupted request is carried over to lite
       ONCE — never back to full — instead of being reported as an error. */
    const canFallback = this.engineChoice === "auto"
      && !this.fallbackToLite
      && crashedId === "full";
    const carried = canFallback ? this._detachActiveForRetry() : null;
    if (canFallback) {
      this.fallbackToLite = true;
      this.restarts = 0;
      if (carried) this.queue.unshift(carried);
      this._teardownWorker("engine-crashed", { keepQueue: true });
      /* A torn-down session is not ready: init() must never shortcut to the
         old build's resolved promise while the restart is pending. */
      this.ready = null;
      this._setState("recovering", "engine-full-failed:" + message);
      this._emitProgress({ engine: "lite", phase: "downloading", percent: null, loaded: null, total: null, speedText: null, etaText: null });
      this._scheduleRestart(0);
      return;
    }
    const err = Object.assign(new Error(message || "engine error"), { code: "engine-error" });
    this._setState("error", message);
    this._failActive(err);
    this._teardownWorker("engine-crashed", { keepQueue: true });
    this.ready = null;
    if (this.restarts < MAX_RESTARTS) {
      this.restarts += 1;
      this._setState("recovering", message);
      this._scheduleRestart(600);
    } else {
      this._setState("error", "engine-unavailable");
      this._drainQueue(new Error("Engine unavailable"));
    }
  }

  /* Restarts the session after a crash. One owned timer, always cleared by
     _teardownWorker, so a crash storm cannot leave two init()s racing for the
     same manager. */
  _scheduleRestart(delay) {
    clearTimeout(this._restartTimer);
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      /* A new session already booted (an analysis called init() during the
         wait): its handshake owns _initOp now, touching it would strand it. */
      if (this.state !== "recovering") return;
      this.ready = null;
      this._initOp = null;
      this.init().catch(() => {});
    }, delay);
  }

  _failActive(err) {
    const ctx = this.active;
    if (!ctx) return;
    this.active = null;
    clearTimeout(ctx.hardTimer);
    clearTimeout(ctx.graceTimer);
    ctx.hardTimer = null;
    ctx.graceTimer = null;
    clearInterval(ctx.progressTimer);
    /* A failed search during a worker error must not report the engine as
       ready: the error state drives the restart and the UI banner. */
    if (this.state !== "error") this._setState("ready");
    ctx.resolve({ id: ctx.id, bestmove: null, lines: this._snapshot(ctx).lines, depth: ctx.depth, nodes: ctx.nodes, stopped: true, error: err.message });
    this._pump();
  }

  _drainQueue(err) {
    const queued = this.queue.splice(0);
    for (const job of queued) {
      job.resolve({ id: job.id, bestmove: null, lines: [], depth: 0, nodes: 0, stopped: true, error: err.message });
    }
  }

  _onMessage(data, sess = this.session) {
    if (sess !== this.session) return; /* stale worker message: ignore */
    const line = typeof data === "string" ? data : (data && data.data) || "";
    if (!line) return;
    if (line === "info WillOutputEngineDownloadProgress") {
      /* Reply to the CanOutputEngineDownloadProgress probe: the build does
         report download progress on the progress port. Kept off the info
         parser — it is a handshake detail, not analysis info. */
      this.progressSupported = true;
      return;
    }
    if (line.startsWith("uciok")) {
      if (this.handshake !== "uci") return;
      this.handshake = "ready";
      this._send("setoption name Hash value " + this.options.get("Hash"));
      this._send("setoption name Threads value " + this.options.get("Threads"));
      this._send("isready");
      return;
    }
    if (line.startsWith("readyok")) {
      if (this.handshake !== "ready") return;
      this.handshake = "done";
      this._finishInit();
      return;
    }
    if (line.startsWith("bestmove")) {
      this._finishSearch(line);
      return;
    }
    if (line.startsWith("info ")) {
      if (line.includes(" string ") && !line.includes(" score ")) {
        const m = line.match(/info string (.*)/);
        if (m) this._setState(this.active ? "thinking" : this.state, m[1]);
        return;
      }
      this._handleInfo(line);
      return;
    }
    if (line.startsWith("id name")) {
      this.engineName = line.slice(7).trim();
      return;
    }
    if (line.startsWith("option name")) {
      const m = line.match(/option name (.+?) type (\w+)(?: default (.*))?$/);
      if (m) this.engineOptions.set(m[1], { type: m[2], default: m[3] || "" });
      return;
    }
    if (line.startsWith("error") || line.startsWith("Error")) {
      this._onError(line);
    }
  }

  _handleInfo(line) {
    if (line.indexOf(" score ") === -1) return;
    const ctx = this.active;
    if (!ctx) return;
    const info = parseInfo(line);
    if (!info || info.multipv == null) return;
    const pov = povSignOf(ctx.fen);
    /* `score mate 0` means the side to move in the searched position is already
       checkmated. The sign is lost (0 * pov is 0), so the mated side is
       recorded from the position's side to move and travels with the line. */
    const entry = {
      multipv: info.multipv,
      depth: info.depth,
      seldepth: info.seldepth,
      cp: info.cp == null ? null : info.cp * pov,
      mate: info.mate == null ? null : info.mate * pov,
      mated: info.mate === 0 ? (pov === 1 ? "w" : "b") : null,
      pv: info.pv || [],
      nodes: info.nodes,
      nps: info.nps,
      time: info.time
    };
    ctx.lines.set(info.multipv, entry);
    const progressed = (info.depth || 0) > ctx.depth || (info.nodes || 0) > ctx.nodes;
    if (progressed) ctx.lastProgressAt = Date.now();
    if (info.depth) ctx.depth = Math.max(ctx.depth, info.depth);
    if (info.nodes) ctx.nodes = Math.max(ctx.nodes, info.nodes);
    if (info.nps) ctx.nps = info.nps;
    const now = Date.now();
    if (now - ctx.lastEmit > 140) {
      ctx.lastEmit = now;
      this._emitInfo({ ...this._snapshot(ctx), id: ctx.id, fen: ctx.fen });
    }
  }

  _snapshot(ctx) {
    return {
      lines: [...ctx.lines.values()].sort((a, b) => a.multipv - b.multipv),
      depth: ctx.depth,
      nodes: ctx.nodes,
      nps: ctx.nps
    };
  }

  _finishSearch(line) {
    const ctx = this.active;
    if (!ctx) return;
    this.active = null;
    clearTimeout(ctx.hardTimer);
    clearTimeout(ctx.graceTimer);
    ctx.hardTimer = null;
    ctx.graceTimer = null;
    clearInterval(ctx.progressTimer);
    const parts = line.split(/\s+/);
    const bestmove = parts[1] && parts[1] !== "(none)" ? parts[1] : null;
    const snapshot = this._snapshot(ctx);
    /* A finished search proves the session is healthy: the crash budget starts
       over. This is the only automatic place it resets. */
    this.restarts = 0;
    this._setState("ready");
    ctx.resolve({
      id: ctx.id,
      fen: ctx.fen,
      bestmove,
      ...snapshot,
      stopped: ctx.stopped,
      error: null
    });
    this._pump();
  }

  /* Queue-aware search. Resolves with { id, bestmove, lines, depth, nodes,
     stopped, error }. Never rejects: failures are reported in `error`. */
  search({ fen, depth = 14, multipv = 1, movetime = 0, id = null } = {}) {
    const job = { fen, depth, multipv, movetime, id };
    return new Promise((resolve) => {
      job.resolve = resolve;
      job.promise = this;
      this.queue.push(job);
      if (this.state === "ready") this._pump();
      else if (this.state !== "loading" && this.state !== "recovering") {
        this.init().then(() => this._pump()).catch((err) => {
          job.resolve({ id, bestmove: null, lines: [], depth: 0, nodes: 0, stopped: true, error: err.message });
        });
      }
    });
  }

  _pump() {
    if (this.active || !this.queue.length) return;
    if (this.state !== "ready") return;
    const job = this.queue.shift();
    const ctx = {
      ...job,
      /* The request as asked. ctx.depth/nodes below are what the search
         REACHED; a crash carries `requested` to the fallback build. */
      requested: { fen: job.fen, depth: job.depth, multipv: job.multipv, movetime: job.movetime, id: job.id },
      lines: new Map(),
      depth: 0,
      nodes: 0,
      nps: 0,
      lastEmit: 0,
      stopped: false,
      stoppedByDepthReached: false,
      hardTimer: null,
      graceTimer: null,
      progressTimer: null,
      lastProgressAt: Date.now()
    };
    this.active = ctx;
    this._setState("thinking");
    const depthValue = Math.max(1, Math.min(40, Number(job.depth) || 14));
    const multi = Math.max(1, Math.min(5, Number(job.multipv) || 1));
    const budget = Number(job.movetime) > 0 ? Number(job.movetime) * 4 + 5000 : this.searchLimits.hardMs;
    ctx.hardTimer = setTimeout(() => {
      if (this.active !== ctx) return;
      ctx.stopped = true;
      this._send("stop");
      /* Owned by this search: a bestmove inside the grace window clears it, so
         it can never fire into a later search. */
      clearTimeout(ctx.graceTimer);
      ctx.graceTimer = setTimeout(() => {
        ctx.graceTimer = null;
        if (this.active !== ctx) return;
        this._failActive(Object.assign(new Error("Engine stopped responding"), { code: "engine-hang" }));
        this._onError("engine-hang");
      }, this.searchLimits.graceMs);
    }, budget);
    ctx.progressTimer = setInterval(() => {
      if (this.active !== ctx) return;
      if (Date.now() - ctx.lastProgressAt > STALL_SEARCH_MS) {
        clearInterval(ctx.progressTimer);
        ctx.progressTimer = null;
        ctx.stopped = true;
        this._send("stop");
      }
    }, PROGRESS_CHECK_MS);
    this._applyPendingOptions({ beforeSearch: true });
    /* A failed send tears the session down synchronously (see _send); when that
       happened this request is no longer the active one and must not push
       position/go into a dead worker. */
    if (this.active !== ctx) return;
    this._send("setoption name MultiPV value " + multi);
    this._send(`position fen ${ctx.fen}`);
    /* Depth and movetime are both limits, not alternatives: send whichever are
       set so Stockfish stops at the first one reached. Sending only movetime
       silently dropped the requested depth (the "Depth 22" badge then lied). */
    const movetimeValue = Number(job.movetime) > 0 ? Math.max(50, Math.round(Number(job.movetime))) : 0;
    this._send(movetimeValue ? `go depth ${depthValue} movetime ${movetimeValue}` : `go depth ${depthValue}`);
  }

  /* Stops the running search (its promise resolves with stopped:true) and
     clears every request still waiting in the queue. */
  stop() {
    this.queue.splice(0).forEach((job) => {
      job.resolve({ id: job.id, bestmove: null, lines: [], depth: 0, nodes: 0, stopped: true, error: "cancelled" });
    });
    if (!this.active) return;
    this.active.stopped = true;
    this._send("stop");
  }

  /* Stops only the running search, keeping the queue. */
  stopCurrent() {
    if (!this.active) return;
    this.active.stopped = true;
    this._send("stop");
  }

  /* Option changes are deferred while a search is running: UCI forbids setoption
     during a search, so they are applied between searches. */
  setOption(name, value) {
    /* Both shipped builds are single-threaded; a Threads setting would be
       silently accepted by UCI but never honoured, so it is not offered. */
    if (name === "Threads") return;
    this.options.set(name, value);
    this.pendingOptions.set(name, value);
    this._applyPendingOptions();
  }

  /* Cancels the active search WITHOUT waiting for bestmove: used when the
     worker is about to be torn down (engine switch, quit, failover). The
     promise settles exactly once, with the same shape as every other result,
     and carries stopped:true plus a clear reason. */
  _cancelActive(reason) {
    const ctx = this.active;
    if (!ctx) return;
    this.active = null;
    ctx.stopped = true;
    clearTimeout(ctx.hardTimer);
    clearTimeout(ctx.graceTimer);
    ctx.hardTimer = null;
    ctx.graceTimer = null;
    clearInterval(ctx.progressTimer);
    const snapshot = this._snapshot(ctx);
    ctx.resolve({
      id: ctx.id,
      bestmove: null,
      lines: snapshot.lines,
      depth: ctx.depth,
      nodes: ctx.nodes,
      stopped: true,
      error: reason
    });
  }

  /* Takes the running search off the session WITHOUT settling it, so the next
     session can serve it again. Returns null when there is nothing to carry
     over, and settles the request when it already used its one retry. */
  _detachActiveForRetry() {
    const ctx = this.active;
    if (!ctx) return null;
    this.active = null;
    clearTimeout(ctx.hardTimer);
    clearTimeout(ctx.graceTimer);
    ctx.hardTimer = null;
    ctx.graceTimer = null;
    clearInterval(ctx.progressTimer);
    if (ctx.retried) {
      ctx.resolve({
        id: ctx.id,
        bestmove: null,
        lines: this._snapshot(ctx).lines,
        depth: ctx.depth,
        nodes: ctx.nodes,
        stopped: true,
        error: "engine-error"
      });
      return null;
    }
    return { ...ctx.requested, resolve: ctx.resolve, retried: true };
  }

  /* Tears the current worker session down completely: active search cancelled,
     queue drained with a reason (or preserved for the next session), every
     timer cleared, progress port closed and the session generation bumped so
     late messages from the old worker are dropped. */
  _teardownWorker(reason = "cancelled", { keepQueue = false } = {}) {
    this.session++; /* any message from the old worker is now stale */
    this._spawnToken++;
    this._abortLoad();
    this._cancelActive(reason);
    if (!keepQueue) {
      const queued = this.queue.splice(0);
      for (const job of queued) {
        job.resolve({ id: job.id, bestmove: null, lines: [], depth: 0, nodes: 0, stopped: true, error: reason });
      }
    }
    clearTimeout(this._initTimer);
    this._initTimer = null;
    clearTimeout(this._restartTimer);
    this._restartTimer = null;
    this._closeProgressPort();
    if (this.worker) {
      try { this.worker.terminate(); } catch (err) { /* ignore */ }
      this.worker = null;
    }
    if (this._loadedAssets) {
      try { this._loadedAssets.revoke(); } catch (err) { /* ignore */ }
      this._loadedAssets = null;
    }
    this.activeEngineId = null;
    this.handshake = "idle";
  }

  /* Cancels an in-flight download/initialization cleanly. Verified files
     already written to Cache Storage stay there for the next attempt; partial
     or corrupt bytes are never cached. The waiting init/search promises reject
     with code "cancelled", which app.js suppresses instead of showing an error. */
  cancelInit() {
    const hadWork = !!this._initOp || !!this._loadAbort || !!this.worker;
    if (!hadWork) return false;
    this._spawnToken++;
    this._abortLoad();
    clearTimeout(this._initTimer);
    this._initTimer = null;
    this._initOp = null;
    this.ready = null;
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    if (reject) reject(Object.assign(new Error("Engine download cancelled"), { code: "cancelled" }));
    this._teardownWorker("cancelled");
    this.restarts = 0;
    this._setState("idle");
    this._lastProgress = null;
    this._emitProgress({
      engine: this._nextEngineId(),
      phase: "idle",
      percent: null,
      loaded: null,
      total: null,
      speedText: null,
      etaText: null
    });
    return true;
  }

  /* Switch between the full and lite builds (or "auto") without reloading the
     page. A change of build tears the current session down through
     _teardownWorker — active search cancelled with a stopped result, queue
     drained, timers cleared, worker terminated, stale messages invalidated —
     and the new build boots through the normal init path on the next tick. */
  setEngine(choice) {
    const next = choice === "full" || choice === "lite" ? choice : "auto";
    if (next === this.engineChoice && next !== "auto") return;
    this.engineChoice = next;
    if (next !== "auto") this.fallbackToLite = false;
    const targetId = this._nextEngineId();
    const sameEngine = this.activeEngineId === targetId && (this.state === "ready" || this.state === "thinking");
    /* Same build already running (e.g. lite→auto while lite is active, or
       auto→full right after full booted): nothing to restart, the running
       analysis continues. */
    if (sameEngine) return;
    /* No session to replace (nothing running, nothing loading, or a restart
       that has not fired yet): the choice is only remembered. The build starts
       on the next ensureEngine()/analysis, exactly like the first boot — a
       settings change never downloads 95 MB on its own. */
    if (!this.worker && !this._initOp) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
      if (this.state !== "idle") this._setState("idle");
      this._emitProgress({ engine: targetId, phase: "idle", percent: null, loaded: null, total: null, speedText: null, etaText: null });
      return;
    }
    /* An init in flight belongs to the old choice: settle its caller promise
       with a clear cancellation reason so nothing stays pending, then tear the
       half-started session down. A late uciok/readyok from that worker is
       ignored by the session guard. app.js suppresses the stale error by its
       own generation token, so the user never sees it. */
    if (this._initOp && !this._initOp.settled) {
      const rejectOld = this.readyReject;
      this._initOp = null;
      this.ready = null;
      this.readyResolve = null;
      this.readyReject = null;
      if (rejectOld) rejectOld(Object.assign(new Error("Engine switched while loading"), { code: "engine-switched" }));
    }
    this._teardownWorker("engine-switched");
    this.restarts = 0;
    /* A settled init promise of the old build must never satisfy a future
       init(): the new build has to spawn and handshake for real. */
    this.ready = null;
    this.readyResolve = null;
    this.readyReject = null;
    this._initOp = null;
    if (this.state !== "idle") this._setState("idle");
    this._emitProgress({ engine: targetId, phase: "idle", percent: null, loaded: null, total: null, speedText: null, etaText: null });
  }

  /* Identifier of the engine actually running ("full" / "lite") or the one
     that will be spawned next; the UI shows which one is active. */
  getEngineId() {
    if (this.state === "ready" || this.state === "thinking") return this.activeEngineId;
    return this._nextEngineId();
  }

  _applyPendingOptions({ beforeSearch = false } = {}) {
    if (!this.pendingOptions.size) return;
    if (!beforeSearch && this.active) return;
    if (this.state !== "ready" && this.state !== "thinking") return;
    for (const [name, value] of this.pendingOptions) {
      this._send(`setoption name ${name} value ${value}`);
    }
    this.pendingOptions.clear();
  }

  getOptions() {
    return Object.fromEntries(this.engineOptions);
  }

  quit() {
    this._teardownWorker("quit");
    this.ready = null;
    this._initOp = null;
    this._setState("idle");
    /* An init still pending when quit() is called must not stay pending. */
    const pending = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    if (pending) pending(Object.assign(new Error("Engine stopped"), { code: "quit" }));
    this._lastProgress = null;
    this._emitProgress({ engine: null, phase: "idle", percent: null, loaded: null, total: null, speedText: null, etaText: null });
  }
}

export function povSignOf(fen) {
  const parts = String(fen || "").split(" ");
  return parts[1] === "b" ? -1 : 1;
}

export function parseInfo(line) {
  const tokens = line.split(/\s+/);
  const out = { depth: null, seldepth: null, multipv: null, cp: null, mate: null, pv: [], nodes: null, nps: null, time: null };
  for (let i = 1; i < tokens.length; i++) {
    const key = tokens[i];
    const next = tokens[i + 1];
    if (key === "depth") { out.depth = Number(next); i++; }
    else if (key === "seldepth") { out.seldepth = Number(next); i++; }
    else if (key === "multipv") { out.multipv = Number(next); i++; }
    else if (key === "nodes") { out.nodes = Number(next); i++; }
    else if (key === "nps") { out.nps = Number(next); i++; }
    else if (key === "time") { out.time = Number(next); i++; }
    else if (key === "score") {
      if (next === "cp") { out.cp = Number(tokens[i + 2]); i += 2; }
      else if (next === "mate") { out.mate = Number(tokens[i + 2]); i += 2; }
    } else if (key === "pv") {
      out.pv = tokens.slice(i + 1);
      break;
    }
  }
  return out.multipv == null && out.depth == null ? null : out;
}
