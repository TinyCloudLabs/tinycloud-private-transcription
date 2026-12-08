// Zero-retention speaker embedding extractor for /v1/biometrics/voiceprint/{extract,match} (Details: TC-4611).
//
//   embed-voiceprint <embedding.onnx> <onnxruntime.config> <threads> <sample_rate>
//
// Reads 16 kHz mono little-endian float32 PCM directly from stdin (never touches the filesystem), computes one
// NVIDIA NeMo TitaNet-S speaker embedding through the sherpa-onnx C API, writes raw little-endian float32 values
// to stdout, and explicitly zeroes all audio and embedding buffers in RAM before exiting.
//
// Memory discipline matches src/uploads/diarize-window.c (docs/diarization-benchmark.md): onnxruntime arena and
// memory patterns are disabled via onnxruntime.config, allocations >= 4 MiB use mmap, and the heap trims at 64 MiB.

#include <malloc.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "sherpa-onnx/c-api/c-api.h"

// Cap at 120 s of 16 kHz float32 mono audio (~7.68 MB) to match maxTrackClipSecs.
#define MAX_SAMPLES (120 * 16000)

static void wipe(void *ptr, size_t len) {
  if (!ptr || len == 0) return;
  volatile unsigned char *p = (volatile unsigned char *)ptr;
  while (len--) *p++ = 0;
}

int main(int argc, char **argv) {
  mallopt(M_MMAP_THRESHOLD, 4 << 20);
  mallopt(M_TRIM_THRESHOLD, 64 << 20);
  if (argc != 5) {
    fprintf(stderr, "usage: %s <embedding.onnx> <onnxruntime.config> <threads> <sample_rate>\n", argv[0]);
    return 2;
  }
  const int threads = atoi(argv[3]);
  const int sample_rate = atoi(argv[4]);
  if (threads < 1 || sample_rate != 16000) {
    fprintf(stderr, "bad arguments\n");
    return 2;
  }

  char provider[4096];
  if (snprintf(provider, sizeof(provider), "cpu:%s", argv[2]) >= (int)sizeof(provider)) {
    fprintf(stderr, "bad arguments\n");
    return 2;
  }

  size_t cap = 16000 * 4;
  size_t count = 0;
  float *samples = malloc(cap * sizeof(float));
  if (!samples) {
    fprintf(stderr, "out of memory\n");
    return 1;
  }

  // Read raw little-endian float32 PCM from stdin.
  for (;;) {
    if (count == cap) {
      if (cap >= MAX_SAMPLES) {
        wipe(samples, count * sizeof(float));
        free(samples);
        fprintf(stderr, "input too large\n");
        return 1;
      }
      size_t next_cap = cap * 2;
      if (next_cap > MAX_SAMPLES) next_cap = MAX_SAMPLES;
      float *next = malloc(next_cap * sizeof(float));
      if (!next) {
        wipe(samples, count * sizeof(float));
        free(samples);
        fprintf(stderr, "out of memory\n");
        return 1;
      }
      memcpy(next, samples, count * sizeof(float));
      wipe(samples, count * sizeof(float));
      free(samples);
      samples = next;
      cap = next_cap;
    }
    size_t got = fread(samples + count, sizeof(float), cap - count, stdin);
    count += got;
    if (got == 0) {
      if (ferror(stdin)) {
        wipe(samples, count * sizeof(float));
        free(samples);
        fprintf(stderr, "stdin read failed\n");
        return 1;
      }
      break;
    }
  }

  if (count < 1600) {
    wipe(samples, count * sizeof(float));
    free(samples);
    fprintf(stderr, "audio too short\n");
    return 1;
  }

  int rc = 1;
  SherpaOnnxSpeakerEmbeddingExtractorConfig ec;
  memset(&ec, 0, sizeof(ec));
  ec.model = argv[1];
  ec.num_threads = threads;
  ec.provider = provider;

  const SherpaOnnxSpeakerEmbeddingExtractor *ex = SherpaOnnxCreateSpeakerEmbeddingExtractor(&ec);
  if (!ex) {
    fprintf(stderr, "cannot load embedding model\n");
    goto cleanup_samples;
  }

  const int dim = SherpaOnnxSpeakerEmbeddingExtractorDim(ex);
  if (dim <= 0 || dim > 4096) {
    fprintf(stderr, "unexpected embedding dimension\n");
    goto cleanup_ex;
  }

  const SherpaOnnxOnlineStream *stream = SherpaOnnxSpeakerEmbeddingExtractorCreateStream(ex);
  if (!stream) {
    fprintf(stderr, "cannot create embedding stream\n");
    goto cleanup_ex;
  }
  SherpaOnnxOnlineStreamAcceptWaveform(stream, sample_rate, samples, (int32_t)count);
  SherpaOnnxOnlineStreamInputFinished(stream);

  if (!SherpaOnnxSpeakerEmbeddingExtractorIsReady(ex, stream)) {
    fprintf(stderr, "embedding stream not ready\n");
    SherpaOnnxDestroyOnlineStream(stream);
    goto cleanup_ex;
  }

  const float *emb = SherpaOnnxSpeakerEmbeddingExtractorComputeEmbedding(ex, stream);
  if (!emb) {
    fprintf(stderr, "embedding compute failed\n");
    SherpaOnnxDestroyOnlineStream(stream);
    goto cleanup_ex;
  }

  float *out = malloc((size_t)dim * sizeof(float));
  if (!out) {
    SherpaOnnxSpeakerEmbeddingExtractorDestroyEmbedding(emb);
    SherpaOnnxDestroyOnlineStream(stream);
    fprintf(stderr, "out of memory\n");
    goto cleanup_ex;
  }

  int finite = 1;
  for (int i = 0; i < dim; i++) {
    out[i] = emb[i];
    if (!isfinite(out[i])) finite = 0;
  }
  SherpaOnnxSpeakerEmbeddingExtractorDestroyEmbedding(emb);
  SherpaOnnxDestroyOnlineStream(stream);

  if (finite && fwrite(out, sizeof(float), (size_t)dim, stdout) == (size_t)dim && fflush(stdout) == 0) {
    rc = 0;
  } else {
    fprintf(stderr, "embedding write failed\n");
  }
  wipe(out, (size_t)dim * sizeof(float));
  free(out);

cleanup_ex:
  SherpaOnnxDestroySpeakerEmbeddingExtractor(ex);
cleanup_samples:
  wipe(samples, count * sizeof(float));
  free(samples);
  return rc;
}
