/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Pouli Mou — sidebar chat panel controller.
 */

const { Pouli } = ChromeUtils.importESModule(
  "resource:///modules/Pouli.sys.mjs"
);
const { PouliNative } = ChromeUtils.importESModule(
  "resource:///modules/PouliNative.sys.mjs"
);
const { PouliMemory } = ChromeUtils.importESModule(
  "resource:///modules/PouliMemory.sys.mjs"
);
const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/PrivateBrowsingUtils.sys.mjs"
);

const MEMORY_PAGE_URL = "chrome://browser/content/pouli/memory.html";

// ── DOM refs ─────────────────────────────────────────────────────
const chatEl       = document.getElementById("chat");
const inputEl      = document.getElementById("input");
const sendBtn      = document.getElementById("btn-send");
const sumBtn       = document.getElementById("btn-summarize");
const clearBtn     = document.getElementById("btn-clear");
const memoryBtn    = document.getElementById("btn-memory");
const statusDot    = document.getElementById("status-dot");
const btnPage      = document.getElementById("btn-page");
const tierSelector = document.getElementById("tier-selector");

const sheetEl      = document.getElementById("memory-sheet");
const sheetText    = document.getElementById("memory-sheet-text");
const sheetCount   = document.getElementById("memory-sheet-count");
const sheetWarning = document.getElementById("memory-sheet-warning");
const sheetError   = document.getElementById("memory-sheet-error");
const sheetCancel  = document.getElementById("memory-sheet-cancel");
const sheetSave    = document.getElementById("memory-sheet-save");

const toastEl      = document.getElementById("toast");
const toastText    = document.getElementById("toast-text");
const toastUndo    = document.getElementById("toast-undo");

// ── State ────────────────────────────────────────────────────────
let history = [];
let busy = false;

// ── Window context ───────────────────────────────────────────────
function hostWindow() {
  return (
    window.browsingContext?.topChromeWindow ||
    Services.wm.getMostRecentWindow("navigator:browser")
  );
}

function isPrivateContext() {
  try {
    const win = hostWindow();
    return win ? PrivateBrowsingUtils.isWindowPrivate(win) : false;
  } catch (_) {
    return false;
  }
}

// ── Notification Banner Helper ───────────────────────────────────
function showNotice(message, isWarning = true) {
  let banner = document.getElementById("pouli-status-banner");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "pouli-status-banner";
    banner.style.cssText = `
      margin: 8px 12px;
      padding: 8px 12px;
      border-radius: 8px;
      font-size: 11px;
      line-height: 1.4;
      display: flex;
      align-items: center;
      gap: 6px;
      transition: all 0.2s ease;
    `;
    const parent = chatEl.parentNode;
    parent.insertBefore(banner, chatEl);
  }

  if (isWarning) {
    banner.style.background = "rgba(239, 68, 68, 0.15)";
    banner.style.border = "1px solid rgba(239, 68, 68, 0.35)";
    banner.style.color = "#fca5a5";
  } else {
    banner.style.background = "rgba(139, 92, 246, 0.15)";
    banner.style.border = "1px solid rgba(139, 92, 246, 0.35)";
    banner.style.color = "#d8b4fe";
  }

  // textContent, never innerHTML: messages can contain server error text.
  const icon = document.createElement("span");
  icon.textContent = isWarning ? "⚠️" : "ℹ️";
  const text = document.createElement("span");
  text.textContent = message;
  banner.replaceChildren(icon, text);
  banner.style.display = "flex";
}

function clearNotice() {
  const banner = document.getElementById("pouli-status-banner");
  if (banner) {
    banner.style.display = "none";
  }
}

// ── Math & Markdown Parser ───────────────────────────────────────
function renderMath(latex, displayMode = false) {
  try {
    if (window.katex) {
      return window.katex.renderToString(latex.trim(), {
        displayMode,
        output: "mathml",
        throwOnError: false,
      });
    }
  } catch (err) {
    console.warn("[Pouli] KaTeX render error:", err);
  }
  return displayMode ? `\\[${latex}\\]` : `\\(${latex}\\)`;
}

