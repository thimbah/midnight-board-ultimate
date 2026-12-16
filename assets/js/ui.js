/* Small shared UI utilities: DOM lookup, toasts, dialogs, labels. */
import { getLang, t } from "./i18n.js";
import { pieceSVG } from "./pieces.js";

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

let toastTimer = null;
export function toast(message) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

const PIECE_NAMES = {
  ar: { k: "ملك", q: "وزير", r: "رخ", b: "فيل", n: "حصان", p: "بيدق" },
  en: { k: "king", q: "queen", r: "rook", b: "bishop", n: "knight", p: "pawn" }
};

export function pieceName(ch, lang = getLang()) {
  if (!ch) return "";
  const table = PIECE_NAMES[lang] || PIECE_NAMES.ar;
  return table[ch.toLowerCase()] || "";
}

export function squareLabel(square, piece, lang = getLang()) {
  if (!piece) return lang === "ar" ? `المربع ${square}` : `Square ${square}`;
  const white = piece === piece.toUpperCase();
  const name = pieceName(piece, lang);
  if (lang === "ar") return `المربع ${square} — ${name} ${white ? "أبيض" : "أسود"}`;
  return `${square} — ${white ? "white" : "black"} ${name}`;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const dialogOpeners = new WeakMap();

function visibleFocusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter((node) => {
    if (node.hidden || node.closest("[hidden]")) return false;
    const rect = node.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0 || node === document.activeElement;
  });
}

export function openDialog(el, { initialFocus = null } = {}) {
  if (!el) return;
  if (el.hidden) {
    const opener = document.activeElement;
    if (opener && opener !== document.body && !el.contains(opener)) dialogOpeners.set(el, opener);
  }
  el.hidden = false;
  el.dataset.open = "true";
  const target = initialFocus || el.querySelector("[autofocus]") || visibleFocusables(el)[0] || el.querySelector(".modal__card");
  if (target) {
    if (!target.matches(FOCUSABLE) && !target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
  }
}

export function closeDialog(el) {
  if (!el) return;
  const wasOpen = !el.hidden;
  el.hidden = true;
  delete el.dataset.open;
  if (!wasOpen) return;
  const opener = dialogOpeners.get(el);
  dialogOpeners.delete(el);
  if (opener && opener.isConnected && typeof opener.focus === "function") {
    const target = opener.closest("[hidden]") ? null : opener;
    if (target) target.focus({ preventScroll: true });
  }
}

/* Keeps Tab / Shift+Tab inside the open dialog and restores focus on Escape. */
if (typeof document !== "undefined") {
  document.addEventListener("keydown", (ev) => {
    const dialog = document.querySelector('.modal[data-open="true"]:not([hidden])');
    if (!dialog) return;
    if (ev.key === "Tab") {
      const items = visibleFocusables(dialog);
      if (!items.length) {
        ev.preventDefault();
        const card = dialog.querySelector(".modal__card");
        if (card) card.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (ev.shiftKey && (active === first || !dialog.contains(active))) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && (active === last || !dialog.contains(active))) {
        ev.preventDefault();
        first.focus();
      }
    }
  });
}

/* Shared promotion chooser. Resolves with "q"|"r"|"b"|"n" or null. */
let promoResolver = null;
export function askPromotion(color) {
  return new Promise((resolve) => {
    const dialog = document.getElementById("promoDialog");
    const grid = document.getElementById("promoGrid");
    if (!dialog || !grid) { resolve(null); return; }
    promoResolver = resolve;
    grid.innerHTML = ["q", "r", "b", "n"].map((kind) => {
      const piece = color === "w" ? kind.toUpperCase() : kind;
      const name = kind === "n" ? pieceName("n") : pieceName(kind);
      return `<button type="button" class="promo-choice" data-kind="${kind}" aria-label="${escapeHtml(name)}">${pieceSVG(piece)}</button>`;
    }).join("");
    [...grid.querySelectorAll(".promo-choice")].forEach((btn) => {
      btn.addEventListener("click", () => {
        const fn = promoResolver;
        promoResolver = null;
        closeDialog(dialog);
        if (fn) fn(btn.dataset.kind);
      });
    });
    openDialog(dialog);
  });
}

/* Close without choosing resolves with null. */
export function settlePromotion() {
  const dialog = document.getElementById("promoDialog");
  if (dialog && !dialog.hidden) closeDialog(dialog);
  const fn = promoResolver;
  promoResolver = null;
  if (fn) fn(null);
}

export function bindDialogDismiss(el) {
  if (!el) return;
  if (el.dataset.dismissBound === "true") return;
  el.dataset.dismissBound = "true";
  el.addEventListener("click", (ev) => {
    if (ev.target !== el) return;
    if (el.id === "promoDialog") settlePromotion();
    else closeDialog(el);
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || el.hidden) return;
    if (el.id === "promoDialog") settlePromotion();
    else closeDialog(el);
  });
}

export function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function formatNumber(n) {
  if (!Number.isFinite(n)) return "0";
  return n.toLocaleString("en-US");
}

export function downloadText(filename, text, type = "text/plain") {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (err) {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.cssText = "position:fixed;opacity:0;";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    area.remove();
    return ok;
  }
}

export function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/* Promise-based confirmation dialog (#confirmDialog). Resolves false when the
   dialog is dismissed with Escape or the backdrop. */
export function confirmDialog(message, { title = null, confirmLabel = null } = {}) {
  const dialog = document.getElementById("confirmDialog");
  if (!dialog) return Promise.resolve(window.confirm(message));
  const text = document.getElementById("confirmText");
  const titleEl = document.getElementById("confirmTitle");
  const okBtn = document.getElementById("confirmOk");
  const cancelBtn = document.getElementById("confirmCancel");
  if (text) text.textContent = message;
  if (titleEl) titleEl.textContent = title || titleEl.textContent;
  if (okBtn && confirmLabel) okBtn.textContent = confirmLabel;
  bindDialogDismiss(dialog);
  return new Promise((resolve) => {
    let settled = false;
    const onPointerDown = (ev) => {
      if (ev.target === dialog) finish(false);
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      okBtn.removeEventListener("click", onOk);
      cancelBtn.removeEventListener("click", onCancel);
      dialog.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey, true);
      closeDialog(dialog);
      resolve(value);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (ev) => {
      if (ev.key === "Escape" && !dialog.hidden) {
        ev.stopPropagation();
        finish(false);
      }
    };
    okBtn.addEventListener("click", onOk);
    cancelBtn.addEventListener("click", onCancel);
    dialog.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey, true);
    openDialog(dialog, { initialFocus: cancelBtn || okBtn });
  });
}

export function englishDate() {
  return new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

export { t };
