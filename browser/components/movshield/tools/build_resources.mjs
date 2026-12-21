/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Mov Shield scriptlet compiler.
//
// Converts uBlock Origin's scriptlets (src/js/resources in a checkout of
// https://github.com/gorhill/uBlock, GPL-3.0-or-later) into adblock-rust's
// resource format, the way Brave's packager does. adblock-rust then builds
// the script for a page from the `+js(...)` rules that match it.
//
// Usage: node build_resources.mjs UBLOCK_CHECKOUT OUTPUT.json

import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";

const [checkout, output] = process.argv.slice(2);
if (!checkout || !output) {
  console.error("Usage: node build_resources.mjs UBLOCK_CHECKOUT OUTPUT.json");
  process.exit(2);
}

const scriptletsUrl = pathToFileURL(path.join(checkout, "src/js/resources/scriptlets.js"));
const { builtinScriptlets } = await import(scriptletsUrl.href);

// adblock-rust permission bit 0 = "trusted" scriptlets from uBlock Origin.
const TRUSTED = 1;
const b64 = text => Buffer.from(text, "utf8").toString("base64");

const resources = [];
const seen = new Set();
for (const scriptlet of builtinScriptlets) {
  if (seen.has(scriptlet.name) || typeof scriptlet.fn !== "function") {
    continue;
  }
  seen.add(scriptlet.name);
  const isHelper = scriptlet.name.endsWith(".fn");
  const resource = {
    name: scriptlet.name,
    aliases: (scriptlet.aliases || []).filter(alias => !seen.has(alias)),
    kind: { mime: isHelper ? "fn/javascript" : "application/javascript" },
    content: b64(scriptlet.fn.toString()),
  };
  if (Array.isArray(scriptlet.dependencies) && scriptlet.dependencies.length) {
    resource.dependencies = scriptlet.dependencies;
  }
  if (scriptlet.requiresTrust) {
    resource.permission = TRUSTED;
  }
  resources.push(resource);
}

let commit = "";
try {
  commit = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"]).toString().trim();
} catch {}

writeFileSync(output, JSON.stringify(resources) + "\n");
writeFileSync(
  output.replace(/\.json$/, ".source.json"),
  JSON.stringify(
    {
      source: "https://github.com/gorhill/uBlock",
      commit,
      license: "GPL-3.0-or-later",
      built: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
      scriptlets: resources.length,
    },
    null,
    2
  ) + "\n"
);
console.error(`${resources.length} resources from uBlock Origin ${commit.slice(0, 12)}`);
