# Building Pouli's speech engine (whisper.cpp, Vulkan)

Mov ships its own whisper.cpp build in `browser/components/pouli/whisper/`
(gitignored). The official Windows releases are CPU-only, so we build it.

Needs: Visual Studio 2022, CMake, Vulkan SDK (`$env:VULKAN_SDK` set).

```
cd E:\src
git clone --depth 1 --branch v1.9.6 https://github.com/ggml-org/whisper.cpp
cd whisper.cpp
git apply E:\src\mov\browser\components\pouli\tools\whisper-prefer-dgpu.patch
cmake -B build-vk -G "Visual Studio 17 2022" -A x64 -DGGML_VULKAN=ON -DGGML_NATIVE=OFF -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON -DWHISPER_BUILD_TESTS=OFF -DWHISPER_SDL2=OFF
cmake --build build-vk --config Release --target whisper-server --parallel 2
```

Then copy `build-vk\bin\Release\*.dll` and `whisper-server.exe` into
`browser/components/pouli/whisper/` (empty it first) and run a full `./mach build`.

- `GGML_NATIVE=OFF` + `GGML_CPU_ALL_VARIANTS=ON`: one CPU library per processor
  generation, picked at runtime, so it runs on PCs without AVX2.
- `whisper-prefer-dgpu.patch`: whisper.cpp counts integrated and discrete GPUs
  together in Vulkan's order, so on laptops device 0 is often the Intel/AMD iGPU.
  The patch lists discrete GPUs first. Without a discrete GPU, nothing changes.
