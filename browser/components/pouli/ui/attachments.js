/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * PouliAttachments — read text out of files the user attaches to Pouli.
 *
 * PDFs use the pdf.js copy that ships with Mov (the built-in PDF viewer),
 * so there is no extra dependency. Everything happens locally.
 */

/* exported PouliAttachments */

const PouliAttachments = (() => {
  const MAX_BYTES = 25 * 1024 * 1024;
  const MAX_PDF_PAGES = 300;
  const MAX_TEXT_CHARS = 1_000_000;

  const PDFJS_URL = "resource://pdf.js/build/pdf.mjs";
  const PDFJS_WORKER_URL = "resource://pdf.js/build/pdf.worker.mjs";

  const TEXT_EXTENSIONS = new Set([
    "txt", "md", "markdown", "csv", "tsv", "json", "log", "xml", "yaml", "yml",
    "ini", "toml", "html", "htm", "css", "js", "mjs", "ts", "tsx", "jsx", "py",
    "java", "kt", "c", "h", "cpp", "hpp", "cs", "rs", "go", "rb", "php", "sql",
    "sh", "ps1", "bat", "lua",
  ]);

  const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp"]);
  const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
  // Longest side sent to the model. Larger photos only cost more tokens and
  // time; the model's vision sees ~1,000 tokens' worth of detail at most.
  const IMAGE_MAX_SIDE = 1280;

  const ACCEPT = [
    ".pdf",
    ...[...TEXT_EXTENSIONS].map(e => `.${e}`),
    ...[...IMAGE_EXTENSIONS].map(e => `.${e}`),
  ].join(",");

  /** A user-facing error: its message is shown as-is. */
  class AttachmentError extends Error {
    constructor(message) {
      super(message);
      this.name = "AttachmentError";
    }
  }

  let pdfjsPromise = null;
  function loadPdfJs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(PDFJS_URL).then(lib => {
        lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
        return lib;
      });
      pdfjsPromise.catch(() => {
        pdfjsPromise = null;
      });
    }
    return pdfjsPromise;
  }

  function extensionOf(name) {
    const m = /\.([a-z0-9]+)$/i.exec(name || "");
    return m ? m[1].toLowerCase() : "";
  }

  function kindOf(file) {
    const ext = extensionOf(file.name);
    if (ext === "pdf" || file.type === "application/pdf") {
      return "pdf";
    }
    if (IMAGE_EXTENSIONS.has(ext) || /^image\/(png|jpe?g|webp|gif|bmp)$/.test(file.type)) {
      return "image";
    }
    if (TEXT_EXTENSIONS.has(ext) || file.type.startsWith("text/")) {
      return "text";
    }
    return null;
  }

  function isSupported(file) {
    return kindOf(file) !== null;
  }

  function throwIfAborted(signal) {
    if (signal?.aborted) {
      throw new DOMException("Stopped by user", "AbortError");
    }
  }

  // ── PDF ────────────────────────────────────────────────────────
  function pageText(textContent) {
    let out = "";
    for (const item of textContent.items) {
      if (typeof item.str !== "string") {
        continue;
      }
      out += item.str;
      if (item.hasEOL) {
        out += "\n";
      } else if (item.str && !item.str.endsWith(" ")) {
        out += " ";
      }
    }
    return out;
  }

  async function extractPdf(file, { signal, onProgress }) {
    let lib;
    try {
      lib = await loadPdfJs();
    } catch (err) {
      console.error("[Pouli] Could not load pdf.js:", err);
      throw new AttachmentError("Pouli couldn't load Mov's PDF reader. Try restarting Mov.");
    }

    const data = new Uint8Array(await file.arrayBuffer());
    const task = lib.getDocument({
      data,
      isEvalSupported: false,
      disableFontFace: true,
      stopAtErrors: false,
    });
    const onAbort = () => task.destroy();
    signal?.addEventListener("abort", onAbort, { once: true });

    let pdf;
    try {
      pdf = await task.promise;
    } catch (err) {
      signal?.removeEventListener("abort", onAbort);
      task.destroy().catch(() => {});
      throwIfAborted(signal);
      if (err?.name === "PasswordException") {
        throw new AttachmentError("This PDF is password-protected. Open it in Mov, or remove the password, then try again.");
      }
      throw new AttachmentError("This file couldn't be read as a PDF. It may be damaged.");
    }

    try {
      const pageCount = pdf.numPages;
      const readCount = Math.min(pageCount, MAX_PDF_PAGES);
      const pages = [];
      let chars = 0;

      for (let i = 1; i <= readCount; i++) {
        throwIfAborted(signal);
        onProgress?.({ page: i, total: readCount });
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const text = pageText(content);
        pages.push({ page: i, text });
        chars += text.trim().length;
        page.cleanup();
      }

      // A real text PDF averages hundreds of characters per page.
      if (chars < 30 * readCount) {
        throw new AttachmentError(
          "This PDF has almost no selectable text (it looks like scanned pages). Open it in a tab and use “+ page” or paste a screenshot so Pouli can look at the page."
        );
      }

      return {
        name: file.name,
        kind: "pdf",
        pageCount,
        pages,
        truncatedPages: pageCount > readCount,
      };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // pdf.js 6 removed PDFDocumentProxy.destroy(); the loading task owns cleanup.
      task.destroy().catch(() => {});
    }
  }

  // ── Plain text ─────────────────────────────────────────────────
  async function extractText(file, { signal }) {
    const text = await file.text();
    throwIfAborted(signal);

    const sample = text.slice(0, 4000);
    const controlChars = (sample.match(/[\u0000-\u0008\u000E-\u001F]/g) || []).length;
    if (controlChars > sample.length * 0.02) {
      throw new AttachmentError("This file doesn't look like text. Pouli can read images, PDFs and text files.");
    }
    if (!text.trim()) {
      throw new AttachmentError("This file is empty.");
    }

    return {
      name: file.name,
      kind: "text",
      pageCount: 1,
      pages: [{ page: 1, text: text.slice(0, MAX_TEXT_CHARS) }],
      truncatedPages: text.length > MAX_TEXT_CHARS,
    };
  }

  function isImage(file) {
    return kindOf(file) === "image";
  }

  /**
   * Prepare an image for the model: decode it, shrink it so the longest side
   * is at most IMAGE_MAX_SIDE, flatten transparency onto white, and return a
   * JPEG data URL plus a small thumbnail for the chat.
   *
   * @returns {Promise<{name: string, dataUrl: string, thumbUrl: string, width: number, height: number}>}
   */
  async function prepareImage(file) {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new AttachmentError(
        `This image is ${(file.size / 1048576).toFixed(1)} MB. The limit is ${MAX_IMAGE_BYTES / 1048576} MB.`
      );
    }
    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch (_) {
      throw new AttachmentError("This image couldn't be opened. It may be damaged or in an unsupported format.");
    }

    return imageFromBitmap(bitmap, file.name || "pasted image");
  }

  /**
   * Turn a decoded image (an image file or a tab screenshot) into what the
   * model needs: a downsized JPEG data URL plus a small thumbnail.
   */
  function imageFromBitmap(bitmap, name) {
    const draw = maxSide => {
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff"; // transparent PNGs would otherwise turn black
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return canvas;
    };

    const full = draw(IMAGE_MAX_SIDE);
    const thumb = draw(160);
    bitmap.close?.();
    return {
      name,
      dataUrl: full.toDataURL("image/jpeg", 0.88),
      thumbUrl: thumb.toDataURL("image/jpeg", 0.8),
      width: full.width,
      height: full.height,
    };
  }

  /**
   * Read a File into { name, kind, pageCount, pages: [{page, text}], truncatedPages }.
   * Throws AttachmentError with a user-facing message on failure.
   */
  async function extract(file, { signal = null, onProgress = null } = {}) {
    const kind = kindOf(file);
    if (!kind) {
      throw new AttachmentError(`Pouli can't read .${extensionOf(file.name) || "?"} files yet. Try an image, PDF or text file.`);
    }
    if (file.size > MAX_BYTES) {
      throw new AttachmentError(
        `This file is ${(file.size / 1048576).toFixed(1)} MB. The limit is ${MAX_BYTES / 1048576} MB.`
      );
    }
    return kind === "pdf"
      ? extractPdf(file, { signal, onProgress })
      : extractText(file, { signal });
  }

  return { ACCEPT, MAX_PDF_PAGES, AttachmentError, extract, isSupported, isImage, prepareImage, imageFromBitmap };
})();