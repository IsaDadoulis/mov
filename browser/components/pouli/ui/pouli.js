/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Pouli Mou — sidebar chat panel controller.
 */

const { Pouli, needsThinking } = ChromeUtils.importESModule(
  "resource:///modules/Pouli.sys.mjs"
);
const { PouliNative, PREF_VISION } = ChromeUtils.importESModule(
  "resource:///modules/PouliNative.sys.mjs"
);
const { PouliMemory } = ChromeUtils.importESModule(
  "resource:///modules/PouliMemory.sys.mjs"
);
const { PouliDocuments } = ChromeUtils.importESModule(
  "resource:///modules/PouliDocuments.sys.mjs"
);
const { PouliFinder } = ChromeUtils.importESModule(
  "resource:///modules/PouliFinder.sys.mjs"
);
const { PouliGuardrails } = ChromeUtils.importESModule(
  "resource:///modules/PouliGuardrails.sys.mjs"
);
const { PouliEdition, tierConfig, modelConfig } = ChromeUtils.importESModule(
  "resource:///modules/PouliEdition.sys.mjs"
);
const { attachVoiceUI } = ChromeUtils.importESModule(
  "resource:///modules/PouliVoiceUI.sys.mjs"
);
const { PouliVoice } = ChromeUtils.importESModule(
  "resource:///modules/PouliVoice.sys.mjs"
);
const { PouliTalk, speak: talkSpeak, createSpeaker, speechLanguage, speakableText, UNSUPPORTED_LANGUAGE } = ChromeUtils.importESModule(
  "chrome://browser/content/pouli/PouliTalk.sys.mjs"
);
const { runBrowserCommand, looksLikeBrowserAction, mightBeSpokenCommand, asksAboutPage, ACTION_TEXT, factSubject, lookupWikipedia, textLanguage, isOffline } =
  ChromeUtils.importESModule(
  "resource:///modules/PouliAgent.sys.mjs"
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
const modeWrap     = document.getElementById("mode-wrap");
const modeChip     = document.getElementById("mode-chip");
const moreBtn      = document.getElementById("btn-more");
const moreMenu     = document.getElementById("more-menu");
const emptyState   = document.getElementById("empty-state");

const INPUT_PLACEHOLDER = "Kırmızı Kuş’a sorun…";

const sheetEl      = document.getElementById("memory-sheet");
const sheetText    = document.getElementById("memory-sheet-text");
const sheetCount   = document.getElementById("memory-sheet-count");
const sheetWarning = document.getElementById("memory-sheet-warning");
const sheetError   = document.getElementById("memory-sheet-error");
const sheetCancel  = document.getElementById("memory-sheet-cancel");
const sheetSave    = document.getElementById("memory-sheet-save");

const attachBtn          = document.getElementById("btn-attach");
const fileInput          = document.getElementById("file-input");
const attachmentEl       = document.getElementById("attachment");
const attachmentName     = document.getElementById("attachment-name");
const attachmentMeta     = document.getElementById("attachment-meta");
const attachmentSumBtn   = document.getElementById("attachment-summarize");
const attachmentRemove   = document.getElementById("attachment-remove");
const dropOverlay        = document.getElementById("drop-overlay");

const imageTray          = document.getElementById("image-tray");

const toastEl      = document.getElementById("toast");
const toastText    = document.getElementById("toast-text");
const toastUndo    = document.getElementById("toast-undo");

// ── State ────────────────────────────────────────────────────────
let history = [];
let busy = false;
let attachedDoc = null;   // session-only document (never saved)
let attachedImages = [];  // images waiting to be sent with the next message
const MAX_IMAGES = 3;
let activeAbort = null;   // AbortController for the running file task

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
    banner.style.background = "rgba(220, 38, 38, 0.15)";
    banner.style.border = "1px solid rgba(220, 38, 38, 0.35)";
    banner.style.color = "#fca5a5";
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
  // No KaTeX: show the source, escaped (this ends up in innerHTML).
  return escapeHtml(displayMode ? `\\[${latex}\\]` : `\\(${latex}\\)`);
}

function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Code and maths are swapped for placeholders while the rest is formatted.
// They use private-use characters, removed from the text first, so a reply
// (or a page it quotes) can't fake one.
const PH_OPEN = "\uE010";
const PH_CLOSE = "\uE011";

function formatMarkdown(text) {
  if (!text) return "";
  text = String(text).replace(/[\uE010\uE011]/g, "");

  const codeBlocks = [];
  let safe = text.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (match, code) => {
    const placeholder = `${PH_OPEN}C${codeBlocks.length}${PH_CLOSE}`;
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
    const placeholder = `${PH_OPEN}M${mathBlocks.length}${PH_CLOSE}`;
    mathBlocks.push(renderMath(math, true));
    return placeholder;
  });
  safe = safe.replace(/\$\$([\s\S]*?)\$\$/g, (match, math) => {
    const placeholder = `${PH_OPEN}M${mathBlocks.length}${PH_CLOSE}`;
    mathBlocks.push(renderMath(math, true));
    return placeholder;
  });

  safe = safe.replace(/\\\(([\s\S]*?)\\\)/g, (match, math) => {
    const placeholder = `${PH_OPEN}M${mathBlocks.length}${PH_CLOSE}`;
    mathBlocks.push(renderMath(math, false));
    return placeholder;
  });
  // Inline $…$, but not money ("$5 and $10").
  safe = safe.replace(/(?<![\\$\w])\$(?=\S)([^$\n]+?)(?<=\S)\$(?!\d)/g, (match, math) => {
    const placeholder = `${PH_OPEN}M${mathBlocks.length}${PH_CLOSE}`;
    mathBlocks.push(renderMath(math, false));
    return placeholder;
  });

  safe = safe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  safe = safe.replace(/`([^`]+)`/g, "<code>$1</code>");
  // Bullet lines ("* item", "- item", "+ item") become "• item" first, so the
  // bullet's asterisk isn't read as the start of italics. Bold and italics
  // never span lines (a stray "*" used to italicise everything to the next one).
  safe = safe.replace(/^([ \t]*)[*+-][ \t]+/gm, "$1• ");
  safe = safe.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/\*(?!\s)([^*\n]+?)(?<!\s)\*/g, "<em>$1</em>");
  safe = safe.replace(/^### (.*$)/gim, "<h3>$1</h3>");
  safe = safe.replace(/^## (.*$)/gim, "<h2>$1</h2>");
  safe = safe.replace(/^# (.*$)/gim, "<h1>$1</h1>");
  safe = safe.replace(/\n/g, "<br>");

  safe = safe.replace(/\uE010M(\d+)\uE011/g, (match, idx) => mathBlocks[Number(idx)] ?? "");

  safe = safe.replace(/\uE010C(\d+)\uE011/g, (match, idx) =>
    codeBlocks[Number(idx)] === undefined ? "" : `<pre><code>${codeBlocks[Number(idx)].trim()}</code></pre>`);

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

function addMetrics(el, metrics, tier, memoriesUsed = 0, extras = []) {
  const span = document.createElement("span");
  span.className = "metrics";
  const parts = [];

  if (tier) {
    const info = Pouli.tierInfo(tier);
    parts.push(`${info.icon} ${info.label}`);
  }
  if (metrics?.tokensPerSecond) {
    parts.push(`${metrics.tokensPerSecond.toFixed(1)} belirteç/sn`);
  }
  if (metrics?.inferenceTime) {
    parts.push(`${(metrics.inferenceTime / 1000).toFixed(1)} sn`);
  }
  if (memoriesUsed > 0) {
    parts.push(`📌 ${memoriesUsed} anı`);
  }
  parts.push(...extras);

  span.textContent = parts.join(" · ");
  if (parts.length) el.appendChild(span);
}

function setBusy(val) {
  busy = val;
  sendBtn.disabled = val;
  sumBtn.disabled  = val;
  inputEl.disabled = val;
  attachBtn.disabled = val;
  attachmentSumBtn.disabled = val;
  attachmentRemove.disabled = val;
}

function updateDot(status) {
  statusDot.className = status || "";
  statusDot.title = { loading: "Yükleniyor", ready: "Hazır", error: "Hata" }[status] || "Beklemede";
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
          showToast("Bellekten kaldırıldı");
        } catch (err) {
          showToast(`Geri alınamadı: ${err?.message || err}`);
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
// Set when the new memory contradicts an old one and the user may replace it.
let sheetReplace = null;

function resetSheetReplace() {
  sheetReplace = null;
  sheetSave.textContent = "Belleğe kaydet";
}

function updateSheetCount() {
  const len = sheetText.value.trim().length;
  if (sheetReplace && sheetText.value !== sheetReplace.text) {
    // Text changed after the conflict warning: check again instead of replacing.
    resetSheetReplace();
    sheetError.hidden = true;
  }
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
  resetSheetReplace();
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
  resetSheetReplace();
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
    const replacing = sheetReplace;
    const res = await PouliMemory.add(text, kind, {
      isPrivate: isPrivateContext(),
      replaceId: replacing?.old.id ?? null,
    });
    if (!res.ok) {
      sheetError.textContent = res.message;
      sheetError.hidden = false;
      if (res.conflict) {
        // Contradicts an existing memory: offer to replace it.
        sheetReplace = { old: res.conflict, text };
        sheetSave.textContent = "Değiştir";
      }
      return;
    }
    const onSaved = sheetOnSaved;
    closeMemorySheet();
    if (replacing) {
      showToast("Bellek güncellendi", () => PouliMemory.restore(replacing.old));
    } else if (res.duplicate) {
      showToast("Zaten bellekte");
    } else {
      const id = res.memory.id;
      showToast("Belleğe kaydedildi", () => PouliMemory.remove(id));
    }
    onSaved?.(res.memory.text);
  } catch (err) {
    sheetError.textContent = `Kaydedilemedi: ${err?.message || err}`;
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
  btn.title = source === "user" ? "Hakkımda bunu hatırla" : "Bunu belleğe kaydet";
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
  if (source !== "user") {
    attachReport(messageEl, rawText);
    const speakBtn = attachSpeak(messageEl, rawText);
    // Talk mode: this is the answer to what was just said.
    finishTalkTurn(rawText, speakBtn);
  }
}

// ── Pouli Talk: read a reply aloud ───────────────────────────────
// 🔊 next to 📌 on every reply. English only for now; other replies say so.
// Talk mode (PouliVoiceUI) speaks each answer while it is being written:
// talkTurn is the answer being spoken, from the question until the reply's
// 📌 appears (finishTalkTurn), then until the last word has played.
let talking = null; // { btn, handle } while a reply is being read
let talkTurn = null; // { speaker, language, abort, finished, resolveFinished } in Talk mode
let talkInstalledCache = null;

function talkInstalled() {
  if (talkInstalledCache === null) {
    try {
      talkInstalledCache = PouliEdition.features.voice && PouliTalk.isInstalled();
    } catch (err) {
      talkInstalledCache = false;
    }
  }
  return talkInstalledCache;
}

function setSpeakState(btn, state) {
  btn.dataset.state = state;
  btn.textContent = state === "idle" ? "🔊" : state === "loading" ? "…" : "⏹";
  btn.title = state === "idle" ? "Read aloud" : "Stop reading";
  btn.setAttribute("aria-label", btn.title);
}

function stopTalking() {
  const turn = talkTurn;
  if (turn) {
    talkTurn = null;
    turn.finished = true;
    turn.speaker.stop();
    turn.resolveFinished();
  }
  const current = talking;
  if (!current) {
    return;
  }
  talking = null;
  current.handle.stop();
  setSpeakState(current.btn, "idle");
}

/** Talk mode: drop this turn, both the answer being written and the voice. */
function interruptTalkTurn() {
  talkTurn?.abort.abort();
  stopTalking();
}

/** Talk mode: the reply so far, while it streams. */
function pushTalkTurn(content) {
  if (talkTurn && !talkTurn.finished && content && PouliGuardrails.verifyOutput(content).safe) {
    talkTurn.speaker.push(content);
  }
}

/** Talk mode: the whole reply is there; `btn` is its 🔊, which becomes ⏹. */
function finishTalkTurn(text, btn = null) {
  const turn = talkTurn;
  if (!turn || turn.finished) {
    return;
  }
  turn.finished = true;
  turn.spokeSomething = !!String(text || "").trim();
  turn.speaker.finish(text);
  if (btn && !turn.speaker.stopped) {
    talking = { btn, handle: turn.speaker };
    setSpeakState(btn, turn.speaker.started ? "playing" : "loading");
  }
  turn.resolveFinished();
}

/**
 * Talk mode: answer what was said, out loud and in the chat. Resolves with
 * handleMessage's outcome once the answer has been spoken (or stopped).
 */
async function talkTurnRun(text, language) {
  stopTalking();
  const turn = { finished: false, language, abort: new AbortController() };
  turn.finishedPromise = new Promise(resolve => (turn.resolveFinished = resolve));
  turn.speaker = createSpeaker(window, {
    onStart: () => {
      if (talking?.handle === turn.speaker) {
        setSpeakState(talking.btn, "playing");
      }
    },
    onUnsupported: () => showToast(UNSUPPORTED_LANGUAGE),
    language, // the language the user spoke, a hint for the answer's
  });
  talkTurn = turn;
  let outcome = await handleMessage(text, { fromInput: true, voice: { language, talk: true, signal: turn.abort.signal } });
  // "Summarize this page" runs after the command returns: wait for it.
  while (talkTurn === turn && !turn.finished && busy) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (talkTurn === turn && !turn.finished) {
    finishTalkTurn(""); // nothing to say (an error, a saved memory…)
  }
  console.log(`[PouliTalk] Turn ${outcome}: ${turn.spokeSomething ? "answer spoken" : "nothing to say"}`);
  try {
    await turn.speaker.done;
  } catch (err) {
    console.error("[Pouli] Pouli Talk failed:", err);
    showToast(`Pouli Talk couldn't speak: ${err?.message || "unknown error"}`);
    outcome = "error";
  }
  if (talking?.handle === turn.speaker) {
    setSpeakState(talking.btn, "idle");
    talking = null;
  }
  if (talkTurn === turn) {
    talkTurn = null;
  }
  return outcome;
}

