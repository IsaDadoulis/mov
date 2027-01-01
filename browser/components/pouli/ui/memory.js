/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Pouli Memory page — view, edit and delete what Pouli remembers
 * in the current profile. All rendering uses textContent (no innerHTML),
 * because memory text is user/model-provided.
 */

const {
  PouliMemory,
  PREF_ENABLED,
  PREF_ALLOW_PRIVATE_SAVES,
  TOPIC_CHANGED,
} = ChromeUtils.importESModule("resource:///modules/PouliMemory.sys.mjs");

const KIND_LABELS = { about: "About you", note: "Note" };

const prefEnabled = document.getElementById("pref-enabled");
const prefPrivate = document.getElementById("pref-private");
const prefVision = document.getElementById("pref-vision");
const PREF_VISION = "browser.pouli.vision.enabled";
const { PouliEdition } = ChromeUtils.importESModule("resource:///modules/PouliEdition.sys.mjs");
const searchInput = document.getElementById("search");
const clearAllBtn = document.getElementById("clear-all");
const toastEl = document.getElementById("toast");
const toastText = document.getElementById("toast-text");
const toastUndo = document.getElementById("toast-undo");

const groups = {
  about: {
    list: document.getElementById("about-list"),
    empty: document.getElementById("about-empty"),
    count: document.getElementById("about-count"),
    emptyText: "Nothing saved about you yet. Add a detail below, or pin one of your messages in Pouli.",
  },
  note: {
    list: document.getElementById("note-list"),
    empty: document.getElementById("note-empty"),
    count: document.getElementById("note-count"),
    emptyText: "No notes yet. Pin a Pouli reply to keep it here.",
  },
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

// Ids currently being edited survive re-renders triggered by other windows.
const editing = new Set();

// ── Profile name ─────────────────────────────────────────────────
function profileName() {
  try {
    const service = Cc["@mozilla.org/toolkit/profile-service;1"].getService(
      Ci.nsIToolkitProfileService
    );
    if (service.currentProfile?.name) {
      return service.currentProfile.name;
    }
  } catch (_) {}
  return PathUtils.filename(PathUtils.profileDir);
}

// ── Toast ────────────────────────────────────────────────────────
let toastTimer = null;

function hideToast() {
  toastEl.hidden = true;
  toastUndo.onclick = null;
  clearTimeout(toastTimer);
}

function showToast(message, onUndo = null) {
  clearTimeout(toastTimer);
  toastText.textContent = message;
  toastUndo.hidden = !onUndo;
  toastUndo.onclick = onUndo
    ? async () => {
        hideToast();
        await onUndo();
      }
    : null;
  toastEl.hidden = false;
  toastTimer = setTimeout(hideToast, onUndo ? 6000 : 3500);
}

// ── Settings ─────────────────────────────────────────────────────
function syncSwitches() {
  const enabled = PouliMemory.enabled;
  prefEnabled.checked = enabled;
  prefPrivate.checked = PouliMemory.allowPrivateSaves;
  prefVision.checked = Services.prefs.getBoolPref(PREF_VISION, true);
  prefPrivate.disabled = !enabled;
  document.body.classList.toggle("memory-off", !enabled);
}

prefEnabled.addEventListener("change", () => {
  Services.prefs.setBoolPref(PREF_ENABLED, prefEnabled.checked);
});

prefVision.addEventListener("change", () => {
  Services.prefs.setBoolPref(PREF_VISION, prefVision.checked);
});

prefPrivate.addEventListener("change", () => {
  Services.prefs.setBoolPref(PREF_ALLOW_PRIVATE_SAVES, prefPrivate.checked);
});

// ── Rendering ────────────────────────────────────────────────────
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

function metaText(memory) {
  const saved = `Saved ${dateFormat.format(new Date(memory.created))}`;
  if (!memory.useCount) {
    return `${saved}, not used yet`;
  }
  const times = memory.useCount === 1 ? "once" : `${memory.useCount} times`;
  return `${saved}, used ${times}`;
}

function renderItem(memory) {
  const item = el("li", { className: "memory-item" });
  item.dataset.id = memory.id;

  if (editing.has(memory.id)) {
    renderEditor(item, memory);
    return item;
  }

  const text = el("p", { className: "memory-text", textContent: memory.text });
  const meta = el("p", { className: "memory-meta", textContent: metaText(memory) });
  if (memory.blockedMessage) {
    item.classList.add("memory-blocked");
    meta.textContent = `Not used by Pouli. ${memory.blockedMessage} Edit or delete it.`;
  }

  const editBtn = el("button", { type: "button", className: "link", textContent: "Edit" });
  editBtn.addEventListener("click", () => {
    editing.add(memory.id);
    item.replaceWith(renderItem(memory));
    document.querySelector(`.memory-item[data-id="${memory.id}"] textarea`)?.focus();
  });

  const deleteBtn = el("button", {
    type: "button",
    className: "link delete",
    textContent: "Delete",
  });
  deleteBtn.addEventListener("click", async () => {
    await PouliMemory.remove(memory.id);
    showToast("Memory deleted", () => PouliMemory.restore(memory));
  });

  const actions = el("div", { className: "memory-actions" }, editBtn, deleteBtn);
  item.append(text, actions, meta);
  return item;
}

function renderEditor(item, memory) {
  const textarea = el("textarea", { value: memory.text, maxLength: 500 });
  textarea.setAttribute("aria-label", "Edit memory");

  const kindSelect = el("select");
  kindSelect.setAttribute("aria-label", "Memory type");
  for (const [value, label] of Object.entries(KIND_LABELS)) {
    kindSelect.append(el("option", { value, textContent: label, selected: value === memory.kind }));
  }

  const error = el("p", { className: "edit-error", hidden: true });
  const saveBtn = el("button", { type: "button", className: "primary", textContent: "Save changes" });
  const cancelBtn = el("button", { type: "button", textContent: "Cancel" });

  const finish = () => {
    editing.delete(memory.id);
    render();
  };

  saveBtn.addEventListener("click", async () => {
    const res = await PouliMemory.update(memory.id, textarea.value, kindSelect.value);
    if (!res.ok) {
      error.textContent = res.message;
      error.hidden = false;
      return;
    }
    editing.delete(memory.id);
    showToast("Changes saved");
    // The update notification triggers render().
  });
  cancelBtn.addEventListener("click", finish);

  textarea.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      e.preventDefault();
      finish();
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      saveBtn.click();
    }
  });

  const controls = el("div", { className: "edit-controls" }, kindSelect, saveBtn, cancelBtn, error);
  item.style.gridTemplateColumns = "1fr";
  item.append(textarea, controls);
}

