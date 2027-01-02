# Kırmızı Browser

A Turkish edition of Mov. Its assistant, Kırmızı Kuş, chats and summarizes pages, PDF and text files with a Turkish
model built with Bilge. Everything runs on the user's computer. No voice, no pictures, no browser actions for now.

| What | Where |
|---|---|
| Name, icons | `browser/branding/kirmizi`, made by `make_branding.py`. `bird.py` turns Mov's bird red |
| Model, port, what's switched off | `browser/components/pouli/PouliKirmiziEdition.sys.mjs` |
| Turkish texts and prompts | `texts_tr.py`, put into the source by `apply.py` |
| Finding passages in a file | `browser/components/pouli/PouliFinder.sys.mjs` with TÜBİTAK's Bilge-embedding-1B. Needs llama.cpp b13852 or newer, in `pouli/finder` |
| Firefox's own texts | Mozilla's translation, adapted by `prepare_l10n.py` |
| Build | `.github/workflows/mov-build.yml`, on every push to `kirmizi` |
| Demo folder | `make-demo.ps1` |

## How questions about a file work
1. The file is cut into pieces of up to 1,200 characters; a law at its articles, without the notes about later changes.
2. Bilge-embedding reads every piece once, on the graphics card (the chat model is unloaded for that moment).
3. For a question it picks up to three pieces, on the processor, and the chat model answers from those.

Turkish constitution, 24 questions, Jan 2, 2027: the right article was first 20 times and in the first three 22 times.
Matching words (BM25 on word beginnings) managed 11 and 14. A small test, with questions written for it.

Dem-Bilge-9B with those pieces, 9 questions, RTX 3050 with 4 GB, Jan 2, 2027: text, rules, question (in this order) gave
the right main point 9 times, 5.5 s on average. With the question before the text it was wrong 4 times (for example
"yes, you have to pay" for state schools).

## How a web page is summarized
Cut into up to six parts; Dem-Bilge writes one sentence about each, on its own; sentences that say the same are dropped.
Tried before, on Turkish Wikipedia pages (Jan 2, 2027), and why not:

| In one go, with | Result |
|---|---|
| only the first 12,000 characters | only the hero's youth, and one paragraph six times |
| pieces of the whole page, new rules, DRY sampling | fine on plain text, a loop with changed words on the real page |
| a grammar: introduction and five points | no endless loop, but repeated points and half sentences |
| one sentence per part, showing what was written before | good, but it copied from that list |

## Merging a newer Mov
Merge, take Mov's version of the files that conflict, run `python3 mov-tools/kirmizi/apply.py`, and fix what it reports.
In `PouliDocuments.sys.mjs`, `PouliNative.sys.mjs` and `ui/pouli.js` keep Kırmızı's own code for the finder too
(search for `finder`, `found`, `readForQuestions`, `questionPrompt`): that isn't text, `apply.py` doesn't know it.

## Before giving it to anyone
- A native speaker reads `texts_tr.py` and the texts in `prepare_l10n.py`.
- The model's LICENSE, NOTICE and TRADEMARK.md are next to the model (`make-demo.ps1` downloads them).
- "Bilge ile geliştirilmiştir" with its link stays visible in the panel, and nothing suggests that TÜBİTAK made or supports it.
