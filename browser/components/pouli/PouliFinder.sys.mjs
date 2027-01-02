/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * PouliFinder: finds the passages of an attached file that answer a question,
 * by meaning instead of by matching words. Used when the edition sets `finder`
 * (Kırmızı: TÜBİTAK's Bilge-embedding-1B).
 *
 * A second, small llama-server turns every passage into a list of numbers
 * ("embedding"). Reading a file needs the graphics card, which the chat model
 * fills, so the chat engine is stopped meanwhile (the caller starts it again).
 * Questions are short: they run on the processor, next to the chat model.
 *
 * Like the other engines: 127.0.0.1 only, a random key for every start, closed
 * after some idle minutes and when the browser closes. Nothing is written to
 * disk; the numbers live in memory with the attached file.
 */

import { PouliEdition } from "resource:///modules/PouliEdition.sys.mjs";
import { PouliNative } from "resource:///modules/PouliNative.sys.mjs";

const { classes: Cc, interfaces: Ci } = Components;

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const HOST = "127.0.0.1";
const START_TIMEOUT_MS = 180_000;
const REQUEST_TIMEOUT_MS = 120_000;
const IDLE_MS = 10 * 60 * 1000;
const PIECE_CHARS = 1200;
// Files read in this session, so attaching one again takes no time.
const KEEP_FILES = 3;

function besideBrowser(...parts) {
  const file = Services.dirsvc.get("GreD", Ci.nsIFile);
  for (const part of ["browser", "components", "pouli", ...parts]) {
    file.append(part);
  }
  return file;
}

function randomKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
}

const sleep = ms => new Promise(resolve => lazy.setTimeout(resolve, ms));

/**
 * fetch() and read the answer, with a time limit. AbortSignal.timeout() needs a
 * window ("Could not find window"), which a system module doesn't have.
 */
async function request(url, { timeoutMs, signal = null, ...options }, read) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = lazy.setTimeout(stop, timeoutMs);
  signal?.addEventListener("abort", stop);
  try {
    throwIfAborted(signal);
    return await read(await fetch(url, { ...options, signal: controller.signal }));
  } catch (err) {
    throwIfAborted(signal);
    throw controller.signal.aborted ? new Error(`No answer after ${timeoutMs} ms.`) : err;
  } finally {
    lazy.clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new DOMException("Stopped by user", "AbortError");
  }
}

// ── Cutting a file into pieces ───────────────────────────────────

// Turkish laws: a line that starts with "MADDE 67 –". References inside the
// text ("67 nci madde", "Madde 67'ye") have no dash after the number.
const ARTICLE = /^[ \t]*((?:(?:Geçici|GEÇİCİ|Ek|EK)[ \t]+)?M(?:adde|ADDE)[ \t]+\d{1,3})[ \t]*[–—-]/gm;
// "(Değişik: 3/10/2001-4709/24 md.)": where a sentence came from, not what it says.
const LAW_NOTE = /\((?:Değişik|Ek|Mülga|İptal|Yeniden düzenleme)[^():]{0,80}:[^()]{0,160}\)/g;
// Lines of a heading, and a line that can't belong to one: it ends a sentence
// (perhaps with a footnote number) and isn't just "A." or "XI.".
const HEADING_LINES = 8;
const SENTENCE_END = /[.;:)”"]\s*\d{0,3}$/;
const ONLY_A_NUMBER = /^(?:[IVX]+|[A-ZÇ]|\d{1,2})\.$/;

// The footnotes of a law, at the end of a page: "22 Bu maddenin kenar başlığı …
// iken, 3/10/2001 tarihli ve 4709 sayılı Kanunun …".
const LAW_FOOTNOTE =
  /^\d{1,3}[ \t]+(?=\d{1,2}\/\d{1,2}\/\d{4}|(?:Bu|Anayasanın)[ \t])[^]{0,300}?\d{4}\s+tarihli\s+ve\s+\d+[^]{0,30}?sayılı/m;
