/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/*
 * pouli-talk: Pouli Mou's voice (Pouli Talk). Loads Supertonic 3 (Supertone,
 * OpenRAIL-M; 31 languages) once through sherpa-onnx's C API and turns text
 * into speech for Mov.
 *
 * No network: Mov talks to it over the process's own pipes.
 *
 *   stdin, one request per line (UTF-8, no tabs or newlines in the text):
 *     <id>\t<voice id>\t<speed>\t<language>\t<text>\n
 *   stdout, binary frames, little-endian:
 *     u32 magic 'PTLK' | u32 type | u32 id | u32 payload bytes | payload
 *       type 1 READY  payload: i32 sample rate, i32 number of voices
 *       type 2 AUDIO  payload: 16-bit mono PCM samples
 *       type 3 ERROR  payload: UTF-8 message
 *
 * It exits when stdin closes, so it never outlives Mov, even after a crash.
 *
 * Usage: pouli-talk --model-dir DIR [--threads N] [--steps N]
 *   DIR holds Supertonic's int8 ONNX files, tts.json, unicode_indexer.bin
 *   and voice.bin (sherpa-onnx-supertonic-3-tts-int8 package).
 * Self-test (no pipes): add --say "text" --out file.wav [--voice N]
 *   [--lang en]; prints load time, speed and memory use to stderr.
 *   --debug 1 logs sherpa-onnx's steps.
 */

#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#include <psapi.h>
#endif

#include "sherpa-onnx/c-api/c-api.h"

#define MAGIC 0x4B4C5450u /* "PTLK" */
#define T_READY 1u
#define T_AUDIO 2u
#define T_ERROR 3u
#define MAX_LINE (64 * 1024)
#define MAX_TEXT_BYTES 4000

#ifdef _WIN32
#define DUP _dup
#define DUP2 _dup2
#define FDOPEN _fdopen
#define FILENO _fileno
#else
#include <unistd.h>
#define DUP dup
#define DUP2 dup2
#define FDOPEN fdopen
#define FILENO fileno
#endif

/* Frames go to the original stdout; anything else that writes to stdout
 * (sherpa-onnx or ONNX Runtime logging) goes to stderr instead, so it can
 * never break the frame stream. */
static FILE *frames = NULL;

static void reserve_stdout_for_frames(void) {
  fflush(stdout);
  int fd = DUP(FILENO(stdout));
  if (fd < 0) return;
  FILE *f = FDOPEN(fd, "wb");
  if (!f) return;
#ifdef _WIN32
  _setmode(fd, _O_BINARY);
#endif
  if (DUP2(FILENO(stderr), FILENO(stdout)) < 0) {
    fclose(f);
    return;
  }
  frames = f;
}
#define MAX_PATH_BYTES 4096

static void put_u32(unsigned char *p, uint32_t v) {
  p[0] = (unsigned char)(v & 0xff);
  p[1] = (unsigned char)((v >> 8) & 0xff);
  p[2] = (unsigned char)((v >> 16) & 0xff);
  p[3] = (unsigned char)((v >> 24) & 0xff);
}

static int send_frame(uint32_t type, uint32_t id, const void *payload,
                      uint32_t len) {
  unsigned char head[16];
  put_u32(head, MAGIC);
  put_u32(head + 4, type);
  put_u32(head + 8, id);
  put_u32(head + 12, len);
  FILE *out = frames ? frames : stdout;
  if (fwrite(head, 1, sizeof(head), out) != sizeof(head)) return -1;
  if (len && fwrite(payload, 1, len, out) != len) return -1;
  return fflush(out) == 0 ? 0 : -1;
}

static void send_error(uint32_t id, const char *message) {
  send_frame(T_ERROR, id, message, (uint32_t)strlen(message));
}

static const char *arg_value(int argc, char **argv, const char *name) {
  for (int i = 1; i + 1 < argc; i++) {
    if (strcmp(argv[i], name) == 0) return argv[i + 1];
  }
  return NULL;
}

