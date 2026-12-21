/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { MovShield } from "resource:///modules/MovShield.sys.mjs";

// Limits on what a content process may send per query. Web content is
// untrusted, so the parent checks everything itself.
const MAX_TOKENS = 1000;
const MAX_TOKEN_LENGTH = 200;

function cleanTokens(list) {
  if (!Array.isArray(list)) {
    return [];
  }
  const out = [];
  for (const item of list) {
    if (out.length >= MAX_TOKENS) {
      break;
    }
    if (typeof item === "string" && item && item.length <= MAX_TOKEN_LENGTH) {
      out.push(item);
    }
  }
  return out;
}

export class MovShieldParent extends JSWindowActorParent {
  // The page's exceptions stay here, so the child never has to send them.
  #exceptions = [];

  /** The document URL as the parent knows it, never as the child says it. */
  #pageUrl() {
    const uri = this.manager?.documentURI;
    if (!uri || !(uri.schemeIs("http") || uri.schemeIs("https"))) {
      return null;
    }
    return uri.spec;
  }

  #pageHost() {
    try {
      return this.manager?.documentURI?.host || "";
    } catch {
      return "";
    }
  }

  #isPrivate() {
    return !!this.browsingContext?.usePrivateBrowsing;
  }

  /**
   * Is Mov Shield turned off for the tab's site? Same exception list as
   * Firefox's protections (ContentBlockingAllowList), which also switches
   * off network blocking there.
   */
  #turnedOff() {
    const principal =
      this.browsingContext?.top?.currentWindowGlobal?.contentBlockingAllowListPrincipal;
    if (!principal?.isContentPrincipal) {
      return false;
    }
    const type = this.#isPrivate() ? "trackingprotection-pb" : "trackingprotection";
    return (
      Services.perms.testExactPermissionFromPrincipal(principal, type) ===
      Services.perms.ALLOW_ACTION
    );
  }

  async receiveMessage(message) {
    switch (message.name) {
      case "MovShield:Page": {
        const url = this.#pageUrl();
        if (!url || this.#turnedOff()) {
          return null;
        }
        const rules = await MovShield.pageRules(url, this.#pageHost(), this.#isPrivate());
        if (!rules) {
          return null;
        }
        this.#exceptions = rules.exceptions;
        return {
          hide: rules.hide,
          styles: rules.styles,
          programs: rules.programs,
          generichide: rules.generichide,
          script: rules.script,
        };
      }
      case "MovShield:Generic": {
        if (!this.#pageUrl() || this.#turnedOff()) {
          return [];
        }
        const classes = cleanTokens(message.data?.classes);
        const ids = cleanTokens(message.data?.ids);
        if (!classes.length && !ids.length) {
          return [];
        }
        return MovShield.genericRules(classes, ids, this.#exceptions);
      }
      case "MovShield:AddRule": {
        // The host comes from the parent's own record of the page.
        const host = this.#pageHost();
        if (!this.#pageUrl() || !host) {
          return false;
        }
        return MovShield.addHidden(host, message.data?.selector, this.#isPrivate());
      }
    }
    return null;
  }
}
