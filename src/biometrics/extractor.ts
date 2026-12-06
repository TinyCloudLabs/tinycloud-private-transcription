/**
 * Voiceprint extraction seam (Details: TC-4611). The HTTP protocol depends only on this interface plus the
 * `model_id`/`model_version` labels, so a different checkpoint is a registry entry, not a protocol change.
 */
export interface VoiceprintExtractor {
  readonly modelId: string;
  readonly modelVersion: string;
  readonly dim: number;
  /**
   * Embeds voiced 16 kHz mono speech. Must not retain `pcm` or the result beyond the call; callers zero both. The
   * result need not be normalized (callers L2-normalize).
   */
  extract(pcm: Float32Array, sampleRate: number): Promise<Float32Array>;
}

export type ExtractorFactory = (modelVersion: string) => VoiceprintExtractor;

const FFT_SIZE = 512;
const HOP = 256;
const BANDS = 32;
const MIN_HZ = 80;
const MAX_HZ = 7_600;

/**
 * Runnable baseline: per-frame log mel-band spectral shape (each frame's mean removed, so loudness drops out), pooled as
 * the mean and standard deviation over voiced frames. Deterministic and dependency-free; deployments that need
 * stronger speaker separation register a neural checkpoint under its own `model_id`.
 */
export class SpectralStatsExtractor implements VoiceprintExtractor {
  static readonly MODEL_ID = "tinycloud-spectral-stats";
  static readonly MODEL_VERSION = "1";
  readonly modelId = SpectralStatsExtractor.MODEL_ID;
  readonly modelVersion = SpectralStatsExtractor.MODEL_VERSION;
  readonly dim = BANDS * 2;
  private readonly window = Float64Array.from({ length: FFT_SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));

  async extract(pcm: Float32Array, sampleRate: number): Promise<Float32Array> {
    const edges = melEdges(sampleRate);
    const re = new Float64Array(FFT_SIZE), im = new Float64Array(FFT_SIZE);
    const sum = new Float64Array(BANDS), sumSq = new Float64Array(BANDS), shape = new Float64Array(BANDS);
    let frames = 0;
    try {
      for (let start = 0; start + FFT_SIZE <= pcm.length; start += HOP) {
        for (let i = 0; i < FFT_SIZE; i++) {
          re[i] = pcm[start + i]! * this.window[i]!;
          im[i] = 0;
        }
        fft(re, im);
        let mean = 0;
        for (let b = 0; b < BANDS; b++) {
          let power = 0;
          for (let k = edges[b]!; k < edges[b + 1]!; k++) power += re[k]! ** 2 + im[k]! ** 2;
          shape[b] = Math.log(power + 1e-10);
          mean += shape[b]!;
        }
        mean /= BANDS;
        for (let b = 0; b < BANDS; b++) {
          const value = shape[b]! - mean;
          sum[b] += value;
          sumSq[b] += value * value;
        }
        frames++;
      }
      const out = new Float32Array(this.dim);
      if (frames === 0) return out;
      let stdMean = 0;
      for (let b = 0; b < BANDS; b++) {
        const mean = sum[b]! / frames;
        out[b] = mean;
        const std = Math.sqrt(Math.max(0, sumSq[b]! / frames - mean * mean));
        out[BANDS + b] = std;
        stdMean += std;
      }
      stdMean /= BANDS;
      for (let b = 0; b < BANDS; b++) out[BANDS + b] = out[BANDS + b]! - stdMean;
      return out;
    } finally {
      for (const scratch of [re, im, sum, sumSq, shape]) scratch.fill(0);
    }
  }
}

/** FFT bin boundaries of BANDS mel-spaced bands between MIN_HZ and min(MAX_HZ, Nyquist). */
function melEdges(sampleRate: number): Int32Array {
  const mel = (hz: number) => 2595 * Math.log10(1 + hz / 700);
  const hz = (m: number) => 700 * (10 ** (m / 2595) - 1);
  const lo = mel(MIN_HZ), hi = mel(Math.min(MAX_HZ, sampleRate / 2));
  const edges = new Int32Array(BANDS + 1);
  for (let b = 0; b <= BANDS; b++) edges[b] = Math.round((hz(lo + ((hi - lo) * b) / BANDS) * FFT_SIZE) / sampleRate);
  for (let b = 1; b <= BANDS; b++) if (edges[b]! <= edges[b - 1]!) edges[b] = edges[b - 1]! + 1;
  return edges;
}

/** In-place iterative radix-2 FFT. */
function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const angle = (-2 * Math.PI) / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < size / 2; k++) {
        const wr = Math.cos(angle * k), wi = Math.sin(angle * k);
        const a = start + k, b = a + size / 2;
        const tr = re[b]! * wr - im[b]! * wi, ti = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
      }
    }
  }
}

/** Extractors by `model_id`. A new checkpoint registers here; the request/response schema stays the same. */
export const EXTRACTORS: Record<string, ExtractorFactory> = {
  [SpectralStatsExtractor.MODEL_ID]: (version) => {
    if (version !== "" && version !== SpectralStatsExtractor.MODEL_VERSION) {
      throw new Error(`${SpectralStatsExtractor.MODEL_ID} has only version ${SpectralStatsExtractor.MODEL_VERSION}`);
    }
    return new SpectralStatsExtractor();
  },
};

export function extractorFromConfig(config: { modelId: string; modelVersion: string }): VoiceprintExtractor {
  const factory = Object.hasOwn(EXTRACTORS, config.modelId) ? EXTRACTORS[config.modelId]! : null;
  if (!factory) throw new Error(`Unknown BIOMETRICS_MODEL_ID; known: ${Object.keys(EXTRACTORS).join(", ")}`);
  return factory(config.modelVersion);
}
