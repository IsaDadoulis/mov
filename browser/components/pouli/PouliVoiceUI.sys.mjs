/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Pouli panel voice commands: 🎤 talk, 🎙 spoken language, sound cues.
// Replies stay text: speaking back (Talk mode) is part of Super Mov.
// A chosen language is used as is. "Auto" works it out per message, and a
// small line under the message fixes a wrong guess.

import { PouliVoice, startRecording, toWav16k } from "resource:///modules/PouliVoice.sys.mjs";
import { runVoiceCommand } from "resource:///modules/PouliAgent.sys.mjs";

// Short sounds for "listening", "got it", "done" and "that failed".
const PREF_SOUNDS = "browser.pouli.voice.sounds";
// [frequency Hz, start s, length s] per note. Soft sine tones, no audio files.
const CUES = {
  listen: [[660, 0, 0.12], [880, 0.09, 0.16]],
  heard: [[880, 0, 0.09]],
  done: [[784, 0, 0.18], [1047, 0.11, 0.3]],
  error: [[330, 0, 0.18], [262, 0.14, 0.28]],
};
// Longest single recording.
const MAX_RECORD_MS = 20_000;
// Quieter than this is treated as silence.
const SILENCE_RMS = 0.004;
// "auto", or the code of the language the user speaks to Pouli.
const PREF_LANG = "browser.pouli.voice.language";
// The language of the last voice message, kept between sessions.
const PREF_LAST = "browser.pouli.voice.lastLanguage";
const VOICE_LANGS = { en: "English", tr: "Türkçe", ar: "العربية", el: "Ελληνικά" };
// How much more likely the language you spoke last time is. Whisper alone
// isn't enough for accents. Dec 10, Isa's voice on the RTX 3050: Turkish
// "geri dön" got ar 0.80 / tr 0.06, real Arabic "افتح موقع ويكيبيديا" got
// ar 0.73 / tr 0.01. ×20 turns the first into Turkish and keeps the second Arabic.
const STICKY = 20;
// Before the first voice message, the app's own language gets a small edge.
const UI_EDGE = 3;
// Whisper's starting prompt: browser words it should expect. Round 3: with
// the language set, this took Isa's own voice from 7/13 to 10/13 commands.
const WHISPER_PROMPT = {
  en: "Voice commands for the Mov browser: open a new tab, close this tab, go to the third tab, go back, scroll down, zoom in, search for, Wikipedia, YouTube, sign in, read this page aloud.",
  tr: "Mov tarayıcısı için sesli komutlar: yeni sekme aç, bu sekmeyi kapat, üçüncü sekmeye geç, geri dön, aşağı kaydır, yakınlaştır, ara, Vikipedi, YouTube, bu sayfayı özetle.",
  ar: "أوامر صوتية لمتصفح موف: افتح تبويبًا جديدًا، أغلق هذا التبويب، انتقل إلى التبويب الثالث، ارجع، مرّر للأسفل، كبّر الصفحة، ابحث عن، ويكيبيديا، يوتيوب، اقرأ هذه الصفحة بصوت عالٍ.",
  el: "Φωνητικές εντολές για το Mov: άνοιξε νέα καρτέλα, κλείσε αυτή την καρτέλα, πήγαινε στην τρίτη καρτέλα, πήγαινε πίσω, κύλισε κάτω, μεγέθυνση, ψάξε για, Βικιπαίδεια, YouTube, διάβασε τη σελίδα.",
  auto: "Mov browser: tab, sekme, تبويب, καρτέλα, Wikipedia, Vikipedi, ويكيبيديا, Βικιπαίδεια, YouTube.",
};

/** The chosen language: the menu's choice, else the app's language if supported, else Auto (""). */
function forcedLanguage() {
  const v = Services.prefs.getStringPref(PREF_LANG, "");
  if (v === "auto") {
    return "";
  }
  if (v in VOICE_LANGS) {
    return v;
  }
  const ui = uiLanguage();
  return ui !== "en" && ui in VOICE_LANGS ? ui : "";
}

function lastLanguage() {
  const v = Services.prefs.getStringPref(PREF_LAST, "");
  return v in VOICE_LANGS ? v : "";
}

function uiLanguage() {
  try {
    return Services.locale.appLocaleAsBCP47.slice(0, 2).toLowerCase();
  } catch (_) {
    return "";
  }
}

