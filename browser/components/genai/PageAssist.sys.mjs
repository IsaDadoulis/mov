/**
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

/**
 * Page Assistant (Mov Pouli)
 */
export const PageAssist = {
  /**
   * Fetch AI Response using the local ML engine (summarization).
   *
   * @param {string} userPrompt
   * @param {{
   *   url: string,
   *   title: string,
   *   content: string,
   *   textContent: string,
   *   excerpt: string,
   *   isReaderable: boolean
   * }} pageData
   * @returns {Promise<string|null>}
   */
  async fetchAiResponse(userPrompt, pageData) {
    if (!pageData || !pageData.textContent) {
      return "There's no readable content on this page to summarize.";
    }

    try {
      const { createEngine } = ChromeUtils.importESModule(
        "chrome://global/content/ml/EngineProcess.sys.mjs"
      );

      const engine = await createEngine({ taskName: "summarization" });

      // The small summarization model has a limited input size, so cap the
      // text we feed it. (Layer 1: basic summarize. Chunking comes later.)
      const text = pageData.textContent.slice(0, 4000);

      const res = await engine.run({ args: [text] });
      return res?.[0]?.summary_text || "No summary could be generated.";
    } catch (error) {
      console.error("Mov Pouli AI error:", error);
      return "Sorry, Pouli could not process this page.";
    }
  },
};