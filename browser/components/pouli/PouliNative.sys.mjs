/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const { classes: Cc, interfaces: Ci } = Components;
import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";
import { PouliEdition, tierConfig } from "resource:///modules/PouliEdition.sys.mjs";

const lazy = {};
XPCOMUtils.defineLazyServiceGetter(
  lazy,
  "dirsvc",
  "@mozilla.org/file/directory_service;1",
  Ci.nsIProperties
);
XPCOMUtils.defineLazyServiceGetter(
  lazy,
  "obs",
  "@mozilla.org/observer-service;1",
  Ci.nsIObserverService
);
XPCOMUtils.defineLazyServiceGetter(
  lazy,
  "env",
  "@mozilla.org/process/environment;1",
  Ci.nsIEnvironment
);
XPCOMUtils.defineLazyServiceGetter(
  lazy,
  "sysinfo",
  "@mozilla.org/system-info;1",
  Ci.nsIPropertyBag2
);

ChromeUtils.defineESModuleGetters(lazy, {
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  Subprocess: "resource://gre/modules/Subprocess.sys.mjs",
});

// Each edition has its own port so two Mov editions can run side by side.
const PORT = PouliEdition.port;
const HOST = "127.0.0.1";
const BASE_URL = `http://${HOST}:${PORT}`;
const EVICTION_TIMEOUT_MS = PouliEdition.idleMinutes * 60 * 1000;

/**
 * Context window per tier, in tokens. llama-server is started with these,
 * and every prompt is budgeted against them. Set per mode in
 * PouliEdition.sys.mjs.
 */
export const CONTEXT_SIZE = Object.freeze(
  Object.fromEntries(Object.entries(PouliEdition.tiers).map(([tier, t]) => [tier, t.contextSize]))
);

/**
 * Which model files each model key runs, and its vision ("mmproj") file —
 * optional; without it, no images. Newest first. See PouliEdition.sys.mjs.
 */
const MODEL_FILES = Object.freeze(
  Object.fromEntries(Object.entries(PouliEdition.models).map(([key, m]) => [key, m.files]))
);
const VISION_FILES = Object.freeze(
  Object.fromEntries(Object.entries(PouliEdition.models).map(([key, m]) => [key, m.vision || []]))
);

/** User switch: Image understanding on/off (Pouli Memory page). */
export const PREF_VISION = "browser.pouli.vision.enabled";

/** Upper bound on tokens per image: keeps images affordable on CPU. */
const IMAGE_MAX_TOKENS = 1024;

/** Conservative token cost of one image in the prompt (for budgeting). */
export const IMAGE_TOKEN_ESTIMATE = 1100;

export function modelKeyForTier(tier) {
  return tierConfig(tier).model;
}

/** Tiers that reason before answering. */
export function tierThinks(tier) {
  return !!tierConfig(tier).thinks;
}

// Integrated GPUs share system RAM and are usually slower than a dedicated
// card; they're only used when nothing better exists.
const INTEGRATED_GPU = /\b(Intel\(R\) (Iris|UHD|HD)|Intel.*Graphics|AMD Radeon\(TM\) Graphics|Radeon Graphics$|Microsoft Basic)/i;

/** llama-server said the prompt didn't fit, with exact token counts. */
export class ContextOverflowError extends Error {
  constructor(promptTokens, contextSize) {
    super(`Prompt is ${promptTokens} tokens but the context is ${contextSize}.`);
    this.name = "ContextOverflowError";
    this.promptTokens = promptTokens;
    this.contextSize = contextSize;
  }
}

// Mirrors how Qwen's tokenizer pre-splits text: every digit is its own token,
// words are usually one token, non-Latin letters cost more. Deliberately a
// little pessimistic, so budgets err on the side of fitting.
const PRETOKEN =
  /'(?:s|t|re|ve|m|ll|d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+/giu;

/** Estimate how many tokens the local models will see for a piece of text. */
export function estimateTokens(text) {
  let n = 0;
  for (const [piece] of String(text ?? "").matchAll(PRETOKEN)) {
    if (/\p{L}/u.test(piece)) {
      const letters = piece.replace(/[^\p{L}]/gu, "");
      n += /^[\x00-\x7f]*$/.test(letters)
        ? Math.max(1, Math.ceil(letters.length / 5))
        : Math.max(1, Math.ceil(letters.length / 2));
    } else if (/\p{N}/u.test(piece)) {
      n += 1;
    } else {
      n += Math.max(1, Math.ceil(piece.trim().length / 2));
    }
  }
  return n;
}

const MESSAGE_OVERHEAD_TOKENS = 6; // role markers the chat template adds

/** Tokens for one message's content: plain text, or text + image parts. */
function contentTokens(content) {
  if (!Array.isArray(content)) {
    return estimateTokens(content);
  }
  return content.reduce(
    (n, part) => n + (part?.type === "image_url" ? IMAGE_TOKEN_ESTIMATE : estimateTokens(part?.text || "")),
    0
  );
}

/** The text of a message, whatever its shape. */
function contentText(content) {
  return Array.isArray(content)
    ? content.filter(p => p?.type === "text").map(p => p.text).join("\n")
    : String(content ?? "");
}

