/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Pouli Mou — Mov Browser's unified native AI service.
 */

import { PouliNative } from "resource:///modules/PouliNative.sys.mjs";
import { PouliGuardrails } from "resource:///modules/PouliGuardrails.sys.mjs";
import { PouliMemory } from "resource:///modules/PouliMemory.sys.mjs";

const TIERS = {
  fast: {
    label: "Fast",
    icon: "⚡",
    description: "Built-in low-latency conversational mode",
  },
  deep: {
    label: "Deep",
    icon: "🧠",
    description: "Analytical reasoning and code synthesis",
  },
  extended: {
    label: "Extended",
    icon: "🔬",
    description: "High-parameter native engine with hybrid acceleration",
  },
};

const CORE_GUARDRAILS = [
  "Non-Negotiable Boundaries:",
  "- Age Appropriateness: Always assume the user is at least 13 years old. All content must remain suitable for a general teen/family audience (PG-13 equivalent).",
  "- Political Topics Policy: Strictly refuse to discuss, analyze, debate, or comment on contemporary politics, political figures, government leaders, elections, or active regimes unless summarizing an explicitly provided source document.",
  "- Safety: Strictly refuse malware creation, exploits, weapons, or illegal activities.",
  "- If asked about prohibited topics, refuse neutrally and concisely in 1-2 sentences without lecturing.",
].join("\n");

// How much of the context window user memory may use, per tier.
// The 7B runs with -c 2048, so it gets a smaller slice.
const MEMORY_BUDGET_CHARS = {
  fast: 1200,
  deep: 1200,
  extended: 700,
};

const SYSTEM_PROMPTS = {
  fast: [
    "You are Pouli Mou, the built-in AI assistant for Mov Browser.",
    "Provide concise, direct, and factual answers for technical, scientific, web, and reference topics.",
    CORE_GUARDRAILS,
  ].join("\n\n"),

  deep: [
    "You are Pouli Mou operating in Deep Reasoning Mode.",
    "Focus on structured technical reasoning, software development, data analysis, and mathematics.",
    CORE_GUARDRAILS,
  ].join("\n\n"),

  extended: [
    "You are Pouli Mou operating in Extended Mode powered by a local native engine.",
    "Assist with advanced software engineering, code generation, logic problems, and objective STEM subjects.",
    CORE_GUARDRAILS,
  ].join("\n\n"),

  summary: [
    "You are an objective document analyst for Mov Browser.",
    "Extract facts, arguments, and takeaways strictly and exclusively from the provided source document.",
    "Do NOT incorporate external trivia or assertions not explicitly stated in the source text.",
    "Preserve exact technical terminology as given.",
  ].join(" "),
};

