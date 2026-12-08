import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { BatchError } from "../uploads/errors.ts";
import type { VoiceprintExtractor } from "./extractor.ts";

/**
 * Voiceprint template format and in-memory scoring (Details: TC-4611). Templates are opened only for the duration of
 * one request; every Float32Array/Uint8Array produced here is owned by the caller, who zeroes it in a `finally`.
 */
export const VOICEPRINT_SCHEMA = "tinycloud.biometrics.voiceprint/v1";
export const SEALED_VOICEPRINT_SCHEMA = "tinycloud.biometrics.voiceprint.sealed/v1";
export const SEALED_VOICEPRINT_ALG = "aes-256-gcm";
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
  /** Present when PTX is configured with `BIOMETRICS_SEAL_KEY`: opaque ciphertext openable only by PTX. */
  sealed_voiceprint?: SealedVoiceprint;
}

export interface SealedVoiceprint {
  schema: typeof SEALED_VOICEPRINT_SCHEMA;
  alg: typeof SEALED_VOICEPRINT_ALG;
  dim: number;
  model_id: string;
  model_version: string;
  channel_type: string;
  enrolled_speech_secs: number;
  calibration_version: string;
  consent_record_id: string;
  iv_b64: string;
  ciphertext_b64: string;
  tag_b64: string;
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

function sealedAad(meta: { model_id: string; model_version: string; dim: number; consent_record_id: string }): Buffer {
  return Buffer.from(
    JSON.stringify({
      schema: SEALED_VOICEPRINT_SCHEMA,
      model_id: meta.model_id,
      model_version: meta.model_version,
      dim: meta.dim,
      consent_record_id: meta.consent_record_id,
    }),
    "utf8",
  );
}

/**
 * Seals a freshly extracted unit-norm embedding with AES-256-GCM bound to its model/dim/consent metadata.
 * Intermediate plaintext bytes are zeroed in `finally`.
 */
export function sealVoiceprint(
  embedding: Float32Array,
  meta: Omit<Voiceprint, "schema" | "embedding_fp32_b64" | "sealed_voiceprint">,
  key: Uint8Array,
): SealedVoiceprint {
  if (key.byteLength !== 32) throw new Error("BIOMETRICS_SEAL_KEY must be 32 bytes");
  const plaintext = Buffer.alloc(embedding.length * 4);
  const iv = randomBytes(12);
  try {
    const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
    for (let i = 0; i < embedding.length; i++) view.setFloat32(i * 4, embedding[i]!, true);
    const cipher = createCipheriv(SEALED_VOICEPRINT_ALG, key, iv);
    cipher.setAAD(sealedAad(meta));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      schema: SEALED_VOICEPRINT_SCHEMA,
      alg: SEALED_VOICEPRINT_ALG,
      dim: meta.dim,
      model_id: meta.model_id,
      model_version: meta.model_version,
      channel_type: meta.channel_type,
      enrolled_speech_secs: meta.enrolled_speech_secs,
      calibration_version: meta.calibration_version,
      consent_record_id: meta.consent_record_id,
      iv_b64: iv.toString("base64"),
      ciphertext_b64: ciphertext.toString("base64"),
      tag_b64: tag.toString("base64"),
    };
  } finally {
    plaintext.fill(0);
  }
}

/**
 * Opens a candidate template into RAM. The default reads a plain v1 voiceprint; a deployment that stores sealed
 * templates injects an opener that decrypts in memory. Either way the result is zeroed by the caller after scoring.
 */
export type TemplateOpener = (voiceprint: unknown, extractor: VoiceprintExtractor, where: string) => Promise<Float32Array>;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const incompatible = (where: string, what: string) => new BatchError("biometrics_template_incompatible", `${where}${what}`);

function decodeFloat32Buffer(bytes: Buffer, dim: number, where: string): Float32Array {
  if (bytes.byteLength !== dim * 4) throw incompatible(where, "voiceprint embedding has the wrong length");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(dim);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  if (!out.every(Number.isFinite)) {
    out.fill(0);
    throw incompatible(where, "voiceprint embedding is not finite");
  }
  return out;
}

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
    return decodeFloat32Buffer(bytes, extractor.dim, where);
  } finally {
    bytes.fill(0);
  }
};

/**
 * Opens `tinycloud.biometrics.voiceprint.sealed/v1` templates in RAM with AES-256-GCM.
 * When `allowPlain` is true (default), plain `v1` templates remain accepted alongside sealed envelopes;
 * when `allowPlain` is false (`BIOMETRICS_REQUIRE_SEALED=true`), plain templates are refused fail-closed.
 */
export function createSealedTemplateOpener(key: Uint8Array, options: { allowPlain?: boolean } = {}): TemplateOpener {
  if (key.byteLength !== 32) throw new Error("BIOMETRICS_SEAL_KEY must be 32 bytes");
  const allowPlain = options.allowPlain ?? true;

  return async (raw, extractor, where) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new BatchError("invalid_request", `${where}voiceprint must be an object`);
    }
    const vp = raw as Record<string, unknown>;
    if (vp.schema === VOICEPRINT_SCHEMA) {
      if (!allowPlain) throw incompatible(where, `voiceprint.schema must be ${SEALED_VOICEPRINT_SCHEMA}`);
      return openPlainTemplate(raw, extractor, where);
    }
    if (vp.schema !== SEALED_VOICEPRINT_SCHEMA) {
      throw incompatible(where, `voiceprint.schema must be ${SEALED_VOICEPRINT_SCHEMA}`);
    }
    if (vp.alg !== SEALED_VOICEPRINT_ALG) throw incompatible(where, "voiceprint.alg is unsupported");
    if (vp.model_id !== extractor.modelId || vp.model_version !== extractor.modelVersion) {
      throw incompatible(where, "voiceprint was extracted by a different model");
    }
    if (vp.dim !== extractor.dim) throw incompatible(where, "voiceprint.dim does not match the model");
    if (typeof vp.consent_record_id !== "string" || vp.consent_record_id.length === 0 || vp.consent_record_id.length > 128) {
      throw incompatible(where, "voiceprint.consent_record_id is invalid");
    }
    const ivB64 = vp.iv_b64;
    const ctB64 = vp.ciphertext_b64;
    const tagB64 = vp.tag_b64;
    if (
      typeof ivB64 !== "string" || !BASE64.test(ivB64) ||
      typeof ctB64 !== "string" || !BASE64.test(ctB64) ||
      typeof tagB64 !== "string" || !BASE64.test(tagB64)
    ) {
      throw incompatible(where, "sealed voiceprint encoding is invalid");
    }
    const iv = Buffer.from(ivB64, "base64");
    const ciphertext = Buffer.from(ctB64, "base64");
    const tag = Buffer.from(tagB64, "base64");
    if (iv.byteLength !== 12 || tag.byteLength !== 16 || ciphertext.byteLength !== extractor.dim * 4) {
      throw incompatible(where, "sealed voiceprint has invalid field lengths");
    }

    let plaintext: Buffer | null = null;
    try {
      const decipher = createDecipheriv(SEALED_VOICEPRINT_ALG, key, iv);
      decipher.setAAD(sealedAad({
        model_id: vp.model_id as string,
        model_version: vp.model_version as string,
        dim: vp.dim as number,
        consent_record_id: vp.consent_record_id,
      }));
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return decodeFloat32Buffer(plaintext, extractor.dim, where);
    } catch (err) {
      if (err instanceof BatchError) throw err;
      throw incompatible(where, "sealed voiceprint could not be opened");
    } finally {
      plaintext?.fill(0);
    }
  };
}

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
