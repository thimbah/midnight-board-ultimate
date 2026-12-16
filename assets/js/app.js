/* Application shell: settings, routing, engine lifecycle and view wiring.
 * Views other than Analysis are imported on first use so boot only pays for
 * the board, the rules and the shell. */
import { EngineManager } from "./engine-manager.js";
import { createAnalysisView } from "./analysis-controller.js";
import { read, write, storageInfo } from "./storage-manager.js";
import { setLang, getLang, t, applyI18n, onLangChange } from "./i18n.js";
import { $, $$, toast, openDialog, closeDialog, bindDialogDismiss, todayKey } from "./ui.js";
import { configure as configureTablebase } from "./tablebase.js";
import { SEARCH_DEFAULTS, SEARCH_LIMITS, HASH_OPTIONS, clampSearch } from "./search-settings.js";

const DEFAULT_SETTINGS = {
  theme: "dark",
  lang: "ar",
  coords: true,
  autoAnalyze: false,
  arrows: true,
  animate: true,
  tablebase: false,
  depth: SEARCH_DEFAULTS.depth,
  movetime: SEARCH_DEFAULTS.movetime,
  multipv: SEARCH_DEFAULTS.multipv,
  hash: SEARCH_DEFAULTS.hash,
  /* Stockfish 19 Lite single-threaded (~1.8 MB) is the default. Full (~95 MB)
     is opt-in and never downloaded unless the user explicitly picks it.
     Lazy: the engine loads on the first analysis request, never at boot. */
  engine: "lite"
};

const settings = { ...DEFAULT_SETTINGS, ...(read("settings", {}) || {}) };
/* Older builds stored "auto" (Full first), which would download the 95 MB
   build on first analysis. Migrate anything that is not an explicit "full"
   to lite; the user can still opt into Full in the settings dialog. */
if (settings.engine !== "full" && settings.engine !== "lite") settings.engine = "lite";

/* A settings file written by an older build (or edited by hand) may hold a
   value the engine would reject: sanitise the search limits once, at load, so
   every view reads one authoritative configuration. */
for (const key of ["depth", "movetime", "multipv", "hash"]) {
  settings[key] = clampSearch(key, settings[key]);
}

function saveSettings() {
  const res = write("settings", settings);
  if (!res.ok) toast(res.reason === "quota" ? t("storage.quota") : t("storage.unavailable"));
}

function getSettings() {
  return settings;
}

/* ── engine ───────────────────────────────────────────── */

const engine = new EngineManager({
  onStatus(state, detail) {
    const chip = $("#engineChip");
    const label = $("#engineChipLabel");
    if (!chip) return;
    chip.dataset.state = state;
    const key = {
      idle: "engine.idle",
      loading: "engine.loading",
      ready: "engine.ready",
      thinking: "engine.thinking",
      recovering: "engine.recovering",
      error: "engine.error"
    }[state] || "engine.loading";
    label.textContent = detail && state === "error" ? detail : t(key);
    chip.title = detail || "";
    /* A new load (or a success) clears an old engine error banner: the user
       must never see a stale "Full failed" message next to a running engine. */
    if (state === "loading" || state === "ready") hideEngineBanner();
    renderEngineProgress();
    updateEngineBadge();
  },
  onProgress(p) { renderEngineProgress(p); },
  engine: settings.engine
});

/* Keep the chip honest in every state: the label shows what the engine is
   doing (idle = nothing downloaded yet), the badge appears only while a lite
   build is actually running. */
function updateEngineBadge() {
  const badge = $("#engineBadge");
  const label = $("#engineChipLabel");
  if (label && engine.state === "idle") label.textContent = t("engine.idle");
  if (!badge) return;
  badge.dataset.engine = engine.engineChoice;
  const id = engine.getEngineId();
  const active = engine.state === "ready" || engine.state === "thinking";
  badge.hidden = !(id === "lite" && active);
  badge.textContent = t("engine.liteBadge");
}

/* ── engine download progress (real numbers only) ────────────────────────
   The Stockfish builds post { percent, loaded, total, speedText, etaText } on
   a dedicated MessagePort; EngineManager forwards every snapshot here. The UI
   never invents a percentage: without a percent it shows an indeterminate
   bar and whatever byte counts the engine actually reported. */
