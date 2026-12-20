/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Mov Shield, content side. For each web page:
// 1. As soon as the document starts, ask the parent for the site's hiding
//    rules and apply them as a user style sheet (page CSP can't block it).
// 2. Once the DOM is there, send the page's classes and ids (in batches,
//    and again as the page changes) and apply the generic rules that match.
// Nothing runs in the page's own scripts and nothing leaves the computer.

import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const BATCH_DELAY_MS = 250;
const BATCH_SIZE = 1000; // tokens per query (the parent caps it too)
const MAX_TOKENS_PER_PAGE = 20000; // stop watching very large/busy pages

export class MovShieldChild extends JSWindowActorChild {
  #started = false;
  #generic = false; // generic rules allowed on this page
  #observer = null;
  #timer = null;
  #seenClasses = new Set();
  #seenIds = new Set();
  #pendingClasses = [];
  #pendingIds = [];

  handleEvent(event) {
    // Each window's events reach only its own actor, so no target check is
    // needed (and comparing Xray-wrapped documents isn't reliable).
    if (!this.document) {
      return;
    }
    switch (event.type) {
      case "DOMDocElementInserted":
        this.#start();
        break;
      case "DOMContentLoaded":
        this.#watch();
        break;
    }
  }

  didDestroy() {
    this.#stopWatching();
  }

  async #start() {
    if (this.#started) {
      return;
    }
    this.#started = true;
    let rules;
    try {
      rules = await this.sendQuery("MovShield:Page");
    } catch {
      return; // page went away before the answer came back
    }
    if (!rules) {
      return;
    }
    this.#addSheet(rules.hide);
    if (!rules.generichide) {
      this.#generic = true;
      if (this.document && this.document.readyState !== "loading") {
        this.#watch();
      }
    }
  }

  /** Hide the given selectors with one rule each, so a selector this engine
   * can't parse only drops its own rule. */
  #addSheet(selectors) {
    if (!Array.isArray(selectors) || !selectors.length || !this.contentWindow) {
      return;
    }
    const css = selectors
      .filter(s => typeof s === "string" && s && !s.includes("{") && !s.includes("}"))
      .map(s => `${s}{display:none!important}`)
      .join("\n");
    if (!css) {
      return;
    }
    try {
      this.contentWindow.windowUtils.loadSheetUsingURIString(
        "data:text/css;charset=utf-8," + encodeURIComponent(css),
        Ci.nsIDOMWindowUtils.USER_SHEET
      );
    } catch (err) {
      console.error("[MovShield] Couldn't add the style sheet:", err);
    }
  }

  #watch() {
    if (!this.#generic || this.#observer || !this.document?.documentElement) {
      return;
    }
    this.#collect(this.document.querySelectorAll("[class],[id]"));
    this.#observer = new this.contentWindow.MutationObserver(records =>
      this.#onMutations(records)
    );
    this.#observer.observe(this.document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "id"],
    });
  }

  #onMutations(records) {
    for (const record of records) {
      if (record.type === "attributes") {
        this.#collectOne(record.target);
        continue;
      }
      for (const node of record.addedNodes) {
        if (node.nodeType === node.ELEMENT_NODE) {
          this.#collectOne(node);
          this.#collect(node.querySelectorAll("[class],[id]"));
        }
      }
    }
  }

  #collect(elements) {
    for (const el of elements) {
      this.#collectOne(el);
    }
  }

  #collectOne(el) {
    if (!el || el.nodeType !== 1) {
      return;
    }
    if (this.#seenClasses.size + this.#seenIds.size >= MAX_TOKENS_PER_PAGE) {
      this.#stopWatching();
      return;
    }
    const id = el.id;
    if (id && !this.#seenIds.has(id)) {
      this.#seenIds.add(id);
      this.#pendingIds.push(id);
    }
    if (el.classList) {
      for (const name of el.classList) {
        if (!this.#seenClasses.has(name)) {
          this.#seenClasses.add(name);
          this.#pendingClasses.push(name);
        }
      }
    }
    if ((this.#pendingClasses.length || this.#pendingIds.length) && !this.#timer) {
      this.#timer = setTimeout(() => this.#flush(), BATCH_DELAY_MS);
    }
  }

  async #flush() {
    this.#timer = null;
    while (this.#pendingClasses.length || this.#pendingIds.length) {
      const classes = this.#pendingClasses.splice(0, BATCH_SIZE);
      const ids = this.#pendingIds.splice(0, BATCH_SIZE);
      let selectors;
      try {
        selectors = await this.sendQuery("MovShield:Generic", { classes, ids });
      } catch {
        return; // actor destroyed
      }
      this.#addSheet(selectors);
    }
  }

  #stopWatching() {
    this.#observer?.disconnect();
    this.#observer = null;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }
}
