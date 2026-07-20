const DEFAULTS = {
  provider: "ollama",
  ollamaBaseUrl: "http://127.0.0.1:11434",
  ollamaModel: "llama3.1:8b",
  maxInputChars: 60000,
  chunkChars: 12000,
  maxChunks: 6
};

function $(id) { return document.getElementById(id); }

async function load() {
  const s = await browser.storage.local.get(DEFAULTS);
  $("provider").value = s.provider;
  $("ollamaBaseUrl").value = s.ollamaBaseUrl;
  $("ollamaModel").value = s.ollamaModel;
  $("maxInputChars").value = s.maxInputChars;
  $("chunkChars").value = s.chunkChars;
  $("maxChunks").value = s.maxChunks;
}

async function save() {
  const data = {
    provider: $("provider").value,
    ollamaBaseUrl: $("ollamaBaseUrl").value.trim(),
    ollamaModel: $("ollamaModel").value.trim(),
    maxInputChars: Number($("maxInputChars").value),
    chunkChars: Number($("chunkChars").value),
    maxChunks: Number($("maxChunks").value)
  };

  await browser.storage.local.set(data);
  $("saved").textContent = "Saved.";
  setTimeout(() => ($("saved").textContent = ""), 1500);
}

$("save").addEventListener("click", save);
load();