let renderToken = 0;

async function render() {
  const token = ++renderToken;
  let all;
  try {
    all = await PouliMemory.list();
  } catch (err) {
    console.error("[PouliMemory page] Failed to load memories:", err);
    for (const group of Object.values(groups)) {
      group.list.replaceChildren();
      group.empty.textContent = "Couldn't open the memory file for this profile. Restart Mov and try again.";
      group.empty.hidden = false;
    }
    return;
  }
  if (token !== renderToken) {
    return; // a newer render started while we were loading
  }

  const query = searchInput.value.trim().toLowerCase();

  for (const [kind, group] of Object.entries(groups)) {
    const ofKind = all.filter(m => m.kind === kind);
    const shown = query ? ofKind.filter(m => m.text.toLowerCase().includes(query)) : ofKind;

    group.list.replaceChildren(...shown.map(renderItem));
    group.count.textContent = ofKind.length ? String(ofKind.length) : "";

    if (shown.length) {
      group.empty.hidden = true;
    } else {
      group.empty.textContent = query
        ? `No ${kind === "about" ? "details" : "notes"} match “${searchInput.value.trim()}”.`
        : group.emptyText;
      group.empty.hidden = false;
    }
  }

  clearAllBtn.disabled = all.length === 0;
}

// ── Add forms ────────────────────────────────────────────────────
for (const form of document.querySelectorAll(".add-form")) {
  const input = form.querySelector("input");
  const error = form.querySelector(".form-error");

  form.addEventListener("submit", async e => {
    e.preventDefault();
    error.hidden = true;

    // The memory page is a deliberate, normal-tab action: not a private-window save.
    const res = await PouliMemory.add(input.value, form.dataset.kind, { isPrivate: false });
    if (!res.ok) {
      error.textContent = res.message;
      error.hidden = false;
      if (res.conflict) {
        // Contradicts an existing memory: offer to replace it.
        const old = res.conflict;
        const replaceBtn = el("button", { type: "button", className: "primary", textContent: "Replace" });
        replaceBtn.addEventListener("click", async () => {
          const replaced = await PouliMemory.add(input.value, form.dataset.kind, {
            isPrivate: false,
            replaceId: old.id,
          });
          if (!replaced.ok) {
            error.textContent = replaced.message;
            return;
          }
          input.value = "";
          error.hidden = true;
          showToast("Memory updated", () => PouliMemory.restore(old));
        });
        error.append(" ", replaceBtn);
      }
      return;
    }
    input.value = "";
    if (res.duplicate) {
      showToast("Already in memory");
    } else {
      const id = res.memory.id;
      showToast("Memory added", () => PouliMemory.remove(id));
    }
  });
}

// ── Search ───────────────────────────────────────────────────────
searchInput.addEventListener("input", () => render());

// ── Delete all ───────────────────────────────────────────────────
clearAllBtn.addEventListener("click", async () => {
  const confirmed = Services.prompt.confirm(
    window,
    "Delete all memories?",
    "This removes everything Pouli remembers in this profile. It can't be undone."
  );
  if (!confirmed) {
    return;
  }
  editing.clear();
  await PouliMemory.clear();
  showToast("All memories deleted");
});

// ── Live updates from the sidebar and other tabs ─────────────────
const memoryObserver = {
  observe(subject, topic) {
    if (topic === TOPIC_CHANGED) {
      render();
    }
  },
};

const prefObserver = {
  observe() {
    syncSwitches();
  },
};

Services.obs.addObserver(memoryObserver, TOPIC_CHANGED);
Services.prefs.addObserver("browser.pouli.memory.", prefObserver);
Services.prefs.addObserver(PREF_VISION, prefObserver);

window.addEventListener("unload", () => {
  Services.obs.removeObserver(memoryObserver, TOPIC_CHANGED);
  Services.prefs.removeObserver("browser.pouli.memory.", prefObserver);
  Services.prefs.removeObserver(PREF_VISION, prefObserver);
});

// ── Start ────────────────────────────────────────────────────────
document.getElementById("profile-name").textContent = profileName();
if (!PouliEdition.features.images) {
  prefVision.closest(".setting").remove();
}
syncSwitches();
render();
