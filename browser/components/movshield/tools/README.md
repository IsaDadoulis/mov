# Mov Shield list tools

`build_lists.py` compiles the filter lists in `lists.json` into `../lists/`:
it follows `!#include`, keeps only the `!#if` branches that apply to Mov
(see ENV in the script) and drops comments, because adblock-rust treats
`!#` lines as comments. It writes `manifest.json` with each list's licence,
source, rule count and SHA-256.

    python3 build_lists.py lists.json ../lists

Run it before a release to refresh the bundled lists, then rebuild Mov.
Later the same script will build the signed list updates.