function formatMarkdown(text) {
  if (!text) return "";

  const codeBlocks = [];
  let safe = text.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (match, code) => {
    const placeholder = `__CODE_BLOCK_${codeBlocks.length}__`;
    codeBlocks.push(
      code
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
    );
    return placeholder;
  });

  const mathBlocks = [];
  safe = safe.replace(/\\\[([\s\S]*?)\\\]/g, (match, math) => {
    const placeholder = `__MATH_BLOCK_${mathBlocks.length}__`;
    mathBlocks.push(renderMath(math, true));
    return placeholder;
  });
  safe = safe.replace(/\$\$([\s\S]*?)\$\$/g, (match, math) => {
    const placeholder = `__MATH_BLOCK_${mathBlocks.length}__`;
    mathBlocks.push(renderMath(math, true));
    return placeholder;
  });

  safe = safe.replace(/\\\(([\s\S]*?)\\\)/g, (match, math) => {
    const placeholder = `__MATH_BLOCK_${mathBlocks.length}__`;
    mathBlocks.push(renderMath(math, false));
    return placeholder;
  });
  safe = safe.replace(/\$([^$\n]+)\$/g, (match, math) => {
    const placeholder = `__MATH_BLOCK_${mathBlocks.length}__`;
    mathBlocks.push(renderMath(math, false));
    return placeholder;
  });

  safe = safe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  safe = safe.replace(/`([^`]+)`/g, "<code>$1</code>");
  safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  safe = safe.replace(/^### (.*$)/gim, "<h3>$1</h3>");
  safe = safe.replace(/^## (.*$)/gim, "<h2>$1</h2>");
  safe = safe.replace(/^# (.*$)/gim, "<h1>$1</h1>");
  safe = safe.replace(/\n/g, "<br>");

  safe = safe.replace(/__MATH_BLOCK_(\d+)__/g, (match, idx) => {
    return mathBlocks[Number(idx)];
  });

  safe = safe.replace(/__CODE_BLOCK_(\d+)__/g, (match, idx) => {
    return `<pre><code>${codeBlocks[Number(idx)].trim()}</code></pre>`;
  });

  return safe;
}

// ── Helpers ──────────────────────────────────────────────────────
function addMessage(role, text) {
  const div = document.createElement("div");
  div.className = `msg ${role}`;

  if (role === "ai") {
    div.innerHTML = formatMarkdown(text);
  } else {
    div.textContent = text;
  }

  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
  return div;
}

function addSystem(text) {
  return addMessage("system", text);
}

function addMetrics(el, metrics, tier, memoriesUsed = 0) {
  const span = document.createElement("span");
  span.className = "metrics";
  const parts = [];

  if (tier) {
    const info = Pouli.tierInfo(tier);
    parts.push(`${info.icon} ${info.label}`);
  }
  if (metrics?.tokensPerSecond) {
    parts.push(`${metrics.tokensPerSecond.toFixed(1)} tok/s`);
  }
  if (metrics?.inferenceTime) {
    parts.push(`${(metrics.inferenceTime / 1000).toFixed(1)}s`);
  }
  if (memoriesUsed > 0) {
    parts.push(`📌 ${memoriesUsed} ${memoriesUsed === 1 ? "memory" : "memories"}`);
  }

  span.textContent = parts.join(" · ");
  if (parts.length) el.appendChild(span);
}

function setBusy(val) {
  busy = val;
  sendBtn.disabled = val;
  sumBtn.disabled  = val;
  inputEl.disabled = val;
}

function updateDot(status) {
  statusDot.className = status || "";
  statusDot.title = status || "idle";
}

function clearSystemNotices() {
  chatEl.querySelectorAll(".msg.system").forEach(el => el.remove());
}

// ── Memory: state ────────────────────────────────────────────────
function refreshMemoryState() {
  const enabled = PouliMemory.enabled;
  const canSave = PouliMemory.canSave({ isPrivate: isPrivateContext() }).ok;
  document.body.classList.toggle("memory-off", !enabled);
  document.body.classList.toggle("memory-saves-blocked", enabled && !canSave);
}

const memoryPrefObserver = {
  observe() {
    refreshMemoryState();
  },
};
Services.prefs.addObserver("browser.pouli.memory.", memoryPrefObserver);
window.addEventListener("unload", () => {
  Services.prefs.removeObserver("browser.pouli.memory.", memoryPrefObserver);
});

// ── Memory: toast ────────────────────────────────────────────────
let toastTimer = null;

function hideToast() {
  toastEl.hidden = true;
  toastUndo.onclick = null;
  clearTimeout(toastTimer);
}

function showToast(message, onUndo = null) {
  clearTimeout(toastTimer);
  toastText.textContent = message;
  toastUndo.hidden = !onUndo;
  toastUndo.onclick = onUndo
    ? async () => {
        hideToast();
        try {
          await onUndo();
          showToast("Removed from memory");
        } catch (err) {
          showToast(`Couldn't undo: ${err?.message || err}`);
        }
      }
    : null;
  toastEl.hidden = false;
  toastTimer = setTimeout(hideToast, onUndo ? 6000 : 3500);
}

