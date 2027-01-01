/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Mov Shield, content side. For each web page:
// 1. As soon as the document starts, ask the parent for the site's hiding
//    rules and apply them as a user style sheet (page CSP can't block it).
// 2. Once the DOM is there, send the page's classes and ids (in batches,
//    and again as the page changes) and apply the generic rules that match.
// 3. Advanced rules (":has-text(Sponsored)" and the like) run in
//    MovShieldProcedural's runner, again whenever the page changes.
// Nothing runs in the page's own scripts and nothing leaves the computer.

import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

// Longest time a page's parser is held while its scriptlets are prepared.
const MAX_PARSER_HOLD_MS = 1000;

const PROCEDURAL_URL = "chrome://browser/content/movshield/MovShieldProcedural.sys.mjs";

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
  #picker = null; // set while "Hide an element" is active
  #runner = null; // advanced rules for this page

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
    this.#stopPicker();
    this.#runner?.stop();
    this.#runner = null;
  }

  receiveMessage(message) {
    if (message.name === "MovShield:Pick") {
      this.#startPicker();
    }
  }

  // "Hide an element": the next element the user clicks is hidden and
  // remembered for this site. Hover shows an outline; Esc cancels.
  #startPicker() {
    const win = this.contentWindow;
    const doc = this.document;
    if (this.#picker || !win || !doc?.documentElement) {
      return;
    }
    const banner = doc.createElement("div");
    banner.textContent = "Mov Shield: click the part of the page to hide · Esc to cancel";
    banner.setAttribute(
      "style",
      "all:initial;position:fixed;top:0;left:0;right:0;z-index:2147483647;" +
        "padding:8px 12px;background:#b91c1c;color:#fff;" +
        "font:14px system-ui,sans-serif;text-align:center;pointer-events:none;"
    );
    doc.documentElement.append(banner);

    const picker = { banner, current: null, saved: null, handlers: [] };
    const unmark = () => {
      const el = picker.current;
      if (el && picker.saved) {
        el.style.setProperty("outline", picker.saved.value, picker.saved.priority);
      }
      picker.current = null;
      picker.saved = null;
    };
    const mark = el => {
      if (el === picker.current) {
        return;
      }
      unmark();
      if (!el || el === doc.documentElement || el === doc.body || el === banner) {
        return;
      }
      picker.current = el;
      picker.saved = {
        value: el.style.getPropertyValue("outline"),
        priority: el.style.getPropertyPriority("outline"),
      };
      el.style.setProperty("outline", "3px solid #b91c1c", "important");
    };
    const swallow = event => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };
    const on = (type, fn) => {
      win.addEventListener(type, fn, { capture: true });
      picker.handlers.push([type, fn]);
    };
    on("mouseover", event => mark(event.target));
    for (const type of ["mousedown", "mouseup", "pointerdown", "pointerup", "auxclick"]) {
      on(type, swallow);
    }
    on("click", event => {
      swallow(event);
      const el = picker.current;
      unmark();
      const selector = el ? this.#selectorFor(el) : null;
      this.#stopPicker();
      if (!selector) {
        return;
      }
      this.#addSheet([selector]);
      this.sendQuery("MovShield:AddRule", { selector }).catch(() => {});
    });
    on("keydown", event => {
      if (event.key === "Escape") {
        swallow(event);
        unmark();
        this.#stopPicker();
      }
    });
    picker.unmark = unmark;
    this.#picker = picker;
  }

  #stopPicker() {
    const picker = this.#picker;
    if (!picker) {
      return;
    }
    this.#picker = null;
    picker.unmark?.();
    try {
      const win = this.contentWindow;
      for (const [type, fn] of picker.handlers) {
        win?.removeEventListener(type, fn, { capture: true });
      }
    } catch {}
    picker.banner.remove();
  }

  /** A CSS selector that matches only this element, preferring stable names. */
  #selectorFor(el) {
    const doc = this.document;
    const esc = value => this.contentWindow.CSS.escape(value);
    // Long names or ones full of digits are usually generated and change.
    const stable = name => !!name && name.length <= 60 && !/\d{4,}/.test(name);
    const unique = selector => {
      try {
        return doc.querySelectorAll(selector).length === 1;
      } catch {
        return false;
      }
    };
    if (stable(el.id) && unique(`#${esc(el.id)}`)) {
      return `#${esc(el.id)}`;
    }
    const parts = [];
    let node = el;
    for (let depth = 0; depth < 6 && node && node.nodeType === 1; depth++) {
      if (node === doc.documentElement || node === doc.body) {
        break;
      }
      if (stable(node.id)) {
        parts.unshift(`#${esc(node.id)}`);
        const byId = parts.join(" > ");
        if (unique(byId)) {
          return byId;
        }
        parts.shift();
      }
      let part = node.localName;
      const classes = Array.from(node.classList).filter(stable).slice(0, 3);
      if (classes.length) {
        part += classes.map(name => `.${esc(name)}`).join("");
      }
      if (unique([part, ...parts].join(" > "))) {
        return [part, ...parts].join(" > ");
      }
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter(child => child.localName === node.localName);
        if (same.length > 1) {
          part += `:nth-of-type(${same.indexOf(node) + 1})`;
        }
      }
      parts.unshift(part);
      if (unique(parts.join(" > "))) {
        return parts.join(" > ");
      }
      node = parent;
    }
    return null;
  }

  async #start() {
    if (this.#started) {
      return;
    }
    this.#started = true;

    // Hold the page's parser until its scriptlets have run, so they are in
    // place before the page's own scripts (Firefox does the same for
    // document_start content scripts). Always released, at the latest
    // after MAX_PARSER_HOLD_MS.
    let release;
    const gate = new Promise(resolve => (release = resolve));
    const timer = setTimeout(release, MAX_PARSER_HOLD_MS);
    try {
      this.document.blockParsing(gate, { blockScriptCreated: false });
    } catch {}

    let rules;
    try {
      rules = await this.sendQuery("MovShield:Page");
      if (rules?.script) {
        await this.#runScriptlets(rules.script);
      }
    } catch {
      // page went away before the answer came back
    } finally {
      clearTimeout(timer);
      release();
    }
    if (!rules) {
      return;
    }
    this.#addSheet(rules.hide, rules.styles);
    this.#startProcedural(rules.programs);
    if (!rules.generichide) {
      this.#generic = true;
      if (this.document && this.document.readyState !== "loading") {
        this.#watch();
      }
    }
  }

  /**
   * Run the site's scriptlets in the page's own JavaScript world, the way
   * Firefox runs extension "MAIN world" scripts. The file name is hidden so
   * pages can't read the code from error stacks.
   */
  async #runScriptlets(code) {
    if (typeof code !== "string" || !code || !this.contentWindow) {
      return;
    }
    try {
      const script = await ChromeUtils.compileScript(
        "data:text/javascript;charset=utf-8," + encodeURIComponent(code),
        { filename: "<anonymous code>" }
      );
      if (this.contentWindow) {
        script.executeInGlobal(this.contentWindow, { reportExceptions: false });
      }
    } catch (err) {
      console.error("[MovShield] Scriptlets failed:", err);
    }
  }

  #startProcedural(programs) {
    if (!Array.isArray(programs) || !programs.length || !this.contentWindow) {
      return;
    }
    try {
      const { ProceduralRunner } = ChromeUtils.importESModule(PROCEDURAL_URL);
      this.#runner = new ProceduralRunner(this.contentWindow, programs);
      this.#runner.start();
    } catch (err) {
      console.error("[MovShield] Advanced rules failed:", err);
    }
  }

  /** Hide the given selectors (and apply [selector, style] pairs) with one
   * rule each, so a selector this engine can't parse only drops its own
   * rule. Styles were checked in the parent (MovShieldProcedural). */
  #addSheet(selectors, styles = []) {
    if (!this.contentWindow) {
      return;
    }
    const plain = s => typeof s === "string" && s && !s.includes("{") && !s.includes("}");
    const lines = (Array.isArray(selectors) ? selectors : [])
      .filter(plain)
      .map(s => `${s}{display:none!important}`);
    for (const pair of Array.isArray(styles) ? styles : []) {
      if (Array.isArray(pair) && plain(pair[0]) && plain(pair[1])) {
        lines.push(`${pair[0]}{${pair[1]}}`);
      }
    }
    const css = lines.join("\n");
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
