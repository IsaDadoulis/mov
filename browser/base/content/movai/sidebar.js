async function getActiveTabText() {
  // Minimal placeholder: prove wiring works first.
  // Later you’ll add real “summarize tab” logic (content extraction etc).
  return "Mov AI is wired. Next step: extract page text + summarize.";
}

document.getElementById("btnSummarize").addEventListener("click", async () => {
  const out = document.getElementById("out");
  out.textContent = "Working...";
  try {
    out.textContent = await getActiveTabText();
  } catch (e) {
    out.textContent = String(e);
  }
});
