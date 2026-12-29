/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Pouli panel dictation: 🎤 turns speech into text in the message box. What's
// sent goes through the same Pouli as typing, browser actions included.
// Hands-free (pref browser.pouli.voice.autoSend, on by default): recording
// stops by itself when you pause, and the text is sent after a short moment
// in which typing or clicking the box keeps it there to edit. Off: click ⏹,
// check the text, press Send.
// 🗣 Talk mode: a spoken conversation. Each answer is written in the chat and
// spoken by Pouli Talk (English, Turkish, Arabic, Greek), then Pouli listens again. The mic is
// off while Pouli speaks, so it doesn't hear itself; Esc or 🎤 cuts it short.
// 🎙 sets the spoken language, English unless the user picks another. Guessing
// it ("auto") was too often wrong with an accent (Dec 29: Greek "Ποια είσαι;"
// heard as Arabic), so it isn't in the menu; the pref can still be set by hand.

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
// Talk mode is a conversation: people pause to think, and take a moment to
// start. Longer pause before "done", longer wait before giving up.
const TALK_END_SILENCE_MS = 1500;
const TALK_NO_SPEECH_MS = 12000;
// Talk mode: a sentence that stops on one of these ("…and search for")
// wasn't finished. Pouli keeps listening and joins the two parts.
const UNFINISHED =
  /(?:[,…]|\b(?:and|or|but|to|for|of|the|a|an|with|about|from|into|because))\s*[.,…]*$/i;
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
// The code of the language the user speaks to Pouli ("auto": see the top).
const PREF_LANG = "browser.pouli.voice.language";
// The language of the last recording, kept between sessions.
const PREF_LAST = "browser.pouli.voice.lastLanguage";
const VOICE_LANGS = { en: "English", tr: "Türkçe", ar: "العربية", el: "Ελληνικά" };
// How much more likely than the last language another one must be to replace
// it. Whisper alone isn't enough for accents. Arabic needs the most, because
// accented Turkish is mistaken for it. Dec 10, Isa's voice on the RTX 3050:
// Turkish "geri dön" got ar 0.80 / tr 0.06, real Arabic "افتح موقع ويكيبيديا"
// got ar 0.73 / tr 0.01. ×20 turns the first into Turkish and keeps the second
// Arabic. ×20 for every language was too much: Dec 22, tr 0.40 / ar 0.03 after
// a wrong Arabic guess stayed Arabic.
const SWITCH_TO_ARABIC = 20;
const SWITCH = 4;
// …but this much certainty settles it, whatever was spoken last. Dec 22, Isa:
// Greek at el 0.78 / en 0.08 after an English turn was still heard as English.
// Not for Arabic (see above).
const CLEAR_ODDS = 0.6;
// Turkish is also taken for its relatives (Dec 22: Kazakh 0.83, Turkish 0.01).
// Mov speaks none of these, so their odds count for Turkish.
const TURKISH_RELATIVES = ["az", "kk", "uz", "tk", "tt", "ba"];
// Whisper thinks it's a language Mov doesn't speak, and gives none of the four
// better odds than this: the pick is a guess, so the user is told. (Dec 22,
// Isa speaking Greek in Auto: "fr 0.23" with el 0.01, heard as English.)
const UNSURE_ODDS = 0.25;
// Auto: Whisper's odds are only trusted when they are this high. Otherwise the
// sentence is written down in all four languages and the best fit wins. Dec 22,
// Isa: Turkish "Merhaba Pouli Mou, nasılsın?" got ar 0.52 / tr 0.02, while the
// Turkish text fits far better than the Arabic one. On 19 clips of his voice
// this got 15 right, against 9-15 for the odds alone, and unlike them it
// doesn't depend on (or get stuck in) the language spoken last.
const TRUSTED_ODDS = 0.8;
const TRUSTED_ODDS_ARABIC = 0.9; // accented Turkish gets up to 0.8 Arabic
// How much Whisper's odds still count next to the fit.
const ODDS_WEIGHT = 0.03;
// …and how much a sentence gains when it sounds like a phrase Pouli knows.
const KNOWN_PHRASE_BONUS = 0.3;
// A best fit below this is little more than a guess, so the user is told.
const POOR_FIT = -1;
// Four more passes take ~1.3 s on a graphics card. Where detection alone takes
// longer than this, the odds have to do.
const SLOW_DETECTION_MS = 2500;
// What Whisper writes for noise or the wrong language: subtitle credits.
const CAPTION_GHOST =
  /AUTHORWAVE|نانسي قنقر|اشتركوا في القناة|^\s*(?:[iİ]zlediğiniz için teşekkür|altyazı m\.?k|thanks for watching|thank you for watching)/i;