// ── Memory: drafts ───────────────────────────────────────────────
// Turn a message into a short, plain-text memory draft.
function toMemoryDraft(raw, maxLen) {
  let t = String(raw || "")
    .replace(/<source_document[\s\S]*?<\/source_document>/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:certainly|sure|of course|absolutely|great question)[!.,:]?\s*/i, "");

  if (t.length <= maxLen) {
    return t;
  }
  const cut = t.slice(0, maxLen);
  const sentenceEnd = Math.max(
    cut.lastIndexOf(". "),
    cut.lastIndexOf("! "),
    cut.lastIndexOf("? ")
  );
  if (sentenceEnd > maxLen * 0.4) {
    return cut.slice(0, sentenceEnd + 1);
  }
  const space = cut.lastIndexOf(" ");
  return (space > 0 ? cut.slice(0, space) : cut) + "…";
}

// ── Memory: save sheet ───────────────────────────────────────────
// Called after a successful save; set by whoever opened the sheet.
let sheetOnSaved = null;

function updateSheetCount() {
  const len = sheetText.value.trim().length;
  sheetCount.textContent = `${len}/500`;
  sheetSave.disabled = len === 0;
}

function openMemorySheet({ text, kind = "note", usedPage = false, onSaved = null }) {
  const check = PouliMemory.canSave({ isPrivate: isPrivateContext() });
  if (!check.ok) {
    showToast(check.message);
    return;
  }

  hideToast();
  sheetOnSaved = onSaved;
  sheetText.value = text;
  for (const radio of sheetEl.querySelectorAll('input[name="memory-kind"]')) {
    radio.checked = radio.value === kind;
  }
  sheetWarning.hidden = !usedPage;
  sheetError.hidden = true;
  sheetError.textContent = "";
  sheetEl.hidden = false;
  updateSheetCount();
  sheetText.focus();
  sheetText.setSelectionRange(sheetText.value.length, sheetText.value.length);
}

function closeMemorySheet() {
  sheetOnSaved = null;
  sheetEl.hidden = true;
  sheetText.value = "";
  sheetError.hidden = true;
}

async function saveMemorySheet() {
  const text = sheetText.value;
  const kind =
    sheetEl.querySelector('input[name="memory-kind"]:checked')?.value || "note";

  sheetSave.disabled = true;
  try {
    const res = await PouliMemory.add(text, kind, { isPrivate: isPrivateContext() });
    if (!res.ok) {
      sheetError.textContent = res.message;
      sheetError.hidden = false;
      return;
    }
    const onSaved = sheetOnSaved;
    closeMemorySheet();
    if (res.duplicate) {
      showToast("Already in memory");
    } else {
      const id = res.memory.id;
      showToast("Saved to memory", () => PouliMemory.remove(id));
    }
    onSaved?.(res.memory.text);
  } catch (err) {
    sheetError.textContent = `Couldn't save: ${err?.message || err}`;
    sheetError.hidden = false;
  } finally {
    updateSheetCount();
  }
}

sheetText.addEventListener("input", updateSheetCount);
sheetCancel.addEventListener("click", closeMemorySheet);
sheetSave.addEventListener("click", saveMemorySheet);
sheetEl.addEventListener("keydown", e => {
  if (e.key === "Escape") {
    e.preventDefault();
    closeMemorySheet();
    inputEl.focus();
  } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    saveMemorySheet();
  }
});

// ── Memory: 📌 button on messages ────────────────────────────────
function attachPin(messageEl, rawText, { source, usedPage = false }) {
  if (!rawText || !rawText.trim()) {
    return;
  }
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "pin-btn";
  btn.textContent = "📌";
  btn.title = source === "user" ? "Remember this about me" : "Save this to memory";
  btn.setAttribute("aria-label", btn.title);
  btn.addEventListener("click", e => {
    e.stopPropagation();
    openMemorySheet({
      text: toMemoryDraft(rawText, source === "user" ? 500 : 300),
      kind: source === "user" ? "about" : "note",
      usedPage,
    });
  });
  messageEl.appendChild(btn);
}

