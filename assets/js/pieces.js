/* Vector chess pieces (45×45 grid). Original Midnight Board set. */
const BASE = "M14 36.4h17c.5 2 .9 3.6 1.3 4.4.2.6-.3 1.2-1 1.2H13.7c-.7 0-1.2-.6-1-1.2.4-.8.8-2.4 1.3-4.4z";

const ART = {
  k: ["M22.5 7.8a4.9 4.9 0 0 1 0 9.8 4.9 4.9 0 0 1 0-9.8z",
    "M18.8 16.9c.9 1.4 1.4 2.9 1.2 4.6-.2 1.9-1.4 3.6-2.2 5.5-1 2.3-1.5 5.3-1.5 9h12.4c0-3.7-.5-6.7-1.5-9-.8-1.9-2-3.6-2.2-5.5-.2-1.7.3-3.2 1.2-4.6z", BASE],
  n: ["M25.6 5.6c-.8-.3-1.7-.4-2.5-.3-2 .3-3.9 1.4-5.2 3-1.5 1.8-2.4 4.1-3 6.4-.4 1.7-1.1 3.3-1.9 4.8-.9 1.6-2 3.1-2.6 4.9-.3 1 0 2 .9 2.6.8.5 1.9.5 2.8.1 1.2-.5 2.3-1.2 3.3-2.1-.1 2-.7 3.9-1.5 5.7-.9 2-1.5 4.2-1.6 6.4h17.3c.5-5.8.2-11.6-1.3-17.3-1-3.9-2.7-7.6-4.9-10.9-1-1.5-2.2-2.8-3.6-3.8-.9-.6-1.9-1.1-2.9-1.4z", BASE],
  b: ["M22.5 4.4a2 2 0 0 1 0 4 2 2 0 0 1 0-4z",
    "M22.5 8.4c5.3 2.1 8.4 5.7 8.4 9.7 0 3-1.7 5.5-4.3 7.2H18.4c-2.6-1.7-4.3-4.2-4.3-7.2 0-4 3.1-7.6 8.4-9.7z",
    "M14.9 25.3h15.2v2.7H14.9z",
    "M16.6 28h11.8c1 2.7 1.5 5.4 1.6 8.4H15c.1-3 .6-5.7 1.6-8.4z", BASE],
  r: ["M12.9 9h4.5v3.2h3.4V9h3.4v3.2h3.4V9h4.5v6l-1.6 2.2v9.5l1.9 2.5v5.2H12.6v-5.2l1.9-2.5v-9.5L12.9 15z", BASE],
  q: ["M12.9 20.7c-1-2.3-1.5-4.7-1.2-7.3l3.2 3.6 2.1-7.4 3.1 5.2 2.4-8.4 2.4 8.4 3.1-5.2 2.1 7.4 3.2-3.6c.3 2.6-.2 5-1.2 7.3z",
    "M12.8 20.7h19.4c.7 0 1.2.6 1.1 1.3l-.6 2.4c-.1.5-.6.9-1.1.9H13.4c-.5 0-1-.4-1.1-.9l-.6-2.4c-.1-.7.4-1.3 1.1-1.3z",
    "M15.1 25.3h14.8c1.2 3.7 1.9 7.4 2 11.1H13.1c.1-3.7.8-7.4 2-11.1z",
    "M11.7 11.9a1.5 1.5 0 0 1 0 3 1.5 1.5 0 0 1 0-3z",
    "M17 8.15a1.45 1.45 0 0 1 0 2.9 1.45 1.45 0 0 1 0-2.9z",
    "M22.5 4.7a1.7 1.7 0 0 1 0 3.4 1.7 1.7 0 0 1 0-3.4z",
    "M28 8.15a1.45 1.45 0 0 1 0 2.9 1.45 1.45 0 0 1 0-2.9z",
    "M33.3 11.9a1.5 1.5 0 0 1 0 3 1.5 1.5 0 0 1 0-3z", BASE],
  p: ["M22.5 9.4a4.6 4.6 0 0 1 2.5 8.5c-.4.3-.6.7-.4 1.1.5 1.2 1.2 2.7 1.7 4.2h-7.6c.5-1.5 1.2-3 1.7-4.2.2-.4 0-.8-.4-1.1a4.6 4.6 0 0 1 2.5-8.5z",
    "M17.6 25.2h9.8v2.2h-9.8z", BASE]
};

