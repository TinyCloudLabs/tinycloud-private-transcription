import { randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AuthEnv } from "../api/auth.ts";
import type { Logger } from "../log.ts";
import { BatchError } from "../uploads/errors.ts";
import { BIOMETRIC_SAMPLE_RATE, decodeClip, parseClipInput, voicedSpeech, zeroAll } from "./audio.ts";
import { biometricsConfigFromEnv, type BiometricsConfig } from "./config.ts";
import { verifierFromConfig, type BiometricDelegationVerifier } from "./delegations.ts";
import { extractorFromConfig, type VoiceprintExtractor } from "./extractor.ts";
import { deriveMatchTokenSecret, MAX_MATCH_TOKEN_TTL_SECS, mintMatchToken } from "./match-token.ts";
import {
  CALIBRATION_VERSION,
  createSealedTemplateOpener,
  decide,
  encodeEmbedding,
  l2Normalize,
  openPlainTemplate,
  sealVoiceprint,
  VOICEPRINT_SCHEMA,
  type TemplateOpener,
  type Voiceprint,
} from "./voiceprint.ts";

/**
 * Zero-retention voiceprint endpoints (Details: TC-4611):
 *   POST /v1/biometrics/voiceprint/extract — enrollment clip in, one voiceprint out.
 *   POST /v1/biometrics/voiceprint/match   — tracks + delegated candidates in, match decisions out.
 *
 * Invariants: audio, probes and templates live only in request-scoped buffers that are zeroed in `finally`; nothing
 * is written to disk or the database; logs carry coded metadata only (never audio, embeddings, templates, display
 * names or ids supplied by the caller); match responses and errors carry no embedding values.
 */
export interface BiometricsDeps {
  config: BiometricsConfig;
  extractor: VoiceprintExtractor;
  verifier: BiometricDelegationVerifier;
  openTemplate: TemplateOpener;
  /** Secret used to mint and verify short-lived browser `tcbm_*` match tokens. */
  matchTokenSecret?: Uint8Array;
  log: Logger;
}

export function biometricsFromEnv(log: Logger): BiometricsDeps {
  const config = biometricsConfigFromEnv();
  const openTemplate = config.sealKey
    ? createSealedTemplateOpener(config.sealKey, { allowPlain: !config.requireSealed })
    : openPlainTemplate;
  const matchTokenSecret = config.matchTokenSecret
    ?? (config.sealKey ? deriveMatchTokenSecret(config.sealKey) : new Uint8Array(randomBytes(32)));
  return {
    config,
    // A disabled deployment never constructs the model.
    extractor: config.enabled ? extractorFromConfig(config) : disabledExtractor,
    verifier: verifierFromConfig(config),
    openTemplate,
    matchTokenSecret,
    log,
  };
}

const disabledExtractor: VoiceprintExtractor = {
  modelId: "disabled",
  modelVersion: "0",
  dim: 0,
  extract: async () => {
    throw new Error("biometrics disabled");
  },
};

export const BIOMETRICS_DISABLED_BODY = { error: "biometrics_disabled" } as const;

/** Answers every /v1/biometrics request with 404 while the feature flag is off (no auth, no body read). */
export const biometricsDisabled = (c: Context) => c.json(BIOMETRICS_DISABLED_BODY, 404);

export const CHANNEL_TYPES = ["close_talk", "far_field", "telephony"] as const;
export const TRACK_MODES = ["isolated_opted_in", "mixed"] as const;
const REF = /^[A-Za-z0-9._:-]{1,128}$/;
const LOG_STAGE = "biometrics";

type Body = Record<string, unknown>;

async function jsonBody(c: Context): Promise<Body> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new BatchError("invalid_request", "Request body must be valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BatchError("invalid_request", "Request body must be a JSON object");
  return raw as Body;
}

function ref(value: unknown, name: string): string {
  if (typeof value !== "string" || !REF.test(value)) throw new BatchError("invalid_request", `${name} must be 1 to 128 characters of A-Z a-z 0-9 . _ : -`);
  return value;
}

