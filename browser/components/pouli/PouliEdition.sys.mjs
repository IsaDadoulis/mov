/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Pouli Mou editions.
 *
 * Everything that differs between Mov editions lives here: which models each
 * mode runs, the engine's port, the shared folder, labels and the logo. The
 * standard (free) edition below is what Mov ships with.
 *
 * Another edition can be added without rebuilding the browser: if a
 * `browser/components/pouli_super/` folder exists next to the browser and
 * contains `PouliSuperEdition.sys.mjs`, that module's `edition` export is
 * merged over the standard one. Without that folder (every normal Mov
 * install) nothing changes.
 */

const { classes: Cc, interfaces: Ci } = Components;

/** The standard Mov edition: Pouli Mou 4B and 9B (Qwen 3.5, Apache 2.0). */
const STANDARD = {
  id: "standard",
  name: "Pouli Mou",
  // The browser's name, as the assistant refers to it.
  browserName: "Mov",
  // The engine listens on 127.0.0.1 only. Editions that may run side by side
  // need different ports.
  port: 18420,
  // %LOCALAPPDATA%\<sharedDirName>\pouli holds the session key, status file
  // and downloaded models.
  sharedDirName: "Mov",
  logo: "chrome://branding/content/about-logo.svg",
  // What the model can't know; used in the system prompt.
  knowledgeCutoff: "early 2025",
  // Another edition's engine to look out for (it shares the GPU). Null: none.
  watchPort: null,
  // What this edition's assistant can do besides chatting and summarizing.
  features: { voice: true, images: true, browserActions: true, wikipedia: true },
  // A notice the model's licence requires in view: { text, url }. Null: none.
  credit: null,
  // Finds passages in attached files by meaning (PouliFinder.sys.mjs):
  // { port, files, questionPrefix }. Null: by matching words.
  finder: null,
  // Run one long prompt after loading, so the first answer isn't slower.
  warmUp: true,
  // Load the model when the user starts to type, attaches a file or asks for a
  // summary, instead of when the panel opens.
  loadWhenNeeded: false,
  // Unload the model after this long without use, to free the memory.
  idleMinutes: 3,
  // Stop an answer that writes the same 200 characters a second time.
  stopRepeats: false,
  // Summarize a page part by part, one sentence each, instead of in one go:
  // { count, chars, rules, ask(title, part), nothing, grammar, empty }.
  summaryByParts: null,

  // Speech-to-text (whisper.cpp server). Model files newest first, looked up
  // in the shared models folder and next to the browser.
  voice: {
    port: 18430,
    modelFiles: ["pouli-voice-v1-q5_0.bin", "ggml-large-v3-turbo-q5_0.bin"],
  },

  models: {
    small: {
      label: "4B",
      // Newest first; older Qwen-named files keep existing setups working.
      files: ["pouli-mou-4b-v1-q4_k_m.gguf", "qwen3.5-4b-q4_k_m.gguf"],
      vision: ["pouli-mou-4b-v1-mmproj-f16.gguf", "mmproj-qwen3.5-4b-f16.gguf"],
      // 3.4 GB. A slow disk needed over 90 s for the first load (Dec 29).
      loadTimeoutMs: 300_000,
      loadingText: "Loading the model… The first start can take a few minutes.",
    },
    large: {
      label: "9B",
      files: ["pouli-mou-9b-v1-q4_k_m.gguf", "qwen3.5-9b-q4_k_m.gguf"],
      vision: ["pouli-mou-9b-v1-mmproj-f16.gguf", "mmproj-qwen3.5-9b-f16.gguf"],
      // Loading reads the whole file (5.4 GB), slow after a reboot.
      loadTimeoutMs: 600_000,
      loadingText: "🔬 Loading the 9B model… The first time can take a few minutes.",
    },
  },

  // Order here is the order of the mode buttons.
  tiers: {
    fast: {
      label: "Fast",
      icon: "⚡",
      description: "Quick, direct answers (Pouli Mou 4B)",
      model: "small",
      thinks: false,
      contextSize: 8192,
      // Room for a worked maths answer or a page of code (max ~35% of context).
      replyTokens: 1536,
      memoryChars: 1200,
    },
    deep: {
      label: "Deep",
      icon: "🧠",
      description: "Thinks before answering (Pouli Mou 4B)",
      model: "small",
      thinks: true,
      contextSize: 8192,
      replyTokens: 3072,
      memoryChars: 1200,
    },
    extended: {
      label: "Extended",
      icon: "🔬",
      description: "Largest model, most knowledge (Pouli Mou 9B) — slower without 8 GB+ graphics memory",
      model: "large",
      thinks: false,
      contextSize: 8192,
      // Step-by-step LaTeX answers ran past 1024 and were cut off mid-equation.
      replyTokens: 2560,
      memoryChars: 1200,
      // Asks once before first use (uses more memory).
      needsConsent: true,
    },
  },

  /** Qwen's recommended sampling. The presence penalty stops small quantized
   *  models from looping ("Wait, let me check again…") while thinking. */
  sampling(thinking) {
    return {
      top_p: thinking ? 0.95 : 0.8,
      top_k: 20,
      min_p: 0,
      presence_penalty: thinking ? 1.5 : 0.5,
    };
  },

  /** How this model family switches reasoning on and off. */
  chatTemplateKwargs(thinking) {
    return { enable_thinking: !!thinking };
  },
};

