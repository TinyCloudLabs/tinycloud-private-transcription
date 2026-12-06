import { BatchError } from "../uploads/errors.ts";
import type { VoiceprintExtractor } from "./extractor.ts";

/**
 * Voiceprint template format and in-memory scoring (Details: TC-4611). Templates are opened only for the duration of
 * one request; every Float32Array/Uint8Array produced here is owned by the caller, who zeroes it in a `finally`.
 */
export const VOICEPRINT_SCHEMA = "tinycloud.biometrics.voiceprint/v1";
/** Confidence is the cosine similarity of L2-normalized embeddings, clipped to [0, 1]. */
export const CALIBRATION_VERSION = "cosine-clip-v1";

export interface Voiceprint {
  schema: typeof VOICEPRINT_SCHEMA;
  embedding_fp32_b64: string;
  dim: number;
  model_id: string;
  model_version: string;
  channel_type: string;
  enrolled_speech_secs: number;
  calibration_version: string;
  consent_record_id: string;
}

/** Normalizes `vector` in place to unit length (left as zeros when it has no energy). */
export function l2Normalize(vector: Float32Array): Float32Array {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm > 0 && Number.isFinite(norm)) for (let i = 0; i < vector.length; i++) vector[i] = vector[i]! / norm;
  else vector.fill(0);
  return vector;
}

export function encodeEmbedding(embedding: Float32Array): string {
  const bytes = new Uint8Array(embedding.length * 4);
  try {
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < embedding.length; i++) view.setFloat32(i * 4, embedding[i]!, true);
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  } finally {
    bytes.fill(0);
  }
}

/**
 * Opens a candidate template into RAM. The default reads a plain v1 voiceprint; a deployment that stores sealed
 * templates injects an opener that decrypts in memory. Either way the result is zeroed by the caller after scoring.
 */
export type TemplateOpener = (voiceprint: unknown, extractor: VoiceprintExtractor, where: string) => Promise<Float32Array>;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const incompatible = (where: string, what: string) => new BatchError("biometrics_template_incompatible", `${where}${what}`);

export const openPlainTemplate: TemplateOpener = async (raw, extractor, where) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BatchError("invalid_request", `${where}voiceprint must be an object`);
  const vp = raw as Record<string, unknown>;
  if (vp.schema !== VOICEPRINT_SCHEMA) throw incompatible(where, `voiceprint.schema must be ${VOICEPRINT_SCHEMA}`);
  if (vp.model_id !== extractor.modelId || vp.model_version !== extractor.modelVersion) throw incompatible(where, "voiceprint was extracted by a different model");
  if (vp.dim !== extractor.dim) throw incompatible(where, "voiceprint.dim does not match the model");
  const b64 = vp.embedding_fp32_b64;
  if (typeof b64 !== "string" || b64.length !== Math.ceil((extractor.dim * 4) / 3) * 4) throw incompatible(where, "voiceprint embedding has the wrong length");
  if (!BASE64.test(b64)) throw incompatible(where, "voiceprint embedding is not valid base64");
  // Zeroing this Buffer clears the decoded bytes themselves, with no second copy left behind.
  const bytes = Buffer.from(b64, "base64");
  try {
    if (bytes.byteLength !== extractor.dim * 4) throw incompatible(where, "voiceprint embedding has the wrong length");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = new Float32Array(extractor.dim);
    for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
    if (!out.every(Number.isFinite)) {
      out.fill(0);
      throw incompatible(where, "voiceprint embedding is not finite");
    }
    return out;
  } finally {
    bytes.fill(0);
  }
};

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

/** Calibration `cosine-clip-v1`. */
export const calibrate = (similarity: number) => Math.min(1, Math.max(0, similarity));

export interface Decision {
  /** Index into the candidate list of the best candidate (null when there are no usable scores). */
  best: number | null;
  confidence: number;
  matched: boolean;
  abstained: boolean;
}

/**
 * Picks a candidate for one pooled probe. Matches only when the best calibrated confidence reaches `minConfidence`
 * and leads the runner-up by at least `minMargin`. A best score that clears the floor but not the margin is
 * ambiguous and abstains; a best score below the floor is a plain non-match.
 */
export function decide(probe: Float32Array | null, templates: readonly Float32Array[], scoring: { minConfidence: number; minMargin: number }): Decision {
  if (!probe || templates.length === 0) return { best: null, confidence: 0, matched: false, abstained: true };
  let best = -1, first = -Infinity, second = -Infinity;
  templates.forEach((template, index) => {
    const score = calibrate(cosine(probe, template));
    if (score > first) {
      second = first;
      first = score;
      best = index;
    } else if (score > second) second = score;
  });
  // Floored, so a score below the floor never reports a confidence equal to it.
  const confidence = Math.floor(first * 10_000) / 10_000;
  if (first < scoring.minConfidence) return { best, confidence, matched: false, abstained: false };
  const margin = second === -Infinity ? first : first - second;
  if (margin < scoring.minMargin) return { best, confidence, matched: false, abstained: true };
  return { best, confidence, matched: true, abstained: false };
}
