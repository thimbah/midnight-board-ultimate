/* Saved positions: list, search, notes, load, delete, export and import.
 *
 * Entries are validated before they are written or rendered: an invalid FEN is
 * rejected at save time and dropped (with a count) at import/render time, so a
 * hand-edited backup cannot put the board in an impossible state. */
import { read, write, storageInfo, downloadJSON, readJSONFile, exportAll, importAll } from "./storage-manager.js";
import { miniBoardMarkup } from "./board-view.js";
import { t, onLangChange } from "./i18n.js";
import { $, $$, toast, escapeHtml, englishDate, confirmDialog } from "./ui.js";
import { Chess, validateFenDetailed, canonicalFen, positionKey } from "./chess-service.js";

const KEY = "savedPositions";
const MAX_ITEMS = 200;

function sanitize(list) {
  if (!Array.isArray(list)) return { items: [], dropped: 0 };
  const out = [];
  let dropped = 0;
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || typeof entry.fen !== "string") { dropped += 1; continue; }
    const validation = validateFenDetailed(entry.fen);
    if (!validation.ok) { dropped += 1; continue; }
    out.push({
      id: String(entry.id || `p${Math.random().toString(36).slice(2)}`),
      fen: canonicalFen(entry.fen),
      name: String(entry.name || entry.title || "").slice(0, 120),
      notes: String(entry.notes || "").slice(0, 2000),
      date: entry.date || entry.createdAt || new Date().toISOString()
    });
  }
  return { items: out, dropped };
}