let lastProgress = null;
function renderEngineProgress(p) {
  if (p) lastProgress = p;
  else if (p === null) lastProgress = null; /* explicit reset: engine changed */
  const box = $("#engineProgress");
  if (!box) return;
  const state = engine.state;
  /* Recovering (engine crashed, restart in progress) keeps the box visible
     with its own honest label; ready/error/idle hide it. */
  if (state === "recovering") {
    showProgressBox(box, {
      label: t("engine.progressRecovering"),
      indeterminate: true,
      pct: "…",
      meta: ""
    });
    return;
  }
  const phase = lastProgress ? lastProgress.phase : null;
  const visible = phase === "downloading" || phase === "verifying" || phase === "initializing" || phase === "cached";
  if (!lastProgress || state === "error" || state === "idle" || !visible) {
    box.hidden = true;
    const cancelBtn = $("#engineProgressCancel");
    if (cancelBtn) cancelBtn.hidden = true;
    /* Hiding must also clear the numbers: the next session starts from its own
       first snapshot, so a stale "100%" can never flash in between. */
    const pctEl = $("#engineProgressPct");
    const metaEl = $("#engineProgressMeta");
    if (pctEl) pctEl.textContent = "";
    if (metaEl) metaEl.textContent = "";
    return;
  }
  const engineName = lastProgress.engine === "lite" ? "Lite" : "Full";
  let label;
  if (phase === "verifying") label = t("engine.progressVerifying", { engine: engineName });
  else if (phase === "cached") label = t("engine.progressCached", { engine: engineName });
  else if (phase === "initializing" || (typeof lastProgress.percent === "number" && lastProgress.percent >= 100)) {
    label = t("engine.progressInitializing", { engine: engineName });
  } else {
    label = t("engine.progressDownloading", { engine: engineName });
  }
  const pct = typeof lastProgress.percent === "number"
    ? Math.round(lastProgress.percent) + "%"
    : "…";
  const showCancel = phase === "downloading" || phase === "verifying" || phase === "initializing";
  showProgressBox(box, {
    label,
    indeterminate: typeof lastProgress.percent !== "number",
    pct,
    meta: progressMetaText(lastProgress),
    showCancel
  });
}

function showProgressBox(box, { label, indeterminate, pct, meta, showCancel = false }) {
  box.hidden = false;
  box.classList.toggle("is-indeterminate", !!indeterminate);
  const labelEl = $("#engineProgressLabel");
  const pctEl = $("#engineProgressPct");
  const metaEl = $("#engineProgressMeta");
  if (labelEl) labelEl.textContent = label;
  if (pctEl) pctEl.textContent = pct;
  if (metaEl) metaEl.textContent = meta || "";
  const cancelBtn = $("#engineProgressCancel");
  if (cancelBtn) cancelBtn.hidden = !showCancel;
  const fill = $("#engineProgressFill");
  if (fill) {
    fill.style.width = indeterminate ? "100%" : (typeof pct === "string" && pct.endsWith("%") ? pct : "0%");
  }
  box.setAttribute("aria-valuenow", typeof pct === "string" && pct.endsWith("%") ? String(parseInt(pct, 10) || 0) : "0");
}

function progressMetaText(p) {
  const parts = [];
  const fmt = new Intl.NumberFormat(getLang() === "en" ? "en" : "ar", { maximumFractionDigits: 1 });
  const mb = (bytes) => fmt.format(bytes / 1048576);
  if (typeof p.loaded === "number" && typeof p.total === "number") {
    parts.push(t("engine.progressSizes", { loaded: mb(p.loaded), total: mb(p.total) }));
  } else if (typeof p.loaded === "number") {
    parts.push(t("engine.progressLoaded", { loaded: mb(p.loaded) }));
  }
  if (p.speedText) parts.push(p.speedText);
  if (p.etaText) parts.push(p.etaText);
  return parts.join(" · ");
}

function hideEngineBanner() {
  const banner = $("#engineBanner");
  if (banner) banner.hidden = true;
}