/* Reads one line into buf. Returns its length, -1 at end of input, or -2 if
 * the line was too long (the rest of it is skipped). */
static long read_line(char *buf, size_t size) {
  size_t n = 0;
  int c;
  int too_long = 0;
  while ((c = getchar()) != EOF) {
    if (c == '\n') {
      if (too_long) return -2;
      if (n && buf[n - 1] == '\r') n--;
      buf[n] = '\0';
      return (long)n;
    }
    if (n + 1 < size) {
      buf[n++] = (char)c;
    } else {
      too_long = 1;
    }
  }
  return -1;
}

static double now_seconds(void) {
#ifdef _WIN32
  LARGE_INTEGER f, c;
  QueryPerformanceFrequency(&f);
  QueryPerformanceCounter(&c);
  return (double)c.QuadPart / (double)f.QuadPart;
#else
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec + ts.tv_nsec / 1e9;
#endif
}

static double peak_memory_mb(void) {
#ifdef _WIN32
  PROCESS_MEMORY_COUNTERS pmc;
  if (GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof(pmc))) {
    return pmc.PeakWorkingSetSize / (1024.0 * 1024.0);
  }
#endif
  return -1;
}

static int write_wav(const char *path, const float *samples, int32_t n,
                     int32_t rate) {
  FILE *f = fopen(path, "wb");
  if (!f) return -1;
  unsigned char h[44];
  uint32_t data = (uint32_t)n * 2;
  memcpy(h, "RIFF", 4);
  put_u32(h + 4, 36 + data);
  memcpy(h + 8, "WAVEfmt ", 8);
  put_u32(h + 16, 16);
  h[20] = 1; h[21] = 0; h[22] = 1; h[23] = 0;
  put_u32(h + 24, (uint32_t)rate);
  put_u32(h + 28, (uint32_t)rate * 2);
  h[32] = 2; h[33] = 0; h[34] = 16; h[35] = 0;
  memcpy(h + 36, "data", 4);
  put_u32(h + 40, data);
  fwrite(h, 1, 44, f);
  for (int32_t i = 0; i < n; i++) {
    float s = samples[i] > 1.0f ? 1.0f : samples[i] < -1.0f ? -1.0f : samples[i];
    int16_t v = (int16_t)(s * 32767.0f);
    unsigned char b[2] = {(unsigned char)(v & 0xff), (unsigned char)((v >> 8) & 0xff)};
    fwrite(b, 1, 2, f);
  }
  return fclose(f);
}

/* "en", "tr"…: two or three lower-case letters, else NULL. Only such codes
 * go into the JSON options, so text can't inject anything there. */
static const char *clean_lang(const char *s) {
  size_t n = s ? strlen(s) : 0;
  if (n < 2 || n > 3) return NULL;
  for (size_t i = 0; i < n; i++) {
    if (s[i] < 'a' || s[i] > 'z') return NULL;
  }
  return s;
}

/* Generation options for one request (Supertonic reads them from JSON). */
static void make_options(char *out, size_t size, const char *lang, int steps) {
  snprintf(out, size, "{\"lang\": \"%s\", \"num_steps\": %d}", lang, steps);
}

static char *join_path(const char *dir, const char *name) {
  static char buf[8][MAX_PATH_BYTES];
  static int next = 0;
  char *p = buf[next++ % 8];
  snprintf(p, MAX_PATH_BYTES, "%s/%s", dir, name);
  return p;
}

static const SherpaOnnxGeneratedAudio *generate(const SherpaOnnxOfflineTts *tts,
                                                const char *text, int32_t voice,
                                                float speed, const char *lang,
                                                int steps) {
  char options[96];
  make_options(options, sizeof(options), lang, steps);
  SherpaOnnxGenerationConfig gen;
  memset(&gen, 0, sizeof(gen));
  gen.sid = voice;
  gen.speed = speed;
  gen.num_steps = steps;
  gen.extra = options;
  return SherpaOnnxOfflineTtsGenerateWithConfig(tts, text, &gen, NULL, NULL);
}