export function createSavedView({ onLoad }) {
  const initial = sanitize(read(KEY, []));
  let items = initial.items;
  let filter = "";

  const els = {
    list: $("#savedList"),
    empty: $("#savedEmpty"),
    count: $("#savedCount"),
    search: $("#savedSearch"),
    exportBtn: $("#savedExport"),
    importInput: $("#savedImport"),
    backupBtn: $("#backupExport"),
    restoreInput: $("#backupImport")
  };

  function persist() {
    const result = write(KEY, items);
    if (!result.ok) {
      toast(result.reason === "quota" ? t("storage.quota") : t("storage.unavailable"));
    }
    return result.ok;
  }

  function filtered() {
    const q = filter.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) =>
      item.name.toLowerCase().includes(q) ||
      item.notes.toLowerCase().includes(q) ||
      item.fen.toLowerCase().includes(q)
    );
  }

  function render() {
    const list = filtered();
    if (els.empty) els.empty.hidden = list.length > 0;
    if (els.count) els.count.textContent = t("saved.count", { n: items.length });
    if (!els.list) return;
    els.list.innerHTML = list.map((item) => {
      let pieces = new Map();
      try {
        const game = new Chess(item.fen);
        for (const row of game.board()) for (const sq of row) if (sq) pieces.set(sq.square, sq.color === "w" ? sq.type.toUpperCase() : sq.type);
      } catch (err) { /* already validated */ }
      return `
      <article class="saved-card" data-id="${escapeHtml(item.id)}">
        <div class="mini-board" aria-hidden="true">${miniBoardMarkup(pieces)}</div>
        <div class="saved-card__body">
          <span class="saved-card__name">${escapeHtml(item.name || t("saved.untitled"))}</span>
          ${item.notes ? `<span class="saved-card__notes">${escapeHtml(item.notes)}</span>` : ""}
          <span class="saved-card__fen mono">${escapeHtml(item.fen)}</span>
          <span class="saved-card__date">${escapeHtml(String(item.date).slice(0, 10))}</span>
          <div class="saved-card__actions">
            <button type="button" class="ghost-btn" data-action="load">${escapeHtml(t("saved.load"))}</button>
            <button type="button" class="ghost-btn" data-action="edit">${escapeHtml(t("saved.edit"))}</button>
            <button type="button" class="ghost-btn danger" data-action="delete">${escapeHtml(t("saved.delete"))}</button>
          </div>
        </div>
      </article>`;
    }).join("");
    $$(".saved-card", els.list).forEach((card) => {
      const id = card.dataset.id;
      const item = items.find((x) => x.id === id);
      card.querySelector('[data-action="load"]').addEventListener("click", () => {
        if (!item) return;
        onLoad(item.fen);
      });
      card.querySelector('[data-action="edit"]').addEventListener("click", () => {
        if (!item) return;
        editItem(item, card);
      });
      card.querySelector('[data-action="delete"]').addEventListener("click", async () => {
        const ok = await confirmDialog(t("saved.confirmDelete"), { confirmLabel: t("saved.delete") });
        if (!ok) return;
        items = items.filter((x) => x.id !== id);
        persist();
        render();
        toast(t("saved.deleted"));
      });
    });
  }

  /* Inline editor: title + notes, saved only when the user confirms. */
  function editItem(item, card) {
    const body = card.querySelector(".saved-card__body");
    body.innerHTML = `
      <label class="field">
        <span>${escapeHtml(t("saved.nameLabel"))}</span>
        <input class="text-input" data-edit="name" maxlength="120" value="${escapeHtml(item.name)}">
      </label>
      <label class="field">
        <span>${escapeHtml(t("saved.notesLabel"))}</span>
        <textarea class="text-input" data-edit="notes" rows="3" maxlength="2000">${escapeHtml(item.notes)}</textarea>
      </label>
      <div class="saved-card__actions">
        <button type="button" class="primary-btn" data-action="save-edit">${escapeHtml(t("saved.saveEdit"))}</button>
        <button type="button" class="ghost-btn" data-action="cancel-edit">${escapeHtml(t("saved.cancel"))}</button>
      </div>`;
    body.querySelector('[data-action="cancel-edit"]').addEventListener("click", render);
    body.querySelector('[data-action="save-edit"]').addEventListener("click", () => {
      item.name = body.querySelector('[data-edit="name"]').value.slice(0, 120);
      item.notes = body.querySelector('[data-edit="notes"]').value.slice(0, 2000);
      persist();
      render();
      toast(t("saved.updated"));
    });
    body.querySelector('[data-edit="name"]').focus();
  }

  function add(fen, { name = "", notes = "" } = {}) {
    const validation = validateFenDetailed(fen);
    if (!validation.ok) {
      toast(t("saved.invalid", { message: validation.errors[0] ? validation.errors[0].message : "" }));
      return false;
    }
    const canonical = canonicalFen(fen);
    const key = positionKey(canonical);
    const existing = items.find((item) => positionKey(item.fen) === key);
    if (existing) {
      render();
      toast(t("saved.already", { name: existing.name || t("saved.untitled") }));
      return false;
    }
    items.unshift({
      id: `p${Date.now()}${Math.floor(Math.random() * 1000)}`,
      fen: canonical,
      name: name || t("saved.defaultName", { date: englishDate() }),
      notes,
      date: new Date().toISOString()
    });
    if (items.length > MAX_ITEMS) items = items.slice(0, MAX_ITEMS);
    const ok = persist();
    render();
    if (ok) toast(t("saved.saved"));
    return true;
  }

  function wire() {
    if (els.search) {
      els.search.addEventListener("input", () => {
        filter = els.search.value;
        render();
      });
    }
    els.exportBtn && els.exportBtn.addEventListener("click", () => {
      downloadJSON("midnight-board-positions.json", {
        app: "midnight-board",
        schema: 3,
        exportedAt: new Date().toISOString(),
        positions: items
      });
      toast(t("saved.exported"));
    });
    els.importInput && els.importInput.addEventListener("change", async () => {
      const file = els.importInput.files && els.importInput.files[0];
      if (!file) return;
      try {
        const data = await readJSONFile(file);
        const raw = Array.isArray(data) ? data : Array.isArray(data.positions) ? data.positions : null;
        if (!raw) throw new Error("shape");
        const { items: clean, dropped } = sanitize(raw);
        const seen = new Set(items.map((item) => positionKey(item.fen)));
        let added = 0;
        for (const entry of clean) {
          const key = positionKey(entry.fen);
          if (seen.has(key)) continue;
          seen.add(key);
          items.unshift({ ...entry, id: `p${Date.now()}${Math.floor(Math.random() * 100000)}` });
          added += 1;
        }
        if (items.length > MAX_ITEMS) items = items.slice(0, MAX_ITEMS);
        persist();
        render();
        toast(t("saved.imported", { n: added, dropped }));
      } catch (err) {
        toast(t("saved.importBad"));
      } finally {
        els.importInput.value = "";
      }
    });
    els.backupBtn && els.backupBtn.addEventListener("click", () => {
      downloadJSON("midnight-board-backup.json", exportAll());
      toast(t("storage.exported"));
    });
    els.restoreInput && els.restoreInput.addEventListener("change", async () => {
      const file = els.restoreInput.files && els.restoreInput.files[0];
      if (!file) return;
      try {
        const data = await readJSONFile(file);
        const result = importAll(data);
        if (!result.ok) {
          toast(result.error === "newer-schema" ? t("storage.newer") : t("storage.importBad"));
        } else {
          const fresh = sanitize(read(KEY, []));
          items = fresh.items;
          render();
          toast(t("storage.restored", { n: result.written, skipped: result.skipped }));
        }
      } catch (err) {
        toast(t("storage.importBad"));
      } finally {
        els.restoreInput.value = "";
      }
    });
  }

  const onChange = () => render();
  onLangChange(onChange);
  wire();
  render();

  return { add, render, activate: render, storageInfo };
}