/* Lazy loading: nothing engine-related is fetched at boot. The first request
   that needs analysis calls ensureEngine(), which downloads and initialises
   the chosen build once; afterwards the running engine is reused for the rest
   of the session (the browser HTTP cache keeps the wasm for reloads).
   engineGeneration invalidates state that belonged to a previous engine
   choice: when the user switches builds mid-load, the old init promise
   rejects with "engine-switched", its error is suppressed (the NEW choice
   decides what the user sees) and the next ensureEngine() boots the new
   build instead of returning the stale promise. */
let enginePromise = null;
let engineGeneration = 0;
function ensureEngine() {
  /* The cached success belongs to a session that is still alive. After a
     terminal error or a teardown the promise must be dropped, otherwise the
     next analysis would be told "ready" about a worker that no longer exists. */
  if (enginePromise && engine.state !== "ready" && engine.state !== "thinking") enginePromise = null;
  if (enginePromise) return enginePromise;
  const gen = engineGeneration;
  const p = engine.init().then((mgr) => {
    if (gen !== engineGeneration) {
      /* A switch during the boot replaced this session: the new choice boots
         on its own ensureEngine(), this promise is not reused. */
      if (enginePromise === p) enginePromise = null;
      return mgr;
    }
    updateEngineBadge();
    return mgr;
  }).catch((err) => {
    if (enginePromise === p) enginePromise = null;
    const code = err && err.code;
    if (gen === engineGeneration && code !== "cancelled" && code !== "engine-switched") {
      const banner = $("#engineBanner");
      if (banner) {
        banner.hidden = false;
        let message = t("engine.failedHint");
        if (code === "webassembly-unsupported") message = t("engine.wasmUnsupported");
        else if (code === "integrity-mismatch") message = t("engine.integrityFailed");
        else if (code === "download-failed" || code === "timeout") message = t("engine.downloadFailed");
        banner.textContent = message;
      }
    }
    throw err;
  });
  enginePromise = p;
  return p;
}

/* Engine selector (Lite default / Full optional) in the settings panel. A
   change terminates the running build and the next analysis boots the new one;
   choosing Full never starts its 95 MB download by itself. */
function setEngineChoice(choice) {
  const next = choice === "full" ? "full" : "lite";
  settings.engine = next;
  saveSettings();
  /* Invalidate everything that belonged to the previous choice BEFORE the
     manager tears its session down: the old init promise (still loading, or
     just failed for the old build) must not touch the UI afterwards. */
  engineGeneration += 1;
  enginePromise = null;
  hideEngineBanner();
  engine.setEngine(next);
  const info = $("#engineInfo");
  if (info) {
    info.dataset.i18n = `settings.engineInfo.${next}`;
    info.textContent = t(info.dataset.i18n);
  }
  updateEngineBadge();
  renderEngineProgress(null);
}

/* User-initiated cancel of an engine download/initialization. No error banner:
   the engine simply returns to idle and any verified files already cached stay
   available for the next attempt. */
function cancelEngineLoad() {
  const cancelled = typeof engine.cancelInit === "function" ? engine.cancelInit() : false;
  if (!cancelled) return;
  engineGeneration += 1;
  enginePromise = null;
  hideEngineBanner();
  updateEngineBadge();
  renderEngineProgress(null);
  toast(t("engine.cancelled"));
}

const cancelProgressBtn = $("#engineProgressCancel");
if (cancelProgressBtn) cancelProgressBtn.addEventListener("click", cancelEngineLoad);

/* ── views ────────────────────────────────────────────── */

const analysis = createAnalysisView({
  engine,
  getSettings,
  savePosition: (payload) => savePosition(payload),
  ensureEngine: () => ensureEngine()
});

const views = {
  analysis: { el: $("#view-analysis"), activate: () => analysis.activate(), deactivate: () => analysis.deactivate() }
};

let savedPromise = null;
function ensureSaved() {
  if (savedPromise) return savedPromise;
  savedPromise = import("./saved-positions.js").then(({ createSavedView }) => {
    const view = createSavedView({
      onLoad: (fen) => {
        showView("analysis");
        if (analysis.loadFen(fen)) toast(t("saved.loaded"));
      }
    });
    views.saved = { el: $("#view-saved"), activate: () => view.activate(), deactivate: () => {} };
    return view;
  });
  return savedPromise;
}

