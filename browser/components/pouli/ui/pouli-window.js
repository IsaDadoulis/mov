/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* eslint-env mozilla/browser-window */

// Mov: per-window Pouli UI, loaded into every browser window by
// browser/base/content/browser-main.js (one line). Styles in mov-crisp.css.
//
// 1. "✦ Ask Pouli" in the address bar. Click it with something typed (not an
//    address): the text goes to Pouli as a message. Otherwise the Pouli panel
//    opens, ready for a question.
// 2. The status bar under the page: Pouli's mode, ads and trackers blocked on
//    this page and this week, and the zoom level.
// Nothing here goes online.

var MovAskPouli = {
  SIDEBAR_ID: "viewPouliSidebar",
  _typed: "",

  init() {
    const actions = document.getElementById("page-action-buttons");
    if (!actions || document.getElementById("pouli-ask-button")) {
      return;
    }
    const button = document.createXULElement("hbox");
    button.id = "pouli-ask-button";
    button.className = "urlbar-page-action";
    button.setAttribute("role", "button");
    button.setAttribute("tooltiptext", "Kırmızı Kuş’a sor: yazdığınızı gönderin veya bu sayfa hakkında sorun");
    button.setAttribute("aria-label", "Kırmızı Kuş’a sor");
    const icon = document.createXULElement("image");
    icon.className = "urlbar-icon";
    const label = document.createXULElement("label");
    label.id = "pouli-ask-label";
    label.setAttribute("value", "Kırmızı Kuş’a sor");
    button.append(icon, label);
    actions.insertBefore(button, document.getElementById("star-button-box"));

    // Read the typed text on mousedown, before focus moves.
    button.addEventListener("mousedown", () => this._remember());
    button.addEventListener("click", event => {
      if (event.button === 0) {
        this.ask();
      }
    });
    button.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        this._remember();
        this.ask();
      }
    });
  },

  /**
   * From the new tab page (pouli-newtab.js via AboutNewTabParent): "ask"
   * works like the pill (sends what was typed in the address bar), "fill"
   * puts `text` in Pouli's box for the user to finish, "attach" opens
   * Pouli's file picker.
   */
  async openWith(action, text = "") {
    if (action === "ask") {
      this._remember();
      return this.ask();
    }
    try {
      if (SidebarController.currentID !== this.SIDEBAR_ID) {
        await SidebarController.show(this.SIDEBAR_ID);
      }
      const panel = await this._panel();
      if (!panel) {
        console.error("[Pouli] New tab action: the Pouli panel didn't load");
        return undefined;
      }
      if (action === "fill") {
        panel?.fill(text);
      } else if (action === "attach") {
        panel?.attach();
      } else {
        panel?.focus();
      }
    } catch (err) {
      console.error("[Pouli] New tab action failed:", err);
    }
    return undefined;
  },

  /** What the user typed in the address bar, unless it's an address. */
  _remember() {
    const text = gURLBar.valueIsTyped ? gURLBar.value.trim() : "";
    const looksLikeAddress = /^\S+$/.test(text) && /[.:/]/.test(text);
    this._typed = looksLikeAddress ? "" : text.slice(0, 2000);
  },

  async ask() {
    const text = this._typed;
    this._typed = "";
    try {
      if (SidebarController.currentID !== this.SIDEBAR_ID) {
        await SidebarController.show(this.SIDEBAR_ID);
      }
      const panel = await this._panel();
      if (!panel) {
        return;
      }
      if (text) {
        // Put the address back (or empty the bar on a new tab) and close the
        // suggestions: the question now lives in the Pouli panel.
        gURLBar.view.close();
        gURLBar.handleRevert();
        if (gURLBar.value.trim() === text) {
          gURLBar.value = "";
        }
        panel.ask(text);
      } else {
        panel.focus();
      }
    } catch (err) {
      console.error("[Pouli] Ask Pouli failed:", err);
    }
  },

  /** The open panel's API (window.PouliPanel in pouli.js), once it has loaded. */
  async _panel() {
    for (let i = 0; i < 80; i++) {
      const api = SidebarController.browser?.contentWindow?.PouliPanel;
      if (api) {
        return api;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return null;
  },
};

var MovStatusBar = {
  PREF: "mov.statusbar.enabled",
  HTML: "http://www.w3.org/1999/xhtml",
  _timer: null,

  init() {
    if (document.getElementById("mov-statusbar")) {
      return;
    }
    const make = (tag, props = {}) => Object.assign(document.createElementNS(this.HTML, tag), props);

    const bar = make("div", { id: "mov-statusbar", role: "status" });
    this.pouli = make("button", { className: "mov-status-item mov-status-pouli", type: "button", title: "Kırmızı Kuş’u aç" });
    this.pouli.append(make("span", { className: "mov-status-dot" }), make("span", { className: "mov-status-text" }));
    this.blocked = make("span", { className: "mov-status-item" });
    this.zoom = make("button", { className: "mov-status-item mov-status-zoom", type: "button", title: "Yakınlaştırmayı sıfırla" });
    bar.append(this.pouli, this.blocked, make("span", { className: "mov-status-spacer" }), this.zoom);
    document.getElementById("browser").after(bar);

    this.pouli.addEventListener("click", () => MovAskPouli.ask());
    this.zoom.addEventListener("click", () => FullZoom.reset());

    // Pouli's mode, from the same pref the panel and Settings use.
    this._onMode = () => this.renderPouli();
    Services.prefs.addObserver("browser.pouli.mode", this._onMode);
    this._onPref = () => this.renderVisibility();
    Services.prefs.addObserver(this.PREF, this._onPref);

    // Blocked count and zoom follow the selected tab.
    this._listener = {
      onLocationChange: (webProgress) => {
        if (webProgress.isTopLevel) {
          this.schedule();
        }
      },
      onContentBlockingEvent: () => this.schedule(),
      QueryInterface: ChromeUtils.generateQI(["nsIWebProgressListener", "nsISupportsWeakReference"]),
    };
    gBrowser.addProgressListener(this._listener);
    gBrowser.tabContainer.addEventListener("TabSelect", () => this.schedule());
    window.addEventListener("FullZoomChange", () => this.renderZoom());
    window.addEventListener("TextZoomChange", () => this.renderZoom());
    window.addEventListener("unload", () => this.uninit(), { once: true });

    // This week's total, from Firefox's local protections database (the same
    // numbers as about:protections). Refreshed every few minutes.
    this._weekly = null;
    this.renderWeekly();
    this._weeklyTimer = setInterval(() => this.renderWeekly(), 5 * 60 * 1000);

    this.renderVisibility();
    this.renderPouli();
    this.schedule();
  },

  uninit() {
    Services.prefs.removeObserver("browser.pouli.mode", this._onMode);
    Services.prefs.removeObserver(this.PREF, this._onPref);
    gBrowser.removeProgressListener(this._listener);
    clearTimeout(this._timer);
    clearInterval(this._weeklyTimer);
  },

  renderVisibility() {
    document.getElementById("mov-statusbar").hidden = !Services.prefs.getBoolPref(this.PREF, true);
  },

  renderPouli() {
    let label = "Fast";
    try {
      const { PouliEdition } = ChromeUtils.importESModule("resource:///modules/PouliEdition.sys.mjs");
      const tier = Services.prefs.getStringPref("browser.pouli.mode", "fast");
      label = PouliEdition.tiers[tier]?.label || Object.values(PouliEdition.tiers)[0]?.label || label;
    } catch (e) {}
    this.pouli.querySelector(".mov-status-text").textContent = `Kırmızı Kuş · ${label} · bu bilgisayarda`;
  },

  /** Content-blocking events come in bursts while a page loads. */
  schedule() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this.renderBlocked();
      this.renderZoom();
      // Keep "this week" in step with what pages are blocking, at most every
      // 30 seconds (it reads a database).
      if (!this._weeklyAt || Date.now() - this._weeklyAt > 30000) {
        this._weeklyAt = Date.now();
        this.renderWeekly();
      }
    }, 300);
  },

  /** Sites blocked on this page, counted like the shield panel's list. */
  renderBlocked() {
    const W = Ci.nsIWebProgressListener;
    const mask = [
      "STATE_BLOCKED_TRACKING_CONTENT",
      "STATE_BLOCKED_FINGERPRINTING_CONTENT",
      "STATE_BLOCKED_SUSPICIOUS_FINGERPRINTING",
      "STATE_BLOCKED_CRYPTOMINING_CONTENT",
      "STATE_BLOCKED_SOCIALTRACKING_CONTENT",
      "STATE_BLOCKED_EMAILTRACKING_CONTENT",
    ].reduce((m, name) => m | (W[name] || 0), 0);
    let count = 0;
    try {
      const log = JSON.parse(gBrowser.selectedBrowser.getContentBlockingLog() || "{}");
      for (const actions of Object.values(log)) {
        if (actions.some(([state]) => state & mask)) {
          count++;
        }
      }
    } catch (e) {}
    this._pageCount = count;
    this.renderBlockedText();
  },

  async renderWeekly() {
    try {
      const { PrivacyMetricsService } = ChromeUtils.importESModule(
        "moz-src:///browser/components/protections/PrivacyMetricsService.sys.mjs"
      );
      this._weekly = (await PrivacyMetricsService.getWeeklyStats()).total;
    } catch (e) {
      this._weekly = null;
    }
    this.renderBlockedText();
  },

  renderBlockedText() {
    const page = this._pageCount ?? 0;
    const week = this._weekly == null ? "" : ` · bu hafta ${this._weekly.toLocaleString("tr-TR")}`;
    this.blocked.textContent = `Engellenen reklam ve takipçi: bu sayfada ${page}${week}`;
    this.blocked.title = "Bu bilgisayarda sayılır. Tamamı için: about:protections";
  },

  renderZoom() {
    const zoom = Math.round(ZoomManager.getZoomForBrowser(gBrowser.selectedBrowser) * 100);
    this.zoom.textContent = `${zoom}%`;
  },
};

// Both need gBrowser and the toolbars, which are ready after delayed startup.
Services.obs.addObserver(function onStartup(subject) {
  if (subject !== window) {
    return;
  }
  Services.obs.removeObserver(onStartup, "browser-delayed-startup-finished");
  for (const part of [MovAskPouli, MovStatusBar]) {
    try {
      part.init();
    } catch (err) {
      console.error("[Pouli] Window UI failed:", err);
    }
  }
}, "browser-delayed-startup-finished");