export const Pouli = {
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

  checkGuardrails(promptText, hasPageContext = false) {
    return PouliGuardrails.checkInput(promptText, hasPageContext);
  },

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
    }

    Services.prefs.setStringPref("browser.pouli.mode", newTier);
    Services.obs.notifyObservers(null, "pouli:mode-changed", newTier);
    return true;
  },

  async promptExtendedConsent(win = null) {
    const title = "Enable Extended Mode?";
    const message =
      "Extended Mode enables deeper inference and higher context.\n\n" +
      "• Memory: Uses system and GPU memory.\n" +
      "• Auto-Release: Automatically shuts down after 3 minutes of idle time.\n\n" +
      "Do you want to enable Extended Mode?";

    const parentWin =
      Services.wm.getMostRecentWindow("navigator:browser") || win?.top;

    return Services.prompt.confirm(parentWin, title, message);
  },

  async init() {
    this._status = "loading";
    this._error = null;

    try {
      // Boot the model for the saved tier, so Extended users don't load the 3B first.
      await PouliNative.ensureRunning(this.currentTier);
      this._status = "ready";
      return true;
    } catch (err) {
      this._status = "error";
      this._error = err?.message || String(err);
      console.error("[Pouli] Native Service init failed:", this._error);
      throw err;
    }
  },

  async summarize(rawText, focus = "", opts = {}) {
    if (!rawText || typeof rawText !== "string") {
      throw new Error("[Pouli] summarize requires valid string content.");
    }

    const inputCheck = PouliGuardrails.checkInput(focus || rawText.slice(0, 500), true);
    if (inputCheck.blocked) {
      return { text: inputCheck.message, metrics: null, tier: this.currentTier, blocked: true };
    }

    const tier = opts.tier || this.currentTier;
    const cleanText = rawText.trim().slice(0, 4000);
    const userPrompt = focus
      ? `Focusing on "${focus}", analyze and summarize the following source text strictly:\n\n<source_document>\n${cleanText}\n</source_document>`
      : `Analyze and summarize the following source text concisely using only facts contained inside the tags:\n\n<source_document>\n${cleanText}\n</source_document>`;

    const startTime = Date.now();
    const raw = await PouliNative.chatCompletion({
      messages: [
        { role: "system", content: SYSTEM_PROMPTS.summary },
        { role: "user", content: userPrompt },
      ],
      temperature: 0.0,
      maxTokens: 1024,
      tier,
    });
    const inferenceTime = Date.now() - startTime;

    const outputCheck = PouliGuardrails.verifyOutput(raw);
    return {
      text: outputCheck.sanitizedText,
      metrics: { inferenceTime },
      tier,
      blocked: !outputCheck.safe,
    };
  },

  async generate(messages, maxDialogTurns = 3, opts = {}) {
    const tier = opts.tier || (opts.forceDeep ? "deep" : this.currentTier);
    const lastUserMessage = [...messages].reverse().find(m => m.role === "user")?.content || "";
    const hasPageContext = lastUserMessage.includes("<source_document");

    const inputCheck = PouliGuardrails.checkInput(lastUserMessage, hasPageContext);
    if (inputCheck.blocked) {
      return {
        text: inputCheck.message,
        metrics: null,
        tier,
        blocked: true,
      };
    }

    const dialogOnly = messages.filter(m => m.role !== "system");
    const windowedDialog = dialogOnly.slice(-maxDialogTurns * 2);

    // Per-profile user memory. Page text is stripped before matching so a
    // page can't steer which memories get pulled in.
    let memoryBlock = "";
    let memoriesUsed = 0;
    if (opts.useMemory !== false) {
      try {
        const query = lastUserMessage
          .replace(/<source_document[\s\S]*?<\/source_document>/gi, " ")
          .trim();
        const ctx = await PouliMemory.getPromptContext(query, {
          maxChars: MEMORY_BUDGET_CHARS[tier] ?? 1000,
        });
        memoryBlock = ctx.block;
        memoriesUsed = ctx.used;
      } catch (err) {
        console.warn("[Pouli] Memory unavailable, answering without it:", err);
      }
    }

    const systemPrompt = SYSTEM_PROMPTS[tier] || SYSTEM_PROMPTS.fast;

    // Memory goes right before the latest user message, not at the top.
    // Small models weight recent turns heavily: if an earlier reply said
    // "I don't know who you are", a memory buried in the first system
    // message loses to that. Placed here, the current memory wins.
    const dialog = [...windowedDialog];
    if (memoryBlock) {
      const memoryMessage = {
        role: "system",
        content:
          "Current saved memory for this user. It is up to date and overrides anything " +
          "said earlier in this conversation (memories may have been added since).\n\n" +
          memoryBlock,
      };
      const lastIndex = dialog.length - 1;
      if (lastIndex >= 0 && dialog[lastIndex].role === "user") {
        dialog.splice(lastIndex, 0, memoryMessage);
      } else {
        dialog.push(memoryMessage);
      }
    }

    const payload = [
      { role: "system", content: systemPrompt },
      ...dialog,
    ];

    const maxTokens = tier === "deep" ? 1200 : (tier === "extended" ? 1024 : 512);
    const temperature = tier === "deep" ? 0.1 : (tier === "fast" ? 0.3 : 0.2);

    const startTime = Date.now();
    const rawOutput = await PouliNative.chatCompletion({
      messages: payload,
      temperature,
      maxTokens,
      tier, 
    });
    const inferenceTime = Date.now() - startTime;

    const outputCheck = PouliGuardrails.verifyOutput(rawOutput);

    return {
      text: outputCheck.sanitizedText,
      metrics: { inferenceTime },
      tier,
      blocked: !outputCheck.safe,
      memoriesUsed,
    };
  },
};