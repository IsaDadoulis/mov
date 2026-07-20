const out = document.getElementById("out");
const statusEl = document.getElementById("status");

function setStatus(s) { statusEl.textContent = s || ""; }

document.getElementById("settings").addEventListener("click", (e) => {
  e.preventDefault();
  browser.runtime.openOptionsPage();
});

document.getElementById("test").addEventListener("click", async () => {
  setStatus("Testing Local AI (Ollama) …");
  const res = await browser.runtime.sendMessage({ type: "MOVAI_TEST" });
  if (res?.ok) {
    setStatus("✅ Local AI detected (Ollama is running).");
  } else {
    setStatus("❌ Local AI not detected. Start Ollama: `ollama serve`");
  }
});

document.getElementById("sum").addEventListener("click", async () => {
  setStatus("Summarizing…");
  out.textContent = "Working…";

  const res = await browser.runtime.sendMessage({ type: "MOVAI_SUMMARIZE_ACTIVE_TAB" });
  if (res?.error) {
    out.textContent = `Error: ${res.error}`;
    setStatus("");
    return;
  }

  out.textContent = res.summary || "(empty)";
  setStatus(`Done • ${res.title || ""}`);
});
