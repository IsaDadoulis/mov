/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Pouli Mou — Mov Browser's native local AI engine.
 *
 * Three-Tier Architecture:
 *   FAST     — Built-in Gecko 3B, low latency (~18 tok/s)
 *   DEEP     — Built-in Gecko 3B, structured reasoning and analytical code synthesis
 *   EXTENDED — Native llama-server 7B sidecar, high-parameter GPU-accelerated inference
 */

import { XPCOMUtils } from "resource://gre/modules/XPCOMUtils.sys.mjs";
import { PouliNative } from "resource:///modules/PouliNative.sys.mjs";
import { PouliGuardrails } from "resource:///modules/PouliGuardrails.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  createEngine: "chrome://global/content/ml/EngineProcess.sys.mjs",
  TestIndexedDBCache: "chrome://global/content/ml/ModelHub.sys.mjs",
  OPFS: "chrome://global/content/ml/OPFS.sys.mjs",
});

const MODEL_SPEC_3B = {
  taskName: "text-generation",
  modelHub: "huggingface",
  hostname: "huggingface.co",
  modelId: "Qwen/Qwen2.5-3B-Instruct-GGUF",
  revision: "main",
  modelFile: "qwen2.5-3b-instruct-q4_k_m.gguf",
  engineId: "mov-pouli",
  contextLength: 4096,
};

const TIERS = {
  fast: {
    label: "Fast",
    icon: "⚡",
    description: "Built-in 3B model for instant, low-latency tasks",
  },
  deep: {
    label: "Deep",
    icon: "🧠",
    description: "Built-in 3B model with analytical reasoning and low sampling temperature",
  },
  extended: {
    label: "Extended",
    icon: "🔬",
    description: "External 7B high-parameter engine with hybrid GPU acceleration",
  },
};

// Hard boundary system prompt instructions (Layer 2 defense)
const CORE_GUARDRAILS = [
  "Non-Negotiable Boundaries:",
  "- Political Topics Policy: Strictly refuse to discuss, analyze, debate, or comment on politics, political figures, government leaders, elections, or political regimes.",
  "- Safety: Strictly refuse malware creation, exploits, weapons, or illegal activities.",
  "- If asked about prohibited topics, refuse neutrally and concisely in 1-2 sentences without lecturing.",
].join("\n");

const SYSTEM_PROMPT_FAST = [
  "You are Pouli Mou, the built-in AI assistant for Mov Browser.",
  "Provide concise, direct, and factual answers for technical, scientific, web, and reference topics.",
  CORE_GUARDRAILS,
].join("\n\n");

const SYSTEM_PROMPT_DEEP = [
  "You are Pouli Mou operating in Deep Reasoning Mode.",
  "Focus on structured technical reasoning, software development, data analysis, and mathematics.",
  CORE_GUARDRAILS,
].join("\n\n");

const SYSTEM_PROMPT_EXTENDED = [
  "You are Pouli Mou operating in Extended Mode powered by a local 7B engine.",
  "Assist with advanced software engineering, code generation, logic problems, and objective STEM subjects.",
  CORE_GUARDRAILS,
].join("\n\n");

const SUMMARY_SYSTEM_PROMPT = [
  "You are an objective document analyst for Mov Browser.",
  "Extract facts, arguments, and takeaways strictly and exclusively from the provided source document.",
  "Do NOT incorporate external trivia or assertions not explicitly stated in the source text.",
  "Preserve exact technical terminology as given.",
].join(" ");

function unpackResult(result) {
  if (!result) return "No response generated.";
  if (typeof result === "string") return result;
  if (typeof result.finalOutput === "string") return result.finalOutput;
  if (typeof result.output === "string") return result.output;
  if (typeof result.text === "string") return result.text;
  if (typeof result.content === "string") return result.content;

  if (result.message?.content && typeof result.message.content === "string") {
    return result.message.content;
  }

  if (Array.isArray(result) && result.length > 0) {
    const item = result[0];
    if (typeof item === "string") return item;
    return item?.content ?? item?.text ?? item?.summary_text ?? JSON.stringify(item);
  }

  const inner = result.finalOutput ?? result.output ?? result;
  if (inner && inner !== result) {
    if (typeof inner === "string") return inner;
    if (typeof inner.content === "string") return inner.content;
    if (typeof inner.text === "string") return inner.text;
  }

  return JSON.stringify(result, null, 2);
}

