/* Pouli — background script
 *
 * Routes messages between the sidebar UI, the content script
 * (page-text extraction), and the privileged ML engine
 * (browser.movai experiment API).
 */

"use strict";

// ── System prompt ────────────────────────────────────────────────
const SYSTEM_PROMPT = [
  "You are Pouli, a helpful AI assistant built into Mov Browser.",
  "You run entirely on the user's device — offline, private, no cloud.",
  "Keep answers concise but informative. Use markdown when it helps.",
  "When summarising a page, focus on key points and skip navigation/boilerplate.",
  "If you are unsure about something, say so honestly.",
].join(" ");

// ── State ────────────────────────────────────────────────────────
let engineReady  = false;
let initPromise  = null;   // deduplicates concurrent init calls

// ── Engine lifecycle ─────────────────────────────────────────────
async function ensureEngine() {
  if (engineReady) return;

  if (!initPromise) {
    initPromise = browser.movai.initEngine().then(
      () => { engineReady = true; },
      (e) => { initPromise = null; throw e; }
    );
  }

  await initPromise;
}

// ── Content extraction ───────────────────────────────────────────
async function extractPageText() {
  const [tab] = await browser.tabs.query({
    active: true,
    currentWindow: true,
  });

  if (!tab?.id) throw new Error("No active tab.");

  const url = tab.url || "";
  if (/^(about:|moz-extension:|chrome:|resource:)/.test(url)) {
    throw new Error("Cannot read this page type.");
  }

  let extracted;
  try {
    extracted = await browser.tabs.sendMessage(tab.id, {
      type: "POULI_EXTRACT",
    });
  } catch {
    throw new Error(
      "Cannot read this tab — it may be a restricted page."
    );
  }

  const text = (extracted?.text || "").trim();
  if (!text) throw new Error("No readable text found on this page.");

  return {
    text,
    title: extracted?.title || tab.title || "",
    url:   tab.url || "",
  };
}

// ── Truncate to stay inside the context window ───────────────────
function truncate(text, maxChars = 6000) {
  return text.length <= maxChars ? text : text.slice(0, maxChars) + "\n[…truncated]";
}

// ── Message handler ──────────────────────────────────────────────
browser.runtime.onMessage.addListener(async (msg) => {
  try {
    // ── Engine status check ──────────────────────────────────
    if (msg?.type === "POULI_STATUS") {
      const st = await browser.movai.getStatus();
      return { ...st, engineReady };
    }

    // ── Init engine on demand ────────────────────────────────
    if (msg?.type === "POULI_INIT") {
      await ensureEngine();
      return { ok: true };
    }

    // ── Summarise current page ───────────────────────────────
    if (msg?.type === "POULI_SUMMARIZE") {
      await ensureEngine();

      const page = await extractPageText();
      const pageCtx = truncate(page.text);

      const messages = [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content:
            `Summarise this webpage. Title: "${page.title}"\n` +
            `URL: ${page.url}\n\n${pageCtx}`,
        },
      ];

      const res = await browser.movai.generate(messages);
      return {
        text:    res.text,
        title:   page.title,
        url:     page.url,
        metrics: res.metrics,
      };
    }

    // ── Free-form chat ───────────────────────────────────────
    if (msg?.type === "POULI_CHAT") {
      await ensureEngine();

      // msg.history = [{role, content}, ...] from the sidebar
      const messages = [
        { role: "system", content: SYSTEM_PROMPT },
        ...(msg.history || []),
      ];

      // Optionally inject current page context
      if (msg.includePage) {
        try {
          const page = await extractPageText();
          const snippet = truncate(page.text, 4000);
          // Prepend page context as a system-level note
          messages.splice(1, 0, {
            role: "system",
            content:
              `[Current page context]\nTitle: ${page.title}\n` +
              `URL: ${page.url}\n\n${snippet}`,
          });
        } catch {
          // Page extraction failed — just chat without context
        }
      }

      const res = await browser.movai.generate(messages);
      return { text: res.text, metrics: res.metrics };
    }

  } catch (e) {
    return { error: e?.message || String(e) };
  }
});
