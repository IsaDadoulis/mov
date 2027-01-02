/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* eslint-env browser */
/* global RPMSendAsyncMessage */

// Mov: Pouli on the new tab page. Loaded by
// browser/extensions/newtab/prerendered/activity-stream.html (and the
// about:home cache template) after the page's own scripts.
//
// Adds a row of suggestion chips under the search box. Clicking only opens the Pouli panel (in the browser window):
// the message goes through the new tab's existing channel
// (ActivityStream:ContentToMain) and is handled in AboutNewTabParent.sys.mjs
// by MovAskPouli.openWith() in pouli-window.js. Nothing is sent online, and
// the page can't make Pouli do anything the user couldn't type themselves.

(function () {
  "use strict";

  const MESSAGE = "MOV_ASK_POULI";
  const CHIPS_ID = "mov-pouli-chips";

  // [label, action, text, icon path]
  const CHIPS = [
    ["Bir konuyu anlat", "fill", "Şunu kısaca anlatır mısın: ", "M4 5h16v11H11l-4 4v-4H4zM8 9h8M8 12h5"],
    ["Bir metni sadeleştir", "fill", "Şu metni daha sade bir dille yaz:\n", "M4 6h16M4 11h11M4 16h7M18 11v8M15 16l3 3 3-3"],
    ["Bir PDF özetle", "attach", "", "M7 3h7l4 4v14H7zM14 3v4h4M10 12h5M10 16h5"],
  ];

  const CSS = `
#${CHIPS_ID} button:focus-visible {
  outline: 2px solid #b91c1c;
  outline-offset: 2px;
}
/* .search-wrapper is a grid (subgrid columns); span all of them so the
   chips sit centred under the search box instead of in the first column. */
#${CHIPS_ID} {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 14px;
}
#${CHIPS_ID} button {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--mov-newtab-line, #dedae8);
  border-radius: 0;
  background: var(--newtab-background-card, #fff);
  color: inherit;
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}
#${CHIPS_ID} button:hover { border-color: #b91c1c; }
#${CHIPS_ID} svg {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
#${CHIPS_ID} svg { color: #b91c1c; }
:root[lwt-newtab-brighttext] #${CHIPS_ID} svg { color: #f87171; }
:root[lwt-newtab-brighttext] #${CHIPS_ID} button:hover { border-color: #f87171; }
`;

  function send(action, text = "") {
    try {
      RPMSendAsyncMessage("ActivityStream:ContentToMain", {
        type: MESSAGE,
        data: { action, text },
      });
    } catch (err) {
      console.error("[Pouli] New tab couldn't reach the browser:", err);
    }
  }

  function icon(d) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
    return svg;
  }

  function makeChips() {
    const row = document.createElement("div");
    row.id = CHIPS_ID;
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Kırmızı Kuş’a sor");
    for (const [label, action, text, d] of CHIPS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.append(icon(d), document.createTextNode(label));
      btn.addEventListener("click", () => send(action, text));
      row.appendChild(btn);
    }
    return row;
  }

  /** Add the chips if the page's search box is there and they aren't. */
  function place() {
    const inner = document.querySelector(".search-wrapper .search-inner-wrapper");
    if (!inner) {
      return; // search box turned off in the new tab settings
    }
    if (!document.getElementById(CHIPS_ID)) {
      inner.after(makeChips());
    }
  }

  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  // The page is drawn by React after load and redrawn when settings change,
  // so keep putting the controls back when they're missing.
  const root = document.getElementById("root") || document.body;
  let queued = false;
  new MutationObserver(() => {
    if (!queued) {
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        place();
      });
    }
  }).observe(root, { childList: true, subtree: true });
  place();
})();
