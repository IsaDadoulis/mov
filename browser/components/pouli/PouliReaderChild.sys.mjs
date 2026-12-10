/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Runs inside Reader View pages (about:reader). Pouli's "read this page
// aloud" opens Reader View and asks this actor to press its own Listen button,
// so the reading uses Firefox's built-in narration and its controls.

export class PouliReaderChild extends JSWindowActorChild {
  receiveMessage(msg) {
    if (msg.name !== "Pouli:Narrate") {
      return null;
    }
    const doc = this.document;
    const win = this.contentWindow;
    const t0 = Date.now();
    // The narration controls appear once the article and the voices are ready.
    return new Promise(resolve => {
      const tick = () => {
        const btn = doc.querySelector(".narrate-start-stop");
        const toggle = doc.querySelector(".narrate-toggle");
        if (btn && toggle && !toggle.hidden) {
          if (!doc.querySelector(".narrate-dropdown.speaking")) {
            btn.click();
          }
          resolve("reading");
          return;
        }
        if (Date.now() - t0 > 15_000) {
          resolve("timeout");
          return;
        }
        win.setTimeout(tick, 250);
      };
      tick();
    });
  }
}