let puzzlesPromise = null;
function ensurePuzzles() {
  if (puzzlesPromise) return puzzlesPromise;
  puzzlesPromise = import("./puzzle-controller.js").then(({ createPuzzleView }) => {
    const view = createPuzzleView();
    views.puzzles = { el: $("#view-puzzles"), activate: () => view.activate(), deactivate: () => view.deactivate(), getState: () => view.getState() };
    return view;
  });
  return puzzlesPromise;
}

let pgnPromise = null;
function ensurePgn() {
  if (pgnPromise) return pgnPromise;
  pgnPromise = import("./pgn-controller.js").then(({ createPgnView }) => {
    const view = createPgnView({ engine, getSettings, ensureEngine: () => ensureEngine() });
    views.pgn = { el: $("#view-pgn"), activate: () => view.activate(), deactivate: () => view.deactivate(), getState: () => view.getState() };
    return view;
  });
  return pgnPromise;
}

let openingsPromise = null;
function ensureOpenings() {
  if (openingsPromise) return openingsPromise;
  openingsPromise = import("./openings-view.js").then(({ createOpeningsView }) => {
    const view = createOpeningsView();
    views.openings = { el: $("#view-openings"), activate: () => view.activate(), deactivate: () => view.deactivate() };
    return view;
  });
  return openingsPromise;
}

function ensureView(name) {
  if (name === "puzzles") return ensurePuzzles();
  if (name === "pgn") return ensurePgn();
  if (name === "saved") return ensureSaved();
  if (name === "openings") return ensureOpenings();
  return Promise.resolve(views[name]);
}

async function savePosition({ fen }) {
  if (!fen) return;
  try {
    const view = await ensureSaved();
    view.add(fen);
    toast(t("saved.saved"));
  } catch (err) {
    toast(t("saved.saveFailed", { message: err.message }));
  }
}

let activeView = "analysis";

function showView(name, { fromHash = false } = {}) {
  if (!document.getElementById(`view-${name}`)) name = "analysis";
  activeView = name;
  $$(".nav__tab").forEach((tab) => {
    const on = tab.dataset.view === name;
    tab.classList.toggle("is-active", on);
    if (on) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  });
  $$("[data-view-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.viewPanel !== name;
  });
  document.body.dataset.view = name;
  if (!fromHash && location.hash !== `#${name}`) {
    try { history.replaceState(null, "", `#${name}`); } catch (err) { location.hash = name; }
  }
  if (views[name]) views[name].activate();
  else {
    const panel = document.querySelector(`[data-view-panel="${name}"]`);
    if (panel) panel.setAttribute("aria-busy", "true");
    ensureView(name)
      .then((view) => {
        if (activeView !== name) return;
        panel && panel.removeAttribute("aria-busy");
        view.activate();
      })
      .catch((err) => {
        panel && panel.removeAttribute("aria-busy");
        toast(t("view.failed", { message: err.message }));
      });
  }
  window.scrollTo({ top: 0, behavior: "auto" });
}

$$(".nav__tab").forEach((tab) => {
  tab.addEventListener("click", () => showView(tab.dataset.view));
});

window.addEventListener("hashchange", () => {
  const name = location.hash.replace("#", "") || "analysis";
  showView(name, { fromHash: true });
});

/* ── settings dialog ──────────────────────────────────── */

const settingsDialog = $("#settingsDialog");
const checks = {
  coords: $("#settingCoords"),
  autoAnalyze: $("#settingAuto"),
  arrows: $("#settingArrows"),
  animate: $("#settingAnimate"),
  tablebase: $("#settingTablebase")
};

/* Rebuilds the Hash select from HASH_OPTIONS — the same list that backs
 * SEARCH_LIMITS.hash and the value sent to the engine — keeping the current
 * value when it is still allowed. */