const SAY_AGAIN = {
  en: "I didn't quite catch that. Could you say it again?",
  tr: "Tam anlayamadım. Tekrar söyler misin?",
  ar: "لم أفهم ذلك جيدًا. هل يمكنك أن تعيده؟",
  el: "Δεν το κατάλαβα καλά. Μπορείς να το ξαναπείς;",
};

/**
 * Talk mode: the words don't fit what was heard, so ask again instead of
 * answering something the user never said. Not part of the chat history.
 */
async function askAgain(heard, language) {
  const userMsg = addMessage("user", heard);
  userMsg.classList.add("voice");
  const reply = SAY_AGAIN[language] || SAY_AGAIN.en;
  const message = addMessage("ai", reply);
  await readAloud(attachSpeak(message, reply), reply);
}

async function readAloud(btn, rawText) {
  if (talking?.btn === btn) {
    stopTalking();
    return;
  }
  stopTalking();
  if (!speechLanguage(speakableText(rawText))) {
    showToast(UNSUPPORTED_LANGUAGE);
    return;
  }
  setSpeakState(btn, "loading");
  const handle = talkSpeak(window, rawText, {
    onStart: () => {
      if (talking?.handle === handle) {
        setSpeakState(btn, "playing");
      }
    },
  });
  talking = { btn, handle };
  try {
    await handle.done;
  } catch (err) {
    if (err?.name !== "AbortError" && talking?.handle === handle) {
      console.error("[Pouli] Pouli Talk failed:", err);
      showToast(`Pouli Talk couldn't speak: ${err?.message || "unknown error"}`);
    }
  }
  if (talking?.handle === handle) {
    talking = null;
    setSpeakState(btn, "idle");
  }
}

function attachSpeak(messageEl, rawText) {
  if (!rawText?.trim() || !talkInstalled()) {
    return null;
  }
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "pin-btn speak-btn";
  setSpeakState(btn, "idle");
  btn.addEventListener("click", e => {
    e.stopPropagation();
    readAloud(btn, rawText);
  });
  messageEl.appendChild(btn);
  return btn;
}

window.addEventListener("unload", stopTalking);

// ── Report an answer (Microsoft Store policy 11.16) ───────────────
// ⚑ on every reply. Nothing is sent by Mov: the answer is copied, and the
// user's own mail app opens with it filled in, to send or not.
const REPORT_PREF = "browser.pouli.report.address";

function reportAnswer(rawText) {
  const address = Services.prefs.getStringPref(REPORT_PREF, "issa@movbrowser.com");
  const version = Services.appinfo.version;
  const answer = String(rawText).trim().slice(0, 1500);
  const body =
    `Bu yanıtta yanlış olan nedir?\n\n\n` +
    `--- Kırmızı Kuş’un yanıtı (Kırmızı Browser ${version}) ---\n${answer}`;
  navigator.clipboard?.writeText(body).catch(() => {});
  const url =
    `mailto:${address}?subject=${encodeURIComponent("Kırmızı Kuş yanıt bildirimi")}` +
    `&body=${encodeURIComponent(body)}`;
  try {
    hostWindow()?.openTrustedLinkIn(url, "current");
  } catch (err) {
    console.error("[Pouli] Couldn't open the mail app:", err);
  }
  showToast(`Yanıt kopyalandı. Sorunu yazıp ${address} adresine gönderebilirsiniz; hiçbir şey kendiliğinden gönderilmez.`);
}

function attachReport(messageEl, rawText) {
  if (!rawText?.trim()) {
    return;
  }
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "pin-btn report-btn";
  btn.textContent = "⚑";
  btn.title = "Bu yanıtı bildir";
  btn.setAttribute("aria-label", btn.title);
  btn.addEventListener("click", e => {
    e.stopPropagation();
    reportAnswer(rawText);
  });
  messageEl.appendChild(btn);
}

