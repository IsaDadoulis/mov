/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Pouli: speech-to-text (whisper.cpp server) and text-to-speech helpers.

import { PouliEdition } from "resource:///modules/PouliEdition.sys.mjs";

const { classes: Cc, interfaces: Ci } = Components;

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const HOST = "127.0.0.1";
// Which graphics card Whisper uses: 0 is the first (the fast one), 1 the next,
// e.g. the processor's built-in graphics on a laptop with two. That one is
// slow: 4-5 s per sentence instead of 0.3 s on Isa's laptop (Dec 22). On small
// cards Talk mode makes room instead (PouliNative.makeRoomForVoice).
const PREF_GPU = "browser.pouli.voice.gpuIndex";
// The speech engine unloads after this long without use (frees ~1 GB of RAM).
// 2 minutes: on 4 GB cards Whisper's 0.8 GB is better given back to the chat model soon.
const IDLE_MS = 2 * 60 * 1000;
const START_TIMEOUT_MS = 90_000;

function localFile(path, ...parts) {
  const f = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
  f.initWithPath(path);
  for (const p of parts) {
    f.append(p);
  }
  return f;
}

function sleep(ms) {
  return new Promise(resolve => lazy.setTimeout(resolve, ms));
}

/** The speech model: shared models folder, the edition folder, or next to the browser. */
function findVoiceModel(names) {
  const roots = [];
  try {
    const local = Cc["@mozilla.org/process/environment;1"].getService(Ci.nsIEnvironment).get("LOCALAPPDATA");
    if (local) {
      roots.push(localFile(local, PouliEdition.sharedDirName, "pouli", "models"));
    }
  } catch (_) {}
  if (PouliEdition.folderPath) {
    roots.push(localFile(PouliEdition.folderPath, "models"));
  }
  try {
    const gre = Services.dirsvc.get("GreD", Ci.nsIFile);
    for (const p of ["browser", "components", "pouli", "models"]) {
      gre.append(p);
    }
    roots.push(gre);
  } catch (_) {}
  for (const name of names) {
    for (const root of roots) {
      try {
        const f = root.clone();
        f.append(name);
        if (f.exists() && f.fileSize > 10_000_000) {
          return f;
        }
      } catch (_) {}
    }
  }
  return null;
}

// Whisper mostly knows formal Arabic. A model trained on the dialects (Syrian
// among them) is used instead when Arabic is chosen and the file is there. It
// only knows Arabic, so never for the other languages or for Auto.
const ARABIC_MODEL_NAMES = [
  "pouli-voice-ar-v1-q5_0.bin",
  "ggml-whisper-large-v3-turbo-arabic-dialectal-v2-q5_0.bin",
];

const ARABIC_MODELS = () => PouliEdition.voice?.arabicModelFiles ?? ARABIC_MODEL_NAMES;

// whisper-server reports full names ("turkish"); everything else uses codes ("tr").
const LANG_CODES = { english: "en", turkish: "tr", arabic: "ar", greek: "el" };
function langCode(name) {
  const n = String(name || "").toLowerCase();
  return LANG_CODES[n] || (n.length === 2 ? n : "");
}

function cpuThreads() {
  try {
    const cores = Services.sysinfo.getProperty("cpucount") || 4;
    return String(Math.max(2, Math.min(8, cores - 1)));
  } catch (_) {
    return "4";
  }
}

class VoiceEngineManager {
  #process = null;
  #starting = null;
  #idleTimer = null;
  // The file name of the model the running server was started with.
  #modelName = "";
  // The warm-up request, while it runs (see #warmUp).
  #warm = null;
  // whisper-server has no password and allows any web page to call it, so
  // each start serves it under a new random path that only Mov knows
  // (--request-path): pages can't reach /inference or /load without it.
  #secret = "";
  // Added to the port when it's taken (e.g. by a server left behind by a crash).
  #portOffset = 0;

  constructor() {
    Services.obs.addObserver(() => this.stop(), "quit-application-granted");
  }

