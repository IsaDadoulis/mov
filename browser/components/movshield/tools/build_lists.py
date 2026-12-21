#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Mov Shield list compiler.

Downloads the filter lists named in lists.json, follows `!#include`, keeps
only the `!#if` branches that apply to Mov (Firefox engine, desktop, the
features adblock-rust supports) and writes one clean file per list plus a
manifest. adblock-rust treats `!#...` lines as comments, so lists must be
compiled before Mov can use them.

The same script builds the lists bundled in Mov and, later, the signed list
updates served from movbrowser.com.

Usage: build_lists.py lists.json OUTPUT_DIR
"""

import datetime
import hashlib
import json
import re
import sys
import urllib.parse
import urllib.request

# What Mov is, for `!#if` conditions. Unknown tokens count as false.
ENV = {
    "env_firefox": True,
    "env_gecko": True,
    "ext_ublock": True,  # adblock-rust understands uBlock Origin's syntax
    "cap_user_stylesheet": True,
    "env_chromium": False,
    "env_edge": False,
    "env_safari": False,
    "env_mobile": False,
    "env_mv3": False,
    "ext_ubol": False,
    "ext_devbuild": False,
    "ext_abp": False,
    "adguard": False,
    "adguard_app_windows": False,
    "adguard_ext_firefox": False,
    "cap_html_filtering": False,  # not supported by Mov Shield
    "cap_ipaddress": False,
    "false": False,
}

MAX_BYTES = 20 * 1024 * 1024  # per downloaded file
TOKEN = re.compile(r"\s*(\|\||&&|!|\(|\)|[A-Za-z0-9_]+)")


def eval_condition(expr):
    """Evaluate a `!#if` expression: tokens, !, &&, || and parentheses."""
    tokens = []
    pos = 0
    expr = expr.strip()
    while pos < len(expr):
        m = TOKEN.match(expr, pos)
        if not m:
            raise ValueError(f"bad !#if expression: {expr!r}")
        tokens.append(m.group(1))
        pos = m.end()
        while pos < len(expr) and expr[pos].isspace():
            pos += 1

    def parse_or(i):
        value, i = parse_and(i)
        while i < len(tokens) and tokens[i] == "||":
            rhs, i = parse_and(i + 1)
            value = value or rhs
        return value, i

    def parse_and(i):
        value, i = parse_not(i)
        while i < len(tokens) and tokens[i] == "&&":
            rhs, i = parse_not(i + 1)
            value = value and rhs
        return value, i

    def parse_not(i):
        if i < len(tokens) and tokens[i] == "!":
            value, i = parse_not(i + 1)
            return (not value), i
        if i < len(tokens) and tokens[i] == "(":
            value, i = parse_or(i + 1)
            if i >= len(tokens) or tokens[i] != ")":
                raise ValueError(f"missing ) in {expr!r}")
            return value, i + 1
        if i >= len(tokens):
            raise ValueError(f"incomplete !#if expression: {expr!r}")
        return ENV.get(tokens[i], False), i + 1

    value, i = parse_or(0)
    if i != len(tokens):
        raise ValueError(f"trailing tokens in {expr!r}")
    return value


def fetch(url):
    if not url.startswith("https://"):
        raise ValueError(f"only https lists are allowed: {url}")
    req = urllib.request.Request(url, headers={"User-Agent": "Mov-Shield-list-builder"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = resp.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError(f"{url} is larger than {MAX_BYTES} bytes")
    return data.decode("utf-8", errors="replace")


def compile_list(url, seen=None, depth=0):
    """Return the list's rule lines with includes resolved and !#if applied."""
    if depth > 4:
        raise ValueError(f"!#include nested too deep at {url}")
    seen = seen if seen is not None else set()
    if url in seen:
        return []
    seen.add(url)

    out = []
    stack = []  # one bool per open !#if: is this branch active?
    for raw in fetch(url).splitlines():
        line = raw.strip()
        if line.startswith("!#if "):
            stack.append(eval_condition(line[5:]))
            continue
        if line == "!#else":
            if not stack:
                raise ValueError(f"!#else without !#if in {url}")
            stack[-1] = not stack[-1]
            continue
        if line == "!#endif":
            if not stack:
                raise ValueError(f"!#endif without !#if in {url}")
            stack.pop()
            continue
        if not all(stack):
            continue
        if line.startswith("!#include "):
            target = urllib.parse.urljoin(url, line[len("!#include "):].strip())
            # Includes may only stay on the same host and folder tree.
            if urllib.parse.urlsplit(target).netloc != urllib.parse.urlsplit(url).netloc:
                raise ValueError(f"cross-host !#include {target} in {url}")
            out.extend(compile_list(target, seen, depth + 1))
            continue
        if not line or line.startswith("!") or line.startswith("["):
            continue
        out.append(line)
    if stack:
        raise ValueError(f"unclosed !#if in {url}")
    return out


def main():
    config_path, out_dir = sys.argv[1], sys.argv[2]
    with open(config_path, encoding="utf-8") as f:
        config = json.load(f)
    manifest = {
        "built": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "lists": [],
    }
    for entry in config["lists"]:
        rules = compile_list(entry["url"])
        text = "\n".join(rules) + "\n"
        name = f"{entry['id']}.txt"
        with open(f"{out_dir}/{name}", "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        manifest["lists"].append({
            "id": entry["id"],
            "file": name,
            "title": entry["title"],
            "license": entry["license"],
            "source": entry["url"],
            "region": entry.get("region", ""),
            "default": entry.get("default", True),
            # May use uBlock Origin's trusted scriptlets (only its own lists).
            "trusted": entry.get("trusted", False),
            "rules": len(rules),
            "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        })
        print(f"{entry['id']}: {len(rules)} rules", file=sys.stderr)
    with open(f"{out_dir}/manifest.json", "w", encoding="utf-8", newline="\n") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")


if __name__ == "__main__":
    main()
