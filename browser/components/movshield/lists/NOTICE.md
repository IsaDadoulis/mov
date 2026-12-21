# Mov Shield filter lists

Mov Shield ships the filter lists below. They are third-party works, distributed
under the GNU General Public License version 3 (full text: LICENSE-GPL-3.0.txt in
this folder). EasyList and EasyPrivacy are dual-licensed (GPL-3.0-or-later or
CC BY-SA 3.0); Mov uses them under the GPL.

| List | Authors | Source |
|---|---|---|
| EasyList | The EasyList authors (https://easylist.to/) | https://github.com/easylist/easylist |
| EasyPrivacy | The EasyList authors (https://easylist.to/) | https://github.com/easylist/easylist |
| uBlock filters (Ads, Privacy, Unbreak, Quick fixes, Cookie notices) | Raymond Hill and the uAssets contributors | https://github.com/uBlockOrigin/uAssets |
| AdGuard Turkish filter | AdGuard Software Ltd and contributors | https://github.com/AdguardTeam/AdguardFilters |

The files here are compiled copies: Mov's list compiler
(browser/components/movshield/tools/build_lists.py, MPL 2.0) downloads each list,
resolves `!#include`, keeps the `!#if` branches that apply to Mov and removes
comments. The exact source URLs and build date are in manifest.json. The
compiler and this folder are part of Mov's public source code.
