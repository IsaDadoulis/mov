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
// List file names come from our own manifest, but check them anyway.
const SAFE_FILE = /^[a-z0-9-]+\.txt$/;

let gLoading = null;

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
          const files = (manifest.lists || [])
            .filter(list => list.default !== false && SAFE_FILE.test(list.file))
            .map(list => LISTS_BASE + list.file);
          if (!files.length) {
            throw new Error("No filter lists in the manifest");
          }
          const texts = await Promise.all(files.map(fetchList));
          await lazy.service.load(texts.join("\n"));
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
  async pageRules(url) {
    if (!this.enabled || !(await this.ensureLoaded())) {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(lazy.service.cosmeticResources(url));
    } catch (err) {
      console.error("[MovShield] cosmeticResources failed:", err);
      return null;
    }
    return {
      hide: Array.isArray(parsed.hide_selectors) ? parsed.hide_selectors : [],
      exceptions: Array.isArray(parsed.exceptions) ? parsed.exceptions : [],
      generichide: !!parsed.generichide,
    };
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