function syncHashSelect(select) {
  if (!select) return;
  const current = String(clampSearch("hash", settings.hash));
  select.innerHTML = "";
  for (const mb of HASH_OPTIONS) {
    const option = document.createElement("option");
    option.value = String(mb);
    option.textContent = String(mb);
    select.appendChild(option);
  }
  select.value = HASH_OPTIONS.includes(Number(current)) ? current : String(HASH_OPTIONS[0]);
}

function syncSettingsUI() {
  for (const [key, input] of Object.entries(checks)) {
    if (input) input.checked = !!settings[key];
  }
  const depth = $("#settingDepth");
  if (depth) applySelectValue(depth, clampSearch("depth", settings.depth));
  const movetime = $("#settingMovetime");
  if (movetime) applySelectValue(movetime, clampSearch("movetime", settings.movetime));
  const multipv = $("#settingMultipv");
  if (multipv) applySelectValue(multipv, clampSearch("multipv", settings.multipv));
  const hash = $("#settingHash");
  if (hash) {
    /* The options come from the same authoritative list the engine clamp uses,
       so the dialog can never offer a size the engine would reject. */
    syncHashSelect(hash);
    applySelectValue(hash, clampSearch("hash", settings.hash));
  }
  const info = $("#storageInfo");
  if (info) {
    const state = storageInfo();
    info.textContent = t("settings.storage", { backend: state.backend });
  }
}

$("#settingsBtn").addEventListener("click", () => {
  syncSettingsUI();
  openDialog(settingsDialog);
});
$("#settingsClose").addEventListener("click", () => closeDialog(settingsDialog));
bindDialogDismiss(settingsDialog);

for (const [key, input] of Object.entries(checks)) {
  if (!input) continue;
  input.addEventListener("change", () => {
    settings[key] = input.checked;
    saveSettings();
    applySettings();
    if (key === "tablebase") configureTablebase({ enabled: settings.tablebase });
  });
}
const depthInput = $("#settingDepth");
if (depthInput) {
  depthInput.addEventListener("change", () => {
    settings.depth = clampSearch("depth", depthInput.value);
    applySelectValue(depthInput, settings.depth);
    saveSettings();
    applySettings();
    if (typeof analysis.settingsChanged === "function") analysis.settingsChanged();
  });
}

const movetimeInput = $("#settingMovetime");
if (movetimeInput) {
  movetimeInput.addEventListener("change", () => {
    settings.movetime = clampSearch("movetime", movetimeInput.value);
    applySelectValue(movetimeInput, settings.movetime);
    saveSettings();
    applySettings();
    if (typeof analysis.settingsChanged === "function") analysis.settingsChanged();
  });
}

const multipvInput = $("#settingMultipv");
if (multipvInput) {
  multipvInput.addEventListener("change", () => {
    settings.multipv = clampSearch("multipv", multipvInput.value);
    applySelectValue(multipvInput, settings.multipv);
    saveSettings();
    applySettings();
    if (typeof analysis.settingsChanged === "function") analysis.settingsChanged();
  });
}

const hashInput = $("#settingHash");
if (hashInput) {
  hashInput.addEventListener("change", () => {
    settings.hash = clampSearch("hash", hashInput.value);
    applySelectValue(hashInput, settings.hash);
    saveSettings();
    applySettings();
  });
}

const engineSelect = $("#settingEngine");
const engineInfoEl = $("#engineInfo");
function syncEngineInfo() {
  if (!engineInfoEl) return;
  engineInfoEl.dataset.i18n = `settings.engineInfo.${settings.engine}`;
  engineInfoEl.textContent = t(engineInfoEl.dataset.i18n);
}
if (engineSelect) {
  applySelectValue(engineSelect, settings.engine || "lite");
  syncEngineInfo();
  engineSelect.addEventListener("change", () => {
    setEngineChoice(engineSelect.value);
    applySelectValue(engineSelect, settings.engine);
  });
}

const resetBtn = $("#settingsReset");
if (resetBtn) {
  resetBtn.addEventListener("click", () => {
    Object.assign(settings, DEFAULT_SETTINGS);
    saveSettings();
    applySettings();
    syncSettingsUI();
    if (engine.engineChoice !== settings.engine) setEngineChoice(settings.engine);
    syncEngineInfo();
    if (typeof analysis.settingsChanged === "function") analysis.settingsChanged();
    toast(t("settings.resetDone"));
  });
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === "light" ? "light" : "dark";
}

