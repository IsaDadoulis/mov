/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

/* global ExtensionAPI */

/**
 * Mov AI Experiment API
 *
 * Privileged bridge between the Pouli WebExtension and Firefox's
 * built-in ML engine (toolkit/components/ml/).  Selects the
 * "best-llama" backend so we get native GPU inference when available
 * (llama.cpp on the RTX 3050) and automatic WASM fallback otherwise.
 */

let gEngine = null;
let gStatus = "idle";   // idle | loading | ready | error
let gError  = null;

// ── Default model configuration ──────────────────────────────────
// Change modelId / modelFile to swap models without touching code.
const DEFAULT_MODEL = {
  taskName:  "text-generation",
  backend:   "best-llama",
  modelHub:  "huggingface",
  modelId:   "Qwen/Qwen2.5-3B-Instruct-GGUF",
  modelFile: "qwen2.5-3b-instruct-q4_k_m.gguf",
};

this.movai = class extends ExtensionAPI {

  onShutdown() {
    // Release resources when the extension is disabled / removed.
    if (gEngine) {
      try { gEngine.terminate?.(); } catch (_) {}
      gEngine = null;
      gStatus = "idle";
      gError  = null;
    }
  }

  getAPI(_context) {
    return {
      movai: {

        /* ── initEngine ─────────────────────────────────────────
         * Lazily create the inference engine.  The first call
         * triggers a ~2 GB model download (via ModelHub → OPFS).
         * Subsequent calls return immediately.
         */
        async initEngine(config = {}) {
          if (gEngine) {
            return { status: "ready" };
          }

          gStatus = "loading";
          gError  = null;

          try {
            const { createEngine, BACKENDS } = ChromeUtils.importESModule(
              "chrome://global/content/ml/EngineProcess.sys.mjs"
            );

            const opts = {
              taskName:   config.taskName || DEFAULT_MODEL.taskName,
              backend:    DEFAULT_MODEL.backend,
              engineId:   "movai-pouli",
              numContext:  2048,   // LlamaCpp default is 700 — far too small
            };

            // ── Local-first model resolution ─────────────────
            // If a bundled GGUF exists in <install>/models/, use it
            // (true offline out-of-the-box).  Otherwise fall back to
            // a HuggingFace download via ModelHub.
            const modelFile = config.modelFile || DEFAULT_MODEL.modelFile;
            let localPath = null;
            try {
              const modelDir = Services.dirsvc.get("GreD", Ci.nsIFile);
              modelDir.append("models");
              modelDir.append(modelFile);
              if (modelDir.exists()) {
                localPath = modelDir.path;
              }
            } catch (_) { /* dirsvc lookup may fail — fine, use remote */ }

            if (localPath) {
              opts.modelFile = localPath;
              console.log("[Pouli] Using bundled model:", localPath);
            } else {
              opts.modelHub  = config.modelHub || DEFAULT_MODEL.modelHub;
              opts.modelId   = config.modelId  || DEFAULT_MODEL.modelId;
              if (modelFile) {
                opts.modelFile = modelFile;
              }
              console.log("[Pouli] No bundled model — downloading from", opts.modelId);
            }

            gEngine = await createEngine(opts);
            gStatus = "ready";
            return { status: "ready" };

          } catch (e) {
            gStatus = "error";
            gError  = e?.message || String(e);
            console.error("[Pouli] Engine init failed:", gError);
            throw e;
          }
        },

        /* ── generate ───────────────────────────────────────────
         * Send an array of chat messages and get the model's reply.
         *
         *   messages: [{role:"system", content:"…"},
         *             {role:"user",   content:"…"}]
         *
         * The llama.cpp backend applies the model's chat template
         * automatically (formatChat).
         */
        async generate(messages, options = {}) {
          if (!gEngine) {
            throw new Error("Engine not initialised — call initEngine() first.");
          }

          try {
            const result = await gEngine.run({
              args: messages,
            });

            // LlamaCppPipeline returns {finalOutput, metrics, ok, done}.
            const text = result?.finalOutput ?? String(result ?? "");

            return {
              text,
              metrics: result?.metrics
                ? {
                    tokensPerSecond:  result.metrics.tokensPerSecond,
                    inferenceTime:    result.metrics.inferenceTime,
                    outputTokens:     result.metrics.outputTokens,
                    timeToFirstToken: result.metrics.timeToFirstToken,
                  }
                : null,
            };
          } catch (e) {
            console.error("[Pouli] generate() failed:", e?.message || e);
            throw e;
          }
        },

        /* ── getStatus ──────────────────────────────────────────
         * Quick health-check the sidebar polls on open.
         */
        async getStatus() {
          return {
            status: gStatus,
            error:  gError,
            model:  DEFAULT_MODEL.modelId,
          };
        },
      },
    };
  }
};