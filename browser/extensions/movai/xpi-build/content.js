/* Pouli — content script
 *
 * Runs inside every web page.  When the background script asks
 * for text, we extract the primary content, stripping navigation,
 * UI chrome, citation noise, and boilerplate.
 *
 * We clone the target node so we never mutate the live page.
 */

"use strict";

browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "POULI_EXTRACT") return;

  // ── Find the best content container ────────────────────────
  const container =
    document.querySelector("#mw-content-text") ||   // Wikipedia
    document.querySelector("article") ||
    document.querySelector('[role="main"]') ||
    document.querySelector("main") ||
    document.body;

  if (!container) {
    return Promise.resolve({ text: "", title: document.title || "" });
  }

  // ── Clone so we can strip noise without touching the live DOM ─
  const clone = container.cloneNode(true);

  // Selectors for elements that add noise, not content
  const junkSelectors = [
    "script", "style", "noscript", "svg",
    "nav", "footer", "header",
    ".mw-editsection",        // Wikipedia [edit] links
    "sup.reference",          // Wikipedia [1][2] superscripts
    ".reference",
    ".reflist", ".refbegin",  // Wikipedia references section
    ".infobox",               // Wikipedia sidebar boxes
    ".navbox", ".sidebar",    // Wikipedia navigation boxes
    ".toc", "#toc",           // Table of contents
    '[role="navigation"]',
    '[aria-hidden="true"]',
  ].join(", ");

  clone.querySelectorAll(junkSelectors).forEach((el) => el.remove());

  // Collapse whitespace into single spaces, trim
  const text = (clone.innerText || clone.textContent || "")
    .replace(/\s+/g, " ")
    .trim();

  return Promise.resolve({
    text,
    title: document.title || "",
  });
});