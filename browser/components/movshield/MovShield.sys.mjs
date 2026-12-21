/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Mov Shield, parent process side. Loads the bundled filter lists into the
// native engine (nsIMovShield) and answers the MovShield actors' questions
// about which elements to hide on a page. Everything is local: the lists
// ship inside Mov and nothing is fetched from the network.

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

const lazy = {};

ChromeUtils.defineLazyGetter(lazy, "service", () =>
  Cc["@movbrowser.com/shield;1"].getService(Ci.nsIMovShield)
);
ChromeUtils.defineESModuleGetters(lazy, {
  compilePageRules: "chrome://browser/content/movshield/MovShieldProcedural.sys.mjs",
});

XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "shieldEnabled",
  "browser.movshield.enabled",
  true
);
// The "Block ads and trackers" switch in Settings turns element hiding off
// together with network blocking.
XPCOMUtils.defineLazyPreferenceGetter(
  lazy,
  "blockingEnabled",
  "privacy.trackingprotection.content.protection.enabled",
  false
);

// Bundled lists, compiled by tools/build_lists.py. The manifest names them;
// network blocking reads the same files (privacy.trackingprotection.content.
// protection.test_list_urls in firefox.js).
const LISTS_BASE = "chrome://browser/content/movshield/lists/";
const MANIFEST_URL = LISTS_BASE + "manifest.json";
// uBlock Origin's scriptlets (tools/build_resources.mjs). Without them the
// `+js(...)` rules do nothing but hiding still works.
const SCRIPTLETS_URL = LISTS_BASE + "scriptlets.json";
// List file names come from our own manifest, but check them anyway.
const SAFE_FILE = /^[a-z0-9-]+\.txt$/;

let gLoading = null;

// Elements the user hid with "Hide an element", per site. Saved in the
// profile (movshield-rules.json); private windows keep theirs in memory only.
const RULES_FILE = "movshield-rules.json";
const MAX_RULES_PER_SITE = 200;
const MAX_SITES = 1000;
const MAX_SELECTOR_LENGTH = 500;
let gRulesPromise = null;
const gPrivateRules = new Map();

function isValidSelector(selector) {
  return (
    typeof selector === "string" &&
    selector.length > 0 &&
    selector.length <= MAX_SELECTOR_LENGTH &&
    !/[{}<]/.test(selector)
  );
}

function rulesPath() {
  return PathUtils.join(PathUtils.profileDir, RULES_FILE);
}

function loadRules() {
  if (!gRulesPromise) {
    gRulesPromise = (async () => {
      const rules = new Map();
      try {
        const data = await IOUtils.readJSON(rulesPath());
        for (const [host, list] of Object.entries(data?.sites || {})) {
          if (Array.isArray(list) && rules.size < MAX_SITES) {
            rules.set(host, list.filter(isValidSelector).slice(0, MAX_RULES_PER_SITE));
          }
        }
      } catch (err) {
        if (err?.name !== "NotFoundError") {
          console.error("[MovShield] Couldn't read hidden elements:", err);
        }
      }
      return rules;
    })();
  }
  return gRulesPromise;
}

async function saveRules(rules) {
  try {
    await IOUtils.writeJSON(
      rulesPath(),
      { version: 1, sites: Object.fromEntries(rules) },
      { tmpPath: rulesPath() + ".tmp" }
    );
  } catch (err) {
    console.error("[MovShield] Couldn't save hidden elements:", err);
  }
}

async function fetchList(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  return response.text();
}

