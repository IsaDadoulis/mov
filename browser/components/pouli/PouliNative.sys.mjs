/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const { classes: Cc, interfaces: Ci } = Components;
import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";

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
});

const PORT = 18420;
const HOST = "127.0.0.1";
const BASE_URL = `http://${HOST}:${PORT}`;
const EVICTION_TIMEOUT_MS = 3 * 60 * 1000;
const HEALTH_POLL_INTERVAL_MS = 250;
const HEALTH_POLL_TIMEOUT_MS = 20000;

export class PouliNativeManager {
  #process = null;
  #apiKey = null;
  #idleTimer = null;
  #isStarting = false;
  #startPromise = null;
  #observerRegistered = false;
  #currentModelTier = null;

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
        dir.append("Mov");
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
    const fileName = tier === "extended"
      ? "qwen2.5-7b-instruct-q4_k_m.gguf"
      : "qwen2.5-3b-instruct-q4_k_m.gguf";

    try {
      const envLocal = lazy.env.get("LOCALAPPDATA");
      if (envLocal) {
        const localAppDir = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
        localAppDir.initWithPath(envLocal);
        localAppDir.append("Mov");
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
    const targetModel = requestedTier === "extended" ? "7b" : "3b";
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

    const activeModel = activeSharedTier === "extended" ? "7b" : "3b";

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

    const targetModel = tier === "extended" ? "7b" : "3b";

    // 1. If this window owns the running process
    if (this.#process && this.#process.isRunning) {
      if (this.#currentModelTier === targetModel) {
        return;
      }
      this.stop();
      await new Promise(resolve => lazy.setTimeout(resolve, 400));
    }

    // 2. Check if another window/profile is actively running the engine
    const sharedKey = this.#readSharedFile("mov_pouli_session.key");
    if (sharedKey && (await this.#checkLiveHealth(sharedKey))) {
      const rawStatus = this.#readSharedFile("mov_pouli_status.json");
      let activeSharedTier = "fast";
      if (rawStatus) {
        try {
          activeSharedTier = JSON.parse(rawStatus).tier || "fast";
        } catch (_) {}
      }

      const activeModel = activeSharedTier === "extended" ? "7b" : "3b";

      if (activeModel === targetModel) {
        this.#apiKey = sharedKey;
        this.#currentModelTier = targetModel;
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
      return this.#startPromise;
    }

    this.#isStarting = true;
    this.#startPromise = (async () => {
      try {
        const exeFile = this.#resolveLlamaServerExe();
        const modelFile = this.#resolveModelFile(tier);

        if (!exeFile || !exeFile.exists()) {
          throw new Error("llama-server executable not found in application path.");
        }
        if (!modelFile || !modelFile.exists()) {
          throw new Error(`Model weight not found for ${tier} tier (${modelFile?.leafName || "unknown"}).`);
        }

        this.#apiKey = this.#generateApiKey();
        this.#writeSharedFile("mov_pouli_session.key", this.#apiKey);
        this.#writeSharedFile("mov_pouli_status.json", JSON.stringify({ tier, timestamp: Date.now() }));

        const process = Cc["@mozilla.org/process/util;1"].createInstance(Ci.nsIProcess);
        process.init(exeFile);
        process.startHidden = true;
        process.noShell = true;

        const threads = this.#getOptimalThreads();
        const isExtended = tier === "extended";
        const args = [
          "-m", modelFile.path,
          "-ngl", isExtended ? "16" : "12",
          "-c", isExtended ? "2048" : "4096",
          "-np", "1",
          "--port", String(PORT),
          "--host", HOST,
          "--api-key", this.#apiKey,
          "-t", threads,
        ];

        process.runw(false, args, args.length);
        this.#process = process;
        this.#currentModelTier = targetModel;

        await this.#pollHealth();
      } finally {
        this.#isStarting = false;
        this.#startPromise = null;
      }
    })();

    return this.#startPromise;
  }

  async #pollHealth() {
    const startTime = Date.now();

    while (Date.now() - startTime < HEALTH_POLL_TIMEOUT_MS) {
      if (this.#process && !this.#process.isRunning) {
        throw new Error("llama-server process terminated prematurely during startup.");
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
    throw new Error("Timed out waiting for llama-server to report healthy.");
  }

  #resetIdleTimer() {
    if (this.#idleTimer) {
      lazy.clearTimeout(this.#idleTimer);
    }
    this.#idleTimer = lazy.setTimeout(() => {
      this.stop();
    }, EVICTION_TIMEOUT_MS);
  }

  async chatCompletion({ messages, temperature = 0.7, maxTokens = 512, tier = "fast" }) {
    await this.ensureRunning(tier);

    try {
      const response = await fetch(`${BASE_URL}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.#apiKey}`,
        },
        body: JSON.stringify({
          messages,
          temperature,
          max_tokens: maxTokens,
          stream: false,
        }),
      });

      if (!response.ok) {
        // If 401 occurs, attempt a one-time recovery by re-reading the shared key
        if (response.status === 401) {
          const freshKey = this.#readSharedFile("mov_pouli_session.key");
          if (freshKey && freshKey !== this.#apiKey) {
            this.#apiKey = freshKey;
            const retryRes = await fetch(`${BASE_URL}/v1/chat/completions`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${this.#apiKey}`,
              },
              body: JSON.stringify({
                messages,
                temperature,
                max_tokens: maxTokens,
                stream: false,
              }),
            });
            if (retryRes.ok) {
              const retryJson = await retryRes.json();
              return retryJson.choices?.[0]?.message?.content ?? "";
            }
          }
        }
        const errText = await response.text();
        throw new Error(`llama-server responded with HTTP ${response.status}: ${errText}`);
      }

      const json = await response.json();
      return json.choices?.[0]?.message?.content ?? "";
    } finally {
      this.#resetIdleTimer();
    }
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
  }

  get isRunning() {
    return !!(this.#process && this.#process.isRunning);
  }
}

function fileNameFromTier(tier) {
  return tier === "extended"
    ? "qwen2.5-7b-instruct-q4_k_m.gguf"
    : "qwen2.5-3b-instruct-q4_k_m.gguf";
}

export const PouliNative = new PouliNativeManager();