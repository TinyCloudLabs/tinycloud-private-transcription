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

export function biometricsConfigFromEnv(): BiometricsConfig {
  return {
    enabled: process.env.BIOMETRICS_ENABLED === "true",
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