/** Cuts voiced audio into pooling windows (a trailing remnant shorter than one second joins the previous window). */
function poolWindows(voiced: Float32Array, windowSecs: number): Float32Array[] {
  const size = Math.round(windowSecs * BIOMETRIC_SAMPLE_RATE);
  const out: Float32Array[] = [];
  for (let start = 0; start < voiced.length; start += size) {
    const remaining = voiced.length - start;
    if (remaining < size + BIOMETRIC_SAMPLE_RATE) {
      out.push(voiced.subarray(start));
      break;
    }
    out.push(voiced.subarray(start, start + size));
  }
  return out;
}

/**
 * The /v1/biometrics route group. `correlationOf` returns the request's correlation id (for content-free logs). The
 * group carries its own error handler so refusals are logged with codes only and unexpected errors never leak text.
 */
export function biometricsRoutes(deps: BiometricsDeps, correlationOf: (c: Context) => string = () => crypto.randomUUID()) {
  const { config, extractor, verifier, log } = deps;
  const r = new Hono<AuthEnv>();

  r.onError((err, c) => {
    const correlationId = correlationOf(c);
    // Content-free: never the error text, which could echo request data.
    const known = err instanceof BatchError ? err : new BatchError("internal_error", "An internal error occurred");
    log.warn("batch biometrics refused", { stage: LOG_STAGE, code: known.code, correlationId });
    return c.json(known.toBody(correlationId), known.status as 400);
  });

  // Defense in depth: the batch app mounts this group only when enabled, and the group also refuses on its own.
  r.use("*", async (c, next) => {
    if (!config.enabled) return biometricsDisabled(c);
    await next();
  });

  const limit = (seconds: number, count: number) =>
    bodyLimit({
      // base64 inflates by 4/3; allow stereo WAV and JSON framing.
      maxSize: Math.ceil(((seconds * BIOMETRIC_SAMPLE_RATE * 4 + 4_096) * 4) / 3) * count + 64 * 1024 + count * 1024,
      onError: () => {
        throw new BatchError("recording_too_large", "Request body is too large");
      },
    });

  r.post("/voiceprint/extract", limit(config.limits.maxEnrollClipSecs, 1), async (c) => {
    const body = await jsonBody(c);
    const consentRecordId = ref(body.consent_record_id, "consent_record_id");
    const channelType = body.channel_type;
    if (!(CHANNEL_TYPES as readonly unknown[]).includes(channelType)) throw new BatchError("invalid_request", `channel_type must be one of ${CHANNEL_TYPES.join(", ")}`);
    const clipInput = parseClipInput(body, "", config.limits.maxEnrollClipSecs);
    body.audio_b64 = undefined;

    const scrub: (Uint8Array | Int16Array | Float32Array)[] = [];
    try {
      const clip = decodeClip(clipInput, "", config.limits.maxEnrollClipSecs);
      scrub.push(...clip.buffers);
      const speech = voicedSpeech(clip.samples);
      scrub.push(speech.voiced);
      const { minEnrollSpeechSecs: min, maxEnrollSpeechSecs: max } = config.limits;
      if (speech.seconds < min || speech.seconds > max) {
        throw new BatchError("biometrics_speech_out_of_range", `Enrollment audio must contain ${min} to ${max} seconds of active speech`);
      }
      // Pool enrollment over the same window length as matching so templates and probes share one distribution.
      const pooled = new Float32Array(extractor.dim);
      scrub.push(pooled);
      for (const window of poolWindows(speech.voiced, config.scoring.poolWindowSecs)) {
        const embedding = await extractor.extract(window, BIOMETRIC_SAMPLE_RATE);
        scrub.push(embedding);
        if (embedding.length !== extractor.dim || !embedding.every(Number.isFinite)) throw new Error("extractor output invalid");
        l2Normalize(embedding);
        for (let i = 0; i < pooled.length; i++) pooled[i] = pooled[i]! + embedding[i]!;
        embedding.fill(0);
      }
      speech.voiced.fill(0);
      l2Normalize(pooled);
      const meta = {
        dim: extractor.dim,
        model_id: extractor.modelId,
        model_version: extractor.modelVersion,
        channel_type: channelType as string,
        enrolled_speech_secs: speech.seconds,
        calibration_version: CALIBRATION_VERSION,
        consent_record_id: consentRecordId,
      };
      const voiceprint: Voiceprint = {
        schema: VOICEPRINT_SCHEMA,
        embedding_fp32_b64: encodeEmbedding(pooled),
        ...meta,
        ...(config.sealKey ? { sealed_voiceprint: sealVoiceprint(pooled, meta, config.sealKey) } : {}),
      };
      log.info("batch biometrics extract", { stage: LOG_STAGE, correlationId: correlationOf(c) });
      return c.json(voiceprint);
    } finally {
      zeroAll(scrub);
    }
  });

  r.post("/voiceprint/match", limit(config.limits.maxTrackClipSecs, config.limits.maxTracks), async (c) => {
    const body = await jsonBody(c);
    const optedIn = body.all_participants_opted_in;
    if (optedIn !== undefined && typeof optedIn !== "boolean") throw new BatchError("invalid_request", "all_participants_opted_in must be a boolean");

    const tracksRaw = body.tracks;
    const { maxTracks, maxCandidates, maxTrackClipSecs } = config.limits;
    if (!Array.isArray(tracksRaw) || tracksRaw.length < 1 || tracksRaw.length > maxTracks) throw new BatchError("invalid_request", `tracks must hold 1 to ${maxTracks} entries`);
    const tracks = tracksRaw.map((raw: unknown, index) => {
      const where = `tracks[${index}].`;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BatchError("invalid_request", `${where.slice(0, -1)} must be an object`);
      const track = raw as Body;
      const trackMode = track.track_mode;
      if (trackMode !== undefined && !(TRACK_MODES as readonly unknown[]).includes(trackMode)) throw new BatchError("invalid_request", `${where}track_mode must be one of ${TRACK_MODES.join(", ")}`);
      return { trackId: ref(track.track_id, `${where}track_id`), trackMode, raw: track, where };
    });
    if (new Set(tracks.map((t) => t.trackId)).size !== tracks.length) throw new BatchError("invalid_request", "track_id values must be unique");
    // Mixed-audio gate: every track is isolated audio of an opted-in speaker, or the caller attests that everyone
    // audible opted in. Anything else is refused before any audio is decoded.
    if (!tracks.every((t) => t.trackMode === "isolated_opted_in" || optedIn === true)) {
      throw new BatchError("biometrics_consent_required", "Each track needs track_mode \"isolated_opted_in\", or all_participants_opted_in must be true");
    }

    const candidatesRaw = body.candidates;
    if (!Array.isArray(candidatesRaw) || candidatesRaw.length < 1 || candidatesRaw.length > maxCandidates) {
      throw new BatchError("invalid_request", `candidates must hold 1 to ${maxCandidates} entries`);
    }
    const candidates = candidatesRaw.map((raw: unknown, index) => {
      const where = `candidates[${index}].`;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BatchError("invalid_request", `${where.slice(0, -1)} must be an object`);
      const candidate = raw as Body;
      const displayName = candidate.display_name;
      if (typeof displayName !== "string" || displayName.length < 1 || displayName.length > 200) throw new BatchError("invalid_request", `${where}display_name must be 1 to 200 characters`);
      if (candidate.voiceprint === undefined) throw new BatchError("invalid_request", `${where}voiceprint is required`);
      return { delegateId: ref(candidate.delegate_id, `${where}delegate_id`), displayName, voiceprint: candidate.voiceprint, where };
    });
    if (new Set(candidates.map((t) => t.delegateId)).size !== candidates.length) throw new BatchError("invalid_request", "delegate_id values must be unique");
    const clipInputs = tracks.map((t) => parseClipInput(t.raw, t.where, maxTrackClipSecs));
    for (const t of tracks) t.raw.audio_b64 = undefined;

    // Live delegation check before any template is opened or any inference runs. Fail closed on every doubt.
    const delegateIds = candidates.map((cand) => cand.delegateId);
    let statuses: Map<string, string>;
    try {
      statuses = await verifier.verify({ projectId: c.get("project")?.id ?? null, delegateIds });
    } catch {
      throw new BatchError("biometrics_verification_unavailable", "Delegation status could not be verified");
    }
    const inactive = delegateIds.filter((id) => statuses.get(id) !== "active");
    if (inactive.length > 0) {
      throw new BatchError("biometrics_delegation_inactive", "Every candidate delegation must be active and not revoked", { delegate_ids: inactive });
    }

    const scrub: (Uint8Array | Int16Array | Float32Array)[] = [];
    try {
      const probes: (Float32Array | null)[] = [];
      for (const [index, input] of clipInputs.entries()) {
        const clip = decodeClip(input, tracks[index]!.where, maxTrackClipSecs);
        scrub.push(...clip.buffers);
        const speech = voicedSpeech(clip.samples);
        scrub.push(speech.voiced);
        zeroAll(clip.buffers);
        if (speech.seconds < config.limits.minTrackSpeechSecs) {
          probes.push(null);
          continue;
        }
        // Pooled cluster: the track's windows are embedded separately and averaged into one unit probe.
        const pooled = new Float32Array(extractor.dim);
        scrub.push(pooled);
        for (const window of poolWindows(speech.voiced, config.scoring.poolWindowSecs)) {
          const embedding = await extractor.extract(window, BIOMETRIC_SAMPLE_RATE);
          scrub.push(embedding);
          if (embedding.length !== extractor.dim || !embedding.every(Number.isFinite)) throw new Error("extractor output invalid");
          l2Normalize(embedding);
          for (let i = 0; i < pooled.length; i++) pooled[i] = pooled[i]! + embedding[i]!;
          embedding.fill(0);
        }
        speech.voiced.fill(0);
        probes.push(l2Normalize(pooled));
      }

      const templates: Float32Array[] = [];
      for (const candidate of candidates) {
        const template = await deps.openTemplate(candidate.voiceprint, extractor, candidate.where);
        scrub.push(template);
        templates.push(l2Normalize(template));
      }

      const results = tracks.map((track, index) => {
        const decision = decide(probes[index]!, templates, config.scoring);
        const winner = decision.matched && decision.best !== null ? candidates[decision.best]! : null;
        return {
          track_id: track.trackId,
          delegate_id: winner?.delegateId ?? null,
          display_name: winner?.displayName ?? null,
          confidence: decision.confidence,
          matched: decision.matched,
          abstained: decision.abstained,
        };
      });
      log.info("batch biometrics match", {
        stage: LOG_STAGE,
        correlationId: correlationOf(c),
        track_count: tracks.length,
        candidate_count: candidates.length,
        matched_count: results.filter((x) => x.matched).length,
        abstained_count: results.filter((x) => x.abstained).length,
      });
      return c.json({ model_id: extractor.modelId, model_version: extractor.modelVersion, results });
    } finally {
      zeroAll(scrub);
    }
  });

  r.post("/voiceprint/match-token", bodyLimit({ maxSize: 4 * 1024, onError: () => { throw new BatchError("invalid_request", "Request body is too large"); } }), async (c) => {
    const secret = deps.matchTokenSecret;
    if (!secret) throw new BatchError("internal_error", "Match token signing is not configured");
    let ttlSeconds: number | undefined;
    const rawText = await c.req.text();
    if (rawText.trim() !== "") {
      let body: unknown;
      try { body = JSON.parse(rawText); } catch { throw new BatchError("invalid_request", "Request body must be valid JSON"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new BatchError("invalid_request", "Request body must be a JSON object");
      const rawTtl = (body as Body).ttl_seconds;
      if (rawTtl !== undefined) {
        if (typeof rawTtl !== "number" || !Number.isSafeInteger(rawTtl) || rawTtl < 1 || rawTtl > MAX_MATCH_TOKEN_TTL_SECS) {
          throw new BatchError("invalid_request", `ttl_seconds must be an integer from 1 to ${MAX_MATCH_TOKEN_TTL_SECS}`);
        }
        ttlSeconds = rawTtl;
      }
    }
    const projectId = c.get("project")?.id ?? "unknown";
    const minted = mintMatchToken({ projectId, secret, ttlSeconds });
    c.header("Cache-Control", "no-store");
    log.info("batch biometrics match token minted", { stage: LOG_STAGE, correlationId: correlationOf(c), ttl_seconds: minted.ttlSeconds });
    return c.json({ token: minted.token, expires_at: minted.expiresAt, ttl_seconds: minted.ttlSeconds }, 201);
  });

  return r;
}