const PAGE_NUMBER = /^\s*\d{1,4}[ \t]*\n/;

/**
 * A page without its number and, in a law, without the notes about later
 * changes, which drown the text. Everything else stays as it is.
 */
export function withoutLawNotes(page) {
  let text = String(page ?? "").replace(PAGE_NUMBER, "");
  const footnotes = LAW_FOOTNOTE.exec(text);
  if (footnotes) {
    text = text.slice(0, footnotes.index);
  }
  return text.replace(LAW_NOTE, " ").replace(/[ \t]{2,}/g, " ");
}

/** Where the heading above position `at` starts, or `at` if there is none. */
function headingStart(all, at) {
  let start = at;
  for (let i = 0; i <= HEADING_LINES; i++) {
    const lineStart = all.lastIndexOf("\n", start - 2) + 1;
    const line = all.slice(lineStart, start).trim();
    if (!start || (line && SENTENCE_END.test(line) && !ONLY_A_NUMBER.test(line))) {
      return start;
    }
    start = lineStart;
  }
  return at;
}

/**
 * Pieces of up to 1,200 characters, each with the page it starts on. A law is
 * cut at its articles (with the heading above them), so a piece never mixes
 * two of them, and every piece of an article starts with its number.
 *
 * @param {Array<{page: number, text: string}>} pages
 * @returns {Array<{page: number, name: string, text: string}>}
 */
export function cutIntoPieces(pages) {
  let all = "";
  const starts = [];
  for (const p of pages) {
    starts.push([all.length, p.page]);
    all += `${withoutLawNotes(p.text)}\n`;
  }
  const pageAt = position => {
    let page = starts[0]?.[1] ?? 1;
    for (const [start, number] of starts) {
      if (start > position) {
        break;
      }
      page = number;
    }
    return page;
  };

  const marks = [...all.matchAll(ARTICLE)].map(m => ({ at: headingStart(all, m.index), name: m[1], textAt: m.index }));
  const isLaw = marks.length >= 10;
  // "47 Madde 101": the number of a footnote, which the model took for the
  // number of the article.
  const withoutMark = text => text.replace(/(^|\s)\d{1,3}\s+(?=(?:(?:Geçici|GEÇİCİ|Ek|EK)\s+)?M(?:adde|ADDE)\s+\d{1,3}\s*[–—-])/g, "$1");
  const sections = [{ at: 0, name: "", textAt: 0 }, ...(isLaw ? marks : [])].map((m, i, list) => ({
    ...m,
    heading: all.slice(m.at, m.textAt).replace(/\s+/g, " ").trim().replace(/(^|\s)\d{1,3}$/, ""),
    end: list[i + 1]?.at ?? all.length,
  }));

  const pieces = [];
  for (const { at, name, heading, end } of sections) {
    let start = at;
    while (start < end) {
      let stop = Math.min(end, start + PIECE_CHARS);
      if (stop < end) {
        // End at a sentence, or at least at a space.
        const part = all.slice(start, stop);
        const sentence = Math.max(part.lastIndexOf(". "), part.lastIndexOf(".\n"), part.lastIndexOf("; "));
        const space = Math.max(part.lastIndexOf(" "), part.lastIndexOf("\n"));
        stop = start + (sentence > PIECE_CHARS / 2 ? sentence + 1 : space > PIECE_CHARS / 2 ? space : PIECE_CHARS);
      }
      const text = withoutMark(all.slice(start, stop).replace(/\s+/g, " ")).trim();
      if (text.length > 30) {
        const more = name && start > at;
        pieces.push({
          page: pageAt(start),
          name,
          text: more ? `${heading} ${name} (devamı): ${text}`.trim() : text,
        });
      }
      start = stop;
    }
  }
  return pieces;
}

