# Mov Shield list tools

Two compilers feed Mov Shield's bundled data in `../lists/`. Run both before
a release to refresh the lists, then rebuild Mov.

## Filter lists

`build_lists.py` compiles the filter lists in `lists.json`: it follows
`!#include`, keeps only the `!#if` branches that apply to Mov (see ENV in the
script) and drops comments, because adblock-rust treats `!#` lines as
comments. It writes `manifest.json` with each list's licence, source, rule
count, SHA-256 and whether it is trusted (only uBlock Origin's own lists may
use its trusted scriptlets).

    python3 build_lists.py lists.json ../lists

## Scriptlets

`build_resources.mjs` converts uBlock Origin's scriptlets into adblock-rust's
resource format, the way Brave does. It needs a checkout of uBlock Origin
(GPL-3.0-or-later) and Node.js:

    git clone --depth 1 https://github.com/gorhill/uBlock.git ublock
    node build_resources.mjs ublock ../lists/scriptlets.json

It also writes `scriptlets.source.json` with the uBlock Origin commit used.
