/**
 * Configuration of the zero-retention voiceprint endpoints (Details: TC-4611). Every biometric route is off unless
 * BIOMETRICS_ENABLED is exactly "true"; while off, /v1/biometrics/* answers 404 `{"error":"biometrics_disabled"}`.
 */
export interface BiometricsConfig {
  enabled: boolean;
  /** Selects the extractor from the registry in extractor.ts; a checkpoint swap changes these labels, never the protocol. */
  modelId: string;
  /** Empty: the extractor's own version. */
  modelVersion: string;
  /** Runtime paths and execution limits for native sherpa-onnx speaker embedding extractors (TitaNet-S). */
  runtime: {
    embedBin: string;
    modelPath: string;
    ortConfigPath: string;
    threads: number;
    timeoutMs: number;
  };
  /** External delegation status endpoint. Empty: every candidate is unconfirmed, so every match is refused (fail-closed). */
  delegationVerifyUrl: string;
  /** Optional bearer token sent to `delegationVerifyUrl` (matches OpenKey's `BIOMETRICS_DELEGATION_VERIFY_TOKEN`). */
  delegationVerifyToken: string;
  delegationVerifyTimeoutMs: number;
  /** Optional 32-byte AES-256-GCM key used to seal/open `tinycloud.biometrics.voiceprint.sealed/v1` templates in RAM. */
  sealKey: Uint8Array | null;
  /** When true, `/match` refuses plain v1 templates and requires sealed templates (requires `sealKey`). */
  requireSealed: boolean;
  /** Optional 32-byte HMAC secret for short-lived browser `tcbm_*` match tokens. */
  matchTokenSecret: Uint8Array | null;
  limits: {
    /** Active (voiced) speech an enrollment clip must contain. */
    minEnrollSpeechSecs: number;
    maxEnrollSpeechSecs: number;
    /** Total clip length (voiced or not) accepted for enrollment and for each match track. */
    maxEnrollClipSecs: number;
    maxTrackClipSecs: number;
    /** A track with less voiced speech than this abstains instead of matching. */
    minTrackSpeechSecs: number;
    maxTracks: number;
    maxCandidates: number;
  };
  scoring: {
    /** Pooled-cluster window: each track's voiced audio is cut into windows of this length, embedded, and averaged. */
    poolWindowSecs: number;
    /** Best calibrated confidence must reach this to match. */
    minConfidence: number;
    /** Best confidence must lead the runner-up by this much; otherwise the track abstains. */
    minMargin: number;
  };
}

function numberEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${name} must be a number from ${min} to ${max}`);
  return value;
}

const HEX_64 = /^[0-9a-fA-F]{64}$/;
const BASE64_32 = /^[A-Za-z0-9+/_-]{43,44}={0,2}$/;

/** Parses a 32-byte secret key from 64 hex chars or 32-byte base64/base64url. Returns null when unset/empty. */
export function parseKey32Env(name: string, raw: string | undefined): Uint8Array | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  if (HEX_64.test(trimmed)) return new Uint8Array(Buffer.from(trimmed, "hex"));
  if (BASE64_32.test(trimmed)) {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const buf = Buffer.from(padded, "base64");
    if (buf.byteLength === 32) return new Uint8Array(buf);
  }
  throw new Error(`${name} must be 32 bytes encoded as 64 hex characters or base64/base64url`);
}

export function biometricsConfigFromEnv(): BiometricsConfig {
  const enabled = process.env.BIOMETRICS_ENABLED === "true";
  const sealKey = parseKey32Env("BIOMETRICS_SEAL_KEY", process.env.BIOMETRICS_SEAL_KEY);
  const requireSealed = process.env.BIOMETRICS_REQUIRE_SEALED === "true";
  if (enabled && requireSealed && !sealKey) {
    throw new Error("BIOMETRICS_REQUIRE_SEALED=true requires BIOMETRICS_SEAL_KEY");
  }
  const matchTokenSecret = parseKey32Env("BIOMETRICS_MATCH_TOKEN_SECRET", process.env.BIOMETRICS_MATCH_TOKEN_SECRET);
  return {
    enabled,
    modelId: process.env.BIOMETRICS_MODEL_ID?.trim() || "nemo-en-titanet-small",
    modelVersion: process.env.BIOMETRICS_MODEL_VERSION?.trim() ?? "",
    runtime: {
      embedBin: process.env.BIOMETRICS_EMBED_BIN?.trim() || "/opt/sherpa-onnx/embed",
      modelPath: process.env.BIOMETRICS_MODEL_PATH?.trim() || "/opt/sherpa-onnx/models/embedding.onnx",
      ortConfigPath: process.env.BIOMETRICS_ORT_CONFIG?.trim() || "/opt/sherpa-onnx/models/onnxruntime.config",
      threads: Math.floor(numberEnv("BIOMETRICS_THREADS", 1, 1, 16)),
      timeoutMs: numberEnv("BIOMETRICS_EMBED_TIMEOUT_MS", 30_000, 1_000, 120_000),
    },
    delegationVerifyUrl: process.env.BIOMETRICS_DELEGATION_VERIFY_URL?.trim() ?? "",
    delegationVerifyToken: process.env.BIOMETRICS_DELEGATION_VERIFY_TOKEN?.trim() ?? "",
    delegationVerifyTimeoutMs: numberEnv("BIOMETRICS_DELEGATION_VERIFY_TIMEOUT_MS", 5_000, 100, 60_000),
    sealKey,
    requireSealed,
    matchTokenSecret,
    limits: {
      minEnrollSpeechSecs: 5,
      maxEnrollSpeechSecs: 30,
      maxEnrollClipSecs: 60,
      maxTrackClipSecs: 120,
      minTrackSpeechSecs: 2,
      maxTracks: 8,
      maxCandidates: 30,
    },
    scoring: {
      poolWindowSecs: 3,
      minConfidence: numberEnv("BIOMETRICS_MIN_CONFIDENCE", 0.60, 0, 1),
      minMargin: numberEnv("BIOMETRICS_MIN_MARGIN", 0.05, 0, 1),
    },
  };
}