static int run(int argc, char **argv) {
  reserve_stdout_for_frames();
  const char *dir = arg_value(argc, argv, "--model-dir");
  const char *threads = arg_value(argc, argv, "--threads");
  const char *steps_arg = arg_value(argc, argv, "--steps");
  if (!dir || strlen(dir) > MAX_PATH_BYTES - 64) {
    send_error(0, "usage: pouli-talk --model-dir DIR");
    return 2;
  }
  int n_threads = threads ? atoi(threads) : 2;
  if (n_threads < 1 || n_threads > 16) n_threads = 2;
  /* More denoising steps: a little cleaner, a little slower. */
  int steps = steps_arg ? atoi(steps_arg) : 8;
  if (steps < 1 || steps > 32) steps = 8;

  SherpaOnnxOfflineTtsConfig config;
  memset(&config, 0, sizeof(config));
  config.model.supertonic.duration_predictor = join_path(dir, "duration_predictor.int8.onnx");
  config.model.supertonic.text_encoder = join_path(dir, "text_encoder.int8.onnx");
  config.model.supertonic.vector_estimator = join_path(dir, "vector_estimator.int8.onnx");
  config.model.supertonic.vocoder = join_path(dir, "vocoder.int8.onnx");
  config.model.supertonic.tts_json = join_path(dir, "tts.json");
  config.model.supertonic.unicode_indexer = join_path(dir, "unicode_indexer.bin");
  config.model.supertonic.voice_style = join_path(dir, "voice.bin");
  config.model.num_threads = n_threads;
  config.model.provider = "cpu";
  config.model.debug = arg_value(argc, argv, "--debug") ? 1 : 0;
  config.max_num_sentences = 1;

  const char *say = arg_value(argc, argv, "--say");
  const char *out = arg_value(argc, argv, "--out");
  double t0 = now_seconds();
  const SherpaOnnxOfflineTts *tts = SherpaOnnxCreateOfflineTts(&config);
  if (!tts) {
    send_error(0, "could not load the voice model");
    return 1;
  }
  const int32_t sample_rate = SherpaOnnxOfflineTtsSampleRate(tts);
  const int32_t num_voices = SherpaOnnxOfflineTtsNumSpeakers(tts);

  if (say && out) {
    double loaded = now_seconds() - t0;
    const char *v = arg_value(argc, argv, "--voice");
    const char *lang = clean_lang(arg_value(argc, argv, "--lang"));
    double t1 = now_seconds();
    const SherpaOnnxGeneratedAudio *audio =
        generate(tts, say, v ? atoi(v) : 1, 1.0f, lang ? lang : "en", steps);
    double took = now_seconds() - t1;
    if (!audio || audio->n <= 0) {
      fprintf(stderr, "speech generation failed\n");
      SherpaOnnxDestroyOfflineTts(tts);
      return 1;
    }
    double seconds = (double)audio->n / audio->sample_rate;
    int bad = write_wav(out, audio->samples, audio->n, audio->sample_rate);
    fprintf(stderr,
            "pouli-talk self-test (Supertonic, %d voices, %d Hz)\n"
            "  model loaded in   %.2f s\n"
            "  speech generated  %.2f s for %.2f s of audio (%.2fx faster than real time)\n"
            "  peak memory       %.0f MB\n"
            "  threads, steps    %d, %d\n"
            "  saved             %s%s\n",
            num_voices, sample_rate, loaded, took, seconds, seconds / took,
            peak_memory_mb(), n_threads, steps, out, bad ? " (FAILED to write)" : "");
    SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio);
    SherpaOnnxDestroyOfflineTts(tts);
    return bad ? 1 : 0;
  }

  {
    unsigned char ready[8];
    put_u32(ready, (uint32_t)sample_rate);
    put_u32(ready + 4, (uint32_t)num_voices);
    if (send_frame(T_READY, 0, ready, sizeof(ready)) != 0) {
      SherpaOnnxDestroyOfflineTts(tts);
      return 1;
    }
  }

  char *line = (char *)malloc(MAX_LINE);
  if (!line) {
    SherpaOnnxDestroyOfflineTts(tts);
    return 1;
  }

  for (;;) {
    long len = read_line(line, MAX_LINE);
    if (len == -1) break; /* Mov closed the pipe */
    if (len == -2) {
      send_error(0, "request too long");
      continue;
    }
    if (len == 0) continue;
    if (strcmp(line, "QUIT") == 0) break;

    /* <id>\t<voice>\t<speed>\t<language>\t<text> */
    char *f1 = strchr(line, '\t');
    char *f2 = f1 ? strchr(f1 + 1, '\t') : NULL;
    char *f3 = f2 ? strchr(f2 + 1, '\t') : NULL;
    char *f4 = f3 ? strchr(f3 + 1, '\t') : NULL;
    if (!f4) {
      /* Answer with the request's id when it has one, so Mov isn't left waiting. */
      send_error((uint32_t)strtoul(line, NULL, 10), "bad request");
      continue;
    }
    *f1 = *f2 = *f3 = *f4 = '\0';
    uint32_t id = (uint32_t)strtoul(line, NULL, 10);
    int32_t voice = (int32_t)strtol(f1 + 1, NULL, 10);
    float speed = strtof(f2 + 1, NULL);
    const char *lang = clean_lang(f3 + 1);
    const char *text = f4 + 1;

    if (voice < 0 || voice >= num_voices) voice = 0;
    if (!(speed >= 0.5f && speed <= 2.0f)) speed = 1.0f;
    if (!lang) {
      send_error(id, "bad language");
      continue;
    }
    if (strlen(text) > MAX_TEXT_BYTES) {
      send_error(id, "text too long");
      continue;
    }

    const SherpaOnnxGeneratedAudio *audio = generate(tts, text, voice, speed, lang, steps);
    if (!audio) {
      send_error(id, "speech generation failed");
      continue;
    }
    int32_t n = audio->n > 0 ? audio->n : 0;
    int16_t *pcm = (int16_t *)malloc((size_t)n * sizeof(int16_t) + 1);
    if (!pcm) {
      SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio);
      send_error(id, "out of memory");
      continue;
    }
    for (int32_t i = 0; i < n; i++) {
      float s = audio->samples[i];
      if (s > 1.0f) s = 1.0f;
      if (s < -1.0f) s = -1.0f;
      pcm[i] = (int16_t)(s * 32767.0f);
    }
    SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio);
    /* int16 on x86/x64 is little-endian already. */
    int failed =
        send_frame(T_AUDIO, id, pcm, (uint32_t)((size_t)n * sizeof(int16_t)));
    free(pcm);
    if (failed) break; /* Mov stopped reading */
  }

  free(line);
  SherpaOnnxDestroyOfflineTts(tts);
  return 0;
}

#ifdef _WIN32
/* Windows passes arguments as UTF-16; sherpa-onnx takes UTF-8 paths. */
int wmain(int argc, wchar_t **wargv) {
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  char **argv = (char **)calloc((size_t)argc + 1, sizeof(char *));
  if (!argv) return 1;
  for (int i = 0; i < argc; i++) {
    int size = WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, NULL, 0, NULL, NULL);
    argv[i] = (char *)malloc(size > 0 ? (size_t)size : 1);
    if (!argv[i]) return 1;
    if (size <= 0 ||
        !WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, argv[i], size, NULL, NULL)) {
      argv[i][0] = '\0';
    }
  }
  return run(argc, argv);
}
#else
int main(int argc, char **argv) { return run(argc, argv); }
#endif