// Editions in the open source tree, chosen by the browser's own name
// (MOZ_APP_BASENAME in the branding's configure.sh).
const BUILT_IN_EDITIONS = {
  Kirmizi: "resource:///modules/PouliKirmiziEdition.sys.mjs",
};

const SUPER_FOLDER = "pouli_super";
const SUPER_MODULE = "PouliSuperEdition.sys.mjs";
const SUPER_HOST = "pouli-super";

/** browser/components/pouli_super next to the browser, or in the source tree for dev builds. */
function findSuperFolder() {
  const candidates = [];
  try {
    const gre = Services.dirsvc.get("GreD", Ci.nsIFile);
    const installed = gre.clone();
    installed.append("browser");
    installed.append("components");
    installed.append(SUPER_FOLDER);
    candidates.push(installed);
    // Dev build of Super (mozconfig-super → obj-super): GreD is
    // <src>/obj-super/dist/bin and the folder is in the source tree. Only
    // there: the normal Mov dev build shares that source tree.
    if (/[\\/]obj-super[\\/]/i.test(gre.path)) {
      const src = gre.parent.parent.parent;
      src.append("browser");
      src.append("components");
      src.append(SUPER_FOLDER);
      candidates.push(src);
    }
  } catch (_) {}
  for (const dir of candidates) {
    try {
      const mod = dir.clone();
      mod.append(SUPER_MODULE);
      if (mod.exists() && mod.isFile()) {
        return dir;
      }
    } catch (_) {}
  }
  return null;
}

function loadEdition() {
  const builtIn = BUILT_IN_EDITIONS[Services.appinfo.name];
  if (builtIn) {
    const { edition } = ChromeUtils.importESModule(builtIn);
    return Object.freeze({ ...STANDARD, ...edition });
  }
  const dir = findSuperFolder();
  if (!dir) {
    return STANDARD;
  }
  try {
    const res = Services.io
      .getProtocolHandler("resource")
      .QueryInterface(Ci.nsIResProtocolHandler);
    res.setSubstitution(SUPER_HOST, Services.io.newFileURI(dir));
    const { edition } = ChromeUtils.importESModule(`resource://${SUPER_HOST}/${SUPER_MODULE}`);
    if (!edition?.tiers || !edition?.models || !Object.keys(edition.tiers).length) {
      throw new Error("edition is missing tiers or models");
    }
    for (const [tier, info] of Object.entries(edition.tiers)) {
      if (!edition.models[info.model]) {
        throw new Error(`tier "${tier}" uses unknown model "${info.model}"`);
      }
    }
    console.log(`[Pouli] Edition: ${edition.name || edition.id}`);
    // folderPath: where the edition's own files live (engine, extra modules).
    return Object.freeze({ ...STANDARD, ...edition, folderPath: dir.path });
  } catch (err) {
    console.error("[Pouli] Couldn't load the edition in", dir.path, "- using the standard edition:", err);
    return STANDARD;
  }
}

export const PouliEdition = loadEdition();

/** Modes this edition offers, in button order. */
export function editionTiers() {
  return Object.keys(PouliEdition.tiers);
}

/** The mode to use when a saved one doesn't exist in this edition. */
export function defaultTier() {
  return editionTiers()[0];
}

/** The tier's settings, falling back to the first mode. */
export function tierConfig(tier) {
  return PouliEdition.tiers[tier] || PouliEdition.tiers[defaultTier()];
}

/** The model settings a tier runs. */
export function modelConfig(tier) {
  return PouliEdition.models[tierConfig(tier).model];
}