  get #port() {
    return (PouliEdition.voice?.port ?? 18430) + this.#portOffset;
  }
  get #base() {
    return `http://${HOST}:${this.#port}${this.#secret ? `/${this.#secret}` : ""}`;
  }
  get #modelNames() {
    return PouliEdition.voice?.modelFiles ?? ["pouli-voice-v1-q5_0.bin", "ggml-large-v3-turbo-q5_0.bin"];
  }

  /** The model for a language ("" or anything but "ar": the one for all languages). */
  #modelFor(language) {
    const arabic = language === "ar" ? findVoiceModel(ARABIC_MODELS()) : null;
    return arabic ?? findVoiceModel(this.#modelNames);
  }

  /** Does Arabic have its own model on this PC? */
  hasArabicModel() {
    return !!findVoiceModel(ARABIC_MODELS());
  }

  /** whisper-server.exe: an edition's own build first, else Mov's (browser/components/pouli/whisper). */
  #exe() {
    const candidates = [];
    if (PouliEdition.folderPath) {
      candidates.push(localFile(PouliEdition.folderPath, "whisper", "whisper-server.exe"));
    }
    // FINAL_TARGET_FILES puts it under the app folder (GreD/browser), so the
    // build has it at dist/bin/browser/browser/components/pouli/whisper.
    for (const prefix of [["browser", "browser"], ["browser"]]) {
      try {
        const f = Services.dirsvc.get("GreD", Ci.nsIFile);
        for (const p of [...prefix, "components", "pouli", "whisper", "whisper-server.exe"]) {
          f.append(p);
        }
        candidates.push(f);
      } catch (_) {}
    }
    return candidates.find(f => {
      try {
        return f.exists();
      } catch (_) {
        return false;
      }
    }) ?? null;
  }

  /** Are the speech engine and its model on this PC? */
  isInstalled() {
    return !!(this.#exe() && findVoiceModel(this.#modelNames));
  }

  /**
   * The first request after a start builds the GPU programs: 23 s on Isa's
   * RTX 3050, then 0.4–0.6 s per request. Spend that on a second of silence
   * while the user is still talking, not on their first command.
   */
  async #warmUp(win) {
    const t0 = Date.now();
    try {
      const blob = silentWav(win, 1);
      for (const fields of [
        { language: "auto", detect_language: "true", no_language_probabilities: "false" },
        { language: "en" },
      ]) {
        const form = new win.FormData();
        form.append("file", blob, "warmup.wav");
        form.append("response_format", "json");
        for (const [k, v] of Object.entries(fields)) {
          form.append(k, v);
        }
        await win.fetch(`${this.#base}/inference`, { method: "POST", body: form });
      }
      console.log(`[PouliVoice] Warmed up in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    } catch (err) {
      console.warn("[PouliVoice] Warm-up failed:", err);
    }
  }

  #touch() {
    if (this.#idleTimer) {
      lazy.clearTimeout(this.#idleTimer);
    }
    this.#idleTimer = lazy.setTimeout(() => this.stop(), IDLE_MS);
  }

  async #healthy() {
    try {
      // No AbortSignal here: it isn't available in every module scope, and a
      // closed port fails fast anyway.
      const res = await fetch(`${this.#base}/health`);
      return res.ok;
    } catch (_) {
      return false;
    }
  }

  /**
   * Start the speech engine if needed and wait until its model is loaded.
   * With a window, it also warms the GPU up in the background (see #warmUp).
   * `language`: "ar" loads the Arabic model if there is one; the engine holds
   * one model at a time, so changing over takes a few seconds.
   */
  async ensureRunning(win = null, language = "") {
    this.#touch();
    if (this.#starting) {
      await this.#starting;
    }
    const wanted = this.#modelFor(language);
    if (this.#process?.isRunning) {
      if (!wanted || wanted.leafName === this.#modelName) {
        if (await this.#healthy()) {
          return;
        }
      } else {
        console.log(`[PouliVoice] Changing over to ${wanted.leafName}`);
        await this.#warm;
        this.stop();
        this.#touch();
        await sleep(300); // let the old one leave the graphics card
      }
    }
    if (this.#starting) {
      return this.#starting;
    }
    this.#starting = (async () => {
      try {
        const exe = this.#exe();
        if (!exe) {
          throw new Error("The speech engine (whisper-server.exe) is missing from this install.");
        }
        const model = wanted;
        if (!model) {
          throw new Error(`The speech model isn't installed (${this.#modelNames[0]}).`);
        }
        for (let attempt = 0; ; attempt++) {
          if (!this.#process?.isRunning) {
            this.#secret = Services.uuid.generateUUID().toString().replace(/[{}-]/g, "");
            const proc = Cc["@mozilla.org/process/util;1"].createInstance(Ci.nsIProcess);
            proc.init(exe);
            proc.startHidden = true;
            proc.noShell = true;
            const args = [
              "-m", model.path,
              "--host", HOST,
              "--port", String(this.#port),
              "--request-path", `/${this.#secret}`,
              "-t", cpuThreads(),
              "-l", "auto",
              "-nt",
              // No language odds by default (they cost an extra pass);
              // detectLanguage() asks for them per request.
              "-nlp",
            ];
            const gpu = Services.prefs.getIntPref(PREF_GPU, 0);
            if (gpu > 0 && gpu < 8) {
              args.push("--device", String(gpu));
            }
            console.log(`[PouliVoice] Starting ${model.leafName} on ${HOST}:${this.#port}, graphics card ${gpu}`);
            proc.runw(false, args, args.length);
            this.#process = proc;
            this.#modelName = model.leafName;
          }
          const t0 = Date.now();
          let exited = false;
          while (Date.now() - t0 < START_TIMEOUT_MS) {
            if (!this.#process?.isRunning) {
              exited = true;
              break;
            }
            if (await this.#healthy()) {
              if (win) {
                this.#warm = this.#warmUp(win);
              }
              return;
            }
            await sleep(250);
          }
          if (!exited) {
            break; // timed out
          }
          let code = "?";
          try {
            code = this.#process?.exitValue;
          } catch (_) {}
          this.#process = null;
          if (attempt >= 2) {
            throw new Error(`The speech engine stopped while starting (exit code ${code}).`);
          }
          // Most likely the port is taken: try another one.
          console.warn(`[PouliVoice] The speech engine exited while starting (code ${code}); trying another port.`);
          this.#portOffset = 1 + Math.floor(Math.random() * 500);
        }
        this.stop();
        throw new Error("The speech engine didn't start in time. Try again in a moment.");
      } finally {
        this.#starting = null;
      }
    })();
    return this.#starting;
  }

  /**
   * Speech to text. `win` provides fetch/FormData (a chrome window).
   * Returns { text, language, fit }: language is a code like "tr", fit is how
   * well the words match the sound (average log-probability per token, 0 is
   * perfect; null if unknown). `once`: no retries when the match is poor.
   * `ownModel`: use the language's own model if there is one. Not in Auto,
   * which needs the general one again for the next sentence.
   */
  async transcribe(wavBlob, { win, language = "auto", prompt = "", signal = null, once = false, ownModel = false } = {}) {
    await this.ensureRunning(win, ownModel ? language : "");
    await this.#warm;
    const form = new win.FormData();
    form.append("file", wavBlob, "speech.wav");
    form.append("response_format", "verbose_json");
    form.append("language", language);
    form.append("temperature", "0.0");
    form.append("no_language_probabilities", "true");
    if (once) {
      form.append("temperature_inc", "0.0");
    }
    // The Arabic model was trained without hints and gets worse with one
    // (Dec 24, Isa's Syrian: "صار، صار، صار…", and الصورية for سورية).
    if (prompt && !ARABIC_MODELS().includes(this.#modelName)) {
      form.append("prompt", prompt);
    }
    const res = await win.fetch(`${this.#base}/inference`, { method: "POST", body: form, signal });
    this.#touch();
    if (!res.ok) {
      throw new Error(`Speech recognition failed (HTTP ${res.status}).`);
    }
    const json = await res.json();
    let sum = 0;
    let count = 0;
    for (const segment of json.segments ?? []) {
      const tokens = segment.tokens?.length || 0;
      if (tokens && Number.isFinite(segment.avg_logprob)) {
        sum += segment.avg_logprob * tokens;
        count += tokens;
      }
    }
    return {
      text: String(json.text ?? "").replace(/\s+/g, " ").trim(),
      language: langCode(json.language),
      fit: count ? sum / count : null,
    };
  }

  /**
   * Which language is this? Returns { language, probs } where probs maps
   * codes ("tr") to Whisper's odds. Runs no transcription.
   */
  async detectLanguage(wavBlob, { win, signal = null } = {}) {
    await this.ensureRunning(win);
    await this.#warm;
    const form = new win.FormData();
    form.append("file", wavBlob, "speech.wav");
    form.append("response_format", "verbose_json");
    form.append("language", "auto");
    form.append("detect_language", "true");
    form.append("no_language_probabilities", "false");
    const res = await win.fetch(`${this.#base}/inference`, { method: "POST", body: form, signal });
    this.#touch();
    if (!res.ok) {
      throw new Error(`Language detection failed (HTTP ${res.status}).`);
    }
    const json = await res.json();
    return {
      language: langCode(json.detected_language || json.language),
      probs: json.language_probabilities || {},
    };
  }

  /** Does Whisper use the same (first) graphics card as the language model? */
  get sharesFastGpu() {
    return Services.prefs.getIntPref(PREF_GPU, 0) <= 0;
  }

  stop() {
    if (this.#idleTimer) {
      lazy.clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
    try {
      if (this.#process?.isRunning) {
        this.#process.kill();
      }
    } catch (_) {}
    this.#process = null;
    this.#warm = null;
  }
}

export const PouliVoice = new VoiceEngineManager();

// ── Microphone ──────────────────────────────────────────────────────

/** Start recording from the default microphone. Returns { stop(), cancel() }. */
export async function startRecording(win) {
  const stream = await win.navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const recorder = new win.MediaRecorder(stream);
  const chunks = [];
  recorder.ondataavailable = e => {
    if (e.data?.size) {
      chunks.push(e.data);
    }
  };
  recorder.start();
  const release = () => stream.getTracks().forEach(t => t.stop());
  return {
    // The live microphone stream, so the panel can notice when you stop talking.
    stream,
    stop: () =>
      new Promise(resolve => {
        recorder.onstop = () => {
          release();
          resolve(new win.Blob(chunks, { type: recorder.mimeType || "audio/ogg" }));
        };
        recorder.stop();
      }),
    cancel: () => {
      try {
        recorder.stop();
      } catch (_) {}
      release();
    },
  };
}

/**
 * Recorded audio → 16 kHz mono 16-bit WAV, what Whisper wants. Also returns
 * the length and loudness so silence can be caught before sending it.
 */
export async function toWav16k(win, blob) {
  const ctx = new win.AudioContext();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  } finally {
    ctx.close();
  }
  const length = Math.max(1, Math.ceil(decoded.duration * 16000));
  const offline = new win.OfflineAudioContext(1, length, 16000);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start();
  const pcm = (await offline.startRendering()).getChannelData(0);

  let sumSq = 0;
  const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const ascii = (off, s) => [...s].forEach((c, i) => view.setUint8(off + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.length * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    sumSq += s * s;
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return {
    blob: new win.Blob([view.buffer], { type: "audio/wav" }),
    seconds: decoded.duration,
    rms: Math.sqrt(sumSq / pcm.length),
  };
}

/** A WAV of silence, 16 kHz mono 16-bit. */
function silentWav(win, seconds) {
  const samples = Math.round(16000 * seconds);
  const view = new DataView(new ArrayBuffer(44 + samples * 2));
  const ascii = (off, str) => [...str].forEach((c, i) => view.setUint8(off + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples * 2, true);
  return new win.Blob([view.buffer], { type: "audio/wav" });
}