export const MovShield = {
  get enabled() {
    return lazy.shieldEnabled && lazy.blockingEnabled;
  },

  /**
   * Build the engine once. Resolves to true when it's ready, false if
   * loading failed (it is not retried until the next start, so a broken
   * list can't make every page load try again).
   */
  ensureLoaded() {
    if (!gLoading) {
      gLoading = (async () => {
        const started = Date.now();
        try {
          const manifest = JSON.parse(await fetchList(MANIFEST_URL));
          const lists = (manifest.lists || []).filter(
            list => list.default !== false && SAFE_FILE.test(list.file)
          );
          if (!lists.length) {
            throw new Error("No filter lists in the manifest");
          }
          const files = lists.map(list => LISTS_BASE + list.file);
          const texts = await Promise.all(files.map(fetchList));
          // Only uBlock Origin's own lists may use its trusted scriptlets.
          const untrusted = [];
          const trusted = [];
          lists.forEach((list, i) => (list.trusted ? trusted : untrusted).push(texts[i]));
          let scriptlets = "";
          try {
            scriptlets = await fetchList(SCRIPTLETS_URL);
          } catch (err) {
            console.error("[MovShield] Scriptlets missing, hiding only:", err);
          }
          await lazy.service.load(untrusted.join("\n"), trusted.join("\n"), scriptlets);
          console.log(
            `[MovShield] Element hiding ready in ${Date.now() - started} ms (${files.length} lists)`
          );
          return true;
        } catch (err) {
          console.error("[MovShield] Couldn't load the filter lists:", err);
          return false;
        }
      })();
    }
    return gLoading;
  },

  /**
   * Site-specific rules for a page.
   *
   * @param {string} url http(s) URL of the document.
   * @returns {Promise<{hide: string[], exceptions: string[], generichide: boolean} | null>}
   */
  async pageRules(url, host = "", isPrivate = false) {
    if (!this.enabled) {
      return null;
    }
    const custom = host ? await this.hiddenSelectors(host, isPrivate) : [];
    let parsed = {};
    if (await this.ensureLoaded()) {
      try {
        parsed = JSON.parse(lazy.service.cosmeticResources(url));
      } catch (err) {
        console.error("[MovShield] cosmeticResources failed:", err);
      }
    }
    // Advanced rules (":has-text", ":upward", ":style", ...) are sorted
    // out here; plain selectors stay plain CSS.
    const { css, styles, programs } = lazy.compilePageRules(
      Array.isArray(parsed.hide_selectors) ? parsed.hide_selectors : [],
      Array.isArray(parsed.procedural_actions) ? parsed.procedural_actions : []
    );
    return {
      hide: custom.length ? css.concat(custom) : css,
      styles,
      programs,
      exceptions: Array.isArray(parsed.exceptions) ? parsed.exceptions : [],
      generichide: !!parsed.generichide,
      // The site's scriptlets, ready to run in the page (may be "").
      script: typeof parsed.injected_script === "string" ? parsed.injected_script : "",
    };
  },

  /** Selectors the user hid on this site (saved ones, plus this private session's). */
  async hiddenSelectors(host, isPrivate = false) {
    const saved = (await loadRules()).get(host) || [];
    const session = isPrivate ? gPrivateRules.get(host) || [] : [];
    return session.length ? saved.concat(session) : saved;
  },

  async hiddenCount(host, isPrivate = false) {
    return (await this.hiddenSelectors(host, isPrivate)).length;
  },

  /** Remember an element the user hid. Private windows don't write to disk. */
  async addHidden(host, selector, isPrivate = false) {
    if (!host || !isValidSelector(selector)) {
      return false;
    }
    const rules = isPrivate ? gPrivateRules : await loadRules();
    const list = rules.get(host) || [];
    if (list.includes(selector) || list.length >= MAX_RULES_PER_SITE) {
      return false;
    }
    if (!rules.has(host) && rules.size >= MAX_SITES) {
      return false;
    }
    rules.set(host, list.concat(selector));
    if (!isPrivate) {
      await saveRules(rules);
    }
    return true;
  },

  /** Forget every element the user hid on this site. */
  async clearHidden(host, isPrivate = false) {
    gPrivateRules.delete(host);
    if (isPrivate) {
      return;
    }
    const rules = await loadRules();
    if (rules.delete(host)) {
      await saveRules(rules);
    }
  },

  /**
   * Generic rules that match classes and ids found on a page.
   *
   * @returns {string[]}
   */
  genericRules(classes, ids, exceptions) {
    if (!this.enabled || !lazy.service.ready) {
      return [];
    }
    try {
      return lazy.service.hiddenSelectors(classes, ids, exceptions);
    } catch (err) {
      console.error("[MovShield] hiddenSelectors failed:", err);
      return [];
    }
  },
};