// Before the first recording, the app's own language gets a small edge.
const UI_EDGE = 3;
// Whisper's starting prompt: browser words it should expect. Round 3: with
// the language set, this took Isa's own voice from 7/13 to 10/13 commands.
const WHISPER_PROMPT = {
  en: "Hi, Pouli Mou. Voice commands for the Mov browser: summarize this page, summarize the page, open a new tab, close this tab, go to the third tab, go back, scroll down, zoom in, search for, Wikipedia, YouTube, sign in, read this page aloud.",
  tr: "Merhaba, Pouli Mou. Mov tarayıcısı için sesli komutlar: yeni sekme aç, bu sekmeyi kapat, üçüncü sekmeye geç, geri dön, aşağı kaydır, yakınlaştır, ara, Vikipedi, YouTube, bu sayfayı özetle.",
  // Syrian first, then formal Arabic: whatever the hint is written in, Whisper leans to.
  ar: "مرحبا بولي مو، كيفك؟ شو أخبارك؟ فتاح ويكيبيديا، فتحلي يوتيوب، سكّر هالتاب، دوّر على، رجاع لورا، نزّل لتحت، لخّصلي هالصفحة. لخّص هذه الصفحة، افتح تبويبًا جديدًا، أغلق هذا التبويب، انتقل إلى التبويب الثالث، ارجع، مرّر للأسفل، كبّر الصفحة، ابحث عن، ويكيبيديا، يوتيوب، اقرأ هذه الصفحة بصوت عالٍ.",
  // "Πουλί μου" was heard as "πολύ μου" (very much mine) without its name here.
  el: "Γεια σου, Πουλί μου. Φωνητικές εντολές για το Mov: άνοιξε τη Βικιπαίδεια, άνοιξε το YouTube, αναζήτησε, ψάξε για, συνόψισε αυτή τη σελίδα, άνοιξε νέα καρτέλα, κλείσε αυτή την καρτέλα, πήγαινε στην τρίτη καρτέλα, πήγαινε πίσω, κύλισε κάτω, μεγέθυνση, διάβασε τη σελίδα.",
  auto: "Mov browser: summarize this page, sayfayı özetle, tab, sekme, تبويب, καρτέλα, Wikipedia, Vikipedi, ويكيبيديا, Βικιπαίδεια, YouTube.",
};

