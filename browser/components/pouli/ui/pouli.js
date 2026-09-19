/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Pouli Mou — sidebar chat panel controller.
 */

const { Pouli } = ChromeUtils.importESModule(
  "resource:///modules/Pouli.sys.mjs"
);

// ── DOM refs ─────────────────────────────────────────────────────
const chatEl       = document.getElementById("chat");
const inputEl      = document.getElementById("input");
const sendBtn      = document.getElementById("btn-send");
const sumBtn       = document.getElementById("btn-summarize");
const clearBtn     = document.getElementById("btn-clear");
const statusDot    = document.getElementById("status-dot");
const chkPage      = document.getElementById("chk-page");
const tierSelector = document.getElementById("tier-selector");

// ── State ────────────────────────────────────────────────────────
let history = [];
let busy = false;

// ── Math & Markdown Parser ───────────────────────────────────────
function renderMath(latex, displayMode = false) {
  try {
    if (window.katex) {
      // Force native MathML output to leverage Gecko's built-in math engine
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

  // 1. Isolate code blocks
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

  // 2. Isolate math blocks before escaping so prose delimiters don't conflict
  const mathBlocks = [];

  // Display Math: \[ ... \] and $$ ... $$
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

  // Inline Math: \( ... \) and $ ... $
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

  // 3. Escape normal prose HTML entities
  safe = safe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  // 4. Inline formatting
  safe = safe.replace(/`([^`]+)`/g, "<code>$1</code>");
  safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/\*([^*]+)\*/g, "<em>$1</em>");

  // 5. Headers
  safe = safe.replace(/^### (.*$)/gim, "<h3>$1</h3>");
  safe = safe.replace(/^## (.*$)/gim, "<h2>$1</h2>");
  safe = safe.replace(/^# (.*$)/gim, "<h1>$1</h1>");

  // 6. Line breaks
  safe = safe.replace(/\n/g, "<br>");

  // 7. Restore pure MathML
  safe = safe.replace(/__MATH_BLOCK_(\d+)__/g, (match, idx) => {
    return mathBlocks[Number(idx)];
  });

  // 8. Restore code blocks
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

function addMetrics(el, metrics, tier) {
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
  addSystem("Starting Pouli Mou engine... (initializing local model)");

  try {
    await Pouli.init();
    updateDot("ready");
    addSystem("Pouli Mou is ready. Ask me anything!");
  } catch (e) {
    updateDot("error");
    addSystem(`Engine error: ${e?.message || e}`);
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
    thinking.innerHTML = formatMarkdown(res.text);

    if (!res.blocked) {
      addMetrics(thinking, res.metrics, res.tier);
      history.push({ role: "user", content: `Summarize the page: "${page.title}"` });
      history.push({ role: "assistant", content: res.text });
    }
  } catch (e) {
    thinking.textContent = `Error: ${e?.message || e}`;
  }

  setBusy(false);
});

// ── Chat ─────────────────────────────────────────────────────────
async function sendChat() {
  const text = inputEl.value.trim();
  if (!text || busy) return;

  clearSystemNotices();
  inputEl.value = "";

  addMessage("user", text);

  // 1. Layer 1 Deterministic Guardrail Check (0ms, no engine call, no metrics badge)
  const guard = Pouli.checkGuardrails ? Pouli.checkGuardrails(text) : null;
  if (guard && guard.blocked) {
    addMessage("ai", guard.message);
    inputEl.focus();
    return;
  }

  // 2. Execute inference pipeline
  setBusy(true);

  let enginePrompt = text;

  if (chkPage && chkPage.checked) {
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
    thinking.innerHTML = formatMarkdown(res.text);

    if (res.blocked) {
      history.pop();
    } else {
      addMetrics(thinking, res.metrics, res.tier);
      history.push({ role: "assistant", content: res.text });
    }
  } catch (e) {
    thinking.textContent = `Error: ${e?.message || e}`;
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