// ── Memory: "remember that …" in chat ────────────────────────────
const REMEMBER_RE =
  /^\s*(?:please\s+)?(?:remember(?:\s+that\s+|\s*:\s*)|(?:add|save)\s+(?:this\s+)?to\s+(?:your\s+)?memory\s*(?:that\s+|:\s*)?|remember\s+(?=(?:i|i'm|im|i am|my|me)\b))([\s\S]+)$/i;

function parseRememberCommand(text) {
  const match = text.match(REMEMBER_RE);
  if (!match) {
    return null;
  }
  const content = match[1].trim().replace(/[.!]+$/, "");
  return content || null;
}

// ── Memory page ──────────────────────────────────────────────────
memoryBtn?.addEventListener("click", () => {
  const win = hostWindow();
  if (win?.openTrustedLinkIn) {
    win.openTrustedLinkIn(MEMORY_PAGE_URL, "tab");
  } else {
    window.open(MEMORY_PAGE_URL);
  }
});

// ── Tier Selector ────────────────────────────────────────────────
function initTierSelector() {
  if (!tierSelector) return;

  const buttons = tierSelector.querySelectorAll(".tier-btn");

  function renderTier(tier) {
    buttons.forEach(btn => {
      const match = btn.dataset.tier === tier;
      btn.classList.toggle("active", match);
      btn.setAttribute("aria-checked", match ? "true" : "false");
    });
  }

  renderTier(Pouli.currentTier || "fast");

  buttons.forEach(btn => {
    btn.addEventListener("click", async () => {
      const targetTier = btn.dataset.tier;
      if (targetTier === Pouli.currentTier || busy) return;

      // Check if another Mov instance has the other model locked
      const conflict = await PouliNative.getLockConflict(targetTier);
      if (conflict && conflict.hasConflict) {
        const activeName = conflict.activeTier === "extended" ? "Extended (7B)" : "Fast (3B)";
        const targetName = targetTier === "extended" ? "Extended (7B)" : "Fast (3B)";
        showNotice(
          `Engine is locked to ${activeName} by another Mov window. To switch to ${targetName}, please close other Mov windows.`
        );
        return;
      }

      clearNotice();
      const accepted = await Pouli.setTier(targetTier, window);
      if (accepted) {
        renderTier(targetTier);
        const info = Pouli.tierInfo(targetTier);
        addSystem(`Switched to ${info.icon} ${info.label} Mode — ${info.description}`);
      }
    });
  });

  try {
    Services.obs.addObserver({
      observe(subject, topic, data) {
        if (topic === "pouli:mode-changed") {
          renderTier(data);
        }
      },
    }, "pouli:mode-changed", false);
  } catch (_) {}
}

// ── Page Context Button Toggle ───────────────────────────────────
if (btnPage) {
  btnPage.addEventListener("click", () => {
    const isPressed = btnPage.getAttribute("aria-pressed") === "true";
    btnPage.setAttribute("aria-pressed", (!isPressed).toString());
  });
}

// ── Page text extraction (PageAssist) ────────────────────────────
async function getActiveTabText() {
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  const browser = win?.gBrowser?.selectedBrowser;
  if (!browser) return { text: "", title: "" };

  const fallbackTitle = browser.contentTitle || win.gBrowser.selectedTab?.label || "";

  try {
    const actor = browser.browsingContext.currentWindowGlobal.getActor("PageAssist");
    const pageData = await actor.fetchPageData();
    return {
      text: pageData?.textContent || pageData?.content || "",
      title: pageData?.title || fallbackTitle,
    };
  } catch (err) {
    console.error("[Pouli] PageAssist read error:", err);
    return { text: "", title: fallbackTitle };
  }
}

function truncate(text, maxChars = 3200) {
  return text.length <= maxChars
    ? text
    : text.slice(0, maxChars) + "\n[...truncated]";
}

// ── Engine init ──────────────────────────────────────────────────
async function initEngine() {
  updateDot("loading");
  initTierSelector();
  refreshMemoryState();
  addSystem("Starting Pouli Mou engine... (initializing local model)");

  try {
    await Pouli.init();
    updateDot("ready");
    clearNotice();
    addSystem("Pouli Mou is ready. Ask me anything!");
  } catch (e) {
    updateDot("error");
    if (e?.message === "ENGINE_LOCKED_BY_OTHER_WINDOW") {
      const activeName = e.activeTier === "extended" ? "Extended (7B)" : "Fast (3B)";
      showNotice(`Shared with another window running ${activeName}. Close other windows to change models.`);
    } else {
      showNotice(`Engine initialization failed. Make sure models are downloaded.`);
    }
  }
}

// ── Summarize ────────────────────────────────────────────────────
sumBtn.addEventListener("click", async () => {
  if (busy) return;
  setBusy(true);
  clearSystemNotices();

  const thinking = addMessage("ai", "Reading and analyzing page...");

  try {
    const page = await getActiveTabText();
    if (!page.text?.trim()) {
      thinking.textContent = "No readable text found on this page.";
      setBusy(false);
      return;
    }

    const res = await Pouli.summarize(page.text, "", { tier: Pouli.currentTier });
    clearNotice();
    thinking.innerHTML = formatMarkdown(res.text);

    if (!res.blocked) {
      addMetrics(thinking, res.metrics, res.tier);
      attachPin(thinking, res.text, { source: "ai", usedPage: true });
      history.push({ role: "user", content: `Summarize the page: "${page.title}"` });
      history.push({ role: "assistant", content: res.text });
    }
  } catch (e) {
    thinking.remove();
    if (e?.message === "ENGINE_LOCKED_BY_OTHER_WINDOW") {
      showNotice("Cannot run query: another window holds a different model. Close the other window to proceed.");
    } else {
      showNotice(`Error: ${e?.message || "Inference failed."}`);
    }
  }

  setBusy(false);
});

// ── Chat ─────────────────────────────────────────────────────────
async function sendChat() {
  const text = inputEl.value.trim();
  if (!text || busy) return;

  clearSystemNotices();
  inputEl.value = "";

  const userMsg = addMessage("user", text);

  // "remember that …" opens the save box instead of going to the model.
  const rememberText = parseRememberCommand(text);
  if (rememberText) {
    openMemorySheet({
      text: rememberText,
      kind: "about",
      onSaved: savedText => {
        // Confirm in the chat and in history, so the model's own recent
        // turns agree with the new memory instead of contradicting it.
        const reply = `Got it. I'll remember: ${savedText}`;
        addMessage("ai", reply);
        history.push({ role: "user", content: text });
        history.push({ role: "assistant", content: reply });
      },
    });
    return;
  }

  const hasPage = btnPage && btnPage.getAttribute("aria-pressed") === "true";

  const guard = Pouli.checkGuardrails ? Pouli.checkGuardrails(text, hasPage) : null;
  if (guard && guard.blocked) {
    addMessage("ai", guard.message);
    inputEl.focus();
    return;
  }

  attachPin(userMsg, text, { source: "user" });
  setBusy(true);

  let enginePrompt = text;

  if (hasPage) {
    try {
      const page = await getActiveTabText();
      if (page.text?.trim()) {
        const snippet = truncate(page.text.trim(), 3000);
        enginePrompt = `${text}\n\n<source_document title="${page.title}">\n${snippet}\n</source_document>`;
      }
    } catch (err) {
      console.warn("[Pouli] Failed to attach page text:", err);
    }
  }

  history.push({ role: "user", content: enginePrompt });

  const activeTier = Pouli.currentTier;
  const isExtended = activeTier === "extended";
  const thinking = addMessage("ai", isExtended ? "Running 7B native inference..." : "Thinking...");

  try {
    const res = await Pouli.generate(history, 3, { tier: activeTier });
    clearNotice();
    thinking.innerHTML = formatMarkdown(res.text);

    if (res.blocked) {
      history.pop();
    } else {
      addMetrics(thinking, res.metrics, res.tier, res.memoriesUsed);
      attachPin(thinking, res.text, { source: "ai", usedPage: hasPage });
      history.push({ role: "assistant", content: res.text });
    }
  } catch (e) {
    thinking.remove();
    if (e?.message === "ENGINE_LOCKED_BY_OTHER_WINDOW") {
      showNotice("Cannot run query: another window holds a different model. Close the other window to proceed.");
    } else {
      showNotice(`Error: ${e?.message || "Inference failed."}`);
    }
    history.pop();
  }

  setBusy(false);
  inputEl.focus();
}

sendBtn.addEventListener("click", sendChat);

inputEl.addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendChat();
  }
});

// ── Clear ────────────────────────────────────────────────────────
clearBtn.addEventListener("click", () => {
  history = [];
  chatEl.innerHTML = "";
  clearNotice();
  closeMemorySheet();
  hideToast();
  setBusy(false);
  inputEl.value = "";
  inputEl.disabled = false;
  sendBtn.disabled = false;
  sumBtn.disabled = false;
  addSystem("Conversation cleared.");
  inputEl.focus();
});

// ── Start ────────────────────────────────────────────────────────
initEngine();