/** Replace a message's text, keeping any image parts. */
function withText(message, text) {
  if (!Array.isArray(message.content)) {
    return { ...message, content: text };
  }
  const images = message.content.filter(p => p?.type === "image_url");
  return { ...message, content: [{ type: "text", text }, ...images] };
}

function messagesTokens(messages) {
  return messages.reduce((n, m) => n + contentTokens(m.content) + MESSAGE_OVERHEAD_TOKENS, 8);
}

/**
 * Shorten the <source_document> inside a message by about `excess` tokens,
 * keeping the beginning (passages are already sorted by relevance or order).
 */
function shrinkSourceDocument(message, excess) {
  const text = contentText(message.content);
  const m = /(<source_document[^>]*>\n?)([\s\S]*?)(\n?<\/source_document>)/i.exec(text);
  if (!m) {
    return null;
  }
  const inner = m[2];
  const innerTokens = estimateTokens(inner);
  if (innerTokens <= 50) {
    return null;
  }
  const keepRatio = Math.max(0.05, (innerTokens - excess) / innerTokens - 0.05);
  let cut = Math.floor(inner.length * keepRatio);
  const para = inner.lastIndexOf("\n", cut);
  if (para > cut * 0.7) {
    cut = para;
  }
  const shortened = `${inner.slice(0, cut).trimEnd()}\n[…sığması için kısaltıldı…]`;
  return withText(
    message,
    text.slice(0, m.index) + m[1] + shortened + m[3] + text.slice(m.index + m[0].length)
  );
}

/**
 * Make a message list fit `budget` tokens: drop the oldest chat turns first,
 * then shorten the attached document in the last message, then (rarely)
 * the last message itself. System messages (instructions, memory) and the
 * latest message are always kept.
 */
function fitMessages(messages, budget) {
  const out = messages.slice();
  const lastIndex = () => out.length - 1;

  // 1. Oldest user/assistant turns before the final message.
  while (messagesTokens(out) > budget) {
    const i = out.findIndex((m, idx) => idx < lastIndex() && m.role !== "system");
    if (i === -1) {
      break;
    }
    out.splice(i, 1);
  }

  // 2. Attached page/file text in the final message.
  for (let attempt = 0; attempt < 3 && messagesTokens(out) > budget; attempt++) {
    const shrunk = shrinkSourceDocument(out[lastIndex()], messagesTokens(out) - budget);
    if (!shrunk) {
      break;
    }
    out[lastIndex()] = shrunk;
  }

  // 3. Last resort: trim the final message's tail.
  const over = messagesTokens(out) - budget;
  if (over > 0) {
    // Images can't be shortened; trim the text part.
    const last = out[lastIndex()];
    const text = contentText(last.content);
    const tokens = Math.max(1, estimateTokens(text));
    const keep = Math.max(0.1, (tokens - over) / tokens - 0.05);
    out[lastIndex()] = withText(last, text.slice(0, Math.floor(text.length * keep)) + "\n[…sığması için kısaltıldı…]");
  }
  return out;
}
const HEALTH_POLL_INTERVAL_MS = 250;
// GPU memory (MiB) llama.cpp's automatic layer fitting leaves free.
const FIT_MARGIN_MIB = 256;
// The same margin in Talk mode, so that Whisper (~860 MiB) fits next to the
// language model. Without it a 4 GB card is overbooked: Windows moves the
// model to normal memory and replies drop from 42 to 4.5 tokens/s (Dec 22).
// With 1024 part of the model runs on the CPU: ~20 tokens/s. 0 turns it off.
const PREF_VOICE_ROOM = "browser.pouli.voice.gpuReserveMiB";
const VOICE_ROOM_MIB = 1024;
// Models up to this size are reloaded on the spot to make room; bigger ones
// take too long, so they get the room the next time they load.
const VOICE_RELOAD_MAX_BYTES = 4 * 1024 ** 3;

// How long a model may take to load before we give up. Loading reads the
// whole file from disk (5.4 GB for the 9B), which after a reboot or on a slow
// drive can take well over a minute. A crash still fails immediately.
const HEALTH_POLL_TIMEOUT_MS = Object.freeze(
  Object.fromEntries(Object.entries(PouliEdition.models).map(([key, m]) => [key, m.loadTimeoutMs ?? 180_000]))
);

export class PouliNativeManager {
  #process = null;
  #apiKey = null;
  #idleTimer = null;
  #isStarting = false;
  #startPromise = null;
  #observerRegistered = false;
  #currentModelTier = null;
  #gpuDevice; // undefined = not probed yet, null = let llama.cpp decide
  #gpuTotalMiB = 0;
  #gpuName = "";
  #visionLoaded = false; // whether the running server was started with vision
  #voiceRoom = false; // Talk mode is on: leave room for Whisper on the card
  #marginMiB = 0; // the margin the running server was started with
  #activeRequests = 0;
  #skipWarmUp = false;

  constructor() {
    this.#registerShutdownObserver();
  }