/** Pick one of the four from Whisper's odds, nudged by what we already know. */
export function pickLanguage(probs, last = "", ui = "") {
  let best = "";
  let bestScore = 0;
  for (const code of Object.keys(VOICE_LANGS)) {
    let score = Number(probs?.[code]) || 0;
    if (code === last) {
      score *= STICKY;
    } else if (!last && code === ui) {
      score *= UI_EDGE;
    }
    if (score > bestScore) {
      best = code;
      bestScore = score;
    }
  }
  return best || last || (ui in VOICE_LANGS ? ui : "en");
}

const ACTION_TEXT = {
  navigate: "🌐 Opening the site…",
  web_search: "🔎 Searching…",
  new_tab: "➕ Opening a new tab…",
  close_tab: "✖️ Closing the tab…",
  switch_tab: "🔀 Switching tabs…",
  go_back: "⬅️ Going back…",
  go_forward: "➡️ Going forward…",
  reload: "🔄 Reloading…",
  scroll: "↕️ Scrolling…",
  zoom: "🔍 Zooming…",
  summarize_page: "📝 Summarizing the page…",
  read_aloud: "📖 Opening Reader View…",
  read_page: "📄 Reading the page…",
};

const CSS = `
#btn-mic {
  width: 36px;
  height: 42px;
  flex-shrink: 0;
  border: 1px solid var(--pouli-border);
  background: var(--pouli-surface);
  font-size: 15px;
  cursor: pointer;
}
#btn-mic:hover { border-color: var(--pouli-accent); }
#btn-mic:disabled { opacity: 0.4; cursor: default; }
#btn-mic:focus-visible { outline: 2px solid var(--pouli-accent); outline-offset: 1px; }
#btn-mic.recording {
  background: #dc2626;
  border-color: #dc2626;
  color: #fff;
  animation: pouli-mic-pulse 1.2s ease-in-out infinite;
}
@keyframes pouli-mic-pulse { 50% { opacity: 0.55; } }
.msg.user.voice::before { content: "🎤 "; }
#voice-lang {
  padding: 3px 4px;
  border: 1px solid var(--pouli-border);
  background: var(--pouli-surface);
  color: var(--pouli-text);
  font-size: 11px;
}
.voice-heard {
  align-self: flex-end;
  margin: -4px 2px 6px;
  font-size: 10.5px;
  color: var(--pouli-muted);
}
.voice-heard button {
  border: none;
  background: none;
  padding: 0 3px;
  font: inherit;
  color: var(--pouli-accent);
  cursor: pointer;
}
.voice-heard button:hover { text-decoration: underline; }
.msg.user.misheard { opacity: 0.5; text-decoration: line-through; }
/* Keep Send visible in a narrow panel. */
#input { min-width: 0; }
#btn-attach, #btn-mic { width: 32px; }
`;

