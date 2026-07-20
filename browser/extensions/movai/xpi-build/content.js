browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "MOVAI_EXTRACT_TEXT") return;

  // Baseline extractor (v1). Improve later with Readability + site-specific handlers.
  let text = document.body?.innerText || "";
  text = text.replace(/\n{3,}/g, "\n\n").trim();

  // Keep it reasonable
  const MAX_CHARS = 200_000;
  if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS);

  return Promise.resolve({
    title: document.title || "",
    text
  });
});