/** The chosen language, English if there is none; "" only for the hidden "auto". */
function forcedLanguage() {
  const v = Services.prefs.getStringPref(PREF_LANG, "");
  if (v === "auto") {
    return "";
  }
  return v in VOICE_LANGS ? v : "en";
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

/** Whisper's odds for Mov's four languages. */
function fourOdds(probs) {
  const p = code => Number(probs?.[code]) || 0;
  const odds = Object.fromEntries(Object.keys(VOICE_LANGS).map(code => [code, p(code)]));
  odds.tr += TURKISH_RELATIVES.reduce((sum, code) => sum + p(code), 0);
  return odds;
}

/** Pick one of the four from Whisper's odds, nudged by what we already know. */
export function pickLanguage(probs, last = "", ui = "") {
  const odds = fourOdds(probs);
  const codes = Object.keys(odds);
  const clear = codes.find(c => c !== "ar" && odds[c] >= CLEAR_ODDS);
  if (clear) {
    return clear;
  }
  // Next to nothing to go on: the conversation most likely continues as it was.
  if (last && codes.every(c => odds[c] < UNSURE_ODDS)) {
    return last;
  }
  let best = "";
  let bestScore = 0;
  for (const code of codes) {
    let score = odds[code];
    if (last && code !== last) {
      score /= code === "ar" ? SWITCH_TO_ARABIC : SWITCH;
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

/** The language Whisper is sure about, or "". */
export function trustedLanguage(probs) {
  const odds = fourOdds(probs);
  return Object.keys(odds).find(c => odds[c] >= (c === "ar" ? TRUSTED_ODDS_ARABIC : TRUSTED_ODDS)) || "";
}

/** The same few words over and over: Whisper lost the thread. */
function isLoop(text) {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").split(/\s+/).filter(Boolean);
  return words.length >= 5 && new Set(words).size < words.length / 2;
}

/** Words someone may have said, not a subtitle credit or a loop. */
const isSpeech = text => !!text && !CAPTION_GHOST.test(text) && !isLoop(text);

/**
 * Of one sentence written down in several languages, the version that fits the
 * sound best. `takes`: [{ language, text, fit }]. Null if none is usable.
 */
export function bestTake(takes, probs) {
  const odds = fourOdds(probs);
  let best = null;
  for (const take of takes) {
    if (!Number.isFinite(take.fit) || !isSpeech(take.text)) {
      continue;
    }
    const score =
      take.fit +
      ODDS_WEIGHT * Math.log((odds[take.language] || 0) + 0.001) +
      (knownPhrase(take.text, take.language) ? KNOWN_PHRASE_BONUS : 0);
    if (!best || score > best.score) {
      best = { ...take, score };
    }
  }
  return best;
}

// ── Garbled commands ────────────────────────────────────────────────
// With an accent, or from someone still learning the language, Whisper often
// writes the right sounds in the wrong letters: Isa's "Άνοιξε τη Βικιπαίδεια"
// came out as "ανεξίτη τη κουικιπίδια" (Dec 23). When the fit is poor, the text
// is compared by sound with the things people say to Pouli most.
const PHRASES = {
  en: [
    "Open Wikipedia", "Open YouTube", "Open Google", "Open a new tab", "Close this tab", "Summarize this page",
    "Go to the first tab", "Go to the second tab", "Go to the third tab", "Go back", "Scroll down", "Scroll up",
    "Zoom in", "Zoom out", "Hi Pouli Mou, how are you?", "Hello, how are you?",
  ],
  tr: [
    "Vikipedi'yi aç", "Wikipedia'yı aç", "YouTube'u aç", "Google'ı aç", "Yeni sekme aç", "Bu sekmeyi kapat",
    "Bu sayfayı özetle", "Birinci sekmeye geç", "İkinci sekmeye geç", "Üçüncü sekmeye geç", "Geri dön",
    "Merhaba, kimsin?", "Günaydın, nasılsın?", "Saat kaç?", "Aşağı kaydır", "Yukarı kaydır", "Yakınlaştır", "Uzaklaştır", "Merhaba Pouli Mou, nasılsın?", "Merhaba, nasılsın?",
  ],
  ar: [
    "افتح ويكيبيديا", "افتح موقع ويكيبيديا", "افتح يوتيوب", "افتح تبويبًا جديدًا", "أغلق هذا التبويب", "لخّص هذه الصفحة",
    "انتقل إلى التبويب الثالث", "ارجع إلى الخلف", "مرّر للأسفل", "مرّر للأعلى", "كبّر الصفحة", "مرحبا بولي مو، كيف حالك؟",
    // Syrian, with the formal Arabic that the small model understands best.
    ["فتاح ويكيبيديا", "افتح ويكيبيديا"], ["فتحلي ويكيبيديا", "افتح ويكيبيديا"], ["فتاح يوتيوب", "افتح يوتيوب"],
    ["فتحلي يوتيوب", "افتح يوتيوب"], ["فتاح تاب جديد", "افتح تبويبًا جديدًا"], ["فتحلي تاب جديدة", "افتح تبويبًا جديدًا"],
    ["سكر هالتاب", "أغلق هذا التبويب"], ["سكر هي الصفحة", "أغلق هذا التبويب"], ["لخصلي هالصفحة", "لخّص هذه الصفحة"],
    ["لخصلي هي الصفحة", "لخّص هذه الصفحة"], ["رجاع لورا", "ارجع إلى الخلف"], ["نزل لتحت", "مرّر للأسفل"],
    ["طلاع لفوق", "مرّر للأعلى"], ["كبر الصفحة", "كبّر الصفحة"],
    "مرحبا، مين إنت؟", "مرحبا، كيفك؟", "شو أخبارك؟", "شو سعر صرف الليرة السورية؟", "شو سعر الدولار اليوم؟", "قديش الساعة؟",
  ],
  el: [
    "Άνοιξε τη Βικιπαίδεια", "Άνοιξε το YouTube", "Άνοιξε το Google", "Άνοιξε νέα καρτέλα", "Κλείσε αυτή την καρτέλα",
    "Συνόψισε αυτή τη σελίδα", "Πήγαινε στην πρώτη καρτέλα", "Πήγαινε στη δεύτερη καρτέλα",
    "Πήγαινε στην τρίτη καρτέλα", "Πήγαινε πίσω", "Κύλισε κάτω", "Κύλισε πάνω", "Μεγέθυνση", "Σμίκρυνση",
    "Καλημέρα, πώς είσαι;", "Καλησπέρα, πώς είσαι;", "Ποια είσαι;", "Τι ώρα είναι;",
    "Καλημέρα, τι κάνεις;", "Καλησπέρα, τι κάνεις;", "Γεια σου, ποια είσαι;", "Πώς σε λένε;",
    "Γεια σου Πουλί μου, τι κάνεις;", "Γεια σου, τι κάνεις;", "Γεια, πώς είσαι;", "Μιλάω ελληνικά",
  ],
};
// Closing the wrong tab is worse than asking again.
const RISKY_PHRASE = /^(?:Close|Bu sekmeyi kapat|أغلق|Κλείσε)/;
// A fit below this gets the comparison; below UNCLEAR_FIT, a sentence that
// matches nothing is not worth answering: Pouli asks to hear it again.
const DOUBTFUL_FIT = -0.45;
const UNCLEAR_FIT = -0.7;
const SAME_SOUND = 0.7;
const SAME_SOUND_RISKY = 0.85;

const GREEK_PAIRS = [
  [/ου/g, "u"], [/αι/g, "e"], [/[εου]ι/g, "i"], [/([αε])υ/g, "$1v"], [/μπ/g, "b"], [/ντ/g, "d"], [/γ[κγ]/g, "g"],
];
const LETTERS = Object.fromEntries(
  [
    ["αβγδεζηθικλμνοπρσςτυφχω", "avgdezitiklmnoprsstifho"],
    ["ıöüşçğ", "iousc-"],
    ["ابتثجحخدذرزسشصضطظعغفقكلمنهويىةپچگڤآأإؤئء", "abttjhhddrzsssdtz-gfkklmnhuyaabcgvaaauy-"],
  ].flatMap(([from, to]) => [...from].map((c, i) => [c, to[i] === "-" ? "" : to[i]]))
);

/** Roughly how a text sounds, in Latin letters: "Βικιπαίδεια" → "vikipedia". */
function soundOf(text) {
  // Marks off, except the Turkish letters that LETTERS knows.
  let s = String(text).toLowerCase().replace(/i̇/g, "i").replace(/[^ıöüşçğ\s]/gu, c => c.normalize("NFD").replace(/\p{M}/gu, ""));
  s = s.replace(/\p{M}/gu, "");
  for (const [from, to] of GREEK_PAIRS) {
    s = s.replace(from, to);
  }
  s = s.replace(/ξ/g, "ks").replace(/ψ/g, "ps").replace(/x/g, "ks").replace(/w/g, "v").replace(/ph/g, "f").replace(/q/g, "k");
  s = [...s].map(c => LETTERS[c] ?? c).join("");
  return s.replace(/[^a-z]/g, "").replace(/(.)\1+/g, "$1");
}

const CLOSE_SOUNDS = ["aeiouy", "bpvf", "dt", "gkh", "sz", "cjs", "uv"];

/** 0 to 1: how alike two texts sound. */
export function soundAlike(a, b) {
  const x = soundOf(a);
  const y = soundOf(b);
  if (!x || !y) {
    return 0;
  }
  let row = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const next = [i];
    for (let j = 1; j <= y.length; j++) {
      const p = x[i - 1];
      const q = y[j - 1];
      const swap = p === q ? 0 : CLOSE_SOUNDS.some(set => set.includes(p) && set.includes(q)) ? 0.4 : 1;
      next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + swap));
    }
    row = next;
  }
  return 1 - row[y.length] / Math.max(x.length, y.length);
}

// First and last words of the phrases: that's where the verb is ("Κλείσε το
// YouTube", "YouTube'u kapat").
const edgeSounds = text => {
  const words = String(text).trim().split(/\s+/).map(soundOf).filter(Boolean);
  return [words[0], words.at(-1)];
};

/** The known phrase a doubtful text most likely stands for: { phrase, likeness }, or null. */
export function knownPhrase(text, language) {
  // [how it's said, what it means], the same thing for most phrases.
  const phrases = (PHRASES[language] ?? []).map(p => (Array.isArray(p) ? p : [p, p]));
  const edges = new Set(phrases.flatMap(([spoken]) => edgeSounds(spoken)));
  const clearWords = edgeSounds(text).filter(w => edges.has(w));
  let best = null;
  for (const [spoken, phrase] of phrases) {
    // A command word that came through clearly can't stand for another one.
    if (!clearWords.every(w => soundOf(spoken).includes(w))) {
      continue;
    }
    const likeness = soundAlike(text, spoken);
    if (likeness >= (RISKY_PHRASE.test(phrase) ? SAME_SOUND_RISKY : SAME_SOUND) && likeness > (best?.likeness ?? 0)) {
      best = { phrase, likeness };
    }
  }
  return best;
}

/** Is the language pickLanguage() returns little more than a guess? */
export function isUnsureLanguage({ language = "", probs = {} } = {}) {
  return !(language in VOICE_LANGS) && Object.values(fourOdds(probs)).every(p => p < UNSURE_ODDS);
}

const CSS = `
#btn-mic, #btn-talk {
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
#btn-mic svg, #btn-talk svg {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
#btn-mic:hover, #btn-talk:hover { color: var(--pouli-text); background: var(--pouli-surface-hover); }
#btn-talk:focus-visible { outline: 2px solid var(--pouli-accent); outline-offset: -2px; }
#btn-talk.on { background: var(--pouli-accent); color: #fff; }
#btn-talk.on:hover { background: var(--pouli-accent); color: #fff; opacity: 0.85; }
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
// Speech bubble with sound bars: Talk mode.
const TALK_ICON = ["M21 12a8 8 0 0 1-11.6 7.1L4 20l1.1-4.6A8 8 0 1 1 21 12z", "M9 10.5v3M12 9v6M15 10.5v3"];
const TALK_TITLE = "Talk mode: speak with Pouli, and it answers out loud";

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
  langSel.title = "The language you speak to Pouli. Pouli only listens in this one.";
  for (const [code, label] of Object.entries(VOICE_LANGS)) {
    const opt = doc.createElement("option");
    opt.value = code;
    opt.textContent = `🎙 ${label}`;
    langSel.appendChild(opt);
  }
  langSel.value = forcedLanguage() || "en";
  langSel.addEventListener("change", () => {
    Services.prefs.setStringPref(PREF_LANG, langSel.value);
    switchTalkLanguage();
  });
  api.quickActions?.appendChild(langSel);

  if (!PouliVoice.isInstalled()) {
    mic.disabled = true;
    mic.title = "Dictation isn't installed in this copy of Mov.";
  }

  // 🗣 Talk mode, when both dictation and Pouli Talk are installed.
  let talkOn = false;
  // Talk mode: the first part of a sentence cut by a pause, and its language.
  let carry = "";
  let carryLanguage = "";
  // Talk mode: counts language changes, so words heard in the old one are dropped.
  let languageSwitches = 0;
  // Talk mode: done once the language model has made room for Whisper.
  let gpuReady = Promise.resolve();
  // Talk mode: how many times in a row Pouli asked to hear it again.
  let askedAgain = 0;
  let talkBtn = null;
  if (PouliVoice.isInstalled() && api.talk?.isInstalled?.()) {
    talkBtn = doc.createElement("button");
    talkBtn.type = "button";
    talkBtn.id = "btn-talk";
    setIcon(talkBtn, TALK_ICON);
    talkBtn.title = TALK_TITLE;
    talkBtn.setAttribute("aria-label", "Talk mode");
    talkBtn.setAttribute("aria-pressed", "false");
    api.inputArea.insertBefore(talkBtn, mic);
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

  async function startListening({ quiet = false } = {}) {
    if (working || recording || mic.disabled) {
      return;
    }
    if (!quiet) {
      cue("listen");
    }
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
    if (talkOn) {
      setState(carry ? `🗣 “${carry.slice(-40)}” … go on` : "🗣 Listening… (Talk mode)");
      watchForPause(recording.stream);
    } else if (handsFree()) {
      setState("🎙 Listening… just pause when you're done");
      watchForPause(recording.stream);
    } else {
      setState("🎙 Listening… click ⏹ when you're done");
    }
    recordTimer = win.setTimeout(stopListening, MAX_RECORD_MS);
    // Load the speech model while the user talks.
    gpuReady.then(() => PouliVoice.ensureRunning(win, forcedLanguage())).catch(() => {});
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
    let toTalk = null;
    let goOn = false; // Talk mode: listen for the rest of the sentence
    const switchesBefore = languageSwitches;
    const switched = () => talkOn && languageSwitches !== switchesBefore;
    try {
      const wav = await toWav16k(win, await rec.stop());
      console.log(`[PouliVoice] Recorded ${wav.seconds.toFixed(1)} s, loudness ${wav.rms.toFixed(4)}`);
      if (switched()) {
        goOn = true;
        return;
      }
      if (wav.seconds < 0.4 || wav.rms < SILENCE_RMS) {
        if (talkOn && carry) {
          // Nothing more came: send what was said so far.
          toTalk = { text: carry, language: carryLanguage };
          carry = "";
          return;
        }
        cue("error");
        if (talkOn) {
          talkOff("Talk mode paused: I didn't hear anything. Click 🗣 to talk again.");
        } else {
          api.showToast("I didn't hear anything. Click 🎤 and speak a little louder.");
        }
        return;
      }
      await gpuReady;
      await PouliVoice.ensureRunning(win, forcedLanguage());
      const heard = await hear(wav.blob);
      if (switched()) {
        goOn = true; // another language was picked meanwhile: listen again in that one
        return;
      }
      if (!heard.text) {
        cue("error");
        if (talkOn) {
          talkOff("Talk mode paused: I didn't catch that. Click 🗣 to talk again.");
        } else {
          api.showToast("I didn't catch that. Click 🎤 and try again.");
        }
        return;
      }
      if (talkOn) {
        const text = carry ? `${carry} ${heard.text}` : heard.text;
        if (!carry && UNFINISHED.test(heard.text)) {
          // A pause mid-sentence ("…and search for"): keep listening.
          carry = text;
          carryLanguage = heard.language;
          goOn = true;
          return;
        }
        // Twice at most: after that, Pouli makes the best of it.
        const unclear = heard.unclear && !carry && askedAgain < 2;
        askedAgain = unclear ? askedAgain + 1 : 0;
        cue(unclear ? "error" : "heard");
        carry = "";
        toTalk = { text, language: heard.language, unclear }; // answered out loud, not put in the box
        return;
      }
      cue("heard");
      const boxWasEmpty = !input.value.trim();
      insertText(heard.text);
      // Hands-free sends only what was just said. Dictating into text you're
      // already writing just adds to it.
      if (heard.unclear) {
        api.showToast("I'm not sure I heard that right. Check the text before you send it.");
      } else if (handsFree() && boxWasEmpty) {
        scheduleSend(heard);
      }
    } catch (err) {
      console.error("[PouliVoice] Dictation failed:", err);
      cue("error");
      api.showNotice(`Dictation failed: ${err?.message || err}`);
      talkOff();
    } finally {
      working = false;
      mic.classList.remove("working");
      mic.disabled = !PouliVoice.isInstalled();
      mic.title = micTitle();
      setState("");
      if (toTalk) {
        runTalk(toTalk);
      } else if (goOn && talkOn) {
        startListening({ quiet: !switched() });
      }
    }
  }

  // ── Talk mode ──
  function talkStart() {
    if (talkOn || !talkBtn) {
      return;
    }
    talkOn = true;
    talkBtn.classList.add("on");
    talkBtn.setAttribute("aria-pressed", "true");
    talkBtn.title = "Talk mode is on: click to end it. Esc stops Pouli speaking.";
    api.showToast("Talk mode: just speak. Pouli answers out loud.");
    gpuReady = Promise.resolve(api.talk.prepare?.()).catch(err => {
      console.warn("[PouliVoice] Couldn't make room on the graphics card:", err);
    });
    listenNext();
  }

  /** Throw away the recording in progress. */
  function dropRecording() {
    if (!recording) {
      return;
    }
    win.clearTimeout(recordTimer);
    stopWatch();
    const rec = recording;
    recording = null;
    rec.cancel();
    mic.classList.remove("recording");
    setIcon(mic, MIC_ICON);
    mic.title = micTitle();
    setState("");
  }

  /**
   * Another language picked in Talk mode: it's the user's turn, now. Whatever
   * was being heard, written or spoken in the old language is dropped, and
   * Pouli listens again in the new one.
   */
  function switchTalkLanguage() {
    if (!talkOn) {
      return; // dictation reads the choice when the recording ends
    }
    languageSwitches++;
    carry = "";
    if (recording) {
      dropRecording();
      startListening();
    } else if (!working) {
      api.talk.interrupt(); // runTalk then listens again
    } // else: stopListening sees the change and listens again
  }

  function talkOff(message = "") {
    if (!talkOn) {
      return;
    }
    talkOn = false;
    carry = "";
    talkBtn.classList.remove("on");
    talkBtn.setAttribute("aria-pressed", "false");
    talkBtn.title = TALK_TITLE;
    api.talk.stop();
    api.talk.release?.();
    dropRecording();
    if (message) {
      api.showToast(message);
    }
  }

  /** Listen again, once Pouli is free. */
  function listenNext() {
    if (!talkOn || recording || working) {
      return;
    }
    if (api.isBusy()) {
      win.setTimeout(listenNext, 500);
      return;
    }
    startListening();
  }

  /** Talk mode: answer what was said (written and spoken), then listen again. */
  async function runTalk(heard) {
    if (!talkOn) {
      return;
    }
    let outcome;
    try {
      outcome =
        heard.unclear && api.talk.askAgain
          ? await api.talk.askAgain(heard.text, heard.language)
          : await api.talk.run(heard.text, heard.language);
    } catch (err) {
      console.error("[PouliVoice] Talk mode failed:", err);
      outcome = "error";
    }
    if (!talkOn) {
      return;
    }
    if (outcome === "error") {
      talkOff("Talk mode stopped after an error.");
      return;
    }
    listenNext();
  }

  talkBtn?.addEventListener("click", () => (talkOn ? talkOff() : talkStart()));

  // Pouli talks in one window at a time. When it starts talking in another
  // window, Talk mode here stops: it would hear that voice and take it for
  // the user.
  try {
    const { onVoiceTaken } = ChromeUtils.importESModule("chrome://browser/content/pouli/PouliTalk.sys.mjs");
    const forget = onVoiceTaken(speakingWin => {
      if (speakingWin !== win && talkOn) {
        talkOff("Pouli is talking in another window, so Talk mode stopped here.");
      }
    });
    win.addEventListener("unload", forget, { once: true });
  } catch (err) {
    console.error("[PouliVoice] Couldn't watch Pouli Talk:", err);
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
        const endSilence = talkOn ? TALK_END_SILENCE_MS : END_SILENCE_MS;
        const noSpeech = talkOn ? TALK_NO_SPEECH_MS : NO_SPEECH_MS;
        if ((spoke && now - lastSpeech >= endSilence) || (!spoke && now - started >= noSpeech)) {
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
    let guess = false;
    let res = null;
    if (!language) {
      const tDet = Date.now();
      const det = await PouliVoice.detectLanguage(blob, { win, signal });
      const detMs = Date.now() - tDet;
      language = trustedLanguage(det.probs);
      let how = "sure";
      if (!language && detMs < SLOW_DETECTION_MS) {
        const takes = [];
        for (const code of Object.keys(VOICE_LANGS)) {
          const take = await PouliVoice.transcribe(blob, {
            win,
            language: code,
            prompt: WHISPER_PROMPT[code] || "",
            signal,
            once: true,
          });
          takes.push({ language: code, text: cleanHeard(take.text), fit: take.fit });
        }
        res = bestTake(takes, det.probs);
        how = `best fit: ${takes.map(t => `${t.language} ${t.fit?.toFixed(2) ?? "?"}`).join(", ")}`;
        if (res) {
          language = res.language;
          guess = res.fit < POOR_FIT;
        } else if (takes.some(t => Number.isFinite(t.fit))) {
          return { text: "", language: "" }; // only noise: nothing was said
        }
      }
      if (!language) {
        language = pickLanguage(det.probs, lastLanguage(), uiLanguage());
        guess = isUnsureLanguage(det);
        how = "odds only";
      }
      if (guess) {
        api.showToast(
          `I wasn't sure which language that was, so I heard it as ${VOICE_LANGS[language]}. If that's wrong, choose yours in the 🎙 menu.`
        );
      }
      const odds = Object.keys(VOICE_LANGS)
        .map(c => `${c} ${(Number(det.probs[c]) || 0).toFixed(2)}`)
        .join(", ");
      console.log(
        `[PouliVoice] Language: ${language} (${how}; odds: ${odds}; ${((Date.now() - tDet) / 1000).toFixed(1)} s)`
      );
    }
    if (!res) {
      const tStt = Date.now();
      res = await PouliVoice.transcribe(blob, {
        win,
        language,
        prompt: WHISPER_PROMPT[language] || "",
        signal,
        ownModel: !!forcedLanguage(),
      });
      // The hint helps with commands but can bend other sentences. When the
      // fit is poor, see what Whisper hears without it (Dec 24: "محبا، ميني،
      // ته" with the hint, "محبا مين انت" without).
      if (Number.isFinite(res.fit) && (res.fit < DOUBTFUL_FIT || !isSpeech(res.text))) {
        const plain = await PouliVoice.transcribe(blob, {
          win,
          language,
          signal,
          ownModel: !!forcedLanguage(),
          once: true,
        });
        const better =
          !isSpeech(res.text) || (plain.fit > res.fit + 0.15 && !knownPhrase(cleanHeard(res.text), language));
        if (better && isSpeech(plain.text) && Number.isFinite(plain.fit)) {
          res = plain;
        }
        if (!isSpeech(res.text)) {
          return { text: "", language }; // only noise: nothing was said
        }
      }
      // Not what was said: the console can end up in bug reports.
      console.log(
        `[PouliVoice] Heard ${String(res.text || "").length} characters (${language}, ${((Date.now() - tStt) / 1000).toFixed(1)} s)`
      );
    }
    // A guess must not steer the next sentences.
    if (!guess) {
      Services.prefs.setStringPref(PREF_LAST, language);
    }
    let text = cleanHeard(res.text);
    let unclear = false;
    if (text && Number.isFinite(res.fit) && res.fit < DOUBTFUL_FIT) {
      const known = knownPhrase(text, language);
      if (known) {
        text = known.phrase;
      } else {
        unclear = res.fit < UNCLEAR_FIT;
      }
      console.log(
        `[PouliVoice] Doubtful (fit ${res.fit.toFixed(2)}): ` +
          (known ? `sounds like a known phrase (${known.likeness.toFixed(2)})` : unclear ? "unclear" : "kept as heard")
      );
    }
    return { text, language, unclear };
  }

  mic.addEventListener("click", () => {
    if (recording) {
      stopListening();
    } else if (talkOn && api.talk.isSpeaking()) {
      api.talk.stop(); // cut Pouli short; Talk mode then listens
    } else {
      startListening();
    }
  });

  // Esc in Talk mode: stop Pouli speaking (then it listens), or end Talk
  // mode while it is listening.
  doc.addEventListener("keydown", e => {
    if (e.key !== "Escape" || !talkOn) {
      return;
    }
    e.preventDefault();
    if (api.talk.isSpeaking()) {
      api.talk.stop();
    } else if (recording) {
      talkOff();
    }
  });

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
    talkOff();
    cancelPendingSend();
    stopWatch();
    recording?.cancel();
    audio?.close().catch(() => {});
  });
}
