/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Mov Shield: advanced ("procedural") hiding rules, the ones plain CSS can't
// express, such as "hide the box whose text says Sponsored":
//   x.com##[data-testid="trend"]:has-text(/Promoted/):upward(1)
//   example.com##.ad:style(height: 0 !important)
//
// Mov's engine (adblock-rust, built without its CSS checker as Firefox
// builds it) hands these over as text. compilePageRules() runs in the parent
// and turns them into small step lists. ProceduralRunner runs in the page's
// process and applies them, again whenever the page changes.
//
// Our own implementation of uBlock Origin's documented filter syntax
// (github.com/gorhill/uBlock/wiki/Procedural-cosmetic-filters).
// Nothing here runs inside the page's own scripts.

import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

// Limits, so one bad or huge rule can't hurt a page.
const MAX_PROGRAMS = 500; // per page
const MAX_SELECTOR_LENGTH = 6000;
const MAX_NESTING = 4;
const MAX_NODES = 5000; // elements carried between steps
const MAX_UPWARD = 256;

// Names that make a selector procedural. `has`/`not` only count when what's
// inside them is procedural; otherwise Firefox handles them as normal CSS.
const OPS = new Map([
  ["has-text", "hasText"],
  ["-abp-contains", "hasText"],
  ["upward", "upward"],
  ["nth-ancestor", "upward"],
  ["xpath", "xpath"],
  ["matches-css", "matchesCss"],
  ["matches-css-before", "matchesCss"],
  ["matches-css-after", "matchesCss"],
  ["matches-attr", "matchesAttr"],
  ["matches-path", "matchesPath"],
  ["matches-media", "matchesMedia"],
  ["min-text-length", "minTextLength"],
  ["watch-attr", "watchAttr"],
  ["has", "has"],
  ["-abp-has", "has"],
  ["if", "has"],
  ["not", "not"],
  ["if-not", "not"],
]);
// Recognised but not supported yet: the rule is skipped.
const UNSUPPORTED = new Set([
  "others",
  "shadow",
  "matches-prop",
  "spath",
  "remove",
  "style",
  "remove-attr",
  "remove-class",
]);

