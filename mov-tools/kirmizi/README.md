# Kırmızı Browser

A Turkish edition of Mov. Its assistant, Kırmızı Kuş, chats and summarizes pages, PDF and text files with a Turkish
model built with Bilge. Everything runs on the user's computer. No voice, no pictures, no browser actions for now.

| What | Where |
|---|---|
| Name, icons | `browser/branding/kirmizi`, made by `make_branding.py`. `bird.py` turns Mov's bird red |
| Model, port, what's switched off | `browser/components/pouli/PouliKirmiziEdition.sys.mjs` |
| Turkish texts and prompts | `texts_tr.py`, put into the source by `apply.py` |
| Firefox's own texts | Mozilla's translation, adapted by `prepare_l10n.py` |
| Build | `.github/workflows/mov-build.yml`, on every push to `kirmizi` |
| Demo folder | `make-demo.ps1` |

## Merging a newer Mov
Merge, take Mov's version of the files that conflict, run `python3 mov-tools/kirmizi/apply.py`, and fix what it reports.

## Before giving it to anyone
- A native speaker reads `texts_tr.py` and the texts in `prepare_l10n.py`.
- The model's LICENSE, NOTICE and TRADEMARK.md are next to the model (`make-demo.ps1` downloads them).
- "Bilge ile geliştirilmiştir" with its link stays visible in the panel, and nothing suggests that TÜBİTAK made or supports it.