export function attachVoiceUI(api) {
  const { window: win, document: doc } = api;
  if (!api.inputArea || doc.getElementById("btn-mic")) {
    return;
  }

  const style = doc.createElement("style");
  style.textContent = CSS;
  doc.head.appendChild(style);

  // 🎤 next to 📎
  const mic = doc.createElement("button");
  mic.type = "button";
  mic.id = "btn-mic";
  mic.textContent = "🎤";
  mic.title = "Talk to Pouli: click, speak, click again (Ctrl+Shift+Space)";
  mic.setAttribute("aria-label", "Talk to Pouli");
  const input = api.inputArea.querySelector("textarea");
  api.inputArea.insertBefore(mic, input);

  // 🎙 Spoken language. Choosing it beats guessing, especially with an accent.
  const langSel = doc.createElement("select");
  langSel.id = "voice-lang";
  langSel.title = "The language you speak to Pouli. Auto guesses each time; choosing yours is more reliable.";
  for (const [code, label] of [["auto", "Auto"], ...Object.entries(VOICE_LANGS)]) {
    const opt = doc.createElement("option");
    opt.value = code;
    opt.textContent = `🎙 ${label}`;
    langSel.appendChild(opt);
  }
  langSel.value = forcedLanguage() || "auto";
  langSel.addEventListener("change", () => Services.prefs.setStringPref(PREF_LANG, langSel.value));
  api.quickActions?.appendChild(langSel);

  if (!PouliVoice.isInstalled()) {
    mic.disabled = true;
    mic.title = "Voice isn't installed in this copy of Mov.";
  }

  let recording = null;
  let recordTimer = null;
  let working = false;
  let audio = null;

  /** Play one of CUES, unless sounds are turned off. */
  function cue(kind) {
    if (!Services.prefs.getBoolPref(PREF_SOUNDS, true)) {
      return;
    }
    try {
      audio ??= new win.AudioContext();
      const t = audio.currentTime + 0.01;
      for (const [freq, at, len] of CUES[kind]) {
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0, t + at);
        gain.gain.linearRampToValueAtTime(0.12, t + at + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + at + len);
        osc.connect(gain).connect(audio.destination);
        osc.start(t + at);
        osc.stop(t + at + len + 0.05);
      }
    } catch (_) {}
  }

  async function startListening() {
    if (working || api.isBusy() || mic.disabled) {
      return;
    }
    cue("listen");
    try {
      recording = await startRecording(win);
    } catch (err) {
      recording = null;
      cue("error");
      api.showNotice(micError(err));
      return;
    }
    api.clearNotice();
    mic.classList.add("recording");
    mic.textContent = "⏹";
    mic.title = "Stop and send";
    recordTimer = win.setTimeout(stopListening, MAX_RECORD_MS);
    // Load the speech model while the user talks.
    PouliVoice.ensureRunning(win).catch(() => {});
  }

  async function stopListening() {
    if (!recording) {
      return;
    }
    win.clearTimeout(recordTimer);
    const rec = recording;
    recording = null;
    mic.classList.remove("recording");
    mic.textContent = "🎤";
    mic.title = "Talk to Pouli: click, speak, click again (Ctrl+Shift+Space)";

    working = true;
    mic.disabled = true;
    api.setBusy(true);
    let status = api.addMessage("ai", "🎧 Listening…");
    const t0 = Date.now();
    let heard = null;
    let wav = null;
    try {
      wav = await toWav16k(win, await rec.stop());
      console.log(`[PouliVoice] Recorded ${wav.seconds.toFixed(1)} s, loudness ${wav.rms.toFixed(4)}`);
      if (wav.seconds < 0.4 || wav.rms < SILENCE_RMS) {
        status.textContent = "I didn't hear anything. Click 🎤 and speak a little louder.";
        cue("error");
        return;
      }
      status.textContent = "🎧 Starting speech recognition…";
      const tLoad = Date.now();
      await PouliVoice.ensureRunning(win);
      console.log(`[PouliVoice] Speech engine ready after ${((Date.now() - tLoad) / 1000).toFixed(1)} s`);
      status.textContent = "🎧 Understanding…";
      heard = await hear(wav.blob);
      if (!heard.text) {
        status.textContent = "I didn't catch that. Click 🎤 and try again.";
        cue("error");
        return;
      }
      status.remove();
    } catch (err) {
      failed(err, status);
      return;
    } finally {
      finish();
    }
    cue("heard");
    const userEl = api.addMessage("user", heard.text);
    userEl.classList.add("voice");
    if (heard.guessed) {
      showHeard(userEl, wav.blob, heard.language);
    }
    await runCommand(heard.text, heard.language, t0);
  }

  const cleanHeard = text => text.replace(/^[\[(].*[\])]$/, "").trim();

  /** Speech to text. Picks the language first, then transcribes in it. */
  async function hear(blob, language = forcedLanguage()) {
    const signal = win.AbortSignal.timeout(90_000);
    const guessed = !language;
    if (!language) {
      const tDet = Date.now();
      const det = await PouliVoice.detectLanguage(blob, { win, signal });
      const last = lastLanguage();
      language = pickLanguage(det.probs, last, uiLanguage());
      const odds = Object.keys(VOICE_LANGS)
        .map(c => `${c} ${(Number(det.probs[c]) || 0).toFixed(2)}`)
        .join(", ");
      console.log(
        `[PouliVoice] Language: ${language} (Whisper ${det.language}: ${odds}; last ${last || "none"}; ${((Date.now() - tDet) / 1000).toFixed(1)} s)`
      );
    }
    const tStt = Date.now();
    const res = await PouliVoice.transcribe(blob, { win, language, prompt: WHISPER_PROMPT[language] || "", signal });
    console.log(`[PouliVoice] Heard (${language}, ${((Date.now() - tStt) / 1000).toFixed(1)} s): ${res.text}`);
    Services.prefs.setStringPref(PREF_LAST, language);
    return { text: cleanHeard(res.text), language, guessed };
  }

  /** "🎙 Türkçe · not right? English العربية Ελληνικά" under a voice message. */
  function showHeard(userEl, blob, language) {
    const line = doc.createElement("div");
    line.className = "voice-heard";
    line.append(`🎙 ${VOICE_LANGS[language] || language} · not right?`);
    for (const code of Object.keys(VOICE_LANGS)) {
      if (code === language) {
        continue;
      }
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.textContent = VOICE_LANGS[code];
      btn.title = `Listen again as ${VOICE_LANGS[code]}`;
      btn.addEventListener("click", () => relisten(userEl, blob, code));
      line.append(btn);
    }
    userEl.after(line);
  }

  /** The user says we got the language wrong: hear it again in theirs and redo it. */
  async function relisten(userEl, blob, language) {
    if (working || recording) {
      return;
    }
    working = true;
    mic.disabled = true;
    api.setBusy(true);
    const t0 = Date.now();
    let status = api.addMessage("ai", `🎧 Listening again in ${VOICE_LANGS[language]}…`);
    let heard = null;
    try {
      heard = await hear(blob, language);
      status.remove();
    } catch (err) {
      failed(err, status);
      return;
    } finally {
      finish();
    }
    if (!heard.text) {
      api.addMessage("ai", "I still didn't catch that. Click 🎤 and try again.");
      return;
    }
    // Keep the misheard message, crossed out, so the chat still reads in order.
    userEl.classList.add("misheard");
    if (userEl.nextElementSibling?.classList.contains("voice-heard")) {
      userEl.nextElementSibling.remove();
    }
    const again = api.addMessage("user", heard.text);
    again.classList.add("voice");
    showHeard(again, blob, heard.language);
    await runCommand(heard.text, heard.language, t0);
  }

  function failed(err, status) {
    console.error("[PouliVoice] Voice command failed:", err);
    cue("error");
    status?.remove();
    if (err?.message === "ENGINE_LOCKED_BY_OTHER_WINDOW") {
      api.showNotice("Another window holds the AI engine. Close it and try again.");
    } else {
      api.showNotice(`Voice command failed: ${err?.message || err}`);
    }
  }

  function finish() {
    working = false;
    mic.disabled = !PouliVoice.isInstalled();
    api.setBusy(false);
  }

  /** Run what was said and show the reply. */
  async function runCommand(text, language, t0) {
    working = true;
    mic.disabled = true;
    api.setBusy(true);
    const status = api.addMessage("ai", "✨ Thinking…");
    const tier = api.currentTier?.() || "fast";
    let result = null;
    try {
      result = await runVoiceCommand(text, {
        win: api.hostWindow(),
        language,
        tier,
        onAction: name => {
          status.textContent = ACTION_TEXT[name] || "✨ Working…";
        },
      });
      const reply = result.reply || (result.actions.length ? "Done." : "Sorry, I couldn't do that.");
      status.innerHTML = api.formatMarkdown(reply);
      const done = result.actions.map(a => ACTION_TEXT[a.name]?.split(" ")[0]).filter(Boolean);
      api.addMetrics(status, { inferenceTime: Date.now() - t0 }, tier, 0, done.length ? [done.join("")] : []);
      api.pushHistory("user", text);
      api.pushHistory("assistant", reply);
      api.updateDot("ready");
    } catch (err) {
      failed(err, status);
      return;
    } finally {
      finish();
    }

    cue("done");
    // Panel actions run after the command, once the panel isn't busy.
    if (result?.deferred.includes("summarize_page")) {
      api.summarizeTab();
    }
  }

  mic.addEventListener("click", () => (recording ? stopListening() : startListening()));

  // Ctrl+Shift+Space: start / stop talking while the panel has focus.
  doc.addEventListener("keydown", e => {
    if (e.ctrlKey && e.shiftKey && e.code === "Space") {
      e.preventDefault();
      if (recording) {
        stopListening();
      } else {
        startListening();
      }
    }
  });

  win.addEventListener("unload", () => {
    recording?.cancel();
    audio?.close().catch(() => {});
  });
}