function applyLang(lang) {
  settings.lang = setLang(lang);
  saveSettings();
  $$("#langBtn span").forEach((span) => { span.textContent = settings.lang === "ar" ? "EN" : "AR"; });
  const langBtn = $("#langBtn");
  if (langBtn) {
    langBtn.setAttribute("aria-label", settings.lang === "ar" ? "Switch to English" : "التبديل إلى العربية");
    langBtn.title = settings.lang === "ar" ? "English" : "العربية";
  }
  applyI18n(document);
}

function applySettings() {
  for (const boardEl of $$(".board")) {
    boardEl.classList.toggle("hide-coords", !settings.coords);
    boardEl.classList.toggle("is-animated", settings.animate);
  }
  configureTablebase({ enabled: settings.tablebase });
  if (engine && typeof engine.setOption === "function") {
    engine.setOption("Hash", clampSearch("hash", settings.hash));
  }
  /* The default depth and line count are settings, so the controls that send
     them must show them: a select left at 14 while Settings says 18 is a value
     the user believes is applied and the engine never receives. */
  applySelectValue($("#depthSelect"), clampSearch("depth", settings.depth));
  applySelectValue($("#pgnDepthSelect"), clampSearch("depth", settings.depth));
  applySelectValue($("#linesSelect"), clampSearch("multipv", settings.multipv));
}

/* A stored value may not exist among the options (older settings file, edited
   storage): fall back to the nearest option so the control never goes blank. */
function applySelectValue(select, value) {
  if (!select) return;
  const values = Array.from(select.options).map((option) => Number(option.value)).filter((option) => Number.isFinite(option));
  if (!values.length) return;
  if (values.includes(value)) {
    select.value = String(value);
    return;
  }
  const nearest = values.reduce((best, option) => (Math.abs(option - value) < Math.abs(best - value) ? option : best));
  select.value = String(nearest);
}

onLangChange(() => {
  applySettings();
  analysis.render();
  if (views.pgn) views.pgn.activate();
  if (views.saved) views.saved.activate();
});

/* ── header controls ──────────────────────────────────── */

$("#themeBtn").addEventListener("click", () => {
  settings.theme = settings.theme === "light" ? "dark" : "light";
  applyTheme(settings.theme);
  saveSettings();
});

$("#langBtn").addEventListener("click", () => {
  applyLang(settings.lang === "ar" ? "en" : "ar");
});

/* ── boot ─────────────────────────────────────────────── */

/* Engine cache (sw.js): the first engine download fills Cache Storage and
   later visits start Stockfish from there. Best-effort — a browser without
   service workers simply keeps downloading as before. */
function registerEngineCache() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  try {
    const root = new URL("../../", import.meta.url);
    navigator.serviceWorker.register(new URL("sw.js", root), { scope: root.pathname })
      .then(() => {
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      })
      .catch(() => {});
  } catch (_) { /* ignore */ }
}
registerEngineCache();

applyTheme(settings.theme);
applyLang(settings.lang);
applySettings();
syncSettingsUI();
updateEngineBadge();

const urlFen = new URLSearchParams(location.search).get("fen");
if (urlFen) {
  if (!analysis.loadFen(urlFen)) toast(t("analysis.invalidFen", { message: "" }));
} else {
  const restored = read("lastPosition", null);
  if (restored && restored.fen && restored.date === todayKey()) {
    analysis.loadFen(restored.fen, { announce: false });
  }
}

const initial = location.hash.replace("#", "") || "analysis";
showView(initial, { fromHash: true });

/* Show the engine state in the chip before the first analysis loads it: idle
   (not loaded), with no engine file requested at boot. */
updateEngineBadge();

const persistPosition = () => {
  write("lastPosition", { fen: analysis.getFen(), date: todayKey() });
};
window.addEventListener("pagehide", persistPosition);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") persistPosition();
});

/* Exposed for the browser test suite; not an API for consumers. */
window.__midnightBoard = { engine, analysis, showView, settings, getSettings, views, ensureEngine, setEngineChoice, updateEngineBadge };