const DETAIL = {
  q: [
    { d: "M15.4 18.2c4.7 1.7 9.5 1.7 14.2 0", width: 0.9 },
    { d: "M18.9 27.1c-.4 3-.6 6.2-.6 9.3" },
    { d: "M26.1 27.1c.4 3 .6 6.2.6 9.3" }
  ],
  n: [
    { d: "M17.1 12.9a1.05 1.05 0 0 1 0 2.1 1.05 1.05 0 0 1 0-2.1z", dot: true },
    { d: "M13.1 22.1c.9.2 1.7.8 2.2 1.6" },
    { d: "M26 9c1.4 2.4 2.5 5 3.2 7.7.8 2.8 1.2 5.7 1.2 8.6" }
  ],
  b: [{ d: "M19.7 13.6l5.6 5.4", width: 1.6 }]
};

const SKIN = {
  w: {
    fill: "url(#mbWhiteFill)",
    stroke: "#0b111d",
    detail: "rgba(11,17,29,.66)",
    strokeWidth: 1.9,
    rim: ""
  },
  b: {
    fill: "url(#mbBlackFill)",
    stroke: "#01030a",
    detail: "rgba(250,231,190,.8)",
    strokeWidth: 1.9,
    rim: "rgba(246,221,166,.58)"
  }
};

/* Pawns use a flat, fully saturated side colour instead of the shared
   gradient so they stand out at a glance on both square colours. */
const PAWN_FILL = { w: "#fdfaf3", b: "#0b0f18" };

let defsReady = false;

export function ensurePieceDefs() {
  if (defsReady || document.getElementById("mbPieceDefs")) return;
  const holder = document.createElement("div");
  holder.innerHTML = `<svg id="mbPieceDefs" width="0" height="0" aria-hidden="true" focusable="false" style="position:absolute">
    <defs>
      <linearGradient id="mbWhiteFill" x1="0" y1="0" x2="0.35" y2="1">
        <stop offset="0" stop-color="#ffffff"/><stop offset="0.5" stop-color="#fdfaf2"/><stop offset="1" stop-color="#e9dec7"/>
      </linearGradient>
      <linearGradient id="mbBlackFill" x1="0" y1="0" x2="0.35" y2="1">
        <stop offset="0" stop-color="#2f384b"/><stop offset="0.45" stop-color="#121723"/><stop offset="1" stop-color="#03050b"/>
      </linearGradient>
    </defs>
  </svg>`;
  document.body.prepend(holder.firstElementChild);
  defsReady = true;
}

export function isWhitePiece(ch) { return ch === ch.toUpperCase(); }

export function pieceSVG(ch) {
  const kind = ch.toLowerCase();
  const white = isWhitePiece(ch);
  const skin = white ? SKIN.w : SKIN.b;
  const art = ART[kind];
  if (!art) return "";
  const detail = DETAIL[kind] || [];
  let paths = art.join(" ");
  let detailMarkup = "";
  for (const d of detail) {
    if (d.dot) detailMarkup += `<path d="${d.d}" fill="${skin.detail}" stroke="none"/>`;
    else detailMarkup += `<path d="${d.d}" fill="none" stroke="${skin.detail}" stroke-width="${d.width || 1.1}"/>`;
  }
  const fill = kind === "p" ? PAWN_FILL[white ? "w" : "b"] : skin.fill;
  return `<svg class="mb-piece mb-piece--${white ? "w" : "b"}" viewBox="0 0 45 45" aria-hidden="true" focusable="false">
    <g transform="translate(22.5 0) scale(1.12 1) translate(-22.5 0)">
      <path d="${paths}" fill="${fill}" stroke="${skin.stroke}" stroke-width="${skin.strokeWidth}" stroke-linejoin="round" paint-order="stroke"/>
      ${skin.rim ? `<path d="${paths}" fill="none" stroke="${skin.rim}" stroke-width="0.75" stroke-linejoin="round" pointer-events="none"/>` : ""}
      ${detailMarkup}
    </g>
  </svg>`;
}

export const PIECE_KINDS = ["k", "q", "r", "b", "n", "p"];