// "67. madde", "67 nci madde", "madde 67", "sayfa 12", "12. sayfa".
const ARTICLE_ASKED = /(?:^|[^\p{L}\p{N}])(?:(\d{1,3})\s*\.?\s*(?:['’]?\s*\p{L}{2,4}\s+)?madde|madde\s+(\d{1,3}))/giu;
const PAGE_ASKED = /(?:^|[^\p{L}\p{N}])(?:(\d{1,4})\s*\.?\s*(?:['’]?\s*\p{L}{2,4}\s+)?sayfa|sayfa\s+(\d{1,4}))/giu;

/** Is this piece from an article or a page that the question names? */
export function askedByNumber(question) {
  const numbers = re => new Set([...question.matchAll(re)].map(m => Number(m[1] || m[2])));
  const articles = numbers(ARTICLE_ASKED);
  const pages = numbers(PAGE_ASKED);
  return piece => {
    const article = /^madde\s+(\d+)/i.exec(piece.name)?.[1];
    return (!!article && articles.has(Number(article))) || pages.has(piece.page);
  };
}

// ── The engine ───────────────────────────────────────────────────

class Finder {
  #process = null;
  #key = "";
  #onGpu = false;
  #idleTimer = null;
  #starting = null;
  #files = new Map(); // fingerprint -> vectors

  constructor() {
    Services.obs.addObserver({ observe: () => this.stop() }, "quit-application-granted");
  }

  get #config() {
    return PouliEdition.finder ?? null;
  }

  get #url() {
    return `http://${HOST}:${this.#config.port}`;
  }

  #modelFile() {
    for (const name of this.#config?.files ?? []) {
      try {
        const file = besideBrowser("models", name);
        if (file.exists() && file.fileSize > 10_000_000) {
          return file;
        }
      } catch (_) {}
    }
    return null;
  }

  /** Its own folder: Bilge needs a newer llama.cpp than the chat model's. */
  #engineFile() {
    try {
      const file = besideBrowser("finder", "llama-server.exe");
      return file.exists() ? file : null;
    } catch (_) {
      return null;
    }
  }

  isInstalled() {
    return !!(this.#config && this.#engineFile() && this.#modelFile());
  }

  stop() {
    lazy.clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    try {
      if (this.#process?.isRunning) {
        this.#process.kill();
      }
    } catch (_) {}
    this.#process = null;
  }

  #resetIdleTimer() {
    lazy.clearTimeout(this.#idleTimer);
    this.#idleTimer = lazy.setTimeout(() => this.stop(), IDLE_MS);
  }

  /** Start the engine on the graphics card or on the processor. */
  async #start(onGpu, signal) {
    // One start at a time.
    await this.#starting?.catch(() => {});
    if (this.#process?.isRunning && this.#onGpu === onGpu) {
      return;
    }
    this.#starting = this.#launch(onGpu, signal);
    try {
      await this.#starting;
    } finally {
      this.#starting = null;
    }
  }

  async #launch(onGpu, signal) {
    if (this.#process) {
      this.stop();
      await sleep(400); // the port has to be free again
    }
    const engine = this.#engineFile();
    const model = this.#modelFile();
    if (!engine || !model) {
      throw new Error("The finder isn't installed.");
    }
    this.#key = randomKey();
    const args = [
      "-m", model.path, "--embedding",
      "--host", HOST, "--port", String(this.#config.port), "--api-key", this.#key,
      "-c", "4096", "-b", "4096", "-ub", "4096", "-np", "1",
      // Enough for a question (a fraction of a second), and the PC stays usable.
      "-t", "4", "-tb", "4",
      ...(onGpu ? ["-ngl", "99"] : ["--device", "none"]),
    ];
    const process = Cc["@mozilla.org/process/util;1"].createInstance(Ci.nsIProcess);
    process.init(engine);
    process.startHidden = true;
    process.noShell = true;
    process.runw(false, args, args.length);
    this.#process = process;
    this.#onGpu = onGpu;
    console.log(`[PouliFinder] Starting ${model.leafName} on the ${onGpu ? "graphics card" : "processor"}`);

    const started = Date.now();
    let lastError = null;
    for (;;) {
      if (signal?.aborted || Date.now() - started > START_TIMEOUT_MS) {
        this.stop();
        throwIfAborted(signal);
        throw new Error("The finder wasn't ready in time.", { cause: lastError });
      }
      if (this.#process !== process || !process.isRunning) {
        this.#process = null;
        throw new Error("The finder closed while starting.");
      }
      try {
        if (await request(`${this.#url}/health`, { timeoutMs: 2000 }, response => response.ok)) {
          break;
        }
      } catch (err) {
        lastError = err; // normal until the engine listens
      }
      await sleep(250);
    }
    this.#resetIdleTimer();
  }

  /** The text as a list of numbers, scaled to length 1. */
  async #embed(text, signal) {
    const numbers = await request(
      `${this.#url}/v1/embeddings`,
      {
        timeoutMs: REQUEST_TIMEOUT_MS,
        signal,
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.#key}` },
        body: JSON.stringify({ input: text }),
      },
      async response => {
        if (!response.ok) {
          // 401: something else answers on this port.
          throw new Error(`The finder answered with HTTP ${response.status}.`);
        }
        return (await response.json())?.data?.[0]?.embedding;
      }
    );
    if (!Array.isArray(numbers) || !numbers.length) {
      throw new Error("The finder sent no numbers.");
    }
    this.#resetIdleTimer();
    const vector = Float32Array.from(numbers);
    const length = Math.hypot(...numbers) || 1;
    return vector.map(v => v / length);
  }

  /**
   * Read the whole file once. Unloads the chat model, to get the graphics card;
   * load it again afterwards. Returns { pieces, vectors } for rank().
   */
  async read(pages, { signal = null, onProgress = () => {} } = {}) {
    const pieces = cutIntoPieces(pages);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(pieces)));
    const fingerprint = new Uint8Array(digest).join(".");
    const known = this.#files.get(fingerprint);
    if (known) {
      return { pieces, vectors: known };
    }
    throwIfAborted(signal);

    const vectors = [];
    try {
      const card = await PouliNative.freeGraphicsCard();
      try {
        await this.#start(card, signal);
      } catch (err) {
        if (!card || err?.name === "AbortError") {
          throw err;
        }
        // Too little graphics memory, for example. Slower, but it works.
        console.warn("[PouliFinder] Not on the graphics card, trying the processor:", err);
        await this.#start(false, signal);
      }
      for (const piece of pieces) {
        throwIfAborted(signal);
        vectors.push(await this.#embed(piece.text, signal));
        onProgress({ done: vectors.length, total: pieces.length });
      }
    } finally {
      // The graphics card belongs to the chat model again; give Windows a
      // moment to free its memory.
      this.stop();
      await sleep(400);
    }
    this.#files.set(fingerprint, vectors);
    if (this.#files.size > KEEP_FILES) {
      this.#files.delete(this.#files.keys().next().value);
    }
    return { pieces, vectors };
  }

  /** Get ready for questions, on the processor. */
  async prepareForQuestions() {
    await this.#start(false, null);
  }

  /**
   * The pieces for a question, best first: [{ page, name, text, score }].
   * An article or a page named in the question comes before everything else.
   */
  async rank(index, question, { signal = null } = {}) {
    await this.#start(false, signal);
    const q = await this.#embed(this.#config.questionPrefix + question, signal);
    const asked = askedByNumber(question);
    return index.pieces
      .map((piece, i) => ({
        ...piece,
        score: index.vectors[i].reduce((sum, v, k) => sum + v * q[k], 0) + (asked(piece) ? 10 : 0),
      }))
      .sort((a, b) => b.score - a.score);
  }
}

export const PouliFinder = new Finder();
