/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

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

// Gecko ESM Timer definitions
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

  #generateApiKey() {
    const arr = new Uint8Array(16);
    crypto.getRandomValues(arr);
    return Array.from(arr, b => b.toString(16).padStart(2, "0")).join("");
  }

  #resolveLlamaServerExe() {
    // 1. Check <AppDir>/pouli/bin/llama-server.exe
    try {
      const directExe = lazy.dirsvc.get("GreD", Ci.nsIFile);
      directExe.append("pouli");
      directExe.append("bin");
      directExe.append("llama-server.exe");
      if (directExe.exists()) {
        return directExe;
      }
    } catch (_) {}

    // 2. Check <AppDir>/browser/components/pouli/bin/llama-server.exe
    try {
      const compExe = lazy.dirsvc.get("GreD", Ci.nsIFile);
      compExe.append("browser");
      compExe.append("components");
      compExe.append("pouli");
      compExe.append("bin");
      compExe.append("llama-server.exe");
      if (compExe.exists()) {
        return compExe;
      }
    } catch (_) {}

    return null;
  }

  #resolve7BModelFile() {
    const fileName = "qwen2.5-7b-instruct-q4_k_m.gguf";

    // 1. Check %LOCALAPPDATA%\Mov\pouli\models\ (Primary location downloaded by installer)
    try {
      const localAppDir = lazy.dirsvc.get("DefLocalD", Ci.nsIFile);
      localAppDir.append("Mov");
      localAppDir.append("pouli");
      localAppDir.append("models");
      localAppDir.append(fileName);
      if (localAppDir.exists() && localAppDir.fileSize > 10000000) {
        return localAppDir;
      }
    } catch (_) {}

    // 2. Check <AppDir>/browser/components/pouli/models/
    try {
      const compModel = lazy.dirsvc.get("GreD", Ci.nsIFile);
      compModel.append("browser");
      compModel.append("components");
      compModel.append("pouli");
      compModel.append("models");
      compModel.append(fileName);
      if (compModel.exists() && compModel.fileSize > 10000000) {
        return compModel;
      }
    } catch (_) {}

    // 3. Check <AppDir>/pouli/models/
    try {
      const directModel = lazy.dirsvc.get("GreD", Ci.nsIFile);
      directModel.append("pouli");
      directModel.append("models");
      directModel.append(fileName);
      if (directModel.exists() && directModel.fileSize > 10000000) {
        return directModel;
      }
    } catch (_) {}

    return null;
  }

  #getOptimalThreads() {
    try {
      const cores = Services.sysinfo.getProperty("numCores") || 4;
      return String(Math.max(1, Math.min(8, cores - 1)));
    } catch (_) {
      return "4";
    }
  }

  async ensureRunning() {
    this.#resetIdleTimer();

    if (this.#process && this.#process.isRunning) {
      return;
    }

    if (this.#isStarting) {
      return this.#startPromise;
    }

    this.#isStarting = true;
    this.#startPromise = (async () => {
      try {
        const exeFile = this.#resolveLlamaServerExe();
        const modelFile = this.#resolve7BModelFile();

        if (!exeFile || !exeFile.exists()) {
          throw new Error(
            `llama-server executable not found in application path.`
          );
        }
        if (!modelFile || !modelFile.exists()) {
          throw new Error(
            `7B Model GGUF not found at expected location (%LOCALAPPDATA%\\Mov\\pouli\\models\\qwen2.5-7b-instruct-q4_k_m.gguf).`
          );
        }

        this.#apiKey = this.#generateApiKey();

        const process = Cc["@mozilla.org/process/util;1"].createInstance(Ci.nsIProcess);
        process.init(exeFile);
        process.startHidden = true;
        process.noShell = true;

        const threads = this.#getOptimalThreads();
        const args = [
          "-m", modelFile.path,
          "-ngl", "16",
          "-c", "2048",
          "-np", "1",
          "--port", String(PORT),
          "--host", HOST,
          "--api-key", this.#apiKey,
          "-t", threads,
        ];

        process.run(false, args, args.length);
        this.#process = process;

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
      } catch (_err) {
        // Expected while server warms up weights
      }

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

  async chatCompletion({ messages, temperature = 0.7, maxTokens = 512 }) {
    await this.ensureRunning();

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
      } catch (e) {
        // Process already stopped
      }
      this.#process = null;
    }

    this.#apiKey = null;
  }

  get isRunning() {
    return !!(this.#process && this.#process.isRunning);
  }
}

export const PouliNative = new PouliNativeManager();