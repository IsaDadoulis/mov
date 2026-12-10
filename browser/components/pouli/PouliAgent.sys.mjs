/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Pouli voice commands: the model picks browser actions (tool calls) and Mov
// carries them out, a few steps at most per command.

import { PouliNative } from "resource:///modules/PouliNative.sys.mjs";
import { PouliEdition } from "resource:///modules/PouliEdition.sys.mjs";
import { PouliGuardrails } from "resource:///modules/PouliGuardrails.sys.mjs";

const { classes: Cc, interfaces: Ci } = Components;

const MAX_STEPS = 4;

function fn(name, description, properties = {}, required = []) {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required } } };
}

// "Click a button" is not in v1 (needs the page's elements; planned for January).
export const TOOLS = [
  fn("navigate", "Open a website address in the current tab.", { url: { type: "string" } }, ["url"]),
  fn(
    "web_search",
    "Search for something. If the user names a website to search on (Wikipedia, YouTube, Amazon, Trendyol…), " +
      "put it in `site`: the search then happens on that website. Don't open the website first.",
    {
      query: { type: "string", description: "What to search for." },
      site: { type: "string", description: "Optional website to search on, e.g. wikipedia or youtube.com." },
      new_tab: { type: "boolean" },
    },
    ["query"]
  ),
  fn("new_tab", "Open a new empty tab."),
  fn("close_tab", "Close the current tab."),
  fn("switch_tab", "Switch to the tab at this position (1 = first).", { index: { type: "integer" } }, ["index"]),
  fn("go_back", "Go back to the previous page."),
  fn("go_forward", "Go forward to the next page."),
  fn("reload", "Reload the current page."),
  fn("scroll", "Scroll the page.", { direction: { type: "string", enum: ["up", "down", "top", "bottom"] } }, ["direction"]),
  fn("zoom", "Zoom the page in or out.", { direction: { type: "string", enum: ["in", "out", "reset"] } }, ["direction"]),
  fn("summarize_page", "Summarize the whole current page for the user (shown in the panel)."),
  fn(
    "read_page",
    "Get the text of the current page, to answer a question about what is on it " +
      "(for example: what does this article say about X, who wrote it, what's the price)."
  ),
  fn("read_aloud", "Read the current page aloud (opens it in Reader View and starts its Listen feature)."),
];

// These need the Pouli panel itself; they run after the command finishes.
export const DEFERRED = new Set(["summarize_page"]);

function today() {
  return new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
}

function browserState(win) {
  const gb = win?.gBrowser;
  if (!gb) {
    return "No browser window is open.";
  }
  const tabs = gb.visibleTabs;
  const current = tabs.indexOf(gb.selectedTab);
  const list = tabs
    .slice(0, 15)
    .map((t, i) => `${i + 1}. ${String(t.label || "").slice(0, 60)}${i === current ? " (current)" : ""}`)
    .join("; ");
  let url = "";
  try {
    url = gb.currentURI?.spec || "";
  } catch (_) {}
  const title = gb.selectedBrowser?.contentTitle || gb.selectedTab?.label || "";
  return (
    `Browser state: current page "${title.slice(0, 120)}" (${url.slice(0, 160)}). ` +
    `Open tabs (${tabs.length}): ${list}${tabs.length > 15 ? "; …" : ""}.`
  );
}

function systemPrompt(win) {
  return [
    `You are ${PouliEdition.name}, the private on-device AI assistant built into the ${PouliEdition.browserName || "Mov"} browser. ` +
      `You run fully offline on the user's computer. Today's date is ${today()}. ` +
      "Always answer in the language the user speaks. Answer clearly and briefly. " +
      "Keep answers suitable for a general audience.",
    "You can control the browser with the provided tools. When the user asks you to do something in the browser, " +
      "call the matching tool. If a request needs several actions (for example a new tab and then a search), " +
      "do them one after another. When the user only asks a question, just answer it without tools. " +
      "Do only what the user asked: don't add extra actions (such as summarizing or switching tabs) they didn't ask for. " +
      "To search on a named website (\"search Wikipedia for X\", \"find X on YouTube\"), make one web_search call with " +
      "`site` set; never open the website and then do a normal web search. " +
      "For questions about what is on the current page, call read_page first and answer from its text. " +
      "After browser actions, reply with one short sentence saying what you did; answers about the page can be longer. " +
      "If an action failed, say so honestly instead of saying it is done.",
    "Messages that start with [voice] come from speech recognition and may contain misheard words. " +
      "Work out what the user most likely meant, such as a misheard website name or the word 'tab' " +
      "(sekme, تبويب, καρτέλα). If you are reasonably sure, act on it. If not, ask one short question.",
    browserState(win),
  ].join("\n\n");
}

