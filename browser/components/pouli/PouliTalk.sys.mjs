/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Pouli Talk: Pouli Mou's voice, in English, Turkish, Arabic and Greek.
//
// Speech comes from Supertonic 3 (Supertone Inc.; code MIT, weights
// OpenRAIL-M, see about:license) run by pouli-talk.exe, our own small helper
// on top of sherpa-onnx (Apache 2.0). Mov talks to it through the process's
// pipes (Subprocess), never a network port, so no web page can reach it. It
// starts on first use, stops after IDLE_MS without use, and exits by itself
// if Mov goes away (its input pipe closes).
//
// Supertonic reads text directly (no pronunciation dictionary). Mov still
// prepares it: markdown, code and links are left out, English numbers and
// money become words (it stumbles on "$4.99"), and a few homographs it gets
// wrong are respelled ("his legacy lives on" → "livs").
//
// Shipped as chrome://browser/content/pouli/PouliTalk.sys.mjs; every window
// gets the same module instance, so there is one helper per Mov.

import { PouliEdition } from "resource:///modules/PouliEdition.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  Subprocess: "resource://gre/modules/Subprocess.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
});

export const PREF_VOICE = "browser.pouli.talk.voice";
export const PREF_SPEED = "browser.pouli.talk.speed"; // "0.85" … "1.3"

// Folder of the sherpa-onnx-supertonic-3-tts-int8 package, next to the
// other Pouli models.
const MODEL_DIR = "supertonic-3-int8";
const MODEL_FILES = [
  "duration_predictor.int8.onnx",
  "text_encoder.int8.onnx",
  "vector_estimator.int8.onnx",
  "vocoder.int8.onnx",
  "tts.json",
  "unicode_indexer.bin",
  "voice.bin",
];
// Gives the helper's memory back when Pouli hasn't spoken for a while.
const IDLE_MS = 2 * 60 * 1000;
const START_TIMEOUT_MS = 60_000;
// Longest piece sent at once; longer sentences are cut at commas or spaces.
// (Supertonic itself works in chunks of up to 300 characters.)
const MAX_CHUNK = 290;
const MAGIC = 0x4b4c5450; // "PTLK"
const T_READY = 1;
const T_AUDIO = 2;
const T_ERROR = 3;
// Largest frame accepted: ~6 minutes of 44.1 kHz audio. Anything bigger means
// the stream is out of step.
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
// A request the helper doesn't answer in this time is given up (and the
// helper restarted on the next one).
const REQUEST_TIMEOUT_MS = 60_000;

// Supertonic 3's ten preset voices, in voice.bin's order.
export const VOICES = [
  { key: "F1", id: 0, label: "F1", gender: "female" },
  { key: "F2", id: 1, label: "F2", gender: "female" },
  { key: "F3", id: 2, label: "F3", gender: "female" },
  { key: "F4", id: 3, label: "F4", gender: "female" },
  { key: "F5", id: 4, label: "F5", gender: "female" },
  { key: "M1", id: 5, label: "M1", gender: "male" },
  { key: "M2", id: 6, label: "M2", gender: "male" },
  { key: "M3", id: 7, label: "M3", gender: "male" },
  { key: "M4", id: 8, label: "M4", gender: "male" },
  { key: "M5", id: 9, label: "M5", gender: "male" },
];
export const DEFAULT_VOICE = "F2";

export function currentVoice() {
  const key = Services.prefs.getStringPref(PREF_VOICE, DEFAULT_VOICE);
  return VOICES.find(v => v.key === key) ?? VOICES.find(v => v.key === DEFAULT_VOICE);
}

export function currentSpeed() {
  const speed = parseFloat(Services.prefs.getStringPref(PREF_SPEED, "1"));
  return Number.isFinite(speed) ? Math.min(1.5, Math.max(0.7, speed)) : 1;
}

// The languages Pouli Talk speaks (Supertonic has more; these are Mov's).
export const SPEECH_LANGUAGES = ["en", "tr", "ar", "el"];

/** Shown when a reply is in another language. */
export const UNSUPPORTED_LANGUAGE =
  "Pouli Talk speaks English, Turkish, Arabic and Greek, so this answer stays as text.";

// ── Text preparation (pure functions; no Gecko APIs) ────────────────

const EN_COMMON = new Set(
  ("the a an and or but if of to in on at by for with from about as is are was were be been " +
    "it its this that these those there here you your i me my we our they them their he she " +
    "his her not no yes can could will would should do does did have has had what which who " +
    "when where why how all any some more most very just also so than then into out up down " +
    "one two new like use page click open").split(" ")
);

