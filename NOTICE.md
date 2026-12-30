# Third-party notices

Mov Browser is built on **Mozilla Firefox** (Mozilla Public License 2.0). Firefox's own third-party licenses are listed inside the browser at `about:license`.

Mov adds or bundles the following:

| Component | Used for | License |
|---|---|---|
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | Pouli's local AI engine (`llama-server.exe`) | MIT |
| [Qwen 3.5](https://huggingface.co/Qwen) (base of the Pouli Mou 4B and 9B models) | Pouli's language and vision models | Apache 2.0 |
| Whisper large-v3-turbo, by OpenAI | Speech recognition model | MIT |
| [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (with a small GPU-selection patch) | Speech recognition engine (`whisper-server.exe`) | MIT |
| [Supertonic 3](https://huggingface.co/Supertone/supertonic-3), by Supertone Inc. | Pouli Talk, the voice | Code MIT; model weights BigScience OpenRAIL-M, **with use restrictions** |
| [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) | Runs the voice model | Apache 2.0 |
| [ONNX Runtime](https://github.com/microsoft/onnxruntime) | Runs the voice model | MIT |
| [KaTeX](https://katex.org) | Math rendering in Pouli | MIT |
| [EasyList](https://easylist.to) and EasyPrivacy | Mov Shield filter lists | Dual-licensed GPL 3.0 or later / CC BY-SA 3.0, used here under the GPL; © The EasyList authors |
| [uBlock filters](https://github.com/uBlockOrigin/uAssets) (Ads, Privacy, Unbreak, Quick fixes, Cookie notices) | Mov Shield filter lists | GPL 3.0 |
| [AdGuard Turkish filter](https://github.com/AdguardTeam/AdguardFilters) | Mov Shield filter list | GPL 3.0 |
| [uBlock Origin](https://github.com/gorhill/uBlock) scriptlets | Mov Shield scriptlets | GPL 3.0 or later |

Mov ships compiled copies of the filter lists. The sources, the compiler and the full license text are in `browser/components/movshield/`. The same notices are inside the browser at `about:license`.

The Pouli Mou models are modified versions of Qwen 3.5, distributed under the Apache 2.0 license. Mov's source code is released under the Mozilla Public License 2.0.
