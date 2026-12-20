/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Pouli panel dictation: 🎤 turns speech into text in the message box. What's
// sent goes through the same Pouli as typing, browser actions included.
// Hands-free (pref browser.pouli.voice.autoSend, on by default): recording
// stops by itself when you pause, and the text is sent after a short moment
// in which typing or clicking the box keeps it there to edit. Off: click ⏹,
// check the text, press Send. Speaking back is Pouli Talk (planned).
// 🎙 sets the spoken language; "Auto" works it out per recording.

import { PouliVoice, startRecording, toWav16k } from "resource:///modules/PouliVoice.sys.mjs";

// Short sounds for "listening", "got it" and "that failed".
const PREF_SOUNDS = "browser.pouli.voice.sounds";
// [frequency Hz, start s, length s] per note. Soft sine tones, no audio files.
const CUES = {
  listen: [[660, 0, 0.12], [880, 0.09, 0.16]],
  heard: [[880, 0, 0.09]],
  error: [[330, 0, 0.18], [262, 0.14, 0.28]],
};
// Longest single recording.
const MAX_RECORD_MS = 20_000;
// Hands-free dictation: stop on a pause, then send by itself.
const PREF_AUTO_SEND = "browser.pouli.voice.autoSend";
// This much quiet after speech ends the recording.
const END_SILENCE_MS = 1200;
// No speech at all for this long: stop and say so.
const NO_SPEECH_MS = 6000;
// Time to change your mind before dictated text is sent.
const SEND_GRACE_MS = 1500;
// Live loudness (RMS of the mic signal) that counts as speech: at least this,
// and at least SPEECH_OVER_NOISE × the room noise measured at the start.
const SPEECH_RMS = 0.012;
const SPEECH_OVER_NOISE = 3;
// How often the live loudness is checked.
const WATCH_EVERY_MS = 100;
// Quieter than this is treated as silence.
const SILENCE_RMS = 0.004;
// "auto", or the code of the language the user speaks to Pouli.
const PREF_LANG = "browser.pouli.voice.language";
// The language of the last recording, kept between sessions.
const PREF_LAST = "browser.pouli.voice.lastLanguage";
const VOICE_LANGS = { en: "English", tr: "Türkçe", ar: "العربية", el: "Ελληνικά" };
// How much more likely the language you spoke last time is. Whisper alone
// isn't enough for accents. Dec 10, Isa's voice on the RTX 3050: Turkish
// "geri dön" got ar 0.80 / tr 0.06, real Arabic "افتح موقع ويكيبيديا" got
// ar 0.73 / tr 0.01. ×20 turns the first into Turkish and keeps the second Arabic.
const STICKY = 20;
// Before the first recording, the app's own language gets a small edge.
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

const CSS = `
#btn-mic {
  width: 32px;
  height: 32px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: none;
  color: var(--pouli-muted);
  cursor: pointer;
}
#btn-mic svg {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
#btn-mic:hover { color: var(--pouli-text); background: var(--pouli-surface-hover); }
#btn-mic:disabled { opacity: 0.4; cursor: default; }
#btn-mic:focus-visible { outline: 2px solid var(--pouli-accent); outline-offset: -2px; }
#btn-mic.recording {
  background: #dc2626;
  color: #fff;
  animation: pouli-mic-pulse 1.2s ease-in-out infinite;
}
#btn-mic.working { color: var(--pouli-accent-text); animation: pouli-mic-pulse 0.8s ease-in-out infinite; }
/* Hands-free: a bar fills the Send button until the text is sent. */
#btn-send.pouli-pending { position: relative; overflow: hidden; }
#btn-send.pouli-pending::after {
  content: "";
  position: absolute;
  left: 0;
  bottom: 0;
  height: 3px;
  width: 100%;
  background: #fff;
  transform-origin: left;
  animation: pouli-send-fill var(--pouli-send-grace, 1.5s) linear forwards;
}
@keyframes pouli-send-fill { from { transform: scaleX(0); } to { transform: scaleX(1); } }
@keyframes pouli-mic-pulse { 50% { opacity: 0.55; } }
.msg.user.voice::before { content: "🎤 "; }
#voice-lang {
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--pouli-border);
  border-radius: 0;
  background: none;
  color: var(--pouli-text);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
#voice-lang:hover { border-color: var(--pouli-accent); }
`;

// Line icons for the 🎤 button (same style as the panel's other icons).
const MIC_ICON = ["M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z", "M5 11a7 7 0 0 0 14 0M12 18v3"];
const STOP_ICON = ["M7 7h10v10H7z"];

function setIcon(button, paths) {
  const doc = button.ownerDocument;
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = doc.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  button.replaceChildren(svg);
}

