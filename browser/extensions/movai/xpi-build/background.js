const DEFAULTS = {
  provider: "ollama",
  ollamaBaseUrl: "http://127.0.0.1:11434",
  ollamaModel: "llama3.1:8b",
  maxInputChars: 60000,   // after extraction
  chunkChars: 12000,      // per chunk request
  maxChunks: 6            // hard cap to prevent huge pages
};

async function getSettings() {
  const stored = await browser.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

function clampText(text, maxChars) {
  if (!text) return "";
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

function chunkText(text, chunkSize, maxChunks) {
  const chunks = [];
  let i = 0;
  while (i < text.length && chunks.length < maxChunks) {
    chunks.push(text.slice(i, i + chunkSize));
    i += chunkSize;
  }
  return chunks;
}

async function ollamaGenerate(baseUrl, model, prompt) {
  const r = await fetch(`${baseUrl.replace(/\/$/, "")}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      prompt,
      stream: false
    })
  });
  if (!r.ok) {
    const t = await r.text().catch(() => "");
    throw new Error(`Ollama HTTP ${r.status} ${t}`.trim());
  }
  const data = await r.json();
  return data.response || "";
}

async function testOllama(baseUrl) {
  // /api/tags is a quick health check
  const r = await fetch(`${baseUrl.replace(/\/$/, "")}/api/tags`);
  return r.ok;
}

async function summarizeWithOllama(settings, meta, text) {
  const baseUrl = settings.ollamaBaseUrl;
  const model = settings.ollamaModel;

  const clean = clampText(text, settings.maxInputChars);
  const chunks = chunkText(clean, settings.chunkChars, settings.maxChunks);

  const chunkSummaries = [];
  for (let idx = 0; idx < chunks.length; idx++) {
    const prompt =
`You are Mov AI. Summarize this PART (${idx + 1}/${chunks.length}) of a webpage.

Title: ${meta.title}
URL: ${meta.url}

Rules:
- Be concise.
- Focus on the main content (ignore UI/navigation).
- Output 5-8 bullet points max for this part.

TEXT:
${chunks[idx]}`;

    const part = await ollamaGenerate(baseUrl, model, prompt);
    chunkSummaries.push(part.trim());
  }

  // If only one chunk, return directly with a better “final format”
  const combined = chunkSummaries.join("\n\n");

  const finalPrompt =
`You are Mov AI. Create the FINAL summary for the webpage.

Title: ${meta.title}
URL: ${meta.url}

Use this exact structure:

Key points:
- (5 bullets max)

Important details:
- Names/entities:
- Numbers/dates:

Takeaway:
- (1 sentence)

Chunk summaries:
${combined}`;

  return (await ollamaGenerate(baseUrl, model, finalPrompt)).trim();
}

browser.runtime.onMessage.addListener(async (msg) => {
  try {
    if (msg?.type === "MOVAI_TEST") {
      const s = await getSettings();
      const ok = await testOllama(s.ollamaBaseUrl);
      return { ok };
    }

    if (msg?.type === "MOVAI_SUMMARIZE_ACTIVE_TAB") {
      const settings = await getSettings();

      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) return { error: "No active tab." };

      const url = tab.url || "";
      if (/^(about:|moz-extension:|chrome:|resource:)/.test(url)) {
        return { error: `Can't summarize this page type: ${url}` };
      }

      let extracted;
      try {
        extracted = await browser.tabs.sendMessage(tab.id, { type: "MOVAI_EXTRACT_TEXT" });
      } catch {
        return { error: "Can't read this tab (restricted page or missing permissions)." };
      }

      const pageTitle = extracted?.title || tab.title || "";
      const text = extracted?.text || "";
      if (!text.trim()) return { error: "No readable text found on this page." };

      if (settings.provider !== "ollama") {
        return { error: "Only Local (Ollama) provider is implemented in v1." };
      }

      const summary = await summarizeWithOllama(settings, { title: pageTitle, url }, text);
      return { summary, title: pageTitle, url };
    }
  } catch (e) {
    return { error: String(e?.message || e) };
  }
});