/** Strip any reasoning the template left in the reply. */
function cleanReply(text) {
  return String(text ?? "")
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/^\s*<\/think>/, "")
    .trim();
}

function normalizeUrl(raw) {
  let s = String(raw || "").trim();
  if (!s) {
    return null;
  }
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    if (/\s/.test(s) || !/\.[a-z]{2,}/i.test(s)) {
      return null; // not an address: search instead
    }
    s = "https://" + s;
  }
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch (_) {
    return null;
  }
}

// Services.search is gone in this Firefox; the search service is its own module now.
const { SearchService } = ChromeUtils.importESModule("moz-src:///toolkit/components/search/SearchService.sys.mjs");

const enc = encodeURIComponent;
// Websites with their own search page. Others are searched with "site:".
const SITE_SEARCH = [
  [/wikipedia|vikipedi|ويكيبيديا|βικιπαίδεια/i, (q, lang) => `https://${lang}.wikipedia.org/w/index.php?search=${enc(q)}`],
  [/youtube|youtu\.be|يوتيوب/i, q => `https://www.youtube.com/results?search_query=${enc(q)}`],
  [/trendyol/i, q => `https://www.trendyol.com/sr?q=${enc(q)}`],
  [/hepsiburada/i, q => `https://www.hepsiburada.com/ara?q=${enc(q)}`],
  [/amazon/i, q => `https://www.amazon.com/s?k=${enc(q)}`],
  [/ebay/i, q => `https://www.ebay.com/sch/i.html?_nkw=${enc(q)}`],
  [/github/i, q => `https://github.com/search?q=${enc(q)}`],
  [/reddit/i, q => `https://www.reddit.com/search/?q=${enc(q)}`],
  [/imdb/i, q => `https://www.imdb.com/find/?q=${enc(q)}`],
  [/google maps|maps/i, q => `https://www.google.com/maps/search/${enc(q)}`],
];

/** A search on a named website: its own search page, else the search engine with site:. */
async function siteSearchUrl(query, site, lang) {
  for (const [re, make] of SITE_SEARCH) {
    if (re.test(site)) {
      return make(query, ["en", "tr", "ar", "el"].includes(lang) ? lang : "en");
    }
  }
  const domain = site.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
  return searchUrl(domain.includes(".") ? `${query} site:${domain}` : `${query} ${site}`);
}

/** Visible text of the current page (same source as the panel's "+ page"). */
async function pageText(gb, maxChars = 6000) {
  const browser = gb.selectedBrowser;
  try {
    const actor = browser.browsingContext.currentWindowGlobal.getActor("PageAssist");
    const data = await actor.fetchPageData();
    const text = String(data?.textContent || data?.content || "").replace(/\s+\n/g, "\n").trim();
    if (!text) {
      return "The page has no readable text.";
    }
    const title = data?.title || browser.contentTitle || "";
    return `Page: ${title}\n\n` + (text.length > maxChars ? text.slice(0, maxChars) + "\n[…the rest of the page is cut]" : text);
  } catch (err) {
    console.error("[PouliAgent] Couldn't read the page:", err);
    return "Couldn't read this page.";
  }
}

async function searchUrl(query) {
  const engine = await SearchService.getDefault();
  return engine.getSubmission(query).uri.spec;
}

function openInNewTab(win, url) {
  const gb = win.gBrowser;
  const tab = gb.addTrustedTab(url);
  gb.selectedTab = tab;
}