/** A plain explanation for a microphone that won't start. */
function micError(err) {
  if (err?.name === "NotAllowedError") {
    return "Mov isn't allowed to use the microphone. Turn it on in Windows Settings › Privacy & security › Microphone.";
  }
  if (err?.name === "NotFoundError") {
    return "No microphone was found. Plug one in and try again.";
  }
  return `The microphone didn't start: ${err?.message || err}`;
}

const MIC_TITLE = "Dictate: click, speak, click again. The text lands in the box (Ctrl+Shift+Space)";
const MIC_TITLE_HANDS_FREE = "Dictate: click and speak. Pouli sends it when you pause (Ctrl+Shift+Space)";

const handsFree = () => Services.prefs.getBoolPref(PREF_AUTO_SEND, true);
const micTitle = () => (handsFree() ? MIC_TITLE_HANDS_FREE : MIC_TITLE);

export function attachVoiceUI(api) {
  const { window: win, document: doc } = api;
  if (!api.inputArea || doc.getElementById("btn-mic")) {
    return;
  }

  const style = doc.createElement("style");
  style.textContent = CSS;
  doc.head.appendChild(style);

  // 🎤 inside the message box, just before Send
  const mic = doc.createElement("button");
  mic.type = "button";
  mic.id = "btn-mic";
  setIcon(mic, MIC_ICON);
  mic.title = micTitle();
  mic.setAttribute("aria-label", "Dictate");
  const input = api.inputArea.querySelector("textarea");
  const send = doc.getElementById("btn-send");
  api.inputArea.insertBefore(mic, send?.parentNode === api.inputArea ? send : input.nextSibling);
  const placeholder = input.placeholder;

  // 🎙 Spoken language. Choosing it beats guessing, especially with an accent.
  const langSel = doc.createElement("select");
  langSel.id = "voice-lang";
  langSel.title = "The language you dictate in. Auto guesses each time; choosing yours is more reliable.";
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
    mic.title = "Dictation isn't installed in this copy of Mov.";
  }

  let recording = null;
  let recordTimer = null;
  let working = false;
  let audio = null;
  // Hands-free: the pause detector while recording, and the pending send.
  let watch = null;
  let pendingSend = null;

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

  /** Show what the mic is doing in the box itself, not in the chat. */
  function setState(text) {
    input.placeholder = text || placeholder;
  }

  /** Put dictated text where the cursor is, with spaces around it as needed. */
  function insertText(text) {
    const value = input.value;
    const start = input.selectionStart ?? value.length;
    const end = input.selectionEnd ?? value.length;
    const left = value.slice(0, start);
    const right = value.slice(end);
    const pre = left && !/\s$/.test(left) ? " " : "";
    const post = right && !/^\s/.test(right) ? " " : "";
    input.value = left + pre + text + post + right;
    const pos = (left + pre + text).length;
    input.focus();
    input.setSelectionRange(pos, pos);
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  }

  async function startListening() {
    if (working || recording || mic.disabled) {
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
    cancelPendingSend();
    mic.classList.add("recording");
    setIcon(mic, STOP_ICON);
    mic.title = "Stop: the text goes into the box";
    if (handsFree()) {
      setState("🎙 Listening… just pause when you're done");
      watchForPause(recording.stream);
    } else {
      setState("🎙 Listening… click ⏹ when you're done");
    }
    recordTimer = win.setTimeout(stopListening, MAX_RECORD_MS);
    // Load the speech model while the user talks.
    PouliVoice.ensureRunning(win).catch(() => {});
  }

  async function stopListening() {
    if (!recording) {
      return;
    }
    win.clearTimeout(recordTimer);
    stopWatch();
    const rec = recording;
    recording = null;
    mic.classList.remove("recording");
    mic.classList.add("working");
    setIcon(mic, MIC_ICON);
    working = true;
    mic.disabled = true;
    setState("✍️ Writing it down…");
    try {
      const wav = await toWav16k(win, await rec.stop());
      console.log(`[PouliVoice] Recorded ${wav.seconds.toFixed(1)} s, loudness ${wav.rms.toFixed(4)}`);
      if (wav.seconds < 0.4 || wav.rms < SILENCE_RMS) {
        cue("error");
        api.showToast("I didn't hear anything. Click 🎤 and speak a little louder.");
        return;
      }
      await PouliVoice.ensureRunning(win);
      const heard = await hear(wav.blob);
      if (!heard.text) {
        cue("error");
        api.showToast("I didn't catch that. Click 🎤 and try again.");
        return;
      }
      cue("heard");
      const boxWasEmpty = !input.value.trim();
      insertText(heard.text);
      // Hands-free sends only what was just said. Dictating into text you're
      // already writing just adds to it.
      if (handsFree() && boxWasEmpty) {
        scheduleSend(heard);
      }
    } catch (err) {
      console.error("[PouliVoice] Dictation failed:", err);
      cue("error");
      api.showNotice(`Dictation failed: ${err?.message || err}`);
    } finally {
      working = false;
      mic.classList.remove("working");
      mic.disabled = !PouliVoice.isInstalled();
      mic.title = micTitle();
      setState("");
    }
  }

  /**
   * Hands-free: stop recording after a pause in speech, or when nothing is
   * said at all. Measures the room for the first moment, then treats clearly
   * louder sound as speech.
   */
  function watchForPause(stream) {
    if (!stream) {
      return;
    }
    let ctx;
    try {
      ctx = new win.AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      const started = Date.now();
      let noise = 0;
      let noiseFrames = 0;
      let speechFrames = 0;
      let lastSpeech = 0;
      const timer = win.setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) {
          sum += v * v;
        }
        const rms = Math.sqrt(sum / buf.length);
        const now = Date.now();
        // The first 300 ms: how loud the room is.
        if (now - started < 300) {
          noise += rms;
          noiseFrames++;
          return;
        }
        const floor = noiseFrames ? noise / noiseFrames : 0;
        if (rms >= Math.max(SPEECH_RMS, floor * SPEECH_OVER_NOISE)) {
          speechFrames++;
          lastSpeech = now;
        }
        // At least 0.3 s of speech before a pause can end it.
        const spoke = speechFrames >= 3;
        if ((spoke && now - lastSpeech >= END_SILENCE_MS) || (!spoke && now - started >= NO_SPEECH_MS)) {
          stopListening();
        }
      }, WATCH_EVERY_MS);
      watch = { ctx, timer };
    } catch (err) {
      // Without the detector, the ⏹ button and the time limit still work.
      console.warn("[PouliVoice] Pause detection unavailable:", err);
      ctx?.close().catch(() => {});
    }
  }

  function stopWatch() {
    if (watch) {
      win.clearInterval(watch.timer);
      watch.ctx.close().catch(() => {});
      watch = null;
    }
  }

  /** Hands-free: send the dictated text after a short moment, unless the user steps in. */
  function scheduleSend(heard) {
    cancelPendingSend();
    const text = input.value.trim();
    const sendBtn = doc.getElementById("btn-send");
    sendBtn?.style.setProperty("--pouli-send-grace", `${SEND_GRACE_MS}ms`);
    sendBtn?.classList.add("pouli-pending");
    const stop = () => cancelPendingSend();
    // Typing, clicking or tapping into the box means "let me edit".
    for (const type of ["keydown", "mousedown", "paste"]) {
      input.addEventListener(type, stop, { once: true });
    }
    const timer = win.setTimeout(() => {
      cancelPendingSend();
      if (input.value.trim() !== text) {
        return;
      }
      if (api.isBusy()) {
        api.showToast("Pouli is still answering. Your text is in the box.");
        return;
      }
      api.submit(text, { fromInput: true, voice: { language: heard.language } });
    }, SEND_GRACE_MS);
    pendingSend = { timer, sendBtn, stop };
  }

  function cancelPendingSend() {
    if (!pendingSend) {
      return;
    }
    const { timer, sendBtn, stop } = pendingSend;
    pendingSend = null;
    win.clearTimeout(timer);
    sendBtn?.classList.remove("pouli-pending");
    for (const type of ["keydown", "mousedown", "paste"]) {
      input.removeEventListener(type, stop);
    }
  }

  const cleanHeard = text => text.replace(/^[\[(].*[\])]$/, "").trim();

  /** Speech to text. Picks the language first (Auto), then transcribes in it. */
  async function hear(blob) {
    const signal = win.AbortSignal.timeout(90_000);
    let language = forcedLanguage();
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
    return { text: cleanHeard(res.text), language };
  }

  mic.addEventListener("click", () => (recording ? stopListening() : startListening()));

  // Ctrl+Shift+Space: start / stop dictating while the panel has focus.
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

  // Changing the setting while the panel is open updates the 🎤 tooltip.
  const prefObserver = () => {
    if (!recording && !working) {
      mic.title = micTitle();
    }
  };
  Services.prefs.addObserver(PREF_AUTO_SEND, prefObserver);

  win.addEventListener("unload", () => {
    Services.prefs.removeObserver(PREF_AUTO_SEND, prefObserver);
    cancelPendingSend();
    stopWatch();
    recording?.cancel();
    audio?.close().catch(() => {});
  });
}
