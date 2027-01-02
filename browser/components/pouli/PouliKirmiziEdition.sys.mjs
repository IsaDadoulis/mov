/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Kırmızı Kuş: the assistant of Kırmızı Browser, a Turkish edition of Mov.
 * Loaded by PouliEdition.sys.mjs when the browser is built with
 * browser/branding/kirmizi. Anything not set here keeps Mov's value.
 *
 * Model: Dem-Bilge-9B-Instruct-TR (Q4_K_M), a community chat version of
 * TÜBİTAK BİLGEM's Bilge-9B-Base. Base model © 2026 TÜBİTAK BİLGEM, chat
 * training by merterbak, packaging by Osman Turgut. Bilge Community License
 * 1.0: the credit below has to stay visible, and nothing may suggest that
 * TÜBİTAK made, tested or supports this browser.
 */
export const edition = {
  id: "kirmizi",
  name: "Kırmızı Kuş",
  browserName: "Kırmızı",
  // Mov uses 18420 and Super 18421, so all three can be installed together.
  port: 18422,
  // %LOCALAPPDATA%\Kirmizi\pouli: its own session files and models.
  sharedDirName: "Kirmizi",
  // Mov's engine shares the graphics card; warn if it's running.
  watchPort: 18420,
  // Not published for this model.
  knowledgeCutoff: null,

  // Chat and summaries (pages, PDF and text files), nothing else for now.
  features: { voice: false, images: false, browserActions: false, wikipedia: false },

  credit: {
    text: "Bilge ile geliştirilmiştir",
    url: "https://bilge.gov.tr/license",
  },

  // TÜBİTAK's own Bilge-embedding-1B finds the passages that answer a question.
  // The prefix is the one its model page gives; passages get none.
  finder: {
    port: 18452,
    files: ["Bilge-embedding-1B-Q8_0.gguf"],
    questionPrefix: "Yönerge: Bir soru verildiğinde, soruyu yanıtlayan pasajları getirin\nSorgu: ",
  },
  // On a small graphics card the long first prompt would keep the model busy
  // for most of a minute, just when the first question comes.
  warmUp: false,
  // A file is read by the finder first, which needs the graphics card: a model
  // loaded before that would be thrown out and loaded a second time.
  loadWhenNeeded: true,
  // One model, and loading it again takes a while.
  idleMinutes: 10,
  // Dem-Bilge wrote one paragraph six times in a summary (Jan 2, 2027).
  stopRepeats: true,
  // DRY makes it costly to continue a run of 12 tokens that was there before.
  // Names and dates are shorter, so they aren't affected.
  summaryTemperature: 0.2,
  // The grammar allows one introduction and five points, then only the end. The
  // instructions alone weren't enough: on a real page the model wrote 26 points,
  // the same ones with other words and years (Jan 2, 2027).
  summarySampling: {
    dry_multiplier: 0.8,
    dry_base: 1.75,
    dry_allowed_length: 12,
    dry_penalty_last_n: 700,
    grammar: [
      'root ::= intro "\\n\\n" point "\\n" point "\\n" point "\\n" point "\\n" point',
      "intro ::= [^\\n•*#]{40,420}",
      'point ::= "• " [^\\n•*#]{15,260}',
    ].join("\n"),
  },

  models: {
    bilge: {
      label: "9B",
      files: ["Dem-Bilge-9B-Instruct-TR-Q4_K_M.gguf"],
      vision: [],
      // 5.5 GB: minutes from a slow disk.
      loadTimeoutMs: 600_000,
      loadingText: "Model yükleniyor…",
    },
  },

  tiers: {
    fast: {
      label: "Sohbet",
      icon: "💬",
      description: "Türkçe sohbet ve özet",
      model: "bilge",
      thinks: false,
      // Show a Stop button: on a 4 GB card an answer can take a minute.
      slow: true,
      contextSize: 8192,
      replyTokens: 1536,
      memoryChars: 1200,
    },
  },

  // The model page recommends top_p 0.9 and no repetition penalty. Temperature
  // stays Pouli's own (0.3 for chat, 0 for summaries): steadier with facts.
  sampling() {
    return { top_p: 0.9, min_p: 0 };
  },
  // No thinking mode.
  chatTemplateKwargs() {
    return {};
  },
};