/** Scroll the page by synthesizing a mouse wheel over it (works for any site). */
function scrollPage(win, direction) {
  const browser = win.gBrowser.selectedBrowser;
  const r = browser.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const pages = { down: 1, up: -1, bottom: 1000, top: -1000 }[direction] ?? 1;
  const PAGE = win.WheelEvent.DOM_DELTA_PAGE;
  win.windowUtils.sendWheelEvent(x, y, 0, pages, 0, PAGE, 0, 0, pages, 0);
}

/** Carry out one tool call. Returns a short result for the model. */
/** Reader View pages get a small actor that can start Firefox's narration. */
function registerReaderActor() {
  try {
    ChromeUtils.registerWindowActor("PouliReader", {
      child: { esModuleURI: "resource:///modules/PouliReaderChild.sys.mjs" },
      matches: ["about:reader*"],
      messageManagerGroups: ["browsers"],
    });
  } catch (err) {
    if (err?.name !== "NotSupportedError") {
      console.error("[PouliAgent] Couldn't register the Reader View helper:", err);
    }
  }
}

const { setTimeout: lazySetTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
const sleep = ms => new Promise(r => lazySetTimeout(r, ms));

/** Open the page in Reader View and start Firefox's built-in "Listen". */
async function readAloud(gb) {
  registerReaderActor();
  const browser = gb.selectedBrowser;
  const url = browser.currentURI?.spec || "";
  if (!url.startsWith("about:reader")) {
    if (!/^https?:/i.test(url)) {
      return "This page can't be read aloud.";
    }
    gb.ownerGlobal.openTrustedLinkIn("about:reader?url=" + encodeURIComponent(url), "current");
  }
  // Wait for the Reader View page, then ask it to start reading.
  for (let i = 0; i < 40; i++) {
    const wg = browser.browsingContext?.currentWindowGlobal;
    if (wg?.documentURI?.spec.startsWith("about:reader")) {
      try {
        const state = await wg.getActor("PouliReader").sendQuery("Pouli:Narrate");
        if (state === "reading") {
          return "Reader View is open and reading the page aloud. Its Listen controls are at the side.";
        }
        break;
      } catch (_) {
        // The page is still loading; try again.
      }
    }
    await sleep(250);
  }
  return "I opened Reader View. If the page shows as an article, press its Listen button (or N) to hear it.";
}

async function executeTool(win, name, args, ctx = {}) {
  const gb = win?.gBrowser;
  if (!gb) {
    return "No browser window is open.";
  }
  switch (name) {
    case "navigate": {
      const url = normalizeUrl(args.url);
      if (!url) {
        const s = await searchUrl(String(args.url || ""));
        win.openTrustedLinkIn(s, "current");
        return `That isn't a web address, so I searched for it instead.`;
      }
      win.openTrustedLinkIn(url, "current");
      return `Opened ${url}.`;
    }
    case "web_search": {
      const query = String(args.query || "").trim();
      if (!query) {
        return "No search words were given.";
      }
      const site = String(args.site || "").trim();
      const url = site ? await siteSearchUrl(query, site, ctx.language) : await searchUrl(query);
      if (args.new_tab) {
        openInNewTab(win, url);
      } else {
        win.openTrustedLinkIn(url, "current");
      }
      return site ? `Showing ${site} results for: ${query}.` : `Showing search results for: ${query}.`;
    }
    case "new_tab": {
      if (win.BrowserCommands?.openTab) {
        win.BrowserCommands.openTab();
      } else {
        openInNewTab(win, "about:newtab");
      }
      return "Opened a new empty tab and switched to it.";
    }
    case "close_tab": {
      if (gb.visibleTabs.length <= 1) {
        return "That is the only tab, so I left it open.";
      }
      gb.removeTab(gb.selectedTab);
      return "Closed the current tab.";
    }
    case "switch_tab": {
      const tabs = gb.visibleTabs;
      const i = Number.parseInt(args.index, 10) - 1;
      if (!(i >= 0 && i < tabs.length)) {
        return `There is no tab ${i + 1}; ${tabs.length} tabs are open.`;
      }
      gb.selectedTab = tabs[i];
      return `Switched to tab ${i + 1}: ${tabs[i].label}.`;
    }
    case "go_back":
      if (!gb.canGoBack) {
        return "There is no previous page.";
      }
      gb.goBack();
      return "Went back.";
    case "go_forward":
      if (!gb.canGoForward) {
        return "There is no next page.";
      }
      gb.goForward();
      return "Went forward.";
    case "reload":
      gb.reload();
      return "Reloaded the page.";
    case "scroll": {
      const direction = ["up", "down", "top", "bottom"].includes(args.direction) ? args.direction : "down";
      scrollPage(win, direction);
      return `Scrolled ${direction}.`;
    }
    case "zoom": {
      const d = args.direction;
      if (d === "out") {
        win.FullZoom.reduce();
      } else if (d === "reset") {
        win.FullZoom.reset();
      } else {
        win.FullZoom.enlarge();
      }
      return `Zoomed ${d === "out" ? "out" : d === "reset" ? "back to normal" : "in"}.`;
    }
    case "read_page":
      return pageText(gb);
    case "summarize_page":
      return "The page summary will appear in the Pouli panel.";
    case "read_aloud":
      return readAloud(gb);
    default:
      return `Unknown action "${name}".`;
  }
}

/**
 * Run one spoken command. Returns { reply, actions, deferred, blocked }.
 * `onAction(name)` is called before each browser action (for the UI).
 */
const SPOKEN = { en: "English", tr: "Turkish", ar: "Arabic", el: "Greek" };

export async function runVoiceCommand(text, { win, signal = null, onAction = null, language = "", tier = "fast" } = {}) {
  const check = PouliGuardrails.checkInput(text, false);
  if (check.blocked) {
    return { reply: check.message, actions: [], deferred: [], blocked: true };
  }

  const messages = [
    { role: "system", content: systemPrompt(win) },
    // The speech recognizer knows which language was spoken; the small model
    // can't always tell from a misheard sentence, so say it outright.
    {
      role: "user",
      content: SPOKEN[language]
        ? `[voice, spoken in ${SPOKEN[language]}; reply in ${SPOKEN[language]}] ${text}`
        : `[voice] ${text}`,
    },
  ];
  const actions = [];
  const deferred = [];
  let reply = "";

  for (let step = 0; step < MAX_STEPS; step++) {
    messages[0].content = systemPrompt(win);
    const json = await PouliNative.completeRaw(
      { messages, tools: TOOLS, tool_choice: "auto", max_tokens: 1536 },
      // The selected mode's model: no model swap (Fast and Deep share the 4B;
      // actions don't need Deep's thinking, so completeRaw runs without it).
      { tier, signal }
    );
    const msg = json.choices?.[0]?.message ?? {};
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (!calls.length) {
      reply = cleanReply(msg.content);
      break;
    }
    messages.push({ role: "assistant", content: msg.content || "", tool_calls: calls });
    for (const [i, call] of calls.entries()) {
      const name = call.function?.name || "";
      let args = {};
      try {
        args = JSON.parse(call.function?.arguments || "{}") || {};
      } catch (_) {}
      onAction?.(name, args);
      let result;
      try {
        result = await executeTool(win, name, args, { language });
      } catch (err) {
        console.error(`[PouliAgent] ${name} failed:`, err);
        result = `That action failed: ${err?.message || err}`;
      }
      actions.push({ name, args, result });
      if (DEFERRED.has(name) && !deferred.includes(name)) {
        deferred.push(name);
      }
      messages.push({ role: "tool", tool_call_id: call.id || `call_${step}_${i}`, content: result });
    }
    // Summaries and reading aloud happen in the panel; no need to ask the model again.
    if (deferred.length) {
      break;
    }
  }

  const out = PouliGuardrails.verifyOutput(reply);
  return { reply: out.sanitizedText, actions, deferred, blocked: !out.safe };
}
