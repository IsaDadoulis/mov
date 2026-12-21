# Mov Shield filter lists and scriptlets

Mov Shield ships the third-party works below. They are distributed under the
GNU General Public License version 3 (full text: LICENSE-GPL-3.0.txt in this
folder). EasyList and EasyPrivacy are dual-licensed (GPL-3.0-or-later or
CC BY-SA 3.0); Mov uses them under the GPL.

| Work | Authors | Source |
|---|---|---|
| EasyList | The EasyList authors (https://easylist.to/) | https://github.com/easylist/easylist |
| EasyPrivacy | The EasyList authors (https://easylist.to/) | https://github.com/easylist/easylist |
| uBlock filters (Ads, Privacy, Unbreak, Quick fixes, Cookie notices) | Raymond Hill and the uAssets contributors | https://github.com/uBlockOrigin/uAssets |
| AdGuard Turkish filter | AdGuard Software Ltd and contributors | https://github.com/AdguardTeam/AdguardFilters |
| uBlock Origin scriptlets (scriptlets.json), GPL-3.0-or-later | Raymond Hill and contributors | https://github.com/gorhill/uBlock (src/js/resources) |

The list files here are compiled copies: Mov's list compiler
(browser/components/movshield/tools/build_lists.py, MPL 2.0) downloads each
list, resolves `!#include`, keeps the `!#if` branches that apply to Mov and
removes comments. The exact source URLs and build date are in manifest.json.

scriptlets.json is converted from uBlock Origin's scriptlet sources by
tools/build_resources.mjs (MPL 2.0): each scriptlet function's source is kept
unchanged and base64-encoded in adblock-rust's resource format. The uBlock
Origin commit used is in scriptlets.source.json.

The compilers and this folder are part of Mov's public source code.
