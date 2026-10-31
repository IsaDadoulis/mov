/* Pouli — sidebar panel logic */

"use strict";

// ── DOM refs ─────────────────────────────────────────────────────
const chatEl   = document.getElementById("chat");
const inputEl  = document.getElementById("input");
const sendBtn  = document.getElementById("btn-send");
const sumBtn   = document.getElementById("btn-summarize");
const clearBtn = document.getElementById("btn-clear");
const statusDot = document.getElementById("status-dot");
const chkPage  = document.getElementById("chk-page");

// ── Chat history (sent to the model for context) ─────────────────
let history = [];
let busy = false;

// ── Helpers ──────────────────────────────────────────────────────
function addMessage(role, text, metrics) {
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  div.textContent = text;

  if (metrics && metrics.tokensPerSecond) {
    const m = document.createElement("span");
    m.className = "metrics";
    m.textContent = `${metrics.tokensPerSecond.toFixed(1)} tok/s`;
    if (metrics.inferenceTime) {
      m.textContent += ` · ${(metrics.inferenceTime / 1000).toFixed(1)}s`;
    }
    div.appendChild(m);
  }

  chatEl.appendChild(div);
  chatEl.scrollTop = chatEl.scrollHeight;
  return div;
}

function addSystem(text) {
  addMessage("system", text);
}

function setBusy(val) {
  busy = val;
  sendBtn.disabled = val;
  sumBtn.disabled  = val;
  inputEl.disabled = val;
}

function updateDot(status) {
  statusDot.className = "";
  if (status) statusDot.classList.add(status);
  statusDot.title = status || "unknown";
}

// ── Engine init ──────────────────────────────────────────────────
async function initEngine() {
  updateDot("loading");
  addSystem("Starting Pouli engine… (first run downloads the model, ~2 GB)");

  try {
    await browser.runtime.sendMessage({ type: "POULI_INIT" });
    updateDot("ready");
    addSystem("Pouli is ready. Ask me anything!");
  } catch (e) {
    updateDot("error");
    addSystem(`Engine failed: ${e?.message || e}`);
  }
}

// ── Summarise ────────────────────────────────────────────────────
sumBtn.addEventListener("click", async () => {
  if (busy) return;
  setBusy(true);

  addMessage("user", "📄 Summarize this page");
  const thinking = addMessage("ai", "Reading page and thinking…");

  try {
    const res = await browser.runtime.sendMessage({
      type: "POULI_SUMMARIZE",
    });

    if (res?.error) {
      thinking.textContent = `Error: ${res.error}`;
    } else {
      thinking.textContent = res.text || "(empty)";

      // Add metrics badge
      if (res.metrics?.tokensPerSecond) {
        const m = document.createElement("span");
        m.className = "metrics";
        m.textContent = `${res.metrics.tokensPerSecond.toFixed(1)} tok/s`;
        thinking.appendChild(m);
      }

      // Add to conversation history so follow-ups have context
      history.push(
        { role: "user",      content: `Summarize this webpage: ${res.title || ""}` },
        { role: "assistant", content: res.text }
      );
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

  inputEl.value = "";
  setBusy(true);

  addMessage("user", text);
  history.push({ role: "user", content: text });

  const thinking = addMessage("ai", "Thinking…");

  try {
    const res = await browser.runtime.sendMessage({
      type: "POULI_CHAT",
      history,
      includePage: chkPage.checked,
    });

    if (res?.error) {
      thinking.textContent = `Error: ${res.error}`;
    } else {
      thinking.textContent = res.text || "(empty)";

      if (res.metrics?.tokensPerSecond) {
        const m = document.createElement("span");
        m.className = "metrics";
        m.textContent = `${res.metrics.tokensPerSecond.toFixed(1)} tok/s`;
        if (res.metrics.inferenceTime) {
          m.textContent += ` · ${(res.metrics.inferenceTime / 1000).toFixed(1)}s`;
        }
        thinking.appendChild(m);
      }

      history.push({ role: "assistant", content: res.text });
    }
  } catch (e) {
    thinking.textContent = `Error: ${e?.message || e}`;
  }

  setBusy(false);
  inputEl.focus();
}

sendBtn.addEventListener("click", sendChat);

inputEl.addEventListener("keydown", (e) => {
  // Enter sends, Shift+Enter inserts newline
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendChat();
  }
});

// ── Clear ────────────────────────────────────────────────────────
clearBtn.addEventListener("click", () => {
  history = [];
  chatEl.innerHTML = "";
  addSystem("Conversation cleared.");
});

// ── Kick off ─────────────────────────────────────────────────────
initEngine();