// ── Memory: "remember that …" in chat ────────────────────────────
const REMEMBER_RE =
  /^\s*(?:lütfen\s+|please\s+)?(?:(?:şunu\s+|bunu\s+)(?:hatırla|unutma|aklında tut)\s*[:,]?\s+|(?:hatırla|unutma|aklında tut)\s*(?::\s*|,?\s+ki\s+)|belleğe\s+(?:kaydet|ekle)\s*:?\s+|remember(?:\s+that\s+|\s*:\s*)|(?:add|save)\s+(?:this\s+)?to\s+(?:your\s+)?memory\s*(?:that\s+|:\s*)?|remember\s+(?=(?:i|i'm|im|i am|my|me)\b))([\s\S]+)$/i;

function parseRememberCommand(text) {
  const match = text.match(REMEMBER_RE);
  if (!match) {
    return null;
  }
  const content = match[1].trim().replace(/[.!]+$/, "");
  return content || null;
}

// ── Live replies (streaming + thinking) ──────────────────────────
const THINKING_TIERS = new Set(["deep"]);
// Tiers slow enough to deserve a Stop button.
const SLOW_TIERS = new Set(["deep", "extended"]);

function waitingText(tier, prefix = "", question = "") {
  if (!PouliNative.isReadyFor(tier)) {
    return `${prefix}${modelConfig(tier).loadingText || "Model yükleniyor…"}`;
  }
  if (tier === "extended") {
    return `${prefix}🔬 Writing with the 9B model…`;
  }
  // Small talk skips thinking even on Deep, so don't promise a wait.
  if (!THINKING_TIERS.has(tier) || !needsThinking(question)) {
    return `${prefix}Yazıyor…`;
  }
  if (tier === "deep") {
    return `${prefix}🧠 Thinking…`;
  }
  return `${prefix}Düşünüyor…`;
}

/**
 * Turn a reply bubble into a live one: shows "Thinking… N words · 42s" while
 * the model reasons, then the answer as it streams in. Partial answers pass
 * the output guardrails before they're shown. A Stop button appears for
 * thinking tiers, since those can run for minutes.
 */
function createLiveReply(el, tier, initialText) {
  const started = Date.now();
  const icon = tier === "extended" ? "🔬" : "🧠";
  const controller = new AbortController();
  let latest = { content: "", reasoning: "" };
  let shownContent = false;
  let frame = null;

  if (!PouliNative.isReadyFor(tier)) {
    updateDot("loading");
  }
  let healthy = false;

  const status = document.createElement("span");
  status.className = "progress-text";
  status.textContent = initialText;
  el.replaceChildren(status);
  if (SLOW_TIERS.has(tier) || tierConfig(tier).slow) {
    el.classList.add("progress");
    const stop = document.createElement("button");
    stop.type = "button";
    stop.className = "progress-stop";
    stop.textContent = "Durdur";
    stop.addEventListener("click", () => controller.abort());
    el.append(stop);
  }

  const render = () => {
    frame = null;
    if (latest.content) {
      if (!shownContent) {
        shownContent = true;
        el.classList.remove("progress");
      }
      el.innerHTML = PouliGuardrails.verifyOutput(latest.content).safe
        ? formatMarkdown(latest.content)
        : "…";
    } else if (latest.reasoning) {
      const words = latest.reasoning.trim().split(/\s+/).length;
      const secs = Math.round((Date.now() - started) / 1000);
      status.textContent = `${icon} Thinking… ${words} words · ${secs}s`;
    }
    chatEl.scrollTop = chatEl.scrollHeight;
  };
  // Keep the seconds counter moving even between streamed chunks. Without
  // thinking, show the seconds too, or a slow start looks like a hang.
  const ticker = setInterval(() => {
    if (shownContent) {
      return;
    }
    if (latest.reasoning) {
      render();
    } else if (status.isConnected) {
      status.textContent = `${initialText} ${Math.round((Date.now() - started) / 1000)} sn`;
    }
  }, 1000);

  return {
    signal: controller.signal,
    onDelta(update) {
      if (!healthy) {
        healthy = true;
        updateDot("ready"); // the model is answering, so the engine is fine
      }
      latest = update;
      pushTalkTurn(update.content);
      if (!frame) {
        frame = setTimeout(render, 120);
      }
    },
    stop() {
      if (!healthy && PouliNative.isReadyFor(tier)) {
        updateDot("ready");
      }
      clearInterval(ticker);
      clearTimeout(frame);
      el.classList.remove("progress");
    },
  };
}

/** Collapsible "Show thinking" under a reply (plain text, never HTML). */
function appendThinking(el, reasoning) {
  if (!reasoning) {
    return;
  }
  const details = document.createElement("details");
  details.className = "thinking";
  const summary = document.createElement("summary");
  const words = reasoning.trim().split(/\s+/).length;
  summary.textContent = `Show thinking (${words} words)`;
  const body = document.createElement("div");
  body.className = "thinking-text";
  body.textContent = reasoning;
  details.append(summary, body);
  el.appendChild(details);
}

// ── Files: helpers ───────────────────────────────────────────────
function handleEngineError(e) {
  updateDot("error");
  if (e?.message === "ENGINE_LOCKED_BY_OTHER_WINDOW") {
    showNotice("Çalıştırılamadı: başka bir pencere farklı bir model kullanıyor. Devam etmek için o pencereyi kapatın.");
  } else {
    showNotice(`Hata: ${e?.message || "yanıt üretilemedi."}`);
  }
}

// A reply bubble with live status text and a Stop button.
function addProgressBubble(text, onStop) {
  const el = addMessage("ai", "");
  el.classList.add("progress");
  const label = document.createElement("span");
  label.className = "progress-text";
  label.textContent = text;
  const stop = document.createElement("button");
  stop.type = "button";
  stop.className = "progress-stop";
  stop.textContent = "Durdur";
  stop.addEventListener("click", onStop);
  el.replaceChildren(label, stop);
  return {
    el,
    set(t) {
      label.textContent = t;
    },
    done() {
      el.classList.remove("progress");
      el.replaceChildren();
    },
  };
}

// [3, 7, 8, 9] -> "p. 3, 7–9"
function formatPages(pages) {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const ranges = [];
  for (const p of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && p === last[1] + 1) {
      last[1] = p;
    } else {
      ranges.push([p, p]);
    }
  }
  return "s. " + ranges.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(", ");
}

function showAttachment(doc) {
  attachmentName.textContent = doc.name;
  let meta;
  if (doc.kind === "pdf") {
    meta = `${doc.pageCount} sayfa`;
    if (doc.truncated) {
      meta += `, ilk ${doc.pages[doc.pages.length - 1]?.page ?? PouliAttachments.MAX_PDF_PAGES} sayfa okundu`;
    }
  } else {
    meta = `${Math.max(1, Math.round(doc.chars / 1000))} bin karakter`;
    if (doc.truncated) {
      meta += ", yalnızca baş kısmı";
    }
  }
  attachmentMeta.textContent = meta;
  attachmentEl.hidden = false;
  // Questions are answered from the file now, not from the open page.
  btnPage?.setAttribute("aria-pressed", "false");
  inputEl.placeholder = "Bu dosya hakkında sorun…";
}

function clearAttachment() {
  attachedDoc = null;
  attachmentEl.hidden = true;
  attachmentName.textContent = "";
  attachmentMeta.textContent = "";
  fileInput.value = "";
  inputEl.placeholder = INPUT_PLACEHOLDER;
}

// ── Files: attach ────────────────────────────────────────────────
// ── Images ───────────────────────────────────────────────────────
function renderImageTray() {
  imageTray.replaceChildren(
    ...attachedImages.map((img, index) => {
      const chip = document.createElement("div");
      chip.className = "image-chip";
      chip.title = img.name;
      const thumb = document.createElement("img");
      thumb.src = img.thumbUrl;
      thumb.alt = img.name;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "image-chip-remove";
      remove.textContent = "✕";
      remove.setAttribute("aria-label", `Remove ${img.name}`);
      remove.addEventListener("click", () => {
        attachedImages.splice(index, 1);
        renderImageTray();
      });
      chip.append(thumb, remove);
      return chip;
    })
  );
  imageTray.hidden = attachedImages.length === 0;
  if (attachedImages.length && !attachedDoc) {
    inputEl.placeholder = "Ask about the image…";
  } else if (!attachedDoc) {
    inputEl.placeholder = INPUT_PLACEHOLDER;
  }
}

function clearImages() {
  attachedImages = [];
  renderImageTray();
}

/** Card shown when someone attaches an image while vision is switched off. */
function showVisionOffCard() {
  const card = addMessage("system", "");
  card.classList.add("vision-card");
  const text = document.createElement("p");
  text.textContent =
    "🖼️ Image understanding is off. Turn it on to ask about pictures? " +
    "Pouli will reload its model (about 10–20 seconds) and use ~0.7 GB more memory.";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "primary";
  button.textContent = "Turn on image understanding";
  button.addEventListener("click", () => {
    Services.prefs.setBoolPref(PREF_VISION, true);
    card.replaceChildren(
      Object.assign(document.createElement("p"), {
        textContent: "🖼️ Image understanding is on. Ask your question about the image.",
      })
    );
    inputEl.focus();
  });
  card.append(text, button);
}

async function addImage(file) {
  if (!PouliEdition.features.images) {
    showToast("Kırmızı Kuş resimlere bakamaz. Bir PDF veya metin dosyası deneyin.");
    return;
  }
  if (attachedImages.length >= MAX_IMAGES) {
    showToast(`You can attach up to ${MAX_IMAGES} images per message.`);
    return;
  }
  try {
    const img = await PouliAttachments.prepareImage(file);
    attachedImages.push(img);
    renderImageTray();
    if (!PouliNative.visionEnabled) {
      showVisionOffCard();
    }
    inputEl.focus();
  } catch (e) {
    showNotice(e?.name === "AttachmentError" ? e.message : `Couldn't open the image: ${e?.message || e}`);
  }
}

/** Can the current mode look at images right now? Explains why not, if not. */
function checkVisionReady(tier) {
  if (!PouliNative.visionEnabled) {
    showVisionOffCard();
    return false;
  }
  if (!PouliNative.isVisionInstalled(tier)) {
    const info = Pouli.tierInfo(tier);
    showNotice(
      `Image understanding isn't installed for ${info.icon} ${info.label} mode. ` +
        "Try another mode, or install the vision file for this model."
    );
    return false;
  }
  return true;
}

// Questions about what's visible, rather than about the page's text.
const VISUAL_QUESTION =
  /\b(what am i (looking at|seeing)|what('?s| is) (on|in) (the|my|this) (screen|tab|page)|look(ing)? at|what does (it|this|the page) look like|describe (the|this) (page|screen|image|picture|photo|chart|graph|diagram)|this (image|picture|photo|pic|chart|graph|diagram|screenshot|screen))\b/i;

// Pages with less text than this are probably images/photos/canvases.
const LOW_TEXT_CHARS = 300;

/**
 * Text from a web page (or Wikipedia) going inside <source_document>: it
 * can't close the tag early and pass the rest off as the user's own words.
 */
function documentText(text) {
  return String(text ?? "").replace(/<\s*\/?\s*source_document/gi, "‹source_document");
}
function documentTitle(title) {
  return documentText(title).replace(/["<>\n]/g, " ").slice(0, 200);
}

/** Screenshot of the visible part of the current tab, ready for the model. */
async function captureActiveTab() {
  // This panel's window, not the most recent one: with two windows open,
  // window B's tab must never end up in window A's chat (or memory).
  const win = hostWindow();
  const browser = win?.gBrowser?.selectedBrowser;
  const windowGlobal = browser?.browsingContext?.currentWindowGlobal;
  if (!windowGlobal) {
    return null;
  }
  try {
    const bitmap = await windowGlobal.drawSnapshot(null, 1, "rgb(255,255,255)");
    const title = browser.contentTitle || win.gBrowser.selectedTab?.label || "current tab";
    return PouliAttachments.imageFromBitmap(bitmap, `Screenshot of "${title}"`);
  } catch (err) {
    console.warn("[Pouli] Tab screenshot failed:", err);
    return null;
  }
}

/** Show the attached images inside the user's message bubble. */
function showImagesInMessage(messageEl, images) {
  if (!images.length) {
    return;
  }
  const row = document.createElement("div");
  row.className = "msg-thumbs";
  for (const img of images) {
    const el = document.createElement("img");
    el.src = img.thumbUrl;
    el.alt = img.name;
    row.appendChild(el);
  }
  messageEl.appendChild(row);
}

async function handleFile(file) {
  if (file && PouliAttachments.isImage(file)) {
    await addImage(file);
    return;
  }
  if (!file) {
    return;
  }
  if (busy) {
    showToast("Kırmızı Kuş bitirsin, sonra dosyayı ekleyin.");
    return;
  }
  if (!PouliAttachments.isSupported(file)) {
    showToast(`${file.name} okunamıyor. Bir PDF veya metin dosyası deneyin.`);
    return;
  }

  clearAttachment();
  clearSystemNotices();
  clearNotice();
  setBusy(true);

  const controller = new AbortController();
  activeAbort = controller;
  const bubble = addProgressBubble(`${file.name} okunuyor…`, () => controller.abort());

  try {
    const extracted = await PouliAttachments.extract(file, {
      signal: controller.signal,
      onProgress: ({ page, total }) =>
        bubble.set(`${file.name} okunuyor: sayfa ${page} / ${total}…`),
    });
    attachedDoc = PouliDocuments.prepare(extracted);
    showAttachment(attachedDoc);
    await readForQuestions(attachedDoc, bubble, controller.signal);
    bubble.el.remove();
    addSystem(`${attachedDoc.name} eklendi. Hakkında soru sorun veya Özetle düğmesine basın.`);
  } catch (e) {
    bubble.el.remove();
    if (e?.name === "AbortError") {
      addSystem("Dosyanın okunması durduruldu.");
    } else if (e?.name === "AttachmentError") {
      showNotice(e.message);
    } else {
      console.error("[Pouli] Attachment failed:", e);
      showNotice(`${file.name} okunamadı: ${e?.message || e}`);
    }
  } finally {
    activeAbort = null;
    setBusy(false);
    inputEl.focus();
  }
}

/**
 * Let the finder read the file once, so questions find the right passages by
 * meaning. Short files don't need it. If it fails or is stopped, the file stays
 * attached and passages are found by matching words.
 */
async function readForQuestions(doc, bubble, signal) {
  const tier = Pouli.currentTier;
  if (!PouliFinder.isInstalled() || PouliDocuments.fitsWhole(doc, tier)) {
    return;
  }
  const started = Date.now();
  const showSeconds = () => bubble.set(`Bilge hazırlanıyor… ${Math.round((Date.now() - started) / 1000)} sn`);
  showSeconds();
  const ticker = setInterval(showSeconds, 1000);
  updateDot("loading");
  try {
    doc.index = await PouliFinder.read(doc.pages, {
      signal,
      onProgress: ({ done, total }) => {
        clearInterval(ticker);
        bubble.set(`Bilge dosyayı okuyor: %${Math.round((done / total) * 100)}…`);
      },
    });
  } catch (e) {
    console.error("[Pouli] The finder failed:", e);
    addSystem(
      e?.name === "AbortError"
        ? "Okuma durduruldu. Sorularınız için dosyada sözcük araması yapılacak."
        : "Bilge dosyayı okuyamadı. Sorularınız için dosyada sözcük araması yapılacak."
    );
  } finally {
    clearInterval(ticker);
  }
  loadForQuestions(doc, tier);
}

/**
 * Both models are needed for the first question: load them now, in the
 * background. One after the other: both at once made the whole PC lag.
 */
async function loadForQuestions(doc, tier) {
  loadingModel = true; // typing meanwhile must not start a second load
  if (doc.index) {
    try {
      await PouliFinder.prepareForQuestions();
    } catch (e) {
      console.warn("[Pouli] The finder didn't start:", e);
    }
  }
  try {
    await PouliNative.ensureRunning(tier);
    updateDot("ready");
  } catch (e) {
    console.warn("[Pouli] The model didn't load in advance:", e);
  } finally {
    loadingModel = false;
  }
}

// ── Files: summarize ─────────────────────────────────────────────
// From this many parts on, ask before starting: on a PC with a small graphics
// card one part took about a minute and a half.
const LONG_SUMMARY_PARTS = 4;

function offerLongSummary(doc, parts) {
  clearSystemNotices();
  const el = addMessage("system", "");
  el.classList.add("hint-card");
  const title = document.createElement("strong");
  title.textContent = "Bu dosya uzun";
  const text = document.createElement("p");
  text.textContent =
    `Özet için ${parts} bölüm okunacak. Bu, ekran kartınıza göre uzun sürebilir. ` +
    "Belirli bir şey arıyorsanız aşağıya sorunuzu yazın: bu çok daha hızlıdır.";
  const go = document.createElement("button");
  go.type = "button";
  go.className = "primary";
  go.textContent = "Yine de özetle";
  go.addEventListener("click", () => {
    if (attachedDoc === doc && !busy) {
      el.remove();
      doc.longSummaryOk = true;
      summarizeAttachment();
    }
  });
  el.append(title, text, go);
  chatEl.scrollTop = chatEl.scrollHeight;
  inputEl.focus();
}

async function summarizeAttachment() {
  if (!attachedDoc || busy) {
    return;
  }
  const doc = attachedDoc;
  const expectedParts = PouliDocuments.summaryParts(doc, Pouli.currentTier);
  if (expectedParts >= LONG_SUMMARY_PARTS && !doc.longSummaryOk) {
    offerLongSummary(doc, expectedParts);
    return;
  }
  clearSystemNotices();
  clearNotice();
  setBusy(true);
  addMessage("user", `${doc.name} dosyasını özetle`);

  const controller = new AbortController();
  activeAbort = controller;
  const partials = [];
  const bubble = addProgressBubble(`${doc.name} özetleniyor…`, () => controller.abort());

  try {
    const res = await PouliDocuments.summarize(doc, {
      tier: Pouli.currentTier,
      signal: controller.signal,
      onProgress: p => {
        if (p.stage === "map") {
          bubble.set(`Bölüm okunuyor: ${p.index} / ${p.total}…`);
        } else if (p.stage === "map-done" && p.partSummary) {
          partials.push(p.partSummary);
        } else if (p.stage === "reduce") {
          bubble.set(`Notlar birleştiriliyor (${p.index} / ${p.total})…`);
        } else {
          bubble.set("Özet yazılıyor…");
        }
        chatEl.scrollTop = chatEl.scrollHeight;
      },
    });

    bubble.done();
    updateDot("ready");
    let text = res.text;
    if (res.partial && !res.blocked) {
      text += `\n\n*${doc.name} uzun olduğu için yalnızca ilk kısmı özetlendi. Geri kalanı için soru sorabilirsiniz.*`;
    }
    bubble.el.innerHTML = formatMarkdown(text);
    if (!res.blocked) {
      const extras = res.parts > 1 ? [`📄 ${res.parts} bölüm`] : [];
      addMetrics(bubble.el, res.metrics, res.tier, 0, extras);
      attachPin(bubble.el, res.text, { source: "ai", usedPage: true });
      history.push({ role: "user", content: `Ekteki "${doc.name}" dosyasını özetle.` });
      history.push({ role: "assistant", content: res.text.slice(0, 1500) });
    }
  } catch (e) {
    bubble.done();
    if (e?.name === "AbortError") {
      const soFar = partials.length
        ? PouliGuardrails.verifyOutput(partials.join("\n\n")).sanitizedText
        : "";
      bubble.el.innerHTML = formatMarkdown(
        soFar ? `Durduruldu. Şimdiye kadar okuduklarım:\n\n${soFar}` : "Durduruldu."
      );
    } else {
      bubble.el.remove();
      handleEngineError(e);
    }
  } finally {
    activeAbort = null;
    setBusy(false);
  }
}

// ── Files: questions ─────────────────────────────────────────────
async function askAboutAttachment(question, images = []) {
  const doc = attachedDoc;
  const tier = Pouli.currentTier;
  setBusy(true);

  const thinking = addMessage("ai", "");
  const live = createLiveReply(
    thinking,
    tier,
    images.length ? "🖼️ Looking at the image…" : waitingText(tier, `📄 ${doc.name}: `, question)
  );

  let found = null;
  if (doc.index) {
    try {
      found = await PouliFinder.rank(doc.index, question, { signal: live.signal });
    } catch (e) {
      // Falls back to matching words; a click on Stop ends the turn below.
      console.error("[Pouli] The finder failed:", e);
    }
  }
  const { prompt, pagesUsed } = PouliDocuments.buildQuestionPrompt(doc, question, tier, found);

  try {
    // Only this turn carries the passages; history keeps the plain question
    // so earlier passages don't pile up and overflow the context window.
    const res = await Pouli.generate([...history, { role: "user", content: prompt }], 3, {
      tier,
      onDelta: live.onDelta,
      signal: live.signal,
      images,
      temperature: 0, // facts from a file, not ideas
    });
    live.stop();
    clearNotice();
    thinking.innerHTML = formatMarkdown(res.text);
    appendThinking(thinking, res.reasoning);
    if (!res.blocked && !res.ranOutOfRoom) {
      const extras =
        doc.kind === "pdf" && pagesUsed.length ? [`📄 ${formatPages(pagesUsed)}`] : [`📄 ${doc.name}`];
      if (found) {
        extras.push("🔎 Bilge");
      }
      addMetrics(thinking, res.metrics, res.tier, res.memoriesUsed, extras);
      attachPin(thinking, res.text, { source: "ai", usedPage: true });
      history.push({ role: "user", content: question });
      history.push({ role: "assistant", content: res.text });
    }
  } catch (e) {
    live.stop();
    if (e?.name === "AbortError") {
      thinking.textContent = "Durduruldu.";
    } else {
      thinking.remove();
      handleEngineError(e);
    }
  }

  setBusy(false);
  inputEl.focus();
}

// ── Files: wiring ────────────────────────────────────────────────
// Open the native Windows file dialog. Privileged pages (like this sidebar)
// use nsIFilePicker directly, the same way Firefox's own settings pages do;
// the hidden <input type="file"> is only a fallback.
async function pickFile() {
  try {
    const { classes: Cc, interfaces: Ci } = Components;
    const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
    const win = hostWindow() || window;
    picker.init(win.browsingContext, "Kırmızı Kuş’a dosya ekle", Ci.nsIFilePicker.modeOpen);
    picker.appendFilter(
      "PDF ve metin dosyaları",
      PouliAttachments.ACCEPT.split(",").map(ext => `*${ext}`).join("; ")
    );
    picker.appendFilter("PDF dosyaları", "*.pdf");
    if (PouliEdition.features.images) {
    picker.appendFilter("Images", "*.png; *.jpg; *.jpeg; *.webp; *.gif; *.bmp");
  }
    picker.appendFilters(Ci.nsIFilePicker.filterAll);

    const result = await new Promise(resolve => picker.open(resolve));
    if (result !== Ci.nsIFilePicker.returnOK || !picker.file) {
      return; // cancelled
    }
    const file = await File.createFromNsIFile(picker.file);
    await handleFile(file);
  } catch (err) {
    console.error("[Pouli] Native file picker failed, trying <input type=file>:", err);
    fileInput.click();
  }
}

fileInput.accept = PouliAttachments.ACCEPT;
attachBtn.addEventListener("click", () => {
  console.log("[Pouli] Attach clicked");
  pickFile();
});
fileInput.addEventListener("change", () => handleFile(fileInput.files?.[0]));
attachmentSumBtn.addEventListener("click", summarizeAttachment);
attachmentRemove.addEventListener("click", () => {
  clearAttachment();
  addSystem("Dosya kaldırıldı.");
});

let dragDepth = 0;
function dragHasFiles(e) {
  return [...(e.dataTransfer?.types || [])].includes("Files");
}
document.addEventListener("dragenter", e => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  dropOverlay.hidden = false;
});
document.addEventListener("dragover", e => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
});
document.addEventListener("dragleave", e => {
  if (!dragHasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropOverlay.hidden = true;
});
document.addEventListener("drop", e => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  const files = [...(e.dataTransfer.files || [])];
  for (const file of files.filter(f => PouliAttachments.isImage(f))) {
    addImage(file);
  }
  const doc = files.find(f => !PouliAttachments.isImage(f));
  if (doc) {
    handleFile(doc);
  }
});

// ── Memory page ──────────────────────────────────────────────────
memoryBtn?.addEventListener("click", () => {
  const win = hostWindow();
  if (win?.openTrustedLinkIn) {
    win.openTrustedLinkIn(MEMORY_PAGE_URL, "tab");
  } else {
    window.open(MEMORY_PAGE_URL);
  }
});

/** "Fast/Deep (4B)", "Extended (9B)": the modes sharing a tier's model. */
function engineName(tier) {
  const model = tierConfig(tier).model;
  const modes = Pouli.tiers
    .filter(t => tierConfig(t).model === model)
    .map(t => Pouli.tierInfo(t).label)
    .join("/");
  const label = PouliEdition.models[model]?.label;
  return label ? `${modes} (${label})` : modes;
}

/** Header logo and name, and only this edition's mode buttons. */
function applyEdition() {
  if (PouliEdition.id === "standard") {
    return; // The page is written for the standard edition.
  }
  const logo = document.querySelector(".header .logo");
  if (logo) {
    logo.src = PouliEdition.logo;
    logo.alt = PouliEdition.name;
  }
  const title = document.querySelector(".header h2");
  if (title) {
    title.textContent = PouliEdition.name;
  }
  document.title = PouliEdition.name;
  addCredit();
  if (Pouli.tiers.length <= 1) {
    // One mode: nothing to choose.
    if (modeWrap) {
      modeWrap.hidden = true;
    }
  }
  for (const btn of tierSelector?.querySelectorAll(".tier-btn") ?? []) {
    const tier = btn.dataset.tier;
    if (!Pouli.tiers.includes(tier)) {
      // Removed, not hidden: .tier-btn's display rule would override [hidden].
      btn.remove();
      continue;
    }
    const info = Pouli.tierInfo(tier);
    btn.title = `${info.label} mode: ${info.description}`;
    const label = btn.querySelector(".tier-label");
    const desc = btn.querySelector(".tier-desc");
    if (label) label.textContent = info.label;
    if (desc) desc.textContent = info.description;
  }
}

/** The notice the model's licence requires, with its link, under the message box. */
function addCredit() {
  const banner = document.querySelector(".disclaimer-banner");
  if (!PouliEdition.credit || !banner || document.getElementById("model-credit")) {
    return;
  }
  const line = document.createElement("p");
  line.className = "disclaimer-banner";
  const link = document.createElement("button");
  link.type = "button";
  link.id = "model-credit";
  link.textContent = PouliEdition.credit.text;
  link.title = PouliEdition.credit.url;
  link.style.cssText =
    "padding:0;border:none;background:none;font:inherit;color:inherit;text-decoration:underline;cursor:pointer;";
  link.addEventListener("click", () => hostWindow()?.openTrustedLinkIn(PouliEdition.credit.url, "tab"));
  line.append(link);
  banner.after(line);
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
    renderModeChip(tier);
  }

  renderTier(Pouli.currentTier || "fast");

  buttons.forEach(btn => {
    btn.addEventListener("click", async () => {
      const targetTier = btn.dataset.tier;
      closeMenus();
      if (targetTier === Pouli.currentTier || busy) return;

      // Check if another Mov instance has the other model locked
      const conflict = await PouliNative.getLockConflict(targetTier);
      if (conflict && conflict.hasConflict) {
        const activeName = engineName(conflict.activeTier);
        const targetName = engineName(targetTier);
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
        // A toast, not a chat message: the mode chip already shows the mode,
        // and switching back and forth shouldn't fill the chat.
        showToast(`${info.label} mode: ${info.description}`);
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
  // The mode can also be changed in Settings › Pouli Mou.
  const onModePref = () => renderTier(Pouli.currentTier);
  Services.prefs.addObserver("browser.pouli.mode", onModePref);
  window.addEventListener("unload", () => Services.prefs.removeObserver("browser.pouli.mode", onModePref), { once: true });
}

// ── Mode chip, ⋯ menu ────────────────────────────────────────────
/** The header chip shows the current mode: its icon and name. */
function renderModeChip(tier) {
  const btn = tierSelector?.querySelector(`.tier-btn[data-tier="${tier}"]`);
  if (!modeChip || !btn) {
    return;
  }
  const icon = btn.querySelector("svg")?.cloneNode(true);
  const old = document.getElementById("mode-chip-icon");
  if (icon && old) {
    icon.id = "mode-chip-icon";
    old.replaceWith(icon);
  }
  const label = btn.querySelector(".tier-label")?.textContent || tier;
  document.getElementById("mode-chip-label").textContent = label;
  modeChip.title = `Mode: ${label}. Click to change`;
}

const MENUS = [
  [modeChip, tierSelector],
  [moreBtn, moreMenu],
];

function closeMenus(except) {
  for (const [button, menu] of MENUS) {
    if (menu && menu !== except && !menu.hidden) {
      menu.hidden = true;
      button?.setAttribute("aria-expanded", "false");
    }
  }
}

function initMenus() {
  for (const [button, menu] of MENUS) {
    if (!button || !menu) {
      continue;
    }
    button.addEventListener("click", e => {
      e.stopPropagation();
      const open = menu.hidden;
      closeMenus(menu);
      menu.hidden = !open;
      button.setAttribute("aria-expanded", String(open));
      if (open) {
        (menu.querySelector(".active, button:not(:disabled)"))?.focus();
      }
    });
  }
  // ⋯ items do their thing, then the menu closes.
  moreMenu?.addEventListener("click", () => closeMenus());
  document.addEventListener("click", e => {
    if (!e.target.closest?.(".menu")) {
      closeMenus();
    }
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      closeMenus();
    }
  });
  window.addEventListener("blur", () => closeMenus());
}

// ── Empty state: greeting + suggestions until the first message ──
function initEmptyState() {
  if (!emptyState) {
    return;
  }
  const title = document.getElementById("empty-title");
  if (title) {
    title.textContent = `Merhaba, ben ${PouliEdition.name}`;
  }
  const update = () => {
    document.body.classList.toggle("is-empty", !chatEl.querySelector(".msg.user, .msg.ai"));
  };
  new MutationObserver(update).observe(chatEl, { childList: true });
  update();
  for (const btn of emptyState.querySelectorAll(".suggestion")) {
    btn.addEventListener("click", () => {
      if (btn.dataset.action === "summarize") {
        sumBtn.click();
        return;
      }
      inputEl.value = btn.dataset.fill || "";
      autosizeInput();
      inputEl.focus();
      inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
    });
  }
}

/** Line icon + text, for buttons the script builds. */
function setIconLabel(btn, paths, text) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "ic");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  btn.replaceChildren(svg, document.createTextNode(text));
}

const ICON_GLOBE = ["M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0", "M3 12h18", "M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18"];
const ICON_LOCK = ["M7 11V8a5 5 0 0 1 10 0v3", "M6 11h12v9H6z"];

// ── Page Context Button Toggle ───────────────────────────────────
if (btnPage) {
  btnPage.addEventListener("click", () => {
    const isPressed = btnPage.getAttribute("aria-pressed") === "true";
    btnPage.setAttribute("aria-pressed", (!isPressed).toString());
  });
}

// ── 🔒 Offline / 🌐 Wikipedia (online) ──────────────────────────
// Pouli is offline. This switch is the one exception in free Mov: when on,
// "who/what is …" questions about a person, place or thing are looked up on
// Wikipedia first (only the name is sent). Off by default. Web search is Super's.
const PREF_LOOKUP = "browser.pouli.lookup.wikipedia";
// Set once the user has seen the explanation (shown the first time it's turned on).
const PREF_LOOKUP_EXPLAINED = "browser.pouli.lookup.explained";
const lookupOn = () => PouliEdition.features.wikipedia && Services.prefs.getBoolPref(PREF_LOOKUP, false);

const LOOKUP_TITLE_ON =
  "Wikipedia (online) is on.\n" +
  "For “who is …” / “what is …” questions about a person, place or thing, Pouli reads the " +
  "Wikipedia article first and answers from it, with a link.\n" +
  "Only the name is sent to wikipedia.org. Click to go back to fully offline.";
const LOOKUP_TITLE_OFF =
  "Pouli is fully offline: nothing is sent anywhere.\n" +
  "Click to let it check Wikipedia for questions about real people, places, history and dates, " +
  "where offline answers can be wrong. Only the name is sent.";

let lookupTipShown = false; // the "you could turn this on" tip, once per panel

/** A small card in the chat with a heading, lines of text and a "Got it" button. */
function addHintCard(title, lines, { button = "Got it", onClose = null } = {}) {
  const card = document.createElement("div");
  card.className = "msg system hint-card";
  const h = document.createElement("strong");
  h.textContent = title;
  card.appendChild(h);
  for (const line of lines) {
    const p = document.createElement("p");
    p.textContent = line;
    card.appendChild(p);
  }
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "primary";
  btn.textContent = button;
  btn.addEventListener("click", () => {
    card.remove();
    onClose?.();
  });
  card.appendChild(btn);
  chatEl.appendChild(card);
  chatEl.scrollTop = chatEl.scrollHeight;
  return card;
}

/** What the switch does, the first time it's turned on. */
function explainLookup() {
  if (Services.prefs.getBoolPref(PREF_LOOKUP_EXPLAINED, false)) {
    return;
  }
  Services.prefs.setBoolPref(PREF_LOOKUP_EXPLAINED, true);
  addHintCard("🌐 Wikipedia (online) is on", [
    "Ask “who is …” or “what is …” about a person, place or thing, and Pouli reads the Wikipedia article first, then answers from it with a link.",
    "Good for: real people, places, history, dates and definitions, where an offline answer can be wrong.",
    "What's sent: only the name (for example “George Washington”) to wikipedia.org. Your chats, pages and files stay on this computer.",
    "Not used for maths, code or questions about the page. Click the switch again to go back to fully offline.",
  ]);
}

/**
 * After an offline answer to a "who/what is …" question: a one-time tip that
 * the switch exists. Never shown to someone who already knows about it.
 */
function maybeTipLookup(text) {
  if (!PouliEdition.features.wikipedia || lookupTipShown || lookupOn() || Services.io.offline ||
      Services.prefs.getBoolPref(PREF_LOOKUP_EXPLAINED, false) || !factSubject(text)) {
    return;
  }
  lookupTipShown = true;
  addHintCard("Want to double-check this?", [
    "Pouli answered from its own knowledge, offline. Answers about real people, places and dates can be wrong.",
    "Turn on 🌐 Wikipedia (online) below and Pouli will check questions like this on Wikipedia (only the name is sent).",
  ], { button: "OK" });
}

function initLookupToggle() {
  const actions = document.querySelector(".quick-actions");
  if (!PouliEdition.features.wikipedia || !actions || document.getElementById("btn-lookup")) {
    return;
  }
  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "btn-lookup";
  btn.className = "toggle-page-btn";
  const render = () => {
    const on = lookupOn();
    btn.setAttribute("aria-pressed", String(on));
    setIconLabel(btn, on ? ICON_GLOBE : ICON_LOCK, on ? "Wikipedia (online)" : "Offline");
    btn.title = on ? LOOKUP_TITLE_ON : LOOKUP_TITLE_OFF;
  };
  btn.addEventListener("click", () => {
    Services.prefs.setBoolPref(PREF_LOOKUP, !lookupOn());
    render();
    if (lookupOn()) {
      explainLookup();
    }
  });
  render();
  actions.appendChild(btn);
  // Settings › Pouli Mou can flip this too.
  Services.prefs.addObserver(PREF_LOOKUP, render);
  window.addEventListener("unload", () => Services.prefs.removeObserver(PREF_LOOKUP, render), { once: true });
}

// ── Page text extraction (PageAssist) ────────────────────────────
async function getActiveTabText() {
  const win = hostWindow(); // this panel's window (see captureActiveTab)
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
let loadingModel = false;

/**
 * Load the model while the user is still typing (edition setting
 * loadWhenNeeded). Files and summaries load it themselves.
 */
async function loadWhileTyping() {
  if (loadingModel || busy || PouliNative.isReadyFor(Pouli.currentTier)) {
    return;
  }
  loadingModel = true;
  updateDot("loading");
  try {
    await Pouli.init();
    updateDot("ready");
  } catch (e) {
    // Sending the message tries again and shows what went wrong. A file that
    // was attached meanwhile stops this load on purpose.
    if (e?.message !== "ENGINE_START_REPLACED") {
      updateDot("error");
      console.error("[Pouli] Loading while typing failed:", e);
    }
  } finally {
    loadingModel = false;
  }
}

async function initEngine() {
  updateDot("loading");
  applyEdition();
  initTierSelector();
  refreshMemoryState();
  if (PouliEdition.loadWhenNeeded) {
    updateDot("");
    inputEl.addEventListener("input", loadWhileTyping);
    return;
  }
  // One status line while the model loads; removed once it's ready (the green
  // dot says so). Failures still show as a notice below.
  const startNote = addSystem(`${PouliEdition.name} uyanıyor… (model bu bilgisayarda yükleniyor; ilk açılış birkaç dakika sürebilir)`);

  try {
    await Pouli.init();
    updateDot("ready");
    clearNotice();
    startNote?.remove();
    if (await PouliNative.isOtherEditionEngineRunning()) {
      showNotice(
        "Bu bilgisayarda Mov’un yapay zekâsı da çalışıyor, yanıtlar yavaş olabilir. " +
          "Mov’u kapatmak belleği boşaltır (3 dakika kullanılmazsa kendiliğinden de boşalır)."
      );
    }
  } catch (e) {
    if (e?.message === "ENGINE_START_REPLACED") {
      startNote?.remove(); // another mode was picked while this one loaded
      return;
    }
    updateDot("error");
    if (e?.message === "ENGINE_LOCKED_BY_OTHER_WINDOW") {
      const activeName = engineName(e.activeTier);
      showNotice(`Başka bir pencere ${activeName} modelini kullanıyor. Model değiştirmek için diğer pencereleri kapatın.`);
    } else {
      // Show the real reason (missing model, load timeout, crash…).
      showNotice(`Yapay zekâ başlatılamadı: ${e?.message || "bilinmeyen hata"}`);
    }
  }
}

// ── Summarize ────────────────────────────────────────────────────
sumBtn.addEventListener("click", async () => {
  if (busy) return;
  setBusy(true);
  clearSystemNotices();

  const thinking = addMessage("ai", "Sayfa okunuyor…");
  const tier = Pouli.currentTier;
  const turn = talkTurn; // Talk mode: the spoken request this summary answers
  let live = null;

  try {
    const page = await getActiveTabText();
    if (!page.text?.trim()) {
      thinking.textContent = "Bu sayfada okunabilir metin bulunamadı.";
      setBusy(false);
      return;
    }

    // Talk mode: a spoken summary (sentences, no bullet list). Streamed, so
    // Pouli starts speaking after the first sentences, not the last.
    live = createLiveReply(thinking, tier, "Sayfa okunuyor…");
    const res = await Pouli.summarize(page.text, "", {
      tier,
      title: page.title,
      speaking: !!turn,
      language: turn?.language || "",
      onDelta: live.onDelta,
      signal: turn ? AbortSignal.any([live.signal, turn.abort.signal]) : live.signal,
    });
    live.stop();
    clearNotice();
    updateDot("ready");
    thinking.innerHTML = formatMarkdown(res.text);

    if (!res.blocked) {
      addMetrics(thinking, res.metrics, res.tier);
      attachPin(thinking, res.text, { source: "ai", usedPage: true });
      history.push({ role: "user", content: `Şu sayfayı özetle: "${page.title}"` });
      history.push({ role: "assistant", content: res.text });
    }
  } catch (e) {
    live?.stop();
    if (e?.name === "AbortError") {
      thinking.textContent = "Durduruldu.";
      setBusy(false);
      return;
    }
    thinking.remove();
    if (e?.message === "ENGINE_LOCKED_BY_OTHER_WINDOW") {
      showNotice("Çalıştırılamadı: başka bir pencere farklı bir model kullanıyor. Devam etmek için o pencereyi kapatın.");
    } else {
      showNotice(`Hata: ${e?.message || "yanıt üretilemedi."}`);
    }
  }

  setBusy(false);
});

// ── Chat ─────────────────────────────────────────────────────────
function sendChat() {
  return handleMessage(inputEl.value.trim(), { fromInput: true });
}

/**
 * Everything the user types or says comes in here, so both work the same:
 * browser actions ("open YouTube") go to the agent, everything else to the
 * chat, in the selected mode. `voice`: { language, onUserMessage(el), signal }.
 * Returns "action", "chat", "memory", "blocked", "stopped", "error" or "ignored".
 */
async function handleMessage(text, { fromInput = false, voice = null } = {}) {
  if ((!text && !attachedImages.length) || busy) return "ignored";
  if (!voice?.talk) {
    stopTalking(); // a new question ends the old answer being read
  }
  if (!text) {
    text = attachedImages.length > 1 ? "Describe these images." : "Describe this image.";
  }

  clearSystemNotices();

  // Images need vision for the current mode; keep them attached if not ready.
  if (attachedImages.length && !checkVisionReady(Pouli.currentTier)) {
    return "blocked";
  }
  if (fromInput) {
    inputEl.value = "";
    autosizeInput();
  }
  const images = attachedImages;
  attachedImages = [];
  renderImageTray();

  const userMsg = addMessage("user", text);
  if (voice) {
    userMsg.classList.add("voice");
    voice.onUserMessage?.(userMsg);
  }
  showImagesInMessage(userMsg, images);

  // "remember that …" opens the save box instead of going to the model.
  const rememberText = parseRememberCommand(text);
  if (rememberText) {
    openMemorySheet({
      text: rememberText,
      kind: "about",
      onSaved: savedText => {
        // Confirm in the chat and in history, so the model's own recent
        // turns agree with the new memory instead of contradicting it.
        const reply = `Tamam, bunu hatırlayacağım: ${savedText}`;
        addMessage("ai", reply);
        history.push({ role: "user", content: text });
        history.push({ role: "assistant", content: reply });
      },
    });
    return "memory";
  }

  // "+ page" on, or a question about the page ("what does this article say…").
  const hasPage = (btnPage && btnPage.getAttribute("aria-pressed") === "true") || asksAboutPage(text);

  const guard = Pouli.checkGuardrails
    ? Pouli.checkGuardrails(text, hasPage || !!attachedDoc)
    : null;
  if (guard && guard.blocked) {
    addMessage("ai", guard.message);
    inputEl.focus();
    return "blocked";
  }

  attachPin(userMsg, text, { source: "user" });

  // Browser actions, typed or spoken: the agent does them in the selected mode.
  // Short spoken messages try the agent too, in case a command was misheard.
  // (Offline, a spoken question with no action word goes straight to the chat:
  // there are no websites to open.)
  if (PouliEdition.features.browserActions && !images.length && (looksLikeBrowserAction(text) || (voice && !isOffline() && mightBeSpokenCommand(text)))) {
    const outcome = await runAction(text, voice?.language || "", !!voice, voice?.signal || null);
    if (outcome !== "none") {
      return outcome;
    }
  }

  // With a file attached, questions are answered from the file.
  if (attachedDoc) {
    await askAboutAttachment(text, images);
    return "chat";
  }

  setBusy(true);

  let enginePrompt = text;

  if (hasPage) {
    let pageText = "";
    try {
      const page = await getActiveTabText();
      pageText = page.text?.trim() || "";
      if (pageText) {
        const snippet = truncate(pageText, 3000);
        enginePrompt = `${text}\n\n<source_document title="${documentTitle(page.title)}">\n${documentText(snippet)}\n</source_document>`;
      }
    } catch (err) {
      console.warn("[Pouli] Failed to attach page text:", err);
    }

    // Image tabs have no text, and visual questions need eyes: add a
    // screenshot of the tab (only when vision is on, and only then — each
    // image costs ~20 s on CPU vision).
    const needsScreenshot = pageText.length < LOW_TEXT_CHARS || VISUAL_QUESTION.test(text);
    if (needsScreenshot && images.length < MAX_IMAGES && PouliNative.visionEnabled &&
        PouliNative.isVisionInstalled(Pouli.currentTier)) {
      const shot = await captureActiveTab();
      if (shot) {
        images.push(shot);
        showImagesInMessage(userMsg, [shot]);
      }
    }
  } else if (PouliEdition.features.images && !images.length && VISUAL_QUESTION.test(text)) {
    showToast("Tip: switch on “+ page” so Pouli can see the current tab.");
  }

  // "Who is …?" questions: read the Wikipedia summary first, so the answer
  // comes from facts instead of the model's memory. Pref to turn it off.
  let lookup = null;
  const subject = !hasPage && !images.length && !attachedDoc &&
    lookupOn() ? factSubject(text) : "";
  if (subject) {
    const note = addSystem(`🌐 Checking Wikipedia for “${subject}”…`);
    lookup = await lookupWikipedia(subject, textLanguage(text));
    if (lookup || !note) {
      note?.remove?.();
    } else {
      note.textContent = "🌐 Couldn't check Wikipedia (no connection or no article), so this answer is from Pouli's own knowledge.";
    }
    if (lookup) {
      enginePrompt = `${text}\n\n<source_document title="Wikipedia: ${documentTitle(lookup.title)}">\n${documentText(lookup.extract)}\n</source_document>\n\n` +
        "Use the Wikipedia text above to answer. Don't mention a \"source document\" or \"context\"; " +
        "if you refer to it, say \"according to Wikipedia\". If it is about something else, answer from " +
        "your own knowledge and say the answer may be inaccurate.";
    }
  }

  // History keeps a note of the images, not the images themselves.
  if (images.length) {
    enginePrompt += `\n\n[Attached image${images.length > 1 ? "s" : ""}: ${images.map(i => i.name).join(", ")}]`;
  }
  history.push({ role: "user", content: enginePrompt });

  const activeTier = Pouli.currentTier;
  let outcome = "chat";
  const thinking = addMessage("ai", "");
  const live = createLiveReply(
    thinking,
    activeTier,
    images.length ? "🖼️ Looking at the image… (can take ~20 seconds)" : waitingText(activeTier, "", voice?.talk ? "" : text)
  );

  try {
    const res = await Pouli.generate(history, 3, {
      tier: activeTier,
      onDelta: live.onDelta,
      signal: voice?.signal ? AbortSignal.any([live.signal, voice.signal]) : live.signal,
      images,
      // Talk mode: answer like talking, not like writing.
      speaking: !!voice?.talk,
      // Spoken messages: answer in the language that was spoken.
      language: voice?.language || "",
    });
    live.stop();
    clearNotice();
    thinking.innerHTML = formatMarkdown(res.text);
    appendThinking(thinking, res.reasoning);

    if (res.blocked || res.ranOutOfRoom) {
      history.pop();
    } else {
      addMetrics(thinking, res.metrics, res.tier, res.memoriesUsed);
      if (lookup) {
        addSourceLink(thinking, `🌐 Checked Wikipedia for “${subject}” · ${lookup.title}`, lookup.url);
        // Keep only the question in history. Left in, the Wikipedia text and
        // its instruction make later answers refuse anything not "in context".
        const asked = history.findLast(m => m.role === "user");
        if (asked) {
          asked.content = text;
        }
      }
      attachPin(thinking, res.text, { source: "ai", usedPage: hasPage });
      history.push({ role: "assistant", content: res.text });
      if (!lookup && !hasPage && !images.length) {
        maybeTipLookup(text);
      }
    }
  } catch (e) {
    live.stop();
    outcome = e?.name === "AbortError" ? "chat" : "error";
    if (e?.name === "AbortError") {
      thinking.textContent = "Durduruldu.";
    } else {
      thinking.remove();
      updateDot("error");
      if (e?.message === "ENGINE_LOCKED_BY_OTHER_WINDOW") {
        showNotice("Çalıştırılamadı: başka bir pencere farklı bir model kullanıyor. Devam etmek için o pencereyi kapatın.");
      } else {
        showNotice(`Hata: ${e?.message || "yanıt üretilemedi."}`);
      }
    }
    history.pop();
  }

  setBusy(false);
  inputEl.focus();
  return outcome;
}

/** A small "source" button under an answer that opens the page in a new tab. */
function addSourceLink(el, label, url) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "source-link";
  btn.textContent = label;
  btn.title = url;
  btn.style.cssText =
    "display:block;margin-top:6px;padding:0;border:none;background:none;font-size:11px;" +
    "color:var(--pouli-accent);cursor:pointer;text-align:start;";
  btn.addEventListener("click", () => hostWindow()?.openTrustedLinkIn(url, "tab"));
  el.appendChild(btn);
}

/**
 * Let the agent try the message as a browser action. Returns "action",
 * "blocked", "stopped" or "error", or "none" when the model called no tool (then the
 * normal chat answers, with memory and the selected mode's thinking).
 */
async function runAction(text, language, isVoice, signal = null) {
  setBusy(true);
  const tier = Pouli.currentTier || "fast";
  const t0 = Date.now();
  const status = addMessage("ai", "✨ Working…");
  let result;
  try {
    result = await runBrowserCommand(text, {
      win: hostWindow(),
      signal,
      language,
      tier,
      voice: isVoice,
      onAction: name => {
        status.textContent = ACTION_TEXT[name] || "✨ Working…";
      },
    });
  } catch (e) {
    status.remove();
    setBusy(false);
    if (e?.name === "AbortError") {
      return "stopped";
    }
    updateDot("error");
    if (e?.message === "ENGINE_LOCKED_BY_OTHER_WINDOW") {
      showNotice("Another window holds the AI engine. Close it and try again.");
    } else {
      showNotice(`Error: ${e?.message || "The action failed."}`);
    }
    return "error";
  }
  setBusy(false);
  if (result.blocked) {
    status.innerHTML = formatMarkdown(result.reply);
    finishTalkTurn(result.reply);
    return "blocked";
  }
  if (!result.actions.length) {
    status.remove();
    return "none";
  }
  // "Summarize this page" alone: the summary is the answer, so skip the
  // "Done." bubble before it.
  if (result.actions.length === 1 && result.deferred.includes("summarize_page")) {
    status.remove();
    updateDot("ready");
    sumBtn.click(); // adds the request and the summary to the history itself
    return "action";
  }
  const reply = result.reply || "Done.";
  status.innerHTML = formatMarkdown(reply);
  finishTalkTurn(reply);
  const icons = result.actions.filter(a => !a.skipped).map(a => ACTION_TEXT[a.name]?.split(" ")[0]).filter(Boolean);
  addMetrics(status, { inferenceTime: Date.now() - t0 }, tier, 0, icons.length ? [icons.join("")] : []);
  history.push({ role: "user", content: text }, { role: "assistant", content: reply });
  updateDot("ready");
  // Panel actions run once the command is done and the panel is free.
  if (result.deferred.includes("summarize_page")) {
    sumBtn.click();
  }
  return "action";
}

sendBtn.addEventListener("click", sendChat);

// The message box grows with its text, up to its CSS max-height, then scrolls.
function autosizeInput() {
  inputEl.style.height = "auto";
  inputEl.style.height = `${inputEl.scrollHeight}px`;
}
inputEl.addEventListener("input", autosizeInput);

inputEl.addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendChat();
  }
});

// ── Clear ────────────────────────────────────────────────────────
// Paste an image (screenshot, copied picture) straight into Pouli.
inputEl.addEventListener("paste", e => {
  const images = [...(e.clipboardData?.files || [])].filter(f => PouliAttachments.isImage(f));
  if (!images.length) {
    return; // normal text paste
  }
  e.preventDefault();
  for (const file of images) {
    addImage(file);
  }
});

clearBtn.addEventListener("click", () => {
  stopTalking();
  activeAbort?.abort();
  clearAttachment();
  clearImages();
  history = [];
  chatEl.innerHTML = "";
  clearNotice();
  closeMemorySheet();
  hideToast();
  setBusy(false);
  inputEl.value = "";
  autosizeInput();
  inputEl.disabled = false;
  sendBtn.disabled = false;
  sumBtn.disabled = false;
  showToast("Sohbet temizlendi");
  inputEl.focus();
});

// ── Voice and edition extras ─────────────────────────────────────
// The voice controls (🎤, 🎙), then anything an edition adds. Both get
// a small, stable set of the panel's helpers.
function attachEditionUI() {
  const api = {
    window,
    document,
    inputArea: document.querySelector(".input-area"),
    quickActions: document.querySelector(".quick-actions"),
    addMessage,
    addSystem,
    showNotice,
    clearNotice,
    showToast,
    formatMarkdown,
    addMetrics,
    updateDot,
    setBusy,
    isBusy: () => busy,
    pushHistory: (role, content) => history.push({ role, content }),
    getActiveTabText,
    // Send a message as if typed (voice uses this): same chat, same actions.
    submit: (text, opts) => handleMessage(text, opts),
    summarizeTab: () => sumBtn.click(),
    hostWindow,
    // The mode the user picked; voice commands use it too.
    currentTier: () => Pouli.currentTier || "fast",
    // Pouli Talk: stop reading aloud (the mic opening, for example).
    stopSpeaking: stopTalking,
    // Talk mode (PouliVoiceUI): answer out loud, then let it listen again.
    talk: {
      isInstalled: talkInstalled,
      // Talk mode on/off: on a small graphics card, share it with Whisper.
      prepare: async () => {
        if (PouliVoice.sharesFastGpu) {
          await PouliNative.makeRoomForVoice(Pouli.currentTier || "fast", () => PouliVoice.stop());
        }
      },
      release: () => PouliNative.releaseVoiceRoom(),
      run: talkTurnRun,
      askAgain,
      stop: stopTalking,
      interrupt: interruptTalkTurn,
      isSpeaking: () => !!talkTurn || !!talking,
    },
  };
  if (PouliEdition.features.voice) {
    try {
      attachVoiceUI(api);
    } catch (err) {
      console.error("[Pouli] Voice controls failed to attach:", err);
    }
  }
  if (typeof PouliEdition.attachUI === "function") {
    try {
      PouliEdition.attachUI(api);
    } catch (err) {
      console.error("[Pouli] Edition UI failed to attach:", err);
    }
  }
}

// ── API for the address bar's "Ask Pouli" (pouli-urlbar.js) ─────
window.PouliPanel = {
  /** Ask Pouli as if typed; if it's busy, leave the text in the box. */
  ask(text) {
    inputEl.value = String(text || "");
    autosizeInput();
    if (busy) {
      inputEl.focus();
      showToast("Kırmızı Kuş hâlâ yanıtlıyor. Sorunuz yazı kutusunda.");
      return;
    }
    sendChat();
  },
  focus() {
    inputEl.focus();
  },
  /** Put text in the box for the user to finish (new tab chips). */
  fill(text) {
    inputEl.value = String(text || "");
    autosizeInput();
    inputEl.focus();
    inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
  },
  /** Open the file picker (new tab "Summarize a PDF"). */
  attach() {
    if (busy) {
      showToast("Kırmızı Kuş bitirsin, sonra dosyayı ekleyin.");
      return;
    }
    pickFile();
  },
};

// ── Start ────────────────────────────────────────────────────────
initMenus();
initEmptyState();
initLookupToggle();
attachEditionUI();
initEngine();
