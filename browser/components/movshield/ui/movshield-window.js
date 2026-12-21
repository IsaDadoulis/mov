/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/* eslint-env mozilla/browser-window */

// Mov Shield toolbar button and its panel. Loaded into each browser window
// by browser/base/content/browser-main.js (one line).
//
// The per-site switch uses Firefox's own exception list
// (ContentBlockingAllowList), so turning Mov Shield off for a site also
// turns off network blocking there, and Firefox's protections panel stays
// in sync. Hidden elements are stored by MovShield.sys.mjs, on this
// computer only.

var MovShieldButton = {
  ID: "movshield-button",
  PLACED_PREF: "browser.movshield.button.placed",
  ICON: "chrome://browser/content/movshield/icons/movshield.svg",
  HTML: "http://www.w3.org/1999/xhtml",
  _panel: null,
  _listener: null,

  get _modules() {
    delete this._modules;
    const lazy = {};
    ChromeUtils.defineESModuleGetters(lazy, {
      ContentBlockingAllowList: "resource://gre/modules/ContentBlockingAllowList.sys.mjs",
      MovShield: "resource:///modules/MovShield.sys.mjs",
    });
    return (this._modules = lazy);
  },

  init() {
    this._ensureWidget();
    window.windowUtils.loadSheetUsingURIString(
      "chrome://browser/content/movshield/movshield.css",
      Ci.nsIDOMWindowUtils.AUTHOR_SHEET
    );
    this._listener = {
      onLocationChange: webProgress => {
        if (webProgress.isTopLevel) {
          this.update();
        }
      },
      QueryInterface: ChromeUtils.generateQI(["nsIWebProgressListener", "nsISupportsWeakReference"]),
    };
    gBrowser.addProgressListener(this._listener);
    gBrowser.tabContainer.addEventListener("TabSelect", this);
    window.addEventListener("unload", () => this.uninit(), { once: true });
    this.update();
  },

  uninit() {
    if (this._listener) {
      gBrowser.removeProgressListener(this._listener);
      this._listener = null;
    }
    gBrowser.tabContainer.removeEventListener("TabSelect", this);
  },

  handleEvent(event) {
    if (event.type === "TabSelect") {
      this.update();
    }
  },

  /** Create the toolbar widget once per session, and place it once ever. */
  _ensureWidget() {
    // getWidget() never returns null for an unknown id (it falls back to a
    // XUL wrapper), so check that our API widget really exists.
    if (CustomizableUI.getWidget(this.ID)?.provider !== CustomizableUI.PROVIDER_API) {
      CustomizableUI.createWidget({
        id: this.ID,
        type: "button",
        label: "Mov Shield",
        tooltiptext: "Mov Shield: ads and trackers blocked on this computer",
        localized: false,
        showInPrivateBrowsing: true,
        // documentGlobal: this engine's name for an element's window (no ownerGlobal).
        onCommand: event => event.target.documentGlobal.MovShieldButton.open(event.target),
      });
    }
    if (!Services.prefs.getBoolPref(this.PLACED_PREF, false)) {
      const urlbar = CustomizableUI.getPlacementOfWidget("urlbar-container");
      CustomizableUI.addWidgetToArea(
        this.ID,
        CustomizableUI.AREA_NAVBAR,
        urlbar ? urlbar.position + 1 : undefined
      );
      Services.prefs.setBoolPref(this.PLACED_PREF, true);
    }
  },

  /** The current tab's host, or "" for pages Mov Shield doesn't work on. */
  _host(browser) {
    const uri = browser?.currentURI;
    if (!uri || !(uri.schemeIs("http") || uri.schemeIs("https"))) {
      return "";
    }
    try {
      return uri.host;
    } catch {
      return "";
    }
  },

  _state(browser = gBrowser.selectedBrowser) {
    const { ContentBlockingAllowList } = this._modules;
    const host = this._host(browser);
    const usable = !!host && ContentBlockingAllowList.canHandle(browser);
    return {
      browser,
      host,
      usable,
      off: usable && ContentBlockingAllowList.includes(browser),
      isPrivate: PrivateBrowsingUtils.isBrowserPrivate(browser),
    };
  },

  /** Grey the button on sites where Mov Shield is off. */
  update() {
    const node = document.getElementById(this.ID);
    if (node) {
      node.toggleAttribute("shield-off", this._state().off);
    }
  },

  _ensurePanel() {
    if (this._panel) {
      return this._panel;
    }
    const make = (tag, props = {}) => Object.assign(document.createElementNS(this.HTML, tag), props);
    const panel = document.createXULElement("panel");
    panel.id = "movshield-panel";
    panel.setAttribute("type", "arrow");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Mov Shield");

    const box = make("div", { className: "movshield-box" });
    const head = make("div", { className: "movshield-head" });
    head.append(
      make("img", { className: "movshield-logo", src: this.ICON, alt: "" }),
      make("span", { className: "movshield-title", textContent: "Mov Shield" })
    );
    this._site = make("div", { className: "movshield-site" });
    this._toggle = make("button", { className: "movshield-toggle", type: "button" });
    this._toggle.addEventListener("click", () => this.toggleSite());
    this._stats = make("div", { className: "movshield-stats" });
    this._pick = make("button", {
      className: "movshield-action",
      type: "button",
      textContent: "Hide an element on this page…",
    });
    this._pick.addEventListener("click", () => this.pick());
    this._undo = make("button", { className: "movshield-action", type: "button" });
    this._undo.addEventListener("click", () => this.showHidden());
    const note = make("div", {
      className: "movshield-note",
      textContent: "Everything runs on this computer.",
    });
    box.append(head, this._site, this._toggle, this._stats, this._pick, this._undo, note);
    panel.append(box);
    document.getElementById("mainPopupSet").append(panel);
    this._panel = panel;
    return panel;
  },

  async open(anchor) {
    const panel = this._ensurePanel();
    await this._render();
    panel.openPopup(anchor, "bottomright topright");
  },

  async _render() {
    const state = this._state();
    this._site.textContent = state.host || "This page";
    this._toggle.disabled = !state.usable;
    this._toggle.classList.toggle("is-off", state.off);
    if (!state.usable) {
      this._toggle.textContent = "Mov Shield doesn't run on this page";
    } else {
      this._toggle.textContent = state.off
        ? "Off for this site · Turn on"
        : "On for this site · Turn off";
    }
    const blocked = window.MovStatusBar?._pageCount ?? 0;
    this._stats.textContent = state.usable && !state.off ? `Blocked on this page: ${blocked}` : "";
    this._pick.hidden = !state.usable || state.off;

    let hidden = 0;
    if (state.usable) {
      hidden = await this._modules.MovShield.hiddenCount(state.host, state.isPrivate);
    }
    this._undo.hidden = !hidden;
    this._undo.textContent = `Show the ${hidden} element${hidden === 1 ? "" : "s"} you hid here`;
  },

  toggleSite() {
    const { ContentBlockingAllowList } = this._modules;
    const state = this._state();
    if (!state.usable) {
      return;
    }
    if (state.off) {
      ContentBlockingAllowList.remove(state.browser);
    } else {
      ContentBlockingAllowList.add(state.browser);
    }
    this._panel?.hidePopup();
    state.browser.reload();
    this.update();
  },

  pick() {
    this._panel?.hidePopup();
    try {
      gBrowser.selectedBrowser.browsingContext.currentWindowGlobal
        .getActor("MovShield")
        .sendAsyncMessage("MovShield:Pick");
    } catch (err) {
      console.error("[MovShield] Can't pick on this page:", err);
    }
  },

  async showHidden() {
    const state = this._state();
    if (!state.usable) {
      return;
    }
    await this._modules.MovShield.clearHidden(state.host, state.isPrivate);
    this._panel?.hidePopup();
    state.browser.reload();
  },
};

Services.obs.addObserver(function onStartup(subject) {
  if (subject !== window) {
    return;
  }
  Services.obs.removeObserver(onStartup, "browser-delayed-startup-finished");
  if (!Services.prefs.getBoolPref("browser.movshield.enabled", true)) {
    return;
  }
  try {
    MovShieldButton.init();
  } catch (err) {
    console.error("[MovShield] Window UI failed:", err);
  }
}, "browser-delayed-startup-finished");