const PROCEDURAL_RE =
  /:(?:-abp-contains|-abp-has|has-text|if-not|if|matches-attr|matches-css-after|matches-css-before|matches-css|matches-media|matches-path|matches-prop|min-text-length|nth-ancestor|others|shadow|spath|upward|watch-attr|xpath)\(/;

// Styles from lists go into a style sheet, so they must stay one block of
// declarations: no braces, no loading of outside resources.
const UNSAFE_STYLE = /[{}<>\\]|url\s*\(|image-set\s*\(|image\s*\(|@import|expression\s*\(|-moz-binding/i;
const SAFE_NAME = /^[A-Za-z_][\w:.-]{0,100}$/;

/** Does this selector need the procedural runner? */
export function isProcedural(selector) {
  return typeof selector === "string" && PROCEDURAL_RE.test(selector);
}

/**
 * Index of the ")" that closes the "(" at `open`, or -1. Skips quoted
 * strings, backslash escapes and /regex/ arguments.
 */
function closingParen(s, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) {
        quote = null;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "(") {
      depth++;
      if (s[i + 1] === "/") {
        const end = regexEnd(s, i + 1);
        if (end > 0) {
          i = end;
        }
      }
    } else if (c === ")") {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** Index of the "/" closing a regex literal that starts at `start`, or -1. */
function regexEnd(s, start) {
  let inClass = false;
  for (let i = start + 1; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") {
      i++;
    } else if (inClass) {
      if (c === "]") {
        inClass = false;
      }
    } else if (c === "[") {
      inClass = true;
    } else if (c === "/") {
      // Only a real end if flags then ")" follow.
      return /^[a-z]*\)/.test(s.slice(i + 1)) ? i : -1;
    }
  }
  return -1;
}

/** "text" or "/regex/flags" → a matcher description, or null if invalid. */
function matcher(arg) {
  const text = String(arg).trim();
  const m = /^\/(.+)\/([imsu]*)$/s.exec(text);
  if (m) {
    try {
      new RegExp(m[1], m[2]);
    } catch {
      return null;
    }
    return { re: m[1], flags: m[2] };
  }
  return { text };
}

function unquote(s) {
  const t = s.trim();
  if (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t.at(-1) === t[0]) {
    return t.slice(1, -1);
  }
  return t;
}

/** CSS text that follows a step, e.g. " > span" in `a:upward(2) > span`. */
function cssStep(raw) {
  const t = raw.trim();
  if (/^[>+~]/.test(t)) {
    const sel = t.slice(1).trim();
    return sel ? { t: "spath", comb: t[0], sel } : null;
  }
  if (/^\s/.test(raw)) {
    return { t: "spath", comb: " ", sel: t };
  }
  return { t: "matches", sel: t };
}

function opStep(op, name, arg, depth) {
  switch (op) {
    case "hasText": {
      const m = matcher(arg);
      return m && { t: "hasText", m };
    }
    case "upward": {
      const a = arg.trim();
      if (/^\d+$/.test(a)) {
        const n = Number(a);
        return n >= 1 && n <= MAX_UPWARD ? { t: "upward", n } : null;
      }
      return a ? { t: "upward", sel: a } : null;
    }
    case "xpath":
      return arg.trim() ? { t: "xpath", expr: arg.trim() } : null;
    case "matchesCss": {
      // "prop: value", or uBO's newer "before, prop: value" / "after, ...".
      let text = arg;
      let pseudo = name.endsWith("-before") ? "::before" : name.endsWith("-after") ? "::after" : null;
      const which = /^\s*(before|after)\s*,/.exec(text);
      if (which) {
        pseudo = "::" + which[1];
        text = text.slice(which[0].length);
      }
      const colon = text.indexOf(":");
      if (colon < 1) {
        return null;
      }
      const prop = text.slice(0, colon).trim().toLowerCase();
      const m = matcher(text.slice(colon + 1));
      return m && /^-?[a-z][a-z-]*$/.test(prop) ? { t: "matchesCss", prop, m, pseudo } : null;
    }
    case "matchesAttr": {
      const a = arg.trim();
      let nameEnd = a.indexOf("=");
      if (a.startsWith("/")) {
        const end = a.indexOf("/=", 1);
        nameEnd = end > 0 ? end + 1 : -1;
      }
      const nameM = matcher(unquote(nameEnd < 0 ? a : a.slice(0, nameEnd)));
      const valueM = nameEnd < 0 ? null : matcher(unquote(a.slice(nameEnd + 1)));
      if (!nameM || (nameEnd >= 0 && !valueM)) {
        return null;
      }
      return { t: "matchesAttr", name: nameM, value: valueM };
    }
    case "matchesPath": {
      const m = matcher(arg);
      return m && { t: "matchesPath", m };
    }
    case "matchesMedia":
      return arg.trim() ? { t: "matchesMedia", q: arg.trim() } : null;
    case "minTextLength": {
      const n = Number(arg.trim());
      return Number.isInteger(n) && n >= 0 ? { t: "minTextLength", n } : null;
    }
    case "watchAttr": {
      const attrs = arg
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
      return attrs.every(a => SAFE_NAME.test(a)) ? { t: "watchAttr", attrs } : null;
    }
    case "has":
    case "not": {
      const sub = parseSelector(arg, depth + 1);
      return sub && { t: op, sub };
    }
  }
  return null;
}

/**
 * Split a selector into steps. Top-level steps start from the document;
 * nested ones (inside :has/:not) start from the element being tested.
 * Returns null if the selector can't be handled.
 */
function parseSelector(sel, depth = 0) {
  if (depth > MAX_NESTING || typeof sel !== "string" || sel.length > MAX_SELECTOR_LENGTH) {
    return null;
  }
  const parts = [];
  let css = "";
  let quote = null;
  let bracket = 0;
  for (let i = 0; i < sel.length; ) {
    const c = sel[i];
    if (c === "\\") {
      css += sel.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (quote) {
      css += c;
      if (c === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "[") {
      bracket++;
    } else if (c === "]") {
      bracket--;
    } else if (c === ":" && bracket === 0) {
      const m = /^:(-?[a-z][a-z-]*)\(/.exec(sel.slice(i, i + 40));
      if (m) {
        const name = m[1];
        const open = i + m[0].length - 1;
        const close = closingParen(sel, open);
        if (close < 0) {
          return null;
        }
        const arg = sel.slice(open + 1, close);
        if (UNSUPPORTED.has(name)) {
          return null;
        }
        const op = OPS.get(name);
        if (op && ((op !== "has" && op !== "not") || isProcedural(arg))) {
          parts.push({ css });
          css = "";
          parts.push({ op, name, arg });
        } else {
          css += sel.slice(i, close + 1);
        }
        i = close + 1;
        continue;
      }
    }
    css += c;
    i++;
  }
  parts.push({ css });

  const steps = [];
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k];
    if ("css" in part) {
      if (!part.css.trim()) {
        continue;
      }
      if (isProcedural(part.css)) {
        return null; // e.g. a procedural step inside :is(), not supported
      }
      if (k === 0) {
        // The start: whole document at top level, the element's
        // descendants (or siblings) when nested.
        steps.push(depth === 0 ? { t: "css", sel: part.css.trim() } : cssStep(" " + part.css));
      } else {
        const step = cssStep(part.css);
        if (!step) {
          return null;
        }
        steps.push(step);
      }
    } else {
      const step = opStep(part.op, part.name, part.arg, depth);
      if (!step) {
        return null;
      }
      steps.push(step);
    }
  }
  return steps.length ? steps : null;
}

/** adblock-rust's action → our action, or null if it isn't safe/known. */
function compileAction(action) {
  if (!action) {
    return { a: "hide" };
  }
  const arg = typeof action.arg === "string" ? action.arg.trim() : "";
  switch (action.type) {
    case "style":
      return arg && arg.length <= 1000 && !UNSAFE_STYLE.test(arg) ? { a: "style", style: arg } : null;
    case "remove":
      return { a: "remove" };
    case "remove-attr":
    case "remove-class": {
      const names = arg
        .split("|")
        .map(s => s.trim())
        .filter(Boolean);
      if (!names.length || !names.every(n => SAFE_NAME.test(n))) {
        return null;
      }
      return action.type === "remove-attr" ? { a: "removeAttr", names } : { a: "removeClass", names };
    }
  }
  return null;
}

/** adblock-rust's selector list (JSON) back into one selector string. */
function selectorText(list) {
  if (!Array.isArray(list)) {
    return null;
  }
  let out = "";
  for (const op of list) {
    if (typeof op?.arg !== "string" || typeof op?.type !== "string") {
      return null;
    }
    out += op.type === "css-selector" ? op.arg : `:${op.type}(${op.arg})`;
  }
  return out;
}

/**
 * Sort a page's rules (from nsIMovShield.cosmeticResources) into:
 *   css:      plain selectors to hide with a style sheet
 *   styles:   [selector, declarations] pairs for the style sheet
 *   programs: procedural rules for ProceduralRunner
 * Rules that can't be handled safely are dropped (`skipped` counts them).
 */
export function compilePageRules(hideSelectors, proceduralActions) {
  const css = [];
  const styles = [];
  const programs = [];
  const seen = new Set();
  let skipped = 0;

  const addProgram = (selector, action) => {
    const key = selector + "\u0000" + JSON.stringify(action);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    if (programs.length >= MAX_PROGRAMS) {
      skipped++;
      return;
    }
    const steps = parseSelector(selector);
    if (!steps) {
      skipped++;
      return;
    }
    programs.push({ steps, ...action });
  };

  for (const selector of Array.isArray(hideSelectors) ? hideSelectors : []) {
    if (typeof selector !== "string" || !selector) {
      continue;
    }
    if (isProcedural(selector)) {
      addProgram(selector, { a: "hide" });
    } else {
      css.push(selector);
    }
  }

  for (const json of Array.isArray(proceduralActions) ? proceduralActions : []) {
    let rule;
    try {
      rule = JSON.parse(json);
    } catch {
      skipped++;
      continue;
    }
    const selector = selectorText(rule?.selector);
    const action = compileAction(rule?.action);
    if (!selector || !action) {
      skipped++;
      continue;
    }
    const procedural = isProcedural(selector);
    if (!procedural && /[{}]/.test(selector)) {
      skipped++; // would break out of its style sheet rule
      continue;
    }
    if (!procedural && (action.a === "hide" || action.a === "style")) {
      // Plain CSS: the style sheet does it, no script needed.
      if (action.a === "hide") {
        css.push(selector);
      } else {
        styles.push([selector, action.style]);
      }
      continue;
    }
    addProgram(selector, action);
  }
  return { css, styles, programs, skipped };
}

function makeTest(m) {
  if (m.re !== undefined) {
    const re = new RegExp(m.re, m.flags);
    return s => re.test(s);
  }
  return s => s.includes(m.text);
}

function makeExact(m) {
  if (m.re !== undefined) {
    const re = new RegExp(m.re, m.flags);
    return s => re.test(s);
  }
  return s => s === m.text;
}

/**
 * Applies compiled programs to one page and keeps them applied as the page
 * changes. Hidden/styled elements get a per-page random attribute, matched
 * by one user style sheet (page CSP can't block it). Elements that stop
 * matching get their look back.
 */
export class ProceduralRunner {
  #win;
  #programs;
  #attr = "m" + Math.random().toString(36).slice(2, 10);
  #observer = null;
  #timer = null;
  #delay = 0;
  #watchAttrs = new Set();
  #stopped = false;

  constructor(win, programs) {
    this.#win = win;
    this.#programs = programs.map((program, index) => ({
      ...program,
      token: program.a === "hide" ? "h" : `s${index}`,
      run: this.#build(program.steps),
      applied: new Set(),
      dead: false,
    }));
  }

  start() {
    const win = this.#win;
    const doc = win?.document;
    if (!doc || !this.#programs.length) {
      return;
    }
    let css = `[${this.#attr}~="h"]{display:none!important}\n`;
    for (const program of this.#programs) {
      if (program.a === "style") {
        css += `[${this.#attr}~="${program.token}"]{${program.style}}\n`;
      }
    }
    try {
      const utils = win.windowUtils;
      utils.loadSheetUsingURIString(
        "data:text/css;charset=utf-8," + encodeURIComponent(css),
        utils.USER_SHEET
      );
    } catch (err) {
      console.error("[MovShield] Couldn't add the procedural style sheet:", err);
    }
    this.#observer = new win.MutationObserver(records => this.#onMutations(records));
    const options = { childList: true, subtree: true };
    if (this.#watchAttrs.size) {
      options.attributes = true;
      options.attributeFilter = [...this.#watchAttrs];
    }
    this.#observer.observe(doc, options);
    this.#schedule();
  }

  stop() {
    this.#stopped = true;
    this.#observer?.disconnect();
    this.#observer = null;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  #onMutations(records) {
    for (const record of records) {
      if (record.type === "childList" || record.attributeName !== this.#attr) {
        this.#schedule();
        return;
      }
    }
  }

  #schedule() {
    if (this.#timer || this.#stopped) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#pass();
    }, this.#delay);
  }

  /** One pass over every rule. Slow pages get fewer passes. */
  #pass() {
    const doc = this.#win?.document;
    if (this.#stopped || !doc?.documentElement) {
      return;
    }
    const started = Date.now();
    for (const program of this.#programs) {
      if (program.dead) {
        continue;
      }
      let found;
      try {
        found = program.run(null);
      } catch {
        program.dead = true; // invalid selector or regex for this page
        continue;
      }
      this.#apply(program, found, doc);
    }
    const took = Date.now() - started;
    this.#delay = took > 50 ? Math.min(Math.max(this.#delay * 2, 200), 2000) : 100;
  }

  #apply(program, found, doc) {
    const guarded = el => el !== doc.documentElement && el !== doc.body;
    switch (program.a) {
      case "hide":
      case "style": {
        const now = new Set(found.filter(guarded));
        for (const el of program.applied) {
          if (!now.has(el)) {
            this.#token(el, program.token, false);
          }
        }
        for (const el of now) {
          this.#token(el, program.token, true);
        }
        program.applied = now;
        break;
      }
      case "remove":
        for (const el of found) {
          if (guarded(el)) {
            el.remove();
          }
        }
        break;
      case "removeAttr":
        for (const el of found) {
          for (const name of program.names) {
            if (el.hasAttribute(name)) {
              el.removeAttribute(name);
            }
          }
        }
        break;
      case "removeClass":
        for (const el of found) {
          for (const name of program.names) {
            if (el.classList.contains(name)) {
              el.classList.remove(name);
            }
          }
        }
        break;
    }
  }

  #token(el, token, on) {
    const value = el.getAttribute(this.#attr);
    const list = value ? value.split(" ") : [];
    const has = list.includes(token);
    if (on && !has) {
      list.push(token);
      el.setAttribute(this.#attr, list.join(" "));
    } else if (!on && has) {
      const rest = list.filter(t => t !== token);
      if (rest.length) {
        el.setAttribute(this.#attr, rest.join(" "));
      } else {
        el.removeAttribute(this.#attr);
      }
    }
  }

  /** Turn a step list into a function: input elements → matching elements. */
  #build(steps) {
    const fns = steps.map(step => this.#buildStep(step));
    return input => {
      let nodes = input;
      for (let i = 0; i < fns.length; i++) {
        if (nodes === null) {
          const doc = this.#win.document;
          if (steps[i].t === "css") {
            nodes = Array.from(doc.querySelectorAll(steps[i].sel)).slice(0, MAX_NODES);
            continue;
          }
          nodes = [doc.documentElement];
        }
        nodes = fns[i](nodes);
        if (!nodes.length) {
          return nodes;
        }
        if (nodes.length > MAX_NODES) {
          nodes = nodes.slice(0, MAX_NODES);
        }
      }
      return nodes ?? [];
    };
  }

  #buildStep(step) {
    const win = this.#win;
    const unique = list => [...new Set(list)];
    const elementsOnly = list => list.filter(n => n && n.nodeType === 1);
    switch (step.t) {
      case "css":
      case "matches":
        return nodes => nodes.filter(n => n.matches(step.sel));
      case "spath":
        return nodes => {
          const out = [];
          for (const n of nodes) {
            if (step.comb === " " || step.comb === ">") {
              const prefix = step.comb === ">" ? ":scope > " : ":scope ";
              out.push(...n.querySelectorAll(prefix + step.sel));
            } else {
              const parent = n.parentElement;
              if (parent) {
                const index = Array.prototype.indexOf.call(parent.children, n) + 1;
                out.push(
                  ...parent.querySelectorAll(`:scope > :nth-child(${index}) ${step.comb} ${step.sel}`)
                );
              }
            }
          }
          return unique(out);
        };
      case "hasText": {
        const test = makeTest(step.m);
        return nodes => nodes.filter(n => test(n.textContent || ""));
      }
      case "minTextLength":
        return nodes => nodes.filter(n => (n.textContent || "").length >= step.n);
      case "upward":
        return nodes =>
          unique(
            elementsOnly(
              nodes.map(n => {
                if (step.sel) {
                  return n.parentElement?.closest(step.sel) ?? null;
                }
                let up = n;
                for (let i = 0; i < step.n && up; i++) {
                  up = up.parentElement;
                }
                return up;
              })
            )
          );
      case "xpath":
        return nodes => {
          const doc = win.document;
          const out = [];
          for (const n of nodes) {
            const result = doc.evaluate(step.expr, n, null, 7 /* ORDERED_NODE_SNAPSHOT_TYPE */, null);
            for (let i = 0; i < result.snapshotLength && out.length < MAX_NODES; i++) {
              out.push(result.snapshotItem(i));
            }
          }
          return unique(elementsOnly(out));
        };
      case "matchesCss": {
        const test = makeExact(step.m);
        return nodes =>
          nodes.filter(n => {
            const style = win.getComputedStyle(n, step.pseudo);
            return !!style && test(style.getPropertyValue(step.prop).trim());
          });
      }
      case "matchesAttr": {
        const nameTest = makeExact(step.name);
        const valueTest = step.value ? makeExact(step.value) : null;
        return nodes =>
          nodes.filter(n => {
            for (const attr of n.attributes) {
              if (nameTest(attr.name) && (!valueTest || valueTest(attr.value))) {
                return true;
              }
            }
            return false;
          });
      }
      case "matchesPath": {
        const test = makeTest(step.m);
        return nodes => {
          const loc = win.location;
          return test(loc.pathname + loc.search) ? nodes : [];
        };
      }
      case "matchesMedia":
        return nodes => (win.matchMedia(step.q).matches ? nodes : []);
      case "watchAttr":
        for (const name of step.attrs) {
          this.#watchAttrs.add(name);
        }
        return nodes => nodes;
      case "has":
      case "not": {
        const sub = this.#build(step.sub);
        const want = step.t === "has";
        return nodes => nodes.filter(n => sub([n]).length > 0 === want);
      }
    }
    throw new Error("unknown step " + step.t);
  }
}