  #registerShutdownObserver() {
    if (this.#observerRegistered) {
      return;
    }
    const observer = {
      observe: (subject, topic) => {
        if (topic === "quit-application-granted") {
          this.stop();
        }
      },
    };
    lazy.obs.addObserver(observer, "quit-application-granted", false);
    this.#observerRegistered = true;
  }

  // Use a shared directory across ALL profiles on the machine
  #getSharedDir() {
    try {
      const envLocal = lazy.env.get("LOCALAPPDATA");
      if (envLocal) {
        const dir = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
        dir.initWithPath(envLocal);
        dir.append(PouliEdition.sharedDirName);
        dir.append("pouli");
        if (!dir.exists()) {
          dir.create(Ci.nsIFile.DIRECTORY_TYPE, 0o755);
        }
        return dir;
      }
    } catch (_) {}
    return lazy.dirsvc.get("TmpD", Ci.nsIFile);
  }

  #readSharedFile(leafName) {
    try {
      const file = this.#getSharedDir();
      file.append(leafName);
      if (file.exists()) {
        const stream = Cc["@mozilla.org/network/file-input-stream;1"].createInstance(Ci.nsIFileInputStream);
        stream.init(file, 0x01, 0o400, 0);
        const cstream = Cc["@mozilla.org/intl/converter-input-stream;1"].createInstance(Ci.nsIConverterInputStream);
        cstream.init(stream, "UTF-8", 1024, Ci.nsIConverterInputStream.DEFAULT_REPLACEMENT_CHARACTER);
        let str = {};
        cstream.readString(1024, str);
        cstream.close();
        return str.value.trim();
      }
    } catch (_) {}
    return null;
  }

  #writeSharedFile(leafName, content) {
    try {
      const file = this.#getSharedDir();
      file.append(leafName);
      if (file.exists()) {
        file.remove(false);
      }

      const foStream = Cc["@mozilla.org/network/file-output-stream;1"].createInstance(Ci.nsIFileOutputStream);
      foStream.init(file, 0x02 | 0x08 | 0x20, 0o600, 0);
      const converter = Cc["@mozilla.org/intl/converter-output-stream;1"].createInstance(Ci.nsIConverterOutputStream);
      converter.init(foStream, "UTF-8");
      converter.writeString(content);
      converter.close();
    } catch (_) {}
  }

  #deleteSharedFiles() {
    try {
      const dir = this.#getSharedDir();
      const kFile = dir.clone();
      kFile.append("mov_pouli_session.key");
      if (kFile.exists()) kFile.remove(false);

      const sFile = dir.clone();
      sFile.append("mov_pouli_status.json");
      if (sFile.exists()) sFile.remove(false);
    } catch (_) {}
  }

  #generateApiKey() {
    const arr = new Uint8Array(16);
    crypto.getRandomValues(arr);
    return Array.from(arr, b => b.toString(16).padStart(2, "0")).join("");
  }

  #resolveLlamaServerExe() {
    // An edition may ship its own engine build in <edition folder>/bin
    // (e.g. a newer llama.cpp for a newer model), leaving Mov's untouched.
    if (PouliEdition.ownEngine && PouliEdition.folderPath) {
      try {
        const own = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
        own.initWithPath(PouliEdition.folderPath);
        own.append("bin");
        own.append("llama-server.exe");
        if (own.exists()) return own;
      } catch (_) {}
    }

    try {
      const directExe = lazy.dirsvc.get("GreD", Ci.nsIFile);
      directExe.append("pouli");
      directExe.append("bin");
      directExe.append("llama-server.exe");
      if (directExe.exists()) return directExe;
    } catch (_) {}

    try {
      const compExe = lazy.dirsvc.get("GreD", Ci.nsIFile);
      compExe.append("browser");
      compExe.append("components");
      compExe.append("pouli");
      compExe.append("bin");
      compExe.append("llama-server.exe");
      if (compExe.exists()) return compExe;
    } catch (_) {}

    try {
      const devExe = lazy.dirsvc.get("GreD", Ci.nsIFile);
      if (devExe.path.includes("obj-")) {
        let repoRoot = devExe.parent.parent.parent;
        repoRoot.append("browser");
        repoRoot.append("components");
        repoRoot.append("pouli");
        repoRoot.append("bin");
        repoRoot.append("llama-server.exe");
        if (repoRoot.exists()) return repoRoot;
      }
    } catch (_) {}

    return null;
  }

  #resolveModelFile(tier = "fast") {
    // Newest model first, older ones as fallbacks.
    for (const fileName of MODEL_FILES[modelKeyForTier(tier)]) {
      const found = this.#findModelFile(fileName);
      if (found) {
        return found;
      }
    }
    return null;
  }

  #findModelFile(fileName) {
    try {
      const envLocal = lazy.env.get("LOCALAPPDATA");
      if (envLocal) {
        const localAppDir = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
        localAppDir.initWithPath(envLocal);
        localAppDir.append(PouliEdition.sharedDirName);
        localAppDir.append("pouli");
        localAppDir.append("models");
        localAppDir.append(fileName);
        if (localAppDir.exists() && localAppDir.fileSize > 10000000) return localAppDir;
      }
    } catch (_) {}

    try {
      const compModel = lazy.dirsvc.get("GreD", Ci.nsIFile);
      compModel.append("browser");
      compModel.append("components");
      compModel.append("pouli");
      compModel.append("models");
      compModel.append(fileName);
      if (compModel.exists() && compModel.fileSize > 10000000) return compModel;
    } catch (_) {}

    try {
      const directModel = lazy.dirsvc.get("GreD", Ci.nsIFile);
      directModel.append("pouli");
      directModel.append("models");
      directModel.append(fileName);
      if (directModel.exists() && directModel.fileSize > 10000000) return directModel;
    } catch (_) {}

    try {
      const devModel = lazy.dirsvc.get("GreD", Ci.nsIFile);
      if (devModel.path.includes("obj-")) {
        let repoRoot = devModel.parent.parent.parent;
        repoRoot.append("browser");
        repoRoot.append("components");
        repoRoot.append("pouli");
        repoRoot.append("models");
        repoRoot.append(fileName);
        if (repoRoot.exists() && repoRoot.fileSize > 10000000) return repoRoot;
      }
    } catch (_) {}

    return null;
  }

  /**
   * Pick the GPU llama-server should use: the dedicated card with the most
   * memory, skipping integrated graphics when a dedicated one exists. Laptops
   * often list the Intel iGPU first, and using it is much slower.
   */
  async #pickGpuDevice(exeFile) {
    if (this.#gpuDevice !== undefined) {
      return this.#gpuDevice;
    }
    this.#gpuDevice = null;
    try {
      const proc = await lazy.Subprocess.call({
        command: exeFile.path,
        arguments: ["--list-devices"],
        stderr: "stdout",
      });
      const timeout = lazy.setTimeout(() => proc.kill(), 8000);
      let out = "";
      let chunk;
      while ((chunk = await proc.stdout.readString())) {
        out += chunk;
      }
      await proc.wait();
      lazy.clearTimeout(timeout);
      const gpu = parseGpuChoice(out);
      this.#gpuDevice = gpu?.id ?? null;
      this.#gpuTotalMiB = gpu?.totalMiB ?? 0;
      this.#gpuName = gpu?.name ?? "";
      console.log(
        "[PouliNative] GPU choice:",
        this.#gpuDevice ? `${this.#gpuDevice} (${this.#gpuTotalMiB} MiB)` : "llama.cpp default"
      );
    } catch (err) {
      console.warn("[PouliNative] Could not list GPUs, letting llama.cpp choose:", err);
    }
    return this.#gpuDevice;
  }

  /**
   * The first large prompt after start-up compiles GPU programs (~10 s on
   * Vulkan). Do it in the background so the user's first document doesn't
   * pay for it. Harmless if the driver already cached them.
   */
  #warmUp() {
    const filler = "The quick brown fox jumps over the lazy dog near the quiet riverbank. ".repeat(170);
    fetch(`${BASE_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.#apiKey}` },
      body: JSON.stringify({
        messages: [{ role: "user", content: `Reply with OK.\n\n${filler}` }],
        max_tokens: 1,
        stream: false,
        chat_template_kwargs: PouliEdition.chatTemplateKwargs(false),
      }),
    }).catch(() => {});
  }

  /** The user's Image understanding switch (default on). */
  get visionEnabled() {
    return Services.prefs.getBoolPref(PREF_VISION, true);
  }

  #resolveVisionFile(tier) {
    for (const fileName of VISION_FILES[modelKeyForTier(tier)]) {
      const found = this.#findModelFile(fileName);
      if (found && found.exists()) {
        return found;
      }
    }
    return null;
  }

  /** Is the vision file for this mode's model on disk? */
  isVisionInstalled(tier = "fast") {
    const file = this.#resolveVisionFile(tier);
    return !!(file && file.exists());
  }

  /** Should the server for this mode load vision? (switch on + file present) */
  #wantsVision(tier) {
    return this.visionEnabled && this.isVisionInstalled(tier);
  }

  /** True once a server with vision is running for this mode. */
  hasVision(tier = "fast") {
    return this.isReadyFor(tier) && this.#visionLoaded;
  }

  /**
   * Vision on the GPU is fast (~2 s per image) but on small cards it pushes
   * part of the language model to the CPU, slowing every reply. Only offload
   * when the card has room for the model, the vision part and a margin.
   */
  #visionOnGpu(modelFile) {
    if (!this.#gpuTotalMiB) {
      return false;
    }
    const modelMiB = modelFile.fileSize / (1024 * 1024);
    return this.#gpuTotalMiB >= modelMiB + 2048;
  }

  /** Is this card too small for the model, its working memory and Whisper together? */
  #tightWithVoice(modelFile) {
    const modelMiB = modelFile.fileSize / (1024 * 1024);
    return this.#gpuTotalMiB > 0 && this.#gpuTotalMiB < modelMiB + 1024 + this.#voiceRoomMiB;
  }

  get #voiceRoomMiB() {
    return Math.max(0, Math.min(8192, Services.prefs.getIntPref(PREF_VOICE_ROOM, VOICE_ROOM_MIB)));
  }

  /**
   * Talk mode starts: leave room for Whisper on a small graphics card. If the
   * engine already runs without that room, it is reloaded (~6 s), unless it is
   * answering, belongs to another window, or its model is big. `beforeReload`
   * runs first, to unload Whisper, so the free memory is measured without it.
   */
  async makeRoomForVoice(tier = "fast", beforeReload = null) {
    this.#voiceRoom = true;
    if (this.#isStarting) {
      await this.#startPromise;
    }
    if (!this.isReadyFor(tier)) {
      // Not loaded yet: load it now, with the room, before Whisper.
      if (!this.#activeRequests) {
        beforeReload?.();
        await this.ensureRunning(tier);
      }
      return;
    }
    const modelFile = this.#resolveModelFile(tier);
    if (
      !modelFile ||
      this.#activeRequests ||
      this.#marginMiB >= this.#voiceRoomMiB ||
      modelFile.fileSize > VOICE_RELOAD_MAX_BYTES ||
      !this.#tightWithVoice(modelFile)
    ) {
      return;
    }
    console.log(`[PouliNative] Reloading with ${this.#voiceRoomMiB} MiB free for speech recognition`);
    beforeReload?.();
    this.stop();
    this.#skipWarmUp = true; // the GPU programs are built already
    try {
      await new Promise(resolve => lazy.setTimeout(resolve, 400));
      await this.ensureRunning(tier);
    } finally {
      this.#skipWarmUp = false;
    }
  }

  /** Talk mode ended: the engine uses the whole card again the next time it loads. */
  releaseVoiceRoom() {
    this.#voiceRoom = false;
  }

  #getOptimalThreads() {
    try {
      const cores = lazy.sysinfo.getProperty("cpucount") || 4;
      return String(Math.max(1, Math.min(8, cores - 1)));
    } catch (_) {
      return "4";
    }
  }

  async #checkLiveHealth(key) {
    if (!key) return false;
    try {
      const res = await fetch(`${BASE_URL}/health`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(600),
      });
      return res.ok;
    } catch (_) {
      return false;
    }
  }

  async getLockConflict(requestedTier) {
    const targetModel = modelKeyForTier(requestedTier);
    const sharedKey = this.#readSharedFile("mov_pouli_session.key");
    if (!sharedKey) return null;

    const isAlive = await this.#checkLiveHealth(sharedKey);
    if (!isAlive) return null;

    const rawStatus = this.#readSharedFile("mov_pouli_status.json");
    let activeSharedTier = "fast";
    if (rawStatus) {
      try {
        activeSharedTier = JSON.parse(rawStatus).tier || "fast";
      } catch (_) {}
    }

    const activeModel = modelKeyForTier(activeSharedTier);

    // If another window owns the process and the requested model is different
    if (!this.#process && activeModel !== targetModel) {
      return {
        hasConflict: true,
        activeTier: activeSharedTier,
      };
    }
    return null;
  }

  async ensureRunning(tier = "fast") {
    this.#resetIdleTimer();

    const targetModel = modelKeyForTier(tier);

    const wantVision = this.#wantsVision(tier);

    // 1. If this window owns the running process
    if (this.#process && this.#process.isRunning) {
      if (this.#currentModelTier === targetModel && this.#visionLoaded === wantVision) {
        // Started but still loading: wait, or the request fails with "Loading model".
        return this.#isStarting ? this.#startPromise : undefined;
      }
      this.stop();
      await new Promise(resolve => lazy.setTimeout(resolve, 400));
      // Switched while loading: let the interrupted start end first, or this
      // one would join it and the new model would never start.
      await this.#startPromise?.catch(() => {});
    }

    // 2. Check if another window/profile is actively running the engine
    const sharedKey = this.#readSharedFile("mov_pouli_session.key");
    if (sharedKey && (await this.#checkLiveHealth(sharedKey))) {
      const rawStatus = this.#readSharedFile("mov_pouli_status.json");
      let activeSharedTier = "fast";
      let sharedVision = false;
      if (rawStatus) {
        try {
          const status = JSON.parse(rawStatus);
          activeSharedTier = status.tier || "fast";
          sharedVision = !!status.vision;
        } catch (_) {}
      }

      const activeModel = modelKeyForTier(activeSharedTier);

      if (activeModel === targetModel) {
        // Reuse the other window's server, with whatever vision it has.
        this.#apiKey = sharedKey;
        this.#currentModelTier = targetModel;
        this.#visionLoaded = sharedVision;
        return;
      }

      // If another window is running a DIFFERENT model: DO NOT SPAWN A SECOND PROCESS
      if (!this.#process) {
        this.#apiKey = sharedKey;
        this.#currentModelTier = activeModel;
        const err = new Error("ENGINE_LOCKED_BY_OTHER_WINDOW");
        err.activeTier = activeSharedTier;
        throw err;
      }
    }

    if (this.#isStarting) {
      await this.#startPromise;
      return this.#currentModelTier === targetModel ? undefined : this.ensureRunning(tier);
    }

    this.#isStarting = true;
    this.#startPromise = (async () => {
      try {
        const exeFile = this.#resolveLlamaServerExe();
        const modelFile = this.#resolveModelFile(tier);

        if (!exeFile || !exeFile.exists()) {
          throw new Error("Yapay zekâ motoru (llama-server.exe) bulunamadı.");
        }
        if (!modelFile || !modelFile.exists()) {
          throw new Error(
            `Yapay zekâ modeli kurulu değil (${MODEL_FILES[modelKeyForTier(tier)][0]}).`
          );
        }

        this.#apiKey = this.#generateApiKey();
        this.#writeSharedFile("mov_pouli_session.key", this.#apiKey);
        const visionFile = wantVision ? this.#resolveVisionFile(tier) : null;
        this.#writeSharedFile(
          "mov_pouli_status.json",
          JSON.stringify({ tier, vision: !!visionFile, timestamp: Date.now() })
        );

        const process = Cc["@mozilla.org/process/util;1"].createInstance(Ci.nsIProcess);
        process.init(exeFile);
        process.startHidden = true;
        process.noShell = true;

        const threads = this.#getOptimalThreads();
        const device = await this.#pickGpuDevice(exeFile);
        // No -ngl: llama.cpp fits as many layers as the GPU can hold. Its
        // default safety margin is large enough that on a 4 GB card the 4B
        // "doesn't fit" and half its layers run on the CPU (43 → 20 tokens/s
        // measured); a 256 MB margin keeps it fully on the GPU.
        const visionOnGpu = !!visionFile && this.#visionOnGpu(modelFile);
        // Vision on the GPU needs ~250 MB of working room on top of the model.
        let margin = visionOnGpu ? FIT_MARGIN_MIB * 2 : FIT_MARGIN_MIB;
        if (this.#voiceRoom && this.#tightWithVoice(modelFile)) {
          margin = Math.max(margin, this.#voiceRoomMiB);
        }
        const args = [
          "-m", modelFile.path,
          "--fit-target", String(margin),
          "-c", String(CONTEXT_SIZE[tier] ?? tierConfig(tier).contextSize),
          "-np", "1",
          "--jinja",
          "--port", String(PORT),
          "--host", HOST,
          "--api-key", this.#apiKey,
          "-t", threads,
        ];
        if (device) {
          args.push("--device", device);
        }
        // Edition-specific engine options (none for the standard edition).
        args.push(...(PouliEdition.serverArgs?.(tier) ?? []));
        if (visionFile) {
          args.push("--mmproj", visionFile.path, "--image-max-tokens", String(IMAGE_MAX_TOKENS));
          if (!visionOnGpu) {
            args.push("--no-mmproj-offload");
          }
        }
        console.log(
          `[PouliNative] Starting ${modelFile.leafName} on ${device || "default device"}` +
            (visionFile ? ` with vision on the ${visionOnGpu ? "GPU" : "CPU"}` : " (no vision)")
        );

        process.runw(false, args, args.length);
        this.#process = process;
        this.#currentModelTier = targetModel;
        this.#visionLoaded = !!visionFile;
        this.#marginMiB = margin;

        await this.#pollHealth(HEALTH_POLL_TIMEOUT_MS[targetModel] ?? 180_000);
        // The idle time counts from here, not from the start of a long load.
        this.#resetIdleTimer();
        if (!this.#skipWarmUp && PouliEdition.warmUp !== false) {
          this.#warmUp();
        }
      } finally {
        this.#isStarting = false;
        this.#startPromise = null;
      }
    })();

    return this.#startPromise;
  }

  async #pollHealth(timeoutMs) {
    const startTime = Date.now();
    const started = this.#process;

    while (Date.now() - startTime < timeoutMs) {
      if (this.#process !== started) {
        // Stopped, or replaced by another model, while it was loading.
        throw new Error("ENGINE_START_REPLACED");
      }
      if (this.#process && !this.#process.isRunning) {
        throw new Error("Yapay zekâ motoru açılırken kapandı.");
      }

      try {
        const response = await fetch(`${BASE_URL}/health`, {
          headers: { Authorization: `Bearer ${this.#apiKey}` },
        });

        if (response.ok) {
          return true;
        }
      } catch (_err) {}

      await new Promise(resolve => lazy.setTimeout(resolve, HEALTH_POLL_INTERVAL_MS));
    }

    this.stop();
    throw new Error(
      `Model ${Math.round(timeoutMs / 1000)} saniye içinde yüklenemedi. ` +
        "Disk veya bellek meşgul olabilir; biraz sonra yeniden deneyin."
    );
  }

  #resetIdleTimer() {
    if (this.#idleTimer) {
      lazy.clearTimeout(this.#idleTimer);
    }
    this.#idleTimer = lazy.setTimeout(() => {
      if (this.#isStarting) {
        // Still loading from a slow disk: that isn't idle.
        this.#resetIdleTimer();
        return;
      }
      this.stop();
    }, EVICTION_TIMEOUT_MS);
  }

  /** POST to llama-server, re-reading the shared key once on 401. */
  async #post(body, signal) {
    const send = () =>
      fetch(`${BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.#apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });

    let response = await send();
    if (response.status === 401) {
      const freshKey = this.#readSharedFile("mov_pouli_session.key");
      if (freshKey && freshKey !== this.#apiKey) {
        this.#apiKey = freshKey;
        response = await send();
      }
    }
    if (!response.ok) {
      const errText = await response.text();
      let err = null;
      try {
        err = JSON.parse(errText)?.error;
      } catch (_) {}
      if (err?.type === "exceed_context_size_error") {
        throw new ContextOverflowError(err.n_prompt_tokens, err.n_ctx);
      }
      throw new Error(`llama-server responded with HTTP ${response.status}: ${errText}`);
    }
    return response;
  }

  /**
   * Chat completion returning { content, reasoning, finishReason }.
   * With `thinking`, Qwen 3.5 reasons first (reasoning comes back separately).
   * With `onDelta`, the reply streams and onDelta({ content, reasoning }) is
   * called with the text so far.
   */
  async chatCompletionDetailed({
    messages,
    temperature = 0.7,
    maxTokens = 512,
    tier = "fast",
    signal = null,
    thinking = false,
    onDelta = null,
    sampling = {},
  }) {
    await this.ensureRunning(tier);
    this.#activeRequests++;
    try {
      const response = await this.#post(
        {
          messages: normalizeMessages(messages),
          temperature,
          max_tokens: maxTokens,
          stream: !!onDelta,
          chat_template_kwargs: PouliEdition.chatTemplateKwargs(!!thinking),
          // Per-model sampling (PouliEdition.sys.mjs).
          ...PouliEdition.sampling(!!thinking),
          ...sampling,
        },
        signal
      );

      if (!onDelta) {
        const json = await response.json();
        const choice = json.choices?.[0] ?? {};
        return splitReasoning(choice.message?.content, choice.message?.reasoning_content, choice.finish_reason);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const state = { buffer: "", content: "", reasoning: "", finishReason: null };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        this.#resetIdleTimer();
        state.buffer += decoder.decode(value, { stream: true });
        if (consumeSseLines(state)) {
          const repeatAt = PouliEdition.stopRepeats ? repeatStart(state.content) : -1;
          if (repeatAt > 0) {
            // Caught in a loop: keep what came before it. Closing the stream
            // makes the engine stop writing.
            state.content = state.content.slice(0, repeatAt).trimEnd();
            state.finishReason = "stop";
            onDelta({ content: state.content, reasoning: state.reasoning });
            await reader.cancel().catch(() => {});
            break;
          }
          onDelta({ content: state.content, reasoning: state.reasoning });
        }
      }
      return splitReasoning(state.content, state.reasoning, state.finishReason);
    } finally {
      this.#activeRequests--;
      this.#resetIdleTimer();
    }
  }

  /**
   * One non-streaming request with caller-supplied fields (e.g. tools), using
   * the edition's sampling and thinking settings unless the body overrides
   * them. Returns llama-server's JSON reply as is.
   */
  async completeRaw(body, { tier = "fast", signal = null } = {}) {
    await this.ensureRunning(tier);
    this.#activeRequests++;
    try {
      const response = await this.#post(
        {
          chat_template_kwargs: PouliEdition.chatTemplateKwargs(false),
          ...PouliEdition.sampling(false),
          ...body,
          messages: normalizeMessages(body.messages),
          stream: false,
        },
        signal
      );
      return await response.json();
    } finally {
      this.#activeRequests--;
      this.#resetIdleTimer();
    }
  }

  /** Plain text reply (no thinking), for summaries and other internal calls. */
  async chatCompletion(options) {
    return (await this.chatCompletionDetailed({ ...options, thinking: false, onDelta: null })).content;
  }

  /**
   * chatCompletion that always fits the tier's context window: caps the reply
   * length, trims the prompt to the remaining budget, and if llama-server
   * still reports an overflow, re-trims using its exact count and retries once.
   */
  async chatCompletionFitted({
    messages,
    temperature = 0.7,
    maxTokens = 512,
    tier = "fast",
    signal = null,
    thinking = false,
    onDelta = null,
    detailed = false,
    sampling = {},
  }) {
    const contextSize = CONTEXT_SIZE[tier] ?? tierConfig(tier).contextSize;
    // Thinking needs much more room: the reasoning counts against the reply.
    const replyTokens = Math.min(maxTokens, Math.floor(contextSize * (thinking ? 0.55 : 0.35)));
    const margin = 48;
    let budget = contextSize - replyTokens - margin;

    let fitted = fitMessages(messages, budget);
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.chatCompletionDetailed({
          messages: fitted,
          temperature,
          maxTokens: replyTokens,
          tier,
          signal,
          thinking,
          onDelta,
          sampling,
        });
        return detailed ? result : result.content;
      } catch (err) {
        if (!(err instanceof ContextOverflowError) || attempt >= 1) {
          if (err instanceof ContextOverflowError) {
            throw new Error(
              "Bu, modelin bir kerede okuyabileceğinden uzun. Daha kısa bir soru deneyin."
            );
          }
          throw err;
        }
        // Our estimate was low: scale the budget by how far off it was.
        const estimated = messagesTokens(fitted);
        const ratio = estimated / Math.max(1, err.promptTokens);
        budget = Math.floor((err.contextSize - replyTokens - margin) * ratio * 0.9);
        fitted = fitMessages(messages, budget);
      }
    }
  }

  /**
   * Unload the model so that another engine can use the graphics card for a
   * moment. False, and nothing happens, while it is answering, or when the
   * engine belongs to another browser window or profile.
   */
  async freeGraphicsCard() {
    if (this.#activeRequests) {
      return false;
    }
    if (this.#isStarting) {
      // No use in finishing a load that is undone right after. If the process
      // doesn't exist yet, this waits for it, and the next lines stop it.
      const start = this.#startPromise;
      if (this.#process) {
        this.stop();
      }
      await start?.catch(() => {});
    }
    if (this.#process?.isRunning) {
      this.stop();
      await new Promise(resolve => lazy.setTimeout(resolve, 400));
      return true;
    }
    return !(await this.#checkLiveHealth(this.#readSharedFile("mov_pouli_session.key")));
  }

  stop() {
    if (this.#idleTimer) {
      lazy.clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }

    if (this.#process) {
      try {
        if (this.#process.isRunning) {
          this.#process.kill();
        }
      } catch (e) {}
      this.#process = null;
    }

    this.#deleteSharedFiles();
    this.#apiKey = null;
    this.#currentModelTier = null;
    this.#visionLoaded = false;
  }

  /**
   * Is another Mov edition's engine running on this PC? It shares the GPU, so
   * this edition's model may run slower until it unloads (after 3 idle
   * minutes). /health needs no key. Resolves false when there's nothing to
   * watch or nothing answers.
   */
  async isOtherEditionEngineRunning() {
    if (!PouliEdition.watchPort) {
      return false;
    }
    try {
      const res = await fetch(`http://${HOST}:${PouliEdition.watchPort}/health`, {
        signal: AbortSignal.timeout(600),
      });
      // 200 = ready, 503 = still loading; both mean a model is in memory.
      return res.status === 200 || res.status === 503;
    } catch (_) {
      return false;
    }
  }

  /** True if the model for `tier` is already loaded, so replies start right away. */
  isReadyFor(tier) {
    return !!(this.#process && this.#process.isRunning && this.#currentModelTier === modelKeyForTier(tier));
  }

  get isRunning() {
    return !!(this.#process && this.#process.isRunning);
  }

  /**
   * For Settings › Pouli Mou: is the engine loaded, which model, and on
   * which graphics card. gpuName is "" until the engine has started once.
   */
  get engineInfo() {
    return {
      running: this.isRunning,
      model: this.isRunning ? this.#currentModelTier || "" : "",
      gpuName: this.#gpuName,
      gpuMiB: this.#gpuTotalMiB,
    };
  }
}

/**
 * Normalize a reply: if the chat template left <think>…</think> inside the
 * content (older builds), move it to `reasoning`.
 */
function splitReasoning(content, reasoning, finishReason) {
  let text = String(content ?? "");
  let thought = String(reasoning ?? "");
  const m = /^\s*<think>([\s\S]*?)(<\/think>|$)/.exec(text);
  if (m) {
    thought = (thought + "\n" + m[1]).trim();
    text = text.slice(m[0].length);
  }
  text = text.replace(/^\s*<\/think>/, "").trim();
  return { content: text, reasoning: thought.trim(), finishReason: finishReason || null };
}

export const PouliNative = new PouliNativeManager();
/**
 * Choose a device from `llama-server --list-devices` output: the dedicated
 * GPU with the most memory, or null (let llama.cpp decide) if there is none.
 */
export function chooseGpu(listOutput) {
  return parseGpuChoice(listOutput)?.id ?? null;
}

/** Same as chooseGpu, but returns { id, name, totalMiB } (or null). */
export function parseGpuChoice(listOutput) {
  const devices = [];
  for (const m of String(listOutput).matchAll(
    /^\s*((?:Vulkan|CUDA|ROCm|SYCL|Metal)\d+):\s*(.+?)\s*\((\d+) MiB,\s*(\d+) MiB free\)/gm
  )) {
    devices.push({ id: m[1], name: m[2], totalMiB: Number(m[3]) });
  }
  const dedicated = devices
    .filter(d => !INTEGRATED_GPU.test(d.name))
    .sort((a, b) => b.totalMiB - a.totalMiB);
  return dedicated.length ? dedicated[0] : null;
}

const REPEAT_CHARS = 200;

/**
 * Small models can get caught in a loop and write the same paragraph until the
 * space runs out. If the last 200 characters were already written before:
 * where the second copy starts. Otherwise -1.
 */
export function repeatStart(text) {
  const tailAt = text.length - REPEAT_CHARS;
  if (tailAt <= 0) {
    return -1;
  }
  let first = text.indexOf(text.slice(tailAt));
  if (first === tailAt) {
    return -1;
  }
  let second = tailAt;
  while (first > 0 && text[first - 1] === text[second - 1]) {
    first--;
    second--;
  }
  // The full stop before both copies belongs to what stays.
  return second + /^[.!?…"”’)]*/.exec(text.slice(second, second + 5))[0].length;
}

/**
 * Parse complete "data: {...}" lines from a server-sent-events buffer into
 * state.content / state.reasoning. Returns true if anything new arrived.
 */
export function consumeSseLines(state) {
  let changed = false;
  let newline;
  while ((newline = state.buffer.indexOf("\n")) >= 0) {
    const line = state.buffer.slice(0, newline).trim();
    state.buffer = state.buffer.slice(newline + 1);
    if (!line.startsWith("data:")) {
      continue;
    }
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") {
      continue;
    }
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch (_) {
      continue;
    }
    if (chunk.error) {
      throw new Error(chunk.error.message || "llama-server stream error");
    }
    const choice = chunk.choices?.[0];
    if (!choice) {
      continue;
    }
    const r = choice.delta?.reasoning_content || "";
    const c = choice.delta?.content || "";
    if (r || c) {
      state.reasoning += r;
      state.content += c;
      changed = true;
    }
    if (choice.finish_reason) {
      state.finishReason = choice.finish_reason;
    }
  }
  return changed;
}

/**
 * Qwen 3.5's chat template rejects any system message that isn't first
 * ("System message must be at the beginning"). Whatever a caller builds,
 * send exactly one system message, at the start, with all system text merged.
 */
export function normalizeMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const systemText = list
    .filter(m => m?.role === "system" && m.content)
    .map(m => String(m.content))
    .join("\n\n");
  const rest = list.filter(m => m && m.role !== "system");
  return systemText ? [{ role: "system", content: systemText }, ...rest] : rest;
}
