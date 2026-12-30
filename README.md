<p align="center">
  <img src="browser/branding/unofficial/default256.png" width="128" alt="Mov Browser logo">
</p>

<h1 align="center">Mov Browser</h1>

<p align="center">
  A private, Firefox-based web browser for Windows with <b>Pouli Mou</b>, an AI assistant that runs entirely on your own PC.<br>
  <a href="https://movbrowser.com">movbrowser.com</a> · <a href="https://apps.microsoft.com/detail/9NC4TR7X6WXC">Microsoft Store</a>
</p>

---

## What is Mov?

Mov is an independent web browser built on **Firefox ESR 153** (currently 153.9.0). It keeps Firefox's engine, security updates and extension support, and adds:

- **Pouli Mou** ("my little bird" in Greek): a built-in AI assistant in the sidebar. It chats, summarizes the current page, reads PDFs, understands images, renders math, and remembers what you ask it to remember. **Everything runs locally** on your GPU or CPU through [llama.cpp](https://github.com/ggml-org/llama.cpp). Your chats, pages and files are not sent to a server. Pouli only goes online when you ask it to, for example to search the web, or if you switch on Wikipedia lookups (off by default).
- **Voice**: dictate in English, Turkish, Arabic or Greek, have answers read aloud, or talk hands-free in Talk mode. Speech recognition ([whisper.cpp](https://github.com/ggml-org/whisper.cpp)) and Pouli's voice ([Supertonic 3](https://huggingface.co/Supertone/supertonic-3)) run on your PC too.
- **Mov Shield**: a built-in ad and tracker blocker based on [adblock-rust](https://github.com/brave/adblock-rust). It uses EasyList, EasyPrivacy, the uBlock filters and AdGuard's Turkish list, all shipped with Mov. You can switch it off for a site, or pick an element on a page and hide it.
- **Privacy by default**: telemetry, studies, experiments, sponsored content and promotional services are switched off.
- **Mov's own identity**: a permanent sidebar, the Mov bird and its own branding throughout.

## Pouli Mou

| Mode | Model | Notes |
|---|---|---|
| ⚡ Fast | Pouli Mou 4B | Quick answers |
| 🧠 Deep | Pouli Mou 4B | Thinks before answering |
| 🔬 Extended | Pouli Mou 9B | Larger model, answers directly |

The Pouli Mou models are built on [Qwen 3.5](https://huggingface.co/Qwen) (Apache 2.0) and published at [huggingface.co/MovPouli](https://huggingface.co/MovPouli). Both include vision support.

The engine (`llama-server.exe`) runs as a child process bound to `127.0.0.1` only, with a random key per session. It uses Vulkan, so it works on NVIDIA, AMD and Intel GPUs, and falls back to the CPU.

Dictation uses a second local process (`whisper-server.exe`), also on `127.0.0.1` with a random secret per start. The voice (`pouli-talk.exe`) opens no port at all: Mov talks to it over the process's own pipes.

Source: [`browser/components/pouli/`](browser/components/pouli/)

## Install

The easiest way is the **[Microsoft Store](https://apps.microsoft.com/detail/9NC4TR7X6WXC)**. The package includes the browser, the engines and all models, so it is one download of about 10 GB. Windows 10/11, x64. A GPU with 4 GB+ VRAM is recommended; 16 GB of RAM or more is recommended for Extended mode.

## Build from source

Mov builds like Firefox. You need Windows 10/11 x64, Visual Studio 2022 (Desktop C++), [MozillaBuild](https://wiki.mozilla.org/MozillaBuild) and roughly 60 GB of free disk space.

```powershell
git clone https://github.com/IsaDadoulis/mov.git
cd mov
./mach bootstrap        # choose "Firefox for Desktop"
./mach build
./mach run
```

**The engines are not stored in git**, and the build expects them:

- **Answers:** download the llama.cpp Windows Vulkan x64 release (build `b11026`) from the [llama.cpp releases](https://github.com/ggml-org/llama.cpp/releases) and extract `llama-server.exe` and its `.dll` files into `browser/components/pouli/bin/`.
- **Dictation:** build whisper.cpp as described in [`WHISPER.md`](browser/components/pouli/tools/WHISPER.md) and copy it into `browser/components/pouli/whisper/`.
- **Voice:** compile [`pouli-talk.c`](browser/components/pouli/tools/pouli-talk/pouli-talk.c) against the C API of [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), and put `pouli-talk.exe`, `sherpa-onnx-c-api.dll` and `onnxruntime.dll` into `browser/components/pouli/talk/`.

**Models** are downloaded separately (see [huggingface.co/MovPouli](https://huggingface.co/MovPouli)) into `%LOCALAPPDATA%\Mov\pouli\models\`. Dictation uses `ggml-large-v3-turbo-q5_0.bin` from whisper.cpp, and the voice uses sherpa-onnx's Supertonic 3 int8 package in a folder named `supertonic-3-int8`.

To build the Microsoft Store package, see [`build-msix.ps1`](build-msix.ps1).

## Where Mov's changes live

Mov is a fork of [mozilla-firefox/firefox](https://github.com/mozilla-firefox/firefox). To see everything Mov changes on top of Firefox:

```powershell
# ddb95fa1bb32 is Firefox ESR 153.9.0
git log --oneline ddb95fa1bb32..main
git diff --stat ddb95fa1bb32 main
```

Each Microsoft Store release has a tag, for example `store-153.9.0.0`.

Main areas: `browser/components/pouli/` (Pouli Mou and voice), `browser/components/movshield/` (Mov Shield), `browser/branding/unofficial/` (branding), `browser/app/profile/firefox.js` and `browser/app/mov.cfg` (privacy defaults), `toolkit/components/content-classifier/` (network blocking), `browser/components/preferences/` (settings).

## Security

See [SECURITY.md](SECURITY.md). Mov follows Firefox ESR security releases.

## License

Mov is released under the [Mozilla Public License 2.0](LICENSE), like Firefox. Third-party components keep their own licenses, including the filter lists (GPL 3.0) and the Supertonic 3 voice model (OpenRAIL-M, with use restrictions); see [NOTICE.md](NOTICE.md).

"Mov", "Mov Browser", "Pouli Mou" and the Mov bird logo are trademarks of Mov Pouli; see [TRADEMARKS.md](TRADEMARKS.md).

Mov is not affiliated with or endorsed by Mozilla. Firefox is a trademark of the Mozilla Foundation.

---

Made in Istanbul by [Issa Dahdouli](https://github.com/IsaDadoulis). Support Mov on [Patreon](https://www.patreon.com/cw/MovBrowser/membership).
