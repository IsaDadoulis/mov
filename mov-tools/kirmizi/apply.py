#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Turn a Mov source tree into Kırmızı Browser: Turkish texts, red accents.

    python3 mov-tools/kirmizi/apply.py

Can be run twice. After merging a newer Mov: take Mov's version of the files
that conflict, then run this again. It stops when an English text has changed.
"""

import re
from pathlib import Path

from texts_tr import PREFS, TEXTS

ROOT = Path(__file__).resolve().parents[2]
# Mov's purple accents, light and dark.
COLORS = {
    "#6d28d9": "#b91c1c", "#7c3aed": "#dc2626", "#a78bfa": "#f87171", "#c4b5fd": "#fca5a5", "#ede9fe": "#fee2e2",
    "#2e2650": "#4a1d1d", "#4f46e5": "#be123c", "#818cf8": "#fb7185", "#d8b4fe": "#fca5a5",
    "#5b21b6": "#991b1b", "#4c1d95": "#7f1d1d", "#ddd6fe": "#fecaca",
    "139, 92, 246": "220, 38, 38", "109, 40, 217": "185, 28, 28",
}
COLOR_FILES = [
    "browser/components/pouli/ui/memory.css", "browser/components/pouli/ui/pouli.css",
    "browser/components/pouli/ui/pouli.js", "browser/components/pouli/ui/pouli-newtab.js",
    "browser/components/movshield/actors/MovShieldChild.sys.mjs", "browser/components/movshield/icons/movshield.svg",
    "browser/components/movshield/ui/movshield.css", "browser/themes/shared/mov-crisp.css",
    # The accent of every button, link and checkbox (the .css files are made from the .json).
    "toolkit/themes/shared/design-system/dist/tokens-platform.css",
    "toolkit/themes/shared/design-system/dist/tokens-shared.css",
    "toolkit/themes/shared/design-system/src/tokens/base/color.tokens.json",
]


def main():
    problems = []
    changed = 0
    for name, pairs in TEXTS.items():
        path = ROOT / name
        text = before = path.read_text(encoding="utf-8")
        for old, new in pairs:
            # Already done: the Turkish text is there (it may contain the English one).
            if new in text and old not in text.replace(new, ""):
                continue
            if old not in text:
                problems.append(f"{name}: not found: {old.strip()[:90]!r}")
                continue
            text = text.replace(new, "\0").replace(old, new).replace("\0", new)
        if text != before:
            path.write_text(text, encoding="utf-8", newline="\n")
            changed += 1
    for name in COLOR_FILES:
        path = ROOT / name
        text = before = path.read_text(encoding="utf-8")
        for old, new in COLORS.items():
            text = re.sub(re.escape(old), new, text, flags=re.I)
        if text != before:
            path.write_text(text, encoding="utf-8", newline="\n")
            changed += 1
    prefs = ROOT / "browser/branding/kirmizi/pref/firefox-branding.js"
    text = prefs.read_text(encoding="utf-8")
    if PREFS.strip() not in text:
        prefs.write_text(text.rstrip("\n") + "\n" + PREFS, encoding="utf-8", newline="\n")
        changed += 1
    print(f"{changed} files changed")
    if problems:
        raise SystemExit("These texts need attention:\n  " + "\n  ".join(problems))


if __name__ == "__main__":
    main()