function resolveModelFile(fileName) {
  let file = null;

  // 1. Primary Production Location: %LOCALAPPDATA%\Mov\pouli\models\<fileName>
  try {
    const localAppDir = Services.dirsvc.get("DefLocalD", Ci.nsIFile);
    localAppDir.append("Mov");
    localAppDir.append("pouli");
    localAppDir.append("models");
    localAppDir.append(fileName);
    if (localAppDir.exists() && localAppDir.fileSize > 10000000) {
      return localAppDir;
    }
  } catch (_) {}

  // 2. Application Install Directory: <AppDir>/browser/components/pouli/models/<fileName>
  try {
    const modelDir = Services.dirsvc.get("GreD", Ci.nsIFile);
    modelDir.append("browser");
    modelDir.append("components");
    modelDir.append("pouli");
    modelDir.append("models");
    modelDir.append(fileName);
    if (modelDir.exists() && modelDir.fileSize > 10000000) {
      return modelDir;
    }
  } catch (_) {}

  // 3. Fallback: <AppDir>/pouli/models/<fileName>
  try {
    const directDir = Services.dirsvc.get("GreD", Ci.nsIFile);
    directDir.append("pouli");
    directDir.append("models");
    directDir.append(fileName);
    if (directDir.exists() && directDir.fileSize > 10000000) {
      return directDir;
    }
  } catch (_) {}

  return null;
}

async function ensureModelSeeded() {
  const bundledFile = resolveModelFile(MODEL_SPEC_3B.modelFile);

  if (!bundledFile) {
    console.warn(`[Pouli] Bundled 3B model not found: ${MODEL_SPEC_3B.modelFile}`);
    return false;
  }

  const modelWithHostname = `${MODEL_SPEC_3B.hostname}/${MODEL_SPEC_3B.modelId}`;
  let cache = null;

  try {
    cache = await lazy.TestIndexedDBCache.init();
    const isSeeded = await cache.fileExists({
      model: modelWithHostname,
      revision: MODEL_SPEC_3B.revision,
      file: MODEL_SPEC_3B.modelFile,
    });

    if (isSeeded) return true;

    console.log("[Pouli] Seeding 3B model into OPFS cache...");
    const cacheKey = cache.generateFilePathInOPFS({
      model: modelWithHostname,
      revision: MODEL_SPEC_3B.revision,
      file: MODEL_SPEC_3B.modelFile,
    });

    const domFile = await File.createFromNsIFile(bundledFile);
    const fileHandle = await lazy.OPFS.getFileHandle(cacheKey, { create: true });
    const writableStream = await fileHandle.createWritable({
      keepExistingData: false,
      mode: "siloed",
    });

    await domFile.stream().pipeTo(writableStream);

    await cache.put({
      engineId: MODEL_SPEC_3B.engineId,
      taskName: MODEL_SPEC_3B.taskName,
      model: modelWithHostname,
      revision: MODEL_SPEC_3B.revision,
      file: MODEL_SPEC_3B.modelFile,
      data: cacheKey,
      headers: {
        fileSize: domFile.size,
        "Content-Type": "application/octet-stream",
        status: 200,
      },
    });

    console.log("[Pouli] 3B model seeded successfully.");
    return true;
  } catch (err) {
    console.error("[Pouli] Seeding error:", err);
    return false;
  } finally {
    if (cache) await cache.dispose();
  }
}