/** Share of a text's letters written in one script (0…1). */
function scriptShare(text, re) {
  const letters = (text.match(/\p{L}/gu) || []).length;
  return letters ? (text.match(re) || []).length / letters : 0;
}
const GREEK = /[\u0370-\u03FF\u1F00-\u1FFF]/g;
const ARABIC = /[\u0600-\u06FF\u0750-\u077F]/g;
const OTHER_SCRIPTS = /[\u0400-\u04FF\u0590-\u05FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/g;

/** Formulas, links and code are left out when telling the language. */
function wordsOnly(text) {
  return String(text || "").replace(/\uE000[^\uE001]*\uE001/g, " ");
}

/**
 * Is this reply English? Other scripts (as most of the letters: a π or Δ in
 * a formula doesn't count) or Turkish letters say no; otherwise common
 * English words have to make up a fair share of the text.
 */
export function isEnglish(text) {
  const t = wordsOnly(text);
  if (scriptShare(t, GREEK) + scriptShare(t, ARABIC) + scriptShare(t, OTHER_SCRIPTS) >= 0.3) {
    return false;
  }
  if (/[ğışĞİŞ]/.test(t)) {
    return false;
  }
  const words = (t.toLowerCase().match(/[a-zà-ÿ']+/g) || []).slice(0, 200);
  if (words.length < 4) {
    return true;
  }
  const common = words.filter(w => EN_COMMON.has(w)).length;
  return common / words.length >= 0.15;
}

const TR_COMMON = new Set(
  ("bir ve bu da de için ile ne çok ama gibi daha var yok olarak değil ben sen o biz siz onlar " +
    "mi mı mu mü şu her en kadar sonra önce nasıl neden evet hayır sayfa burada şimdi").split(" ")
);

/**
 * Which of SPEECH_LANGUAGES a reply is in, or null. Scripts settle Arabic and
 * Greek (when most letters are in them, not a lone π); Turkish letters or
 * common Turkish words settle Turkish; otherwise it must look like English.
 * `hint` (the language the user spoke in Talk mode) helps with Turkish typed
 * without its special letters.
 */
export function speechLanguage(text, hint = "") {
  const t = wordsOnly(text);
  if (scriptShare(t, ARABIC) >= 0.3) {
    return "ar";
  }
  if (scriptShare(t, GREEK) >= 0.3) {
    return "el";
  }
  if (scriptShare(t, OTHER_SCRIPTS) >= 0.3) {
    return null;
  }
  // Words with digits ("H2O", "CO2") stay whole, so their letters don't
  // count as the Turkish word "o".
  const words = (t.toLowerCase().match(/[\p{L}\p{N}']+/gu) || [])
    .filter(w => /\p{L}/u.test(w))
    .slice(0, 200);
  const turkish = words.filter(w => TR_COMMON.has(w)).length;
  if (/[ğışĞİŞ]/.test(t) || (words.length >= 4 && turkish / words.length >= 0.12)) {
    return "tr";
  }
  if (isEnglish(t)) {
    return "en";
  }
  // Turkish written without its special letters ("Isik bile kacamaz"):
  // trust the spoken language only with some Turkish in the text.
  if (hint === "tr" && turkish >= 1) {
    return "tr";
  }
  return null;
}

// ── What can't be read out (code, tables, formulas, links) ──────────
// speakableText() leaves a placeholder for each: U+E000, a kind letter, the
// source as hex, U+E001. prepareSpeech() turns it into words or a short
// cue in the reply's language ("The code is in the chat").

function placeholder(kind, source = "") {
  const hex = Array.from(new TextEncoder().encode(source), b => b.toString(16).padStart(2, "0")).join("");
  return `\uE000${kind}${hex}\uE001`;
}

function placeholderSource(hex) {
  const bytes = new Uint8Array((hex.match(/../g) || []).map(h => parseInt(h, 16)));
  return new TextDecoder().decode(bytes);
}

const CUES = {
  en: {
    code: "The code is in the chat",
    table: "I've put a table in the chat",
    formula: "The formula is on screen",
    formulaInline: "the formula on screen",
    link: "the link in the chat",
    dot: "dot",
  },
  tr: {
    code: "Kodu sohbete yazdım",
    table: "Tabloyu sohbete koydum",
    formula: "Formül ekranda",
    formulaInline: "ekrandaki formül",
    link: "sohbetteki bağlantı",
    dot: "nokta",
  },
  el: {
    code: "Ο κώδικας είναι στη συνομιλία",
    table: "Έβαλα έναν πίνακα στη συνομιλία",
    formula: "Ο τύπος είναι στην οθόνη",
    formulaInline: "ο τύπος στην οθόνη",
    link: "ο σύνδεσμος στη συνομιλία",
    dot: "τελεία",
  },
  ar: {
    code: "الكود موجود في المحادثة",
    table: "وضعت جدولًا في المحادثة",
    formula: "المعادلة على الشاشة",
    formulaInline: "المعادلة على الشاشة",
    link: "الرابط في المحادثة",
    dot: "دوت",
  },
};

/** `getUserById(42)` → "get user by ID 42": names said as words. */
function codeWords(code) {
  const c = code.trim();
  if (!/^[\w$.]+(?:\([^()]{0,40}\))?$/.test(c)) {
    return c; // a command or an expression: leave it
  }
  return c
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/\bId\b/g, "ID")
    .replace(/[._$()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\bid\b/g, "ID");
}

/** Markdown reply → plain sentences worth saying out loud. */
export function speakableText(markdown) {
  let t = String(markdown || "");
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, " ");
  t = t.replace(/```[\s\S]*?(```|$)/g, () => `\n${placeholder("c")}\n`); // code blocks
  // Display math on its own line is a sentence of its own; inside a
  // sentence it's treated like inline math.
  t = t.replace(/^[ \t]*(?:\$\$([\s\S]*?)(?:\$\$|$)|\\\[([\s\S]*?)\\\])[ \t]*$/gm, (_, a, b) =>
    `\n${placeholder("F", a ?? b)}\n`);
  t = t.replace(/\$\$([\s\S]*?)(?:\$\$|$)|\\\[([\s\S]*?)\\\]/g, (_, a, b) => placeholder("f", a ?? b));
  t = t.replace(/\\\(([\s\S]*?)\\\)/g, (_, f) => placeholder("f", f));
  // Inline math: $x^2$, but not money ("$5 and $10").
  t = t.replace(/(^|[^\\$\w])\$(?=\S)([^$\n]{1,200}?)(?<=\S)\$(?!\d)/g, (_, pre, f) => pre + placeholder("f", f));
  // Tables aren't read out: one short cue instead. (Always, whatever the
  // size: a table that turned into a cue only once it grew changed the
  // sentence count mid-reply, and the speaker then skipped sentences.)
  t = t.replace(/(?:^[ \t]*\|.*\|[ \t]*(?:\n|$)){2,}/gm, () => `\n${placeholder("t")}\n`);
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, " "); // images
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"); // links → their text
  t = t.replace(/\[(?:\d{1,3}|[a-z]|citation needed|note \d{1,3})\]/gi, ""); // Wikipedia footnotes
  t = t.replace(/<[^>\n]{1,200}>/g, " "); // stray HTML tags
  // Links: the site's name. A full stop after the link stays.
  t = t.replace(/\bhttps?:\/\/([^\s/?#)\]]+?)(?:[/?#][^\s)\]]*?)?(?=[.,;:!?]*(?:\s|$|[)\]]))/gi, (_, host) => placeholder("l", host));
  t = t.replace(/\bwww\.([^\s/?#)\]]+?)(?:[/?#][^\s)\]]*?)?(?=[.,;:!?]*(?:\s|$|[)\]]))/gi, (_, host) => placeholder("l", host));
  t = t.replace(/`([^`\n]*)`/g, (_, c) => codeWords(c)); // inline code
  // File paths → just the file's name ("notes.txt").
  t = t.replace(/(?:\b[A-Za-z]:\\|~?\/)(?:[\w.-]{1,64}[\\/]){1,16}([\w-]{1,64}\.\w{1,5})\b/g, "$1");
  t = t.replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, " ");
  t = t.replace(/\s+([.,!?;:])/g, "$1"); // "That's 👍." → "That's."

  const lines = [];
  // Two or more "1. …" lines make a numbered list; a single "21. yüzyıl"
  // is a Turkish ordinal and keeps its number.
  const numberedList = (t.match(/^\s*\d{1,3}[.)]\s/gm) || []).length >= 2;
  for (let line of t.split("\n")) {
    line = line.trim();
    if (!line || /^[-|:\s=*_]{3,}$/.test(line)) {
      continue; // empty, table rule, horizontal rule
    }
    line = line.replace(/^#{1,6}\s+/, ""); // heading
    line = line.replace(/^>\s?/, ""); // quote
    line = line.replace(numberedList ? /^(?:[-*+•]|\d{1,3}[.)])\s+/ : /^(?:[-*+•]|\d{1,3}[.)](?=\s+(?!\p{Ll})))\s+/u, "");
    line = line.replace(/^\[[ xX]\]\s+/, ""); // checkbox
    if (line.includes("|")) {
      line = line.replace(/^\||\|$/g, "").split("|").map(c => c.trim()).filter(Boolean).join(", ");
    }
    line = line.replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~\n]+?)(?<=\S)\1/g, "$2"); // emphasis
    line = line.replace(/\b([A-Ga-g])[#♯](?![\w#])/g, "$1 sharp").replace(/\b([A-G])♭/g, "$1 flat"); // C#, B♭
    line = line.replace(/[*_~#]+/g, " ").replace(/\s+/g, " ").trim();
    if (!line) {
      continue;
    }
    // Headings and list items have no full stop; give them one, so the voice
    // pauses there.
    if (!/[.!?:;…]$/.test(line)) {
      line += ".";
    }
    lines.push(line);
  }
  return lines.join(" ");
}

/**
 * Text → pieces of at most MAX_CHUNK characters, cut where a sentence ends
 * (. ! ? … ؟ then a space). English runs through normalizeText() first, so
 * "3.5" and "e.g." are words by then and don't end sentences.
 */
export function splitSentences(text) {
  const out = [];
  for (let s of String(text || "").split(/(?<=[.!?…؟]["'”’)]*)\s+/)) {
    s = s.trim();
    while (s.length > MAX_CHUNK) {
      let cut = Math.max(s.lastIndexOf(", ", MAX_CHUNK), s.lastIndexOf("; ", MAX_CHUNK), s.lastIndexOf("، ", MAX_CHUNK));
      if (cut < MAX_CHUNK / 3) {
        cut = s.lastIndexOf(" ", MAX_CHUNK);
      }
      if (cut < 1) {
        cut = MAX_CHUNK;
      }
      out.push(s.slice(0, cut + 1).trim());
      s = s.slice(cut + 1).trim();
    }
    if (/[\p{L}\p{N}]/u.test(s)) {
      out.push(s);
    }
  }
  return out;
}

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen",
  "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES = [[1e12, "trillion"], [1e9, "billion"], [1e6, "million"], [1e3, "thousand"]];
const ORDINAL = { one: "first", two: "second", three: "third", five: "fifth", eight: "eighth",
  nine: "ninth", twelve: "twelfth" };
function below1000(n) {
  const words = [];
  if (n >= 100) {
    words.push(ONES[Math.floor(n / 100)], "hundred");
    n %= 100;
  }
  if (n >= 20) {
    words.push(TENS[Math.floor(n / 10)]);
    n %= 10;
    if (n) {
      words.push(ONES[n]);
    }
  } else if (n || !words.length) {
    words.push(ONES[n]);
  }
  return words.join(" ");
}

/** 1234 → "one thousand two hundred thirty four". */
export function numberWords(n) {
  if (!Number.isFinite(n) || n < 0 || n >= 1e15 || !Number.isInteger(n)) {
    return String(n).split("").map(d => ONES[d] ?? "").join(" ");
  }
  if (n < 1000) {
    return below1000(n);
  }
  const words = [];
  for (const [value, name] of SCALES) {
    if (n >= value) {
      words.push(below1000(Math.floor(n / value)), name);
      n %= value;
    }
  }
  if (n) {
    words.push(below1000(n));
  }
  return words.join(" ");
}

function yearWords(y) {
  if (y >= 2000 && y < 2010) {
    return numberWords(y);
  }
  const hi = Math.floor(y / 100);
  const lo = y % 100;
  if (lo === 0) {
    return `${numberWords(hi)} hundred`;
  }
  return `${numberWords(hi)} ${lo < 10 ? "oh " : ""}${numberWords(lo)}`;
}

function ordinalWords(n) {
  const words = numberWords(n).split(" ");
  const last = words.pop();
  let ord = ORDINAL[last];
  if (!ord) {
    ord = last.endsWith("y") ? last.slice(0, -1) + "ieth" : last + "th";
  }
  words.push(ord);
  return words.join(" ");
}

function digitsToWords(s) {
  return s.split("").map(d => ONES[d]).join(" ");
}

/** "3.5" / "1,234" / "007" → words. */
function numeral(raw) {
  const s = raw.replace(/,(?=\d{3}\b)/g, "");
  if (/^\d+\.\d+$/.test(s)) {
    const [whole, frac] = s.split(".");
    return `${numeral(whole)} point ${digitsToWords(frac)}`;
  }
  if (!/^\d+$/.test(s)) {
    return digitsToWords(s.replace(/\D/g, ""));
  }
  if (s.length > 1 && s.startsWith("0")) {
    return digitsToWords(s);
  }
  const n = Number(s);
  return n < 1e15 ? numberWords(n) : digitsToWords(s);
}

const CURRENCY = { "$": ["dollar", "dollars", "cent", "cents"], "€": ["euro", "euros", "cent", "cents"],
  "£": ["pound", "pounds", "penny", "pence"], "₺": ["lira", "lira", "kurus", "kurus"] };

function money(symbol, amount) {
  const [one, many, centOne, centMany] = CURRENCY[symbol];
  const s = amount.replace(/,(?=\d{3}\b)/g, "");
  const [whole, frac = ""] = s.split(".");
  const n = Number(whole);
  let out = `${numberWords(n)} ${n === 1 ? one : many}`;
  const cents = frac ? Number(frac.padEnd(2, "0").slice(0, 2)) : 0;
  if (cents) {
    out += ` and ${numberWords(cents)} ${cents === 1 ? centOne : centMany}`;
  }
  return out;
}

const ABBREVIATIONS = [
  [/\be\.g\./gi, "for example"],
  [/\bi\.e\./gi, "that is"],
  [/\betc\.(?=\s+[a-z])/g, "etc"],
  [/\betc\./gi, "etc."],
  [/\bvs\.?(?=\s)/gi, "versus"],
  [/\bapprox\./gi, "approximately"],
  [/\bno\.\s?(?=\d)/gi, "number "],
  [/(\d)\s?°C\b/g, "$1 degrees Celsius"],
  [/(\d)\s?°F\b/g, "$1 degrees Fahrenheit"],
  [/(\d)\s?°/g, "$1 degrees"],
  [/(\d)\s?m\/s\b/g, "$1 meters per second"],
  [/(\d)\s?km\b/g, "$1 kilometers"],
  [/(\d)\s?kg\b/g, "$1 kilograms"],
  [/(\d)\s?GB\b/g, "$1 gigabytes"],
  [/(\d)\s?MB\b/g, "$1 megabytes"],
  [/(\d)\s?TB\b/g, "$1 terabytes"],
  [/(\d)\s?ms\b/g, "$1 milliseconds"],
];

/**
 * Numbers, money, times, symbols and abbreviations → words. Runs on the
 * whole text, before it is cut into sentences.
 */
export function normalizeText(text) {
  let t = String(text || "").normalize("NFC");
  t = t.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[\t\r\n]+/g, " ");
  for (const [re, words] of ABBREVIATIONS) {
    t = t.replace(re, words);
  }
  t = t.replace(/\s&\s/g, " and ");
  t = normalizeEnglishExtras(t);
  t = t.replace(/\btok\/s\b/gi, "tokens per second");
  t = t.replace(/\/s\b/g, " per second").replace(/\/h\b/g, " per hour");
  t = t.replace(/([A-Za-z])-(\d)/g, "$1 $2"); // GPT-4
  // Model numbers after a name read in pairs: RTX 3050 → "thirty fifty".
  t = t.replace(/\b([A-Z][A-Za-z]{1,})\s(\d{4})\b(?![.,]\d)/g, (m, name, num) =>
    Number(num) < 1100 || Number(num) > 2099 ? `${name} ${yearWords(Number(num))}` : m);
  t = t.replace(/(\d)\s?%/g, "$1 percent");
  t = t.replace(/([$€£₺])\s?(\d+(?:,\d{3})*(?:\.\d+)?)/g, (_, sym, amount) => money(sym, amount));
  t = t.replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) =>
    `${numberWords(Number(h))} ${m === "00" ? "o'clock" : (m.startsWith("0") ? "oh " : "") + numberWords(Number(m))}`);
  t = t.replace(/\b(\d+)(st|nd|rd|th)\b/gi, (_, n) => ordinalWords(Number(n)));
  t = t.replace(/\b(\d+)\s?[-–]\s?(\d+)\b/g, "$1 to $2");
  t = t.replace(/(^|\s)[-−](\d)/g, "$1minus $2");
  t = t.replace(/\s\+\s/g, " plus ").replace(/\s=\s/g, " equals ");
  // A four-digit number on its own is usually a year.
  t = t.replace(/\b(1[1-9]\d\d|20\d\d)\b(?![.,]\d)/g, (_, y) => yearWords(Number(y)));
  t = t.replace(/\d+(?:,\d{3})*(?:\.\d+)?/g, m => ` ${numeral(m)} `);
  return t.replace(/\s+/g, " ").replace(/\s+([,.!?;:])/g, "$1").trim();
}

const LATEX_WORDS = {
  pm: "plus or minus", mp: "minus or plus", times: "times", cdot: "times", div: "divided by",
  le: "is less than or equal to", leq: "is less than or equal to", ge: "is greater than or equal to",
  geq: "is greater than or equal to", neq: "is not equal to", ne: "is not equal to", approx: "is approximately",
  infty: "infinity", to: "to", rightarrow: "gives", Rightarrow: "implies", in: "in", circ: "degrees",
  sin: "sine of", cos: "cosine of", tan: "tangent of", log: "log of", ln: "natural log of", exp: "e to the",
  pi: "pi", alpha: "alpha", beta: "beta", gamma: "gamma", delta: "delta", Delta: "delta", epsilon: "epsilon",
  theta: "theta", lambda: "lambda", mu: "mu", sigma: "sigma", omega: "omega", Omega: "omega", phi: "phi",
  rho: "rho", tau: "tau", percent: "percent",
};
const POWER_WORDS = { 2: "squared", 3: "cubed" };
const MATH_FUNCTIONS = new Set(["sin", "cos", "tan", "log", "ln", "exp", "max", "min"]);

/**
 * A short LaTeX formula → English words ("x squared plus 3 x"), or null
 * when it is too long or uses things (sums, integrals, matrices…) that are
 * better looked at than heard.
 */
export function latexToWords(source) {
  let s = String(source).trim();
  if (!s || s.length > 80 || /\\(?:sum|int|prod|lim|begin|matrix|over\b)/.test(s)) {
    return null;
  }
  s = s.replace(/\\(?:left|right|displaystyle|,|;|!|quad)/g, " ");
  s = s.replace(/\\(?:text|mathrm|mathbf|operatorname)\{([^{}]*)\}/g, " $1 ");
  s = s.replace(/\\%/g, " percent ");
  for (let i = 0; i < 4; i++) {
    const before = s;
    s = s.replace(/\\[dt]?frac\{([^{}]*)\}\{([^{}]*)\}/g, (_, a, b) =>
      /^\d+$/.test(a.trim()) && /^\d+$/.test(b.trim()) ? ` ${a}/${b} ` : ` ${a} over ${b} `);
    s = s.replace(/\\sqrt\{([^{}]*)\}/g, " the square root of $1 ");
    s = s.replace(/\^\{?(\d+)\}?/g, (_, p) => ` ${POWER_WORDS[p] || `to the power of ${p}`} `);
    s = s.replace(/\^\{([^{}]*)\}|\^(\w)/g, (_, a, b) => ` to the power of ${a ?? b} `);
    s = s.replace(/_\{([^{}]*)\}|_(\w)/g, (_, a, b) => ` ${a ?? b} `);
    if (s === before) {
      break;
    }
  }
  s = s.replace(/\\([A-Za-z]+)/g, (m, name) => (LATEX_WORDS[name] ? ` ${LATEX_WORDS[name]} ` : m));
  if (/[\\{}]/.test(s)) {
    return null; // something left we can't say
  }
  s = s
    .replace(/\s=\s|=/g, " equals ")
    .replace(/\+/g, " plus ")
    .replace(/(\S)\s*[-−]\s*(?=\S)/g, "$1 minus ")
    .replace(/[-−](?=\S)/g, " minus ")
    .replace(/</g, " is less than ").replace(/>/g, " is greater than ")
    .replace(/\*/g, " times ")
    .replace(/!/g, " factorial ")
    .replace(/[()[\]|,]/g, " ");
  // Variables written together ("mc", "2ab") are said letter by letter.
  s = s.replace(/\b(\d*)([a-zA-Z]{2,3})\b/g, (m, n, letters) =>
    MATH_FUNCTIONS.has(letters) || /^(?:of|to|pi|mu|in|log|ln|sine|over|the|root|plus|minus|times|equals|power|is|than|or|by|less|percent|cubed)$/.test(letters)
      ? m
      : `${n} ${letters.split("").join(" ")}`);
  s = s.replace(/(\d)([a-zA-Z])\b/g, "$1 $2"); // 3x → 3 x
  return s.replace(/\s+/g, " ").trim();
}

/** Placeholders → words or cues in `language` (see speakableText()). */
function resolvePlaceholders(text, language) {
  const cue = CUES[language] ?? CUES.en;
  const said = new Set();
  const once = (kind, words) => {
    if (said.has(kind)) {
      return "";
    }
    said.add(kind);
    return words;
  };
  return text.replace(/\uE000(.)([0-9a-f]*)\uE001/g, (_, kind, hex) => {
    const source = placeholderSource(hex);
    switch (kind) {
      case "c":
        return once("c", cue.code);
      case "t":
        return once("t", cue.table);
      case "F":
      case "f": {
        const words = language === "en" ? latexToWords(source) : null;
        if (words) {
          return words;
        }
        return kind === "F" ? once("F", cue.formula) : cue.formulaInline;
      }
      case "l": {
        const host = source.replace(/^(?:www|m|mobile|en|tr|el|ar)\./i, "").replace(/\.$/, "");
        return host.length <= 30 ? host.split(".").join(` ${cue.dot} `) : cue.link;
      }
    }
    return "";
  });
}

const MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December"];

/** Day and month from "22/12" (day first, as in Turkey and Greece) or "12/22". */
function dayMonth(a, b) {
  const x = Number(a);
  const y = Number(b);
  if (x >= 1 && x <= 31 && y >= 1 && y <= 12) {
    return [x, y];
  }
  if (y >= 1 && y <= 31 && x >= 1 && x <= 12) {
    return [y, x];
  }
  return null;
}

const ROMAN = { II: 2, III: 3, IV: 4, VI: 6, VII: 7, VIII: 8, IX: 9, XI: 11, XII: 12, XIII: 13, XIV: 14,
  XV: 15, XVI: 16, XVII: 17, XVIII: 18, XIX: 19, XX: 20 };
// "World War II", "Chapter IV": a plain number. "Henry VIII": "the Eighth".
const ROMAN_CARDINAL = new Set(["War", "Chapter", "Part", "Act", "Volume", "Book", "Phase", "Type", "Class",
  "Level", "Season", "Episode", "Apollo", "Gemini", "Rocky", "Star", "Section", "Article", "Title", "Stage"]);
const ELEMENTS = "He|Li|Be|Ne|Na|Mg|Al|Si|Cl|Ar|Ca|Fe|Cu|Zn|Ag|Au|Pb|Hg|Sn|Br|Mn|Cr|Ni|Co|Ti|Pt|H|C|N|O|F|P|S|K|I|B|U";
const FORMULA_RE = new RegExp(`\\b(?:(?:${ELEMENTS})\\d{0,2}){2,}\\b`, "g");
const KEYS = { ctrl: "Control", control: "Control", shift: "Shift", alt: "Alt", cmd: "Command",
  command: "Command", win: "Windows key", option: "Option", fn: "Function", tab: "Tab", esc: "Escape",
  enter: "Enter", del: "Delete" };
const UNICODE_MATH = [
  [/²/g, " squared"], [/³/g, " cubed"], [/([\w)])\s?≈\s?/g, "$1 is approximately "], [/\s?≈\s?/g, " approximately "], [/\s?×\s?/g, " times "],
  [/\s?÷\s?/g, " divided by "], [/\s?≤\s?/g, " is less than or equal to "], [/\s?≥\s?/g, " is greater than or equal to "],
  [/\s?≠\s?/g, " is not equal to "], [/√\s?/g, "the square root of "], [/∞/g, "infinity"], [/\s?±\s?/g, " plus or minus "],
  [/∑\s?(?=of\b)/g, "the sum "], [/∑\s?/g, "the sum of "], [/π/g, " pi "], [/Δ/g, " delta "], [/α/g, " alpha "], [/β/g, " beta "], [/γ/g, " gamma "],
  [/θ/g, " theta "], [/λ/g, " lambda "], [/σ/g, " sigma "], [/Ω/g, " ohms "], [/\s?→\s?/g, " to "],
];

function fractionWords(n, d) {
  if (d === 2) {
    return `${numberWords(n)} ${n === 1 ? "half" : "halves"}`;
  }
  if (d === 4) {
    return `${numberWords(n)} ${n === 1 ? "quarter" : "quarters"}`;
  }
  return `${numberWords(n)} ${ordinalWords(d)}${n === 1 ? "" : "s"}`;
}

/** English-only: dates, versions, fractions, maths, chemistry, keys, Roman numerals. */
function normalizeEnglishExtras(t) {
  t = t.replace(/(^|\s)@(\w)/g, "$1at $2");
  t = t.replace(/\b(Ctrl|Control|Shift|Alt|Cmd|Command|Win|Option|Fn|Tab|Esc|Enter|Del)\s?\+\s?(?=\w)/gi,
    (_, key) => `${KEYS[key.toLowerCase()]} `);
  t = t.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m, y, mo, d) =>
    Number(mo) >= 1 && Number(mo) <= 12 ? `${MONTHS_EN[mo - 1]} ${ordinalWords(Number(d))}, ${yearWords(Number(y))}` : m);
  t = t.replace(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b/g, (m, a, b, y) => {
    const dm = dayMonth(a, b);
    return dm ? `the ${ordinalWords(dm[0])} of ${MONTHS_EN[dm[1] - 1]}, ${yearWords(Number(y))}` : m;
  });
  t = t.replace(/\bv(\d+(?:\.\d+)+)\b/g, "version $1");
  t = t.replace(/\b\d+(?:\.\d+){2,}\b/g, m => m.split(".").map(p => numeral(p)).join(" point "));
  t = t.replace(/\b(\d+(?:\.\d+)?)[eE]([+-]?\d+)\b/g, (_, a, e) =>
    `${a} times ten to the power of ${e.startsWith("-") ? "minus " : ""}${e.replace(/^[+-]/, "")}`);
  t = t.replace(/\b24\/7\b/g, "twenty four seven").replace(/\b50\/50\b/g, "fifty fifty");
  t = t.replace(/(?<![\d/])\b(\d{1,2})\/(\d{1,2})\b(?![/\d])/g, (m, n, d) =>
    Number(d) >= 2 && Number(d) <= 12 && Number(n) >= 1 ? fractionWords(Number(n), Number(d)) : `${n} over ${d}`);
  for (const [re, words] of UNICODE_MATH) {
    t = t.replace(re, words);
  }
  t = t.replace(/([\w)])\^(\d+)\b/g, (_, base, p) => `${base} ${POWER_WORDS[p] || `to the power of ${p}`}`);
  t = t.replace(FORMULA_RE, m => (/\d/.test(m)
    ? m.match(/[A-Z][a-z]?|\d+/g).map(p => (/\d/.test(p) ? numberWords(Number(p)) : p)).join(" ")
    : m));
  t = t.replace(/\b([A-Z][a-z]+) (II|III|IV|VI|VII|VIII|IX|XI|XII|XIII|XIV|XV|XVI|XVII|XVIII|XIX|XX)\b/g,
    (_, name, roman) => ROMAN_CARDINAL.has(name)
      ? `${name} ${numberWords(ROMAN[roman])}`
      : `${name} the ${ordinalWords(ROMAN[roman]).replace(/^./, c => c.toUpperCase())}`);
  return t;
}

// ── Turkish and Greek: numbers, money, dates, times, percentages ─────

const TR_ONES = ["sıfır", "bir", "iki", "üç", "dört", "beş", "altı", "yedi", "sekiz", "dokuz"];
const TR_TENS = ["", "on", "yirmi", "otuz", "kırk", "elli", "altmış", "yetmiş", "seksen", "doksan"];
const TR_SCALES = [[1e12, "trilyon"], [1e9, "milyar"], [1e6, "milyon"], [1e3, "bin"]];
const TR_MONTHS = ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül",
  "Ekim", "Kasım", "Aralık"];

function trBelow1000(n) {
  const words = [];
  const h = Math.floor(n / 100);
  if (h) {
    words.push(h > 1 ? `${TR_ONES[h]} yüz` : "yüz");
  }
  const t = Math.floor((n % 100) / 10);
  if (t) {
    words.push(TR_TENS[t]);
  }
  if (n % 10) {
    words.push(TR_ONES[n % 10]);
  }
  return words.join(" ");
}

/** 2026 → "iki bin yirmi altı" (bin, yüz: no "bir" in front). */
export function trNumber(n) {
  if (!Number.isInteger(n) || n < 0 || n >= 1e15) {
    return String(n).split("").map(d => TR_ONES[d] ?? "").join(" ");
  }
  if (n === 0) {
    return "sıfır";
  }
  const words = [];
  for (const [value, name] of TR_SCALES) {
    if (n >= value) {
      const k = Math.floor(n / value);
      words.push(value === 1e3 && k === 1 ? "bin" : `${trBelow1000(k)} ${name}`);
      n %= value;
    }
  }
  if (n) {
    words.push(trBelow1000(n));
  }
  return words.join(" ");
}

const TR_ORDINAL_END = { bir: "birinci", iki: "ikinci", üç: "üçüncü", dört: "dördüncü", beş: "beşinci",
  altı: "altıncı", yedi: "yedinci", sekiz: "sekizinci", dokuz: "dokuzuncu", on: "onuncu", yirmi: "yirminci",
  otuz: "otuzuncu", kırk: "kırkıncı", elli: "ellinci", altmış: "altmışıncı", yetmiş: "yetmişinci",
  seksen: "sekseninci", doksan: "doksanıncı", yüz: "yüzüncü", bin: "bininci", milyon: "milyonuncu",
  milyar: "milyarıncı" };

function trOrdinal(n) {
  const words = trNumber(n).split(" ");
  const last = words.pop();
  words.push(TR_ORDINAL_END[last] ?? last);
  return words.join(" ");
}

// Greek: neuter by default ("τρία βιβλία"); feminine for hours and before
// χιλιάδες ("τρεις χιλιάδες").
const EL_ONES_N = ["μηδέν", "ένα", "δύο", "τρία", "τέσσερα", "πέντε", "έξι", "επτά", "οκτώ", "εννέα"];
const EL_ONES_F = ["μηδέν", "μία", "δύο", "τρεις", "τέσσερις", "πέντε", "έξι", "επτά", "οκτώ", "εννέα"];
const EL_TEENS_N = ["δέκα", "έντεκα", "δώδεκα", "δεκατρία", "δεκατέσσερα", "δεκαπέντε", "δεκαέξι",
  "δεκαεπτά", "δεκαοκτώ", "δεκαεννέα"];
const EL_TENS = ["", "", "είκοσι", "τριάντα", "σαράντα", "πενήντα", "εξήντα", "εβδομήντα", "ογδόντα", "ενενήντα"];
const EL_HUNDREDS_N = ["", "εκατό", "διακόσια", "τριακόσια", "τετρακόσια", "πεντακόσια", "εξακόσια",
  "επτακόσια", "οκτακόσια", "εννιακόσια"];
const EL_MONTHS = ["Ιανουαρίου", "Φεβρουαρίου", "Μαρτίου", "Απριλίου", "Μαΐου", "Ιουνίου", "Ιουλίου",
  "Αυγούστου", "Σεπτεμβρίου", "Οκτωβρίου", "Νοεμβρίου", "Δεκεμβρίου"];

function elBelow1000(n, feminine) {
  const ones = feminine ? EL_ONES_F : EL_ONES_N;
  const words = [];
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (h) {
    let word = EL_HUNDREDS_N[h];
    if (h === 1 && rest) {
      word = "εκατόν";
    } else if (feminine && h > 1) {
      word = word.replace(/α$/, "ες");
    }
    words.push(word);
  }
  if (rest >= 10 && rest < 20) {
    let teen = EL_TEENS_N[rest - 10];
    if (feminine && rest === 13) {
      teen = "δεκατρείς";
    } else if (feminine && rest === 14) {
      teen = "δεκατέσσερις";
    }
    words.push(teen);
  } else {
    if (rest >= 20) {
      words.push(EL_TENS[Math.floor(rest / 10)]);
    }
    if (rest % 10) {
      words.push(ones[rest % 10]);
    }
  }
  return words.join(" ");
}

/** 2026 → "δύο χιλιάδες είκοσι έξι". */
export function elNumber(n, feminine = false) {
  if (!Number.isInteger(n) || n < 0 || n >= 1e12) {
    return String(n).split("").map(d => EL_ONES_N[d] ?? "").join(" ");
  }
  if (n === 0) {
    return "μηδέν";
  }
  const words = [];
  const billions = Math.floor(n / 1e9);
  const millions = Math.floor((n % 1e9) / 1e6);
  const thousands = Math.floor((n % 1e6) / 1e3);
  const rest = n % 1e3;
  if (billions) {
    words.push(billions === 1 ? "ένα δισεκατομμύριο" : `${elBelow1000(billions, false)} δισεκατομμύρια`);
  }
  if (millions) {
    words.push(millions === 1 ? "ένα εκατομμύριο" : `${elBelow1000(millions, false)} εκατομμύρια`);
  }
  if (thousands) {
    words.push(thousands === 1 ? "χίλια" : `${elBelow1000(thousands, true)} χιλιάδες`);
  }
  if (rest) {
    words.push(elBelow1000(rest, feminine));
  }
  return words.join(" ");
}

const LOCAL = {
  tr: {
    number: n => trNumber(n),
    hour: n => trNumber(n),
    comma: "virgül",
    and: "",
    point: "nokta",
    percent: n => `yüzde ${n}`,
    minus: "eksi",
    version: "sürüm",
    months: TR_MONTHS,
    currency: { "₺": ["lira", "kuruş"], TL: ["lira", "kuruş"], "$": ["dolar", "sent"], "€": ["avro", "sent"],
      "£": ["sterlin", "peni"] },
    time: (h, m) => (m ? `${trNumber(h)} ${trNumber(m)}` : trNumber(h)),
    symbols: [[/²/g, " kare"], [/³/g, " küp"], [/\s?×\s?/g, " çarpı "], [/\s?÷\s?/g, " bölü "],
      [/\s?≈\s?/g, " yaklaşık "], [/\s=\s/g, " eşittir "], [/\s\+\s/g, " artı "], [/π/g, " pi "],
      [/(\d)\s?°C\b/g, "$1 santigrat derece"], [/(\d)\s?°/g, "$1 derece"], [/(\d)\s?km\b/g, "$1 kilometre"],
      [/(\d)\s?kg\b/g, "$1 kilogram"], [/(\d)\s?GB\b/g, "$1 gigabayt"], [/(\d)\s?cm\b/g, "$1 santimetre"]],
  },
  el: {
    number: n => elNumber(n),
    hour: n => elNumber(n, true),
    comma: "κόμμα",
    and: " και",
    point: "τελεία",
    percent: n => `${n} τοις εκατό`,
    minus: "μείον",
    version: "έκδοση",
    months: EL_MONTHS,
    currency: { "€": ["ευρώ", "λεπτά"], "$": ["δολάρια", "σεντς"], "£": ["λίρες", "πένες"], "₺": ["λίρες", "κουρούς"],
      TL: ["λίρες", "κουρούς"] },
    time: (h, m) => (m ? `${elNumber(h, true)} και ${elNumber(m)}` : elNumber(h, true)),
    symbols: [[/²/g, " στο τετράγωνο"], [/³/g, " στον κύβο"], [/\s?×\s?/g, " επί "], [/\s?÷\s?/g, " διά "],
      [/\s?≈\s?/g, " περίπου "], [/\s=\s/g, " ίσον "], [/\s\+\s/g, " συν "],
      [/(\d)\s?°C\b/g, "$1 βαθμούς Κελσίου"], [/(\d)\s?°/g, "$1 βαθμούς"], [/(\d)\s?km\b/g, "$1 χιλιόμετρα"],
      [/(\d)\s?kg\b/g, "$1 κιλά"], [/(\d)\s?GB\b/g, "$1 gigabyte"]],
  },
};

/**
 * Turkish/Greek number as written ("1.250,50", "3,5", "15", "2.3" too) →
 * words. Dots group thousands and the comma marks decimals, as both
 * languages write them.
 */
function localNumber(raw, L) {
  let whole = raw;
  let frac = "";
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(raw)) {
    [whole, frac = ""] = raw.replace(/\./g, "").split(",");
  } else if (/^\d+,\d+$/.test(raw)) {
    [whole, frac] = raw.split(",");
  } else if (/^\d+\.\d+$/.test(raw)) {
    [whole, frac] = raw.split("."); // written the English way
  } else {
    whole = raw.replace(/\D/g, "");
  }
  let out = whole.length > 1 && whole.startsWith("0") ? whole.split("").map(d => L.number(Number(d))).join(" ")
    : L.number(Number(whole));
  if (frac) {
    const zeros = frac.match(/^0*/)[0].length;
    const digits = frac.slice(zeros);
    const tail = digits.length > 3 ? digits.split("").map(d => L.number(Number(d))).join(" ")
      : digits ? L.number(Number(digits)) : "";
    out += ` ${L.comma} ${Array(zeros).fill(L.number(0)).concat(tail ? [tail] : []).join(" ")}`;
  }
  return out;
}

const LOCAL_NUMBER = String.raw`\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?`;

function localMoney(symbol, amount, L) {
  const [big, small] = L.currency[symbol];
  const m = amount.match(/^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/);
  if (!m) {
    return `${localNumber(amount, L)} ${big}`;
  }
  const cents = m[2] ? Number(m[2].padEnd(2, "0")) : 0;
  return `${L.number(Number(m[1].replace(/\./g, "")))} ${big}${cents ? `${L.and} ${L.number(cents)} ${small}` : ""}`;
}

/** Turkish or Greek text → numbers, money, dates and times as words. */
export function normalizeLocal(text, language) {
  const L = LOCAL[language];
  let t = String(text || "").normalize("NFC");
  t = t.replace(/[‘’]/g, "'").replace(/[“”«»]/g, '"').replace(/[\t\r\n]+/g, " ");
  for (const [re, words] of L.symbols) {
    t = t.replace(re, words);
  }
  // Dates: 22.12.2026, 22/12/2026, 2026-12-22.
  t = t.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m, y, mo, d) =>
    Number(mo) >= 1 && Number(mo) <= 12 ? `${L.number(Number(d))} ${L.months[mo - 1]} ${L.number(Number(y))}` : m);
  t = t.replace(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b/g, (m, a, b, y) => {
    const dm = dayMonth(a, b);
    return dm ? `${L.number(dm[0])} ${L.months[dm[1] - 1]} ${L.number(Number(y))}` : m;
  });
  t = t.replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => L.time(Number(h), Number(m)));
  t = t.replace(/\bv(\d+(?:\.\d+)+)\b/g, `${L.version} $1`);
  t = t.replace(/\b\d+(?:\.\d+){2,}\b(?!,)/g, m =>
    /^\d{1,3}(?:\.\d{3})+$/.test(m) ? m : m.split(".").map(p => L.number(Number(p))).join(` ${L.point} `));
  // Money: 1.250,50 TL / ₺1.250 / 3,5€ / € 20.
  t = t.replace(new RegExp(`(${LOCAL_NUMBER})\\s?(TL|₺|€|\\$|£)`, "g"), (_, amount, sym) => localMoney(sym, amount, L));
  t = t.replace(new RegExp(`(₺|€|\\$|£)\\s?(${LOCAL_NUMBER})`, "g"), (_, sym, amount) => localMoney(sym, amount, L));
  // Percent: %15 (Turkish), 15% / 15 %.
  t = t.replace(new RegExp(`%\\s?(${LOCAL_NUMBER})`, "g"), (_, n) => L.percent(localNumber(n, L)));
  t = t.replace(new RegExp(`(${LOCAL_NUMBER})\\s?%`, "g"), (_, n) => L.percent(localNumber(n, L)));
  if (language === "tr") {
    // "21. yüzyıl" → "yirmi birinci yüzyıl"
    t = t.replace(/\b(\d{1,4})\.\s(?=\p{Ll})/gu, (_, n) => `${trOrdinal(Number(n))} `);
  }
  t = t.replace(/\b(\d+)\s?[-–]\s?(\d+)\b/g, "$1 $2"); // 3-1, 10-20
  t = t.replace(/(^|\s)[-−](\d)/g, `$1${L.minus} $2`);
  t = t.replace(new RegExp(LOCAL_NUMBER, "g"), m => ` ${localNumber(m, L)} `);
  if (language === "tr") {
    t = t.replace(/(\p{L})\s?'(\p{Ll})/gu, "$1$2"); // 2026'da → "…altıda", Edison'u → "Edisonu"
  }
  return t.replace(/\s+/g, " ").replace(/\s+([,.!?;:])/g, "$1").trim();
}

// Homographs Supertonic can get wrong ("his legacy lives on" said like
// "nine lives"). Rules pick the form from the neighbouring words; the other
// form is respelled the way it sounds.
const words = list => new Set(list.split(" "));
const DETERMINERS = words(
  "the a an this these those my your his her its our their whose no any some every each another many few several more most all both such one two three four five six seven eight nine ten"
);
const BE = words("am is are was were be been being isn't aren't wasn't weren't i'm you're we're they're he's she's it's that's");
const HAVE = words("have has had having i've you've we've they've haven't hasn't hadn't");
const LIVE_ADJ_NEXT = words(
  "music stream streams streaming show shows broadcast chat video videos feed feeds concert concerts performance performances updates update coverage event events version demo tv radio audience sports score scores action recording recordings blog session sessions wire"
);
const LIVE_ADJ_PREV = words("go goes going went gone is are was were be been now currently");
const LIVES_NOUN_PREV = words("of save saved saves saving lost lose change changed changes daily everyday private personal real people's");
const PAST_TIME = /\b(?:yesterday|ago|earlier today|last (?:night|week|month|year|time))\b/i;

/** The respelling for a homograph here, or null to leave the word as it is. */
function respelling(word, prev, next, sentence) {
  switch (word.toLowerCase()) {
    case "lives":
      return DETERMINERS.has(prev) || LIVES_NOUN_PREV.has(prev) ? null : "livs"; // "his legacy lives on"
    case "live":
      return LIVE_ADJ_NEXT.has(next) || LIVE_ADJ_PREV.has(prev) || DETERMINERS.has(prev) ? null : "liv"; // "where they live"
    case "read":
      return HAVE.has(prev) || BE.has(prev) || prev === "already" || PAST_TIME.test(sentence) ? "red" : null; // "I have read"
  }
  return null;
}

/** English: respells the homographs above where needed. */
export function respellHomographs(sentence) {
  const text = String(sentence);
  const found = [...text.matchAll(/[A-Za-z][A-Za-z']*/g)];
  let out = "";
  let last = 0;
  found.forEach((m, i) => {
    const before = found[i - 1];
    const after = found[i + 1];
    // Neighbours count only when nothing but spaces is in between.
    const prev =
      before && /^\s+$/.test(text.slice(before.index + before[0].length, m.index)) ? before[0].toLowerCase() : "";
    const next =
      after && /^\s+$/.test(text.slice(m.index + m[0].length, after.index)) ? after[0].toLowerCase() : "";
    const spelled = respelling(m[0], prev, next, text);
    if (spelled) {
      out += text.slice(last, m.index) + spelled;
      last = m.index + m[0].length;
    }
  });
  return out + text.slice(last);
}

// Pouli's name as each voice should say it. With Latin letters the Greek voice
// said "Póli Móou" and the Turkish one "Pauli Mao" (Dec 24). Speech only: on
// screen the name stays "Pouli Mou". English and Arabic say it right as it is.
const SPOKEN_NAME = { el: ["Πουλί", "μου"], tr: ["Puli", "Mu"] };

function sayName(text, language) {
  const name = SPOKEN_NAME[language];
  return name ? text.replace(/\bPouli(\s+Mou)?\b/gi, (_, mou) => (mou ? name.join(" ") : name[0])) : text;
}

/** A reply → the pieces to send to the voice, in order. */
export function prepareSpeech(markdown, language = "en") {
  // A cue that came out empty (a second code block) leaves "Then:." behind.
  const plain = resolvePlaceholders(speakableText(markdown), language).replace(/([.!?:;…])\s*\.(?=\s|$)/g, "$1");
  if (language === "en") {
    return splitSentences(normalizeText(plain)).map(respellHomographs);
  }
  if (LOCAL[language]) {
    return splitSentences(normalizeLocal(sayName(plain, language), language));
  }
  return splitSentences(plain.replace(/\s+/g, " ").trim());
}

// ── The helper process ─────────────────────────────────────────────

function file(path, ...parts) {
  const f = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  f.initWithPath(path);
  for (const p of parts) {
    f.append(p);
  }
  return f;
}

function gre(...parts) {
  const f = Services.dirsvc.get("GreD", Ci.nsIFile);
  for (const p of parts) {
    f.append(p);
  }
  return f;
}

/** The source tree, when running a local build (obj-*\dist\bin). */
function repoRoot() {
  try {
    const bin = Services.dirsvc.get("GreD", Ci.nsIFile);
    return bin.path.includes("obj-") ? bin.parent.parent.parent : null;
  } catch (_) {
    return null;
  }
}

function firstExisting(candidates, minSize = 0) {
  for (const make of candidates) {
    try {
      const f = make();
      if (f?.exists() && (!minSize || f.fileSize >= minSize)) {
        return f;
      }
    } catch (_) {}
  }
  return null;
}

class TalkEngine {
  #proc = null;
  #starting = null;
  #ready = null; // { sampleRate, voices }
  #nextId = 1;
  #pending = new Map(); // id → { resolve, reject }
  #idleTimer = null;

  constructor() {
    Services.obs.addObserver(() => this.stop(), "quit-application-granted");
  }

  /** pouli-talk.exe: an edition's own, the installed one, or the source tree's. */
  #exe() {
    const root = repoRoot();
    return firstExisting([
      () => PouliEdition.folderPath && file(PouliEdition.folderPath, "talk", "pouli-talk.exe"),
      () => gre("browser", "browser", "components", "pouli", "talk", "pouli-talk.exe"),
      () => gre("browser", "components", "pouli", "talk", "pouli-talk.exe"),
      () => root && file(root.path, "browser", "components", "pouli", "talk", "pouli-talk.exe"),
    ]);
  }

  /** The Supertonic folder, wherever the other Pouli models live. */
  #modelDir() {
    const root = repoRoot();
    const local = (() => {
      try {
        return Cc["@mozilla.org/process/environment;1"].getService(Ci.nsIEnvironment).get("LOCALAPPDATA");
      } catch (_) {
        return "";
      }
    })();
    const probe = "vector_estimator.int8.onnx";
    const found = firstExisting([
      () => local && file(local, PouliEdition.sharedDirName, "pouli", "models", MODEL_DIR, probe),
      () => PouliEdition.folderPath && file(PouliEdition.folderPath, "models", MODEL_DIR, probe),
      () => gre("browser", "components", "pouli", "models", MODEL_DIR, probe),
      () => gre("pouli", "models", MODEL_DIR, probe),
      () => root && file(root.path, "browser", "components", "pouli", "models", MODEL_DIR, probe),
    ], 10_000_000);
    const dir = found?.parent ?? null;
    if (dir && !MODEL_FILES.every(name => file(dir.path, name).exists())) {
      return null;
    }
    return dir;
  }

  isInstalled() {
    try {
      return !!(this.#exe() && this.#modelDir());
    } catch (_) {
      return false;
    }
  }

  get sampleRate() {
    return this.#ready?.sampleRate ?? 44100;
  }

  #touch() {
    if (this.#idleTimer) {
      lazy.clearTimeout(this.#idleTimer);
    }
    this.#idleTimer = lazy.setTimeout(() => this.stop(), IDLE_MS);
  }

  #threads() {
    try {
      const cores = Services.sysinfo.getProperty("cpucount") || 4;
      return Math.max(1, Math.min(4, cores - 2));
    } catch (_) {
      return 2;
    }
  }

  async ensureRunning() {
    this.#touch();
    if (this.#proc && this.#ready) {
      return;
    }
    if (this.#starting) {
      return this.#starting;
    }
    this.#starting = (async () => {
      const exe = this.#exe();
      const dir = this.#modelDir();
      if (!exe || !dir) {
        throw new Error("Pouli Talk isn't installed in this copy of Mov.");
      }
      const t0 = Date.now();
      const proc = await lazy.Subprocess.call({
        command: exe.path,
        arguments: ["--model-dir", dir.path, "--threads", String(this.#threads())],
        stderr: "ignore",
      });
      this.#proc = proc;
      const ready = new Promise((resolve, reject) => {
        this.#pending.set(0, { resolve, reject });
      });
      this.#readLoop(proc);
      const timeout = new Promise((_, reject) =>
        lazy.setTimeout(() => reject(new Error("Pouli Talk took too long to start.")), START_TIMEOUT_MS)
      );
      try {
        this.#ready = await Promise.race([ready, timeout]);
      } catch (err) {
        this.stop();
        throw err;
      }
      console.log(`[PouliTalk] Ready in ${Date.now() - t0} ms (${this.#threads()} threads)`);
    })();
    try {
      await this.#starting;
    } finally {
      this.#starting = null;
    }
  }

  async #readLoop(proc) {
    try {
      for (;;) {
        const head = new DataView(await proc.stdout.read(16));
        if (head.getUint32(0, true) !== MAGIC) {
          throw new Error("Pouli Talk sent something unexpected.");
        }
        const type = head.getUint32(4, true);
        const id = head.getUint32(8, true);
        const length = head.getUint32(12, true);
        if (length > MAX_FRAME_BYTES) {
          throw new Error("Pouli Talk sent a frame that is too big.");
        }
        const payload = length ? await proc.stdout.read(length) : new ArrayBuffer(0);
        if (type === T_READY) {
          const view = new DataView(payload);
          this.#settle(0, null, { sampleRate: view.getInt32(0, true), voices: view.getInt32(4, true) });
        } else if (type === T_AUDIO) {
          this.#settle(id, null, new Int16Array(payload));
        } else if (type === T_ERROR) {
          const message = new TextDecoder().decode(payload);
          this.#settle(id, new Error(`Pouli Talk: ${message}`));
        }
      }
    } catch (err) {
      // The helper exited, was stopped, or its output is out of step: make
      // sure it's gone (a new one starts on the next request), and fail
      // whatever was waiting.
      if (this.#proc === proc) {
        this.#proc = null;
        this.#ready = null;
      }
      proc.stdin.close().catch(() => {}); // it exits by itself on this
      lazy.setTimeout(() => {
        if (proc.exitCode == null) {
          proc.kill(0).catch(() => {});
        }
      }, 1000);
      for (const [, waiter] of this.#pending) {
        waiter.reject(new Error("Pouli Talk stopped."));
      }
      this.#pending.clear();
    }
  }

  #settle(id, error, value) {
    const waiter = this.#pending.get(id);
    if (!waiter) {
      return; // cancelled meanwhile
    }
    this.#pending.delete(id);
    if (error) {
      waiter.reject(error);
    } else {
      waiter.resolve(value);
    }
  }

  /** One prepared piece (see prepareSpeech()) → 16-bit PCM at `sampleRate`. */
  async synthesize(text, { voice = currentVoice(), speed = currentSpeed(), language = "en", owner = null } = {}) {
    if (!SPEECH_LANGUAGES.includes(language)) {
      throw new Error(`Pouli Talk doesn't speak "${language}".`);
    }
    await this.ensureRunning();
    // Tabs and newlines would break the request line; other control
    // characters (a NUL ends a C string) have no business in speech.
    const clean = String(text).replace(/[\u0000-\u001F\u007F]/g, " ").slice(0, 1500);
    if (!/[\p{L}\p{N}]/u.test(clean)) {
      return new Int16Array(0);
    }
    const proc = this.#proc;
    if (!proc) {
      throw new Error("Pouli Talk stopped.");
    }
    const id = this.#nextId++;
    const result = new Promise((resolve, reject) => this.#pending.set(id, { resolve, reject, owner }));
    lazy.setTimeout(() => {
      if (this.#pending.has(id)) {
        this.#settle(id, new Error("Pouli Talk took too long to answer."));
        this.stop(); // probably stuck: start afresh next time
      }
    }, REQUEST_TIMEOUT_MS);
    const line = `${id}\t${voice.id}\t${speed.toFixed(2)}\t${language}\t${clean}\n`;
    try {
      await proc.stdin.write(new TextEncoder().encode(line));
    } catch (err) {
      this.#settle(id, new Error("Pouli Talk stopped."));
    }
    this.#touch();
    return result;
  }

  /** Forget what one speaker still waits for (the helper finishes its current piece). */
  cancel(owner) {
    for (const [id, waiter] of this.#pending) {
      if (id !== 0 && waiter.owner === owner) {
        const err = new Error("Stopped");
        err.name = "AbortError";
        waiter.reject(err);
        this.#pending.delete(id);
      }
    }
  }

  /** Forget everything still waiting (the helper finishes its current piece). */
  cancelAll() {
    for (const [id, waiter] of this.#pending) {
      if (id !== 0) {
        const err = new Error("Stopped");
        err.name = "AbortError";
        waiter.reject(err);
        this.#pending.delete(id);
      }
    }
  }

  stop() {
    if (this.#idleTimer) {
      lazy.clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
    const proc = this.#proc;
    this.#proc = null;
    this.#ready = null;
    if (proc) {
      // Closing its input makes it exit; kill it if it doesn't.
      proc.stdin.close().catch(() => {});
      proc.kill(1000).catch(() => {});
    }
  }
}

export const PouliTalk = new TalkEngine();

// Pieces sent to the voice: the first sentence alone, so speech starts quickly,
// then a few sentences at once, so the intonation flows across them instead
// of restarting at every full stop.
// One voice at a time in all of Mov: a new speaker (in any window, or the
// Settings sample) silences the one before it. Listeners hear which window
// took the voice, so Talk mode elsewhere can stop listening (it would hear
// Pouli talking in the other window and take it for the user).
let activeSpeaker = null;
const voiceListeners = new Set();

/** Calls fn(window) whenever Pouli starts talking somewhere. Returns a function that stops it. */
export function onVoiceTaken(fn) {
  voiceListeners.add(fn);
  return () => voiceListeners.delete(fn);
}

const FIRST_PIECE = 1; // sentences
const PIECE_CHARS = 280;
// While a reply is still being written, the unfinished last line waits until
// it is at least this long before its finished sentences are spoken.
const PARTIAL_LINE_MIN = 24;

/**
 * Speaks text in a window (the Pouli panel or Settings) as it arrives.
 *   push(textSoFar)  the reply so far (markdown), e.g. while it streams
 *   finish(text)     the whole reply; everything left is spoken
 *   stop()           silence now (also cancels what the voice hasn't made yet)
 *   done             resolves when everything has been played (or stopped);
 *                    rejects if Pouli Talk failed
 *   started          true once sound has started
 * The language is decided once there is enough text to tell (`language`
 * is a hint, e.g. what the user spoke); a reply in a language Pouli Talk
 * doesn't speak isn't spoken, and onUnsupported() is called.
 */
export function createSpeaker(win, { onStart = null, onUnsupported = null, voice = null, speed = null, language = "" } = {}) {
  const options = {};
  if (voice) {
    options.voice = voice;
  }
  if (speed) {
    options.speed = speed;
  }
  let stopped = false;
  let finishing = false;
  let lang; // decided once: a language code, or null (not spoken)
  let sentCount = 0; // sentences already sent to the voice
  let pieces = 0;
  let latest = "";
  let scheduled = false;
  let ctx = null;
  let at = 0; // when the queued audio ends, in ctx time
  const sources = [];
  let playChain = Promise.resolve();
  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  done.catch(() => {});

  const owner = {}; // marks this speaker's requests to the helper

  const ready = PouliTalk.ensureRunning();
  ready.catch(() => {});
  let work = Promise.resolve();

  function fail(err) {
    if (stopped) {
      return;
    }
    rejectDone(err); // first, so the window hears about it (stop() resolves done)
    stop();
  }

  function play(pcm) {
    if (stopped || !pcm.length) {
      return;
    }
    ctx ??= new win.AudioContext();
    const buffer = ctx.createBuffer(1, pcm.length, PouliTalk.sampleRate);
    const data = buffer.getChannelData(0);
    for (let j = 0; j < pcm.length; j++) {
      data[j] = pcm[j] / 32768;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    at = Math.max(at, ctx.currentTime + 0.03);
    source.start(at);
    at += buffer.duration;
    sources.push(source);
    if (!speaker.started) {
      speaker.started = true;
      onStart?.();
    }
  }

  function send(text) {
    // The helper works through requests in order; playChain keeps playback in order too.
    const job = PouliTalk.synthesize(text, { ...options, language: lang, owner });
    job.catch(() => {});
    playChain = playChain.then(async () => play(await job));
    playChain.catch(err => {
      if (err?.name !== "AbortError") {
        fail(err);
      }
    });
    pieces++;
  }

  /** Text so far → new pieces for the voice. */
  function process(final) {
    let text = latest;
    if (!final) {
      // Only finished lines, plus the finished sentences of a long enough
      // last line: a half-written line can still turn into a list item,
      // a heading or a code block.
      const lastBreak = text.lastIndexOf("\n");
      const tail = text.slice(lastBreak + 1);
      if (tail.length < PARTIAL_LINE_MIN) {
        text = text.slice(0, lastBreak + 1);
      }
    }
    if (lang === undefined) {
      const plain = speakableText(text);
      if (final || plain.length >= 80) {
        lang = speechLanguage(plain, language);
        if (!lang) {
          console.log("[PouliTalk] Not a language Pouli Talk speaks, so not spoken");
          onUnsupported?.();
        }
      }
    }
    if (!lang) {
      return;
    }
    const sentences = prepareSpeech(text, lang);
    const usable = final ? sentences.length : Math.max(0, sentences.length - 1);
    while (sentCount < usable) {
      // First piece: one sentence. Later: as many as fit in PIECE_CHARS, but
      // while streaming, wait until that many are there.
      let take = 1;
      if (pieces >= FIRST_PIECE) {
        let chars = sentences[sentCount].length;
        while (sentCount + take < usable && chars + sentences[sentCount + take].length < PIECE_CHARS) {
          chars += sentences[sentCount + take].length + 1;
          take++;
        }
        const roomForMore = sentCount + take === usable && chars < PIECE_CHARS / 2;
        if (!final && roomForMore && at && ctx && at - ctx.currentTime > 2) {
          break; // plenty still playing: wait to send a fuller piece
        }
      }
      send(sentences.slice(sentCount, sentCount + take).join(" "));
      sentCount += take;
    }
  }

  function schedule(final) {
    if (stopped || (scheduled && !final)) {
      return;
    }
    scheduled = true;
    work = work.then(async () => {
      scheduled = false;
      await ready;
      if (!stopped) {
        process(final);
      }
    });
    work.catch(err => fail(err));
    return work;
  }

  function stop() {
    if (stopped) {
      return;
    }
    stopped = true;
    if (activeSpeaker === speaker) {
      activeSpeaker = null;
    }
    PouliTalk.cancel(owner);
    for (const s of sources) {
      try {
        s.stop();
      } catch (_) {}
    }
    ctx?.close().catch(() => {});
    resolveDone();
  }

  const speaker = {
    started: false,
    interrupted: false, // stopped because Pouli started talking elsewhere
    done,
    stop,
    interrupt() {
      speaker.interrupted = true;
      stop();
    },
    get stopped() {
      return stopped;
    },
    push(text) {
      if (stopped || finishing) {
        return;
      }
      latest = String(text || "");
      schedule(false);
    },
    finish(text) {
      if (stopped || finishing) {
        return;
      }
      finishing = true;
      latest = String(text ?? latest);
      (async () => {
        try {
          await schedule(true);
          await playChain;
          // Let the last piece play out.
          while (!stopped && ctx && ctx.currentTime < at) {
            await new Promise(resolve => win.setTimeout(resolve, 100));
          }
          if (!stopped) {
            stopped = true;
            if (activeSpeaker === speaker) {
              activeSpeaker = null;
            }
            ctx?.close().catch(() => {});
            resolveDone();
          }
        } catch (err) {
          if (err?.name === "AbortError") {
            stop();
          } else {
            fail(err);
          }
        }
      })();
    },
  };
  if (activeSpeaker && !activeSpeaker.stopped) {
    activeSpeaker.interrupt();
  }
  activeSpeaker = speaker;
  for (const fn of voiceListeners) {
    try {
      fn(win);
    } catch (err) {
      console.error("[PouliTalk] Voice listener failed:", err);
    }
  }
  return speaker;
}

/** Speaks a whole text. Returns { done, stop() } (see createSpeaker). */
export function speak(win, text, options = {}) {
  const speaker = createSpeaker(win, options);
  speaker.finish(text);
  return speaker;
}