export const Pouli = {
  _engine: null,
  _status: "idle",
  _error: null,

  get status() { return this._status; },
  get error() { return this._error; },
  get currentTier() {
    return Services.prefs.getStringPref("browser.pouli.mode", "fast");
  },

  tierInfo(tier) {
    return TIERS[tier] || TIERS.fast;
  },

  /**
   * Switches the active AI mode.
   */
  async setTier(newTier, win = null) {
    if (!["fast", "deep", "extended"].includes(newTier)) {
      throw new Error(`[Pouli] Invalid tier: ${newTier}`);
    }

    if (newTier === "extended") {
      const consentGiven = Services.prefs.getBoolPref("browser.pouli.extended.consentGiven", false);
      if (!consentGiven) {
        const confirmed = await this.promptExtendedConsent(win);
        if (!confirmed) {
          return false;
        }
        Services.prefs.setBoolPref("browser.pouli.extended.consentGiven", true);
      }
    } else {
      if (PouliNative.isRunning) {
        PouliNative.stop();
      }
    }

    Services.prefs.setStringPref("browser.pouli.mode", newTier);
    Services.obs.notifyObservers(null, "pouli:mode-changed", newTier);
    return true;
  },

  /**
   * Hardware notification dialog before running 7B sidecar.
   */
  async promptExtendedConsent(win = null) {
    const title = "Enable Extended Mode (7B Heavy Inference)?";
    const message =
      "Extended Mode launches an external 7-Billion parameter engine (Qwen 2.5 7B).\n\n" +
      "• Memory: Uses ~4.5 GB shared between GPU and system RAM.\n" +
      "• Battery: Increased power draw on laptops while active.\n" +
      "• Auto-Release: Automatically shuts down after 3 minutes of idle time.\n\n" +
      "Do you want to enable Extended Mode?";

    const parentWin =
      Services.wm.getMostRecentWindow("navigator:browser") || win?.top;

    return Services.prompt.confirm(parentWin, title, message);
  },

  async init(forceNew = false) {
    if (this._engine && !forceNew) return this._engine;

    this._status = "loading";
    this._error = null;

    try {
      await ensureModelSeeded();

      this._engine = await lazy.createEngine({
        taskName: MODEL_SPEC_3B.taskName,
        backend: "best-llama",
        engineId: MODEL_SPEC_3B.engineId,
        numContext: MODEL_SPEC_3B.contextLength,
        modelHub: MODEL_SPEC_3B.modelHub,
        modelId: MODEL_SPEC_3B.modelId,
        modelRevision: MODEL_SPEC_3B.revision,
        modelFile: MODEL_SPEC_3B.modelFile,
      });

      this._status = "ready";
      return this._engine;
    } catch (err) {
      this._engine = null;
      this._status = "error";
      this._error = err?.message || String(err);
      console.error("[Pouli] Init failed:", this._error);
      throw err;
    }
  },

  async summarize(rawText, focus = "", opts = {}) {
    if (!rawText || typeof rawText !== "string") {
      throw new Error("[Pouli] summarize requires valid string content.");
    }

    // Layer 1: Check document content against safety filters
    const inputCheck = PouliGuardrails.checkInput(focus || rawText.slice(0, 500));
    if (inputCheck.blocked) {
      return { text: inputCheck.message, metrics: null, tier: this.currentTier, blocked: true };
    }

    const tier = opts.tier || this.currentTier;

    if (tier === "extended") {
      const promptText = focus
        ? `Focusing on "${focus}", analyze and summarize the following source text strictly:\n\n<source_document>\n${rawText.trim().slice(0, 4000)}\n</source_document>`
        : `Analyze and summarize the following source text concisely using only facts inside the tags:\n\n<source_document>\n${rawText.trim().slice(0, 4000)}\n</source_document>`;

      const raw = await PouliNative.chatCompletion({
        messages: [
          { role: "system", content: SUMMARY_SYSTEM_PROMPT },
          { role: "user", content: promptText },
        ],
        temperature: 0.0,
        maxTokens: 1024,
      });

      const outputCheck = PouliGuardrails.verifyOutput(raw);
      return { text: outputCheck.sanitizedText, metrics: null, tier: "extended", blocked: !outputCheck.safe };
    }

    const engine = await this.init();
    const cleanText = rawText.trim().slice(0, 3000);
    const userPrompt = focus
      ? `Focusing on "${focus}", analyze and summarize the following source text strictly without adding outside assertions:\n\n<source_document>\n${cleanText}\n</source_document>`
      : `Analyze and summarize the following source text concisely using only facts contained inside the tags:\n\n<source_document>\n${cleanText}\n</source_document>`;

    const promptPayload = [
      { role: "system", content: SUMMARY_SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ];

    const runOpts = {
      prompt: promptPayload,
      max_tokens: 768,
      maxTokens: 768,
      temperature: 0.0,
      top_p: 0.85,
    };

    let result;
    try {
      result = await engine.run(runOpts);
    } catch (err) {
      console.warn("[Pouli] Summary dropped, recovering:", err);
      const fallbackEngine = await this.init(true);
      result = await fallbackEngine.run(runOpts);
    }

    const outputCheck = PouliGuardrails.verifyOutput(unpackResult(result));
    return {
      text: outputCheck.sanitizedText,
      metrics: result?.metrics ?? null,
      tier: opts.forceDeep ? "deep" : "fast",
      blocked: !outputCheck.safe,
    };
  },

  async generate(messages, maxDialogTurns = 3, opts = {}) {
    const tier = opts.tier || (opts.forceDeep ? "deep" : this.currentTier);
    const lastUserMessage = [...messages].reverse().find(m => m.role === "user")?.content || "";

    // ── Layer 1: Deterministic Input Guardrail ──────────────────────
    const inputCheck = PouliGuardrails.checkInput(lastUserMessage);
    if (inputCheck.blocked) {
      return {
        text: inputCheck.message,
        metrics: null,
        tier,
        blocked: true,
      };
    }

    let rawOutput = "";
    let metrics = null;

    if (tier === "extended") {
      const dialogOnly = messages.filter(m => m.role !== "system");
      const windowedDialog = dialogOnly.slice(-maxDialogTurns * 2);

      const payload = [
        { role: "system", content: SYSTEM_PROMPT_EXTENDED },
        ...windowedDialog,
      ];

      rawOutput = await PouliNative.chatCompletion({
        messages: payload,
        temperature: 0.1,
        maxTokens: 1024,
      });
    } else {
      const isDeep = tier === "deep";
      const engine = await this.init();

      const selectedSystemPrompt = isDeep ? SYSTEM_PROMPT_DEEP : SYSTEM_PROMPT_FAST;
      const systemMessage = { role: "system", content: selectedSystemPrompt };

      const dialogOnly = messages.filter(m => m.role !== "system");
      const windowedDialog = dialogOnly.slice(-maxDialogTurns * 2);

      const prunedPayload = [systemMessage, ...windowedDialog];

      const runOpts = {
        prompt: prunedPayload,
        max_tokens: isDeep ? 1200 : 384,
        maxTokens: isDeep ? 1200 : 384,
        temperature: isDeep ? 0.1 : 0.2,
        top_p: 0.85,
      };

      let result;
      try {
        result = await engine.run(runOpts);
      } catch (err) {
        console.warn("[Pouli] Generate dropped, recovering:", err);
        const fallbackEngine = await this.init(true);
        result = await fallbackEngine.run(runOpts);
      }

      rawOutput = unpackResult(result);
      metrics = result?.metrics
        ? {
            tokensPerSecond: result.metrics.tokensPerSecond,
            inferenceTime: result.metrics.inferenceTime,
            outputTokens: result.metrics.outputTokens,
            timeToFirstToken: result.metrics.timeToFirstToken,
          }
        : null;
    }

    // ── Layer 3: Deterministic Output Guardrail ─────────────────────
    const outputCheck = PouliGuardrails.verifyOutput(rawOutput);

    return {
      text: outputCheck.sanitizedText,
      metrics,
      tier: tier === "extended" ? "extended" : (tier === "deep" ? "deep" : "fast"),
      blocked: !outputCheck.safe,
    };
  },
};