import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { decodeClip, normalizeSpeechGain, voicedSpeech, zeroAll } from "../../src/biometrics/audio.ts";
import { biometricsConfigFromEnv, parseKey32Env, type BiometricsConfig } from "../../src/biometrics/config.ts";
import { mintMatchToken, verifyMatchToken } from "../../src/biometrics/match-token.ts";
import { failClosedVerifier, httpDelegationVerifier, type BiometricDelegationVerifier, type DelegationStatus } from "../../src/biometrics/delegations.ts";
import { extractorFromConfig, SpectralStatsExtractor, TitaNetSmallExtractor, type EmbedRunner, type VoiceprintExtractor } from "../../src/biometrics/extractor.ts";
import { biometricsFromEnv, biometricsRoutes, type BiometricsDeps } from "../../src/biometrics/routes.ts";
import { createSealedTemplateOpener, decide, encodeEmbedding, l2Normalize, openPlainTemplate, SEALED_VOICEPRINT_SCHEMA, sealVoiceprint, VOICEPRINT_SCHEMA, type TemplateOpener } from "../../src/biometrics/voiceprint.ts";
import { hashApiKey } from "../../src/api/auth.ts";
import type { Logger } from "../../src/log.ts";
import { createBatchRoutes } from "../../src/uploads/routes.ts";
import { batchConfigFromEnv } from "../../src/uploads/config.ts";
import { noFaults } from "../../src/uploads/faults.ts";
import type { BatchContext } from "../../src/uploads/context.ts";

// Details: TC-4611.
const root = join(import.meta.dir, "../..");
const RATE = 16_000;

// ---------- audio fixtures ----------

/** A synthetic voiced signal: harmonics of `f0` shaped by `formants`, with vibrato and syllable-rate modulation. */
function voice(f0: number, formants: number[], secs: number, phase = 0): Int16Array {
  const out = new Int16Array(Math.round(secs * RATE));
  const harmonics = Math.floor(3_800 / f0);
  const gains = Array.from({ length: harmonics }, (_, k) => 0.05 + formants.reduce((sum, f) => sum + Math.exp(-((((k + 1) * f0 - f) / 150) ** 2)), 0));
  let theta = 0;
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    theta += (2 * Math.PI * f0 * (1 + 0.02 * Math.sin(2 * Math.PI * 5 * t + phase))) / RATE;
    let value = 0;
    for (let k = 0; k < harmonics; k++) value += gains[k]! * Math.sin((k + 1) * theta);
    out[i] = Math.round(2_500 * value * (0.7 + 0.3 * Math.sin(2 * Math.PI * 3 * t + phase)));
  }
  return out;
}
const VOICE_A = (secs: number, phase = 0) => voice(115, [700, 1_200, 2_600], secs, phase);
const VOICE_B = (secs: number, phase = 0) => voice(220, [350, 2_300, 3_000], secs, phase);

/** Constant-level audio: fully voiced; the fake extractor below reads the level as a speaker key. */
const level = (key: number, secs: number) => new Int16Array(Math.round(secs * RATE)).fill(key);
const concat = (...parts: Int16Array[]) => {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const pcmB64 = (samples: Int16Array) => Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString("base64");
function wavB64(samples: Int16Array, channels = 1): string {
  const data = Buffer.alloc(samples.length * 2 * channels);
  for (let i = 0; i < samples.length; i++) for (let ch = 0; ch < channels; ch++) data.writeInt16LE(samples[i]!, (i * channels + ch) * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2 * channels, 28);
  header.writeUInt16LE(2 * channels, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]).toString("base64");
}

// ---------- deps ----------

interface Captured {
  level: string;
  msg: string;
  data?: Record<string, unknown>;
}
function captureLogger(): { log: Logger; lines: Captured[] } {
  const lines: Captured[] = [];
  const at = (level: string) => (msg: string, data?: Record<string, unknown>) => void lines.push({ level, msg, data });
  return { lines, log: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") } };
}

const DIM = 8;
const unit = (...values: number[]) => l2Normalize(Float32Array.from({ length: DIM }, (_, i) => values[i] ?? 0));
const BASIS: Record<number, Float32Array> = {
  1_000: unit(1),
  2_000: unit(0, 1),
  3_000: unit(0.98, Math.sqrt(1 - 0.98 ** 2)), // cosine 0.98 to 1_000: ambiguous against it
  4_000: unit(1, 1), // cosine 0.707 to both 1_000 and 2_000: below the confidence floor
};

/** Maps the clip's DC level to a fixed embedding; records every input and output buffer it saw. */
class FakeExtractor implements VoiceprintExtractor {
  readonly modelId = "fake-model";
  readonly modelVersion = "7";
  readonly dim = DIM;
  inputs: Float32Array[] = [];
  outputs: Float32Array[] = [];
  async extract(pcm: Float32Array): Promise<Float32Array> {
    this.inputs.push(pcm);
    const key = Math.round(pcm[0]! * 32768);
    const out = Float32Array.from(BASIS[key] ?? unit(0, 0, 1));
    this.outputs.push(out);
    return out;
  }
}

/** Wraps an extractor, keeping references to every buffer passed in or returned. */
function spying(inner: VoiceprintExtractor) {
  const seen = { inputs: [] as Float32Array[], outputs: [] as Float32Array[] };
  const extractor: VoiceprintExtractor = {
    modelId: inner.modelId,
    modelVersion: inner.modelVersion,
    dim: inner.dim,
    async extract(pcm, rate) {
      seen.inputs.push(pcm);
      const out = await inner.extract(pcm, rate);
      seen.outputs.push(out);
      return out;
    },
  };
  return { extractor, seen };
}

function staticVerifier(statuses: Record<string, DelegationStatus>) {
  const calls: string[][] = [];
  const verifier: BiometricDelegationVerifier = {
    async verify({ delegateIds }) {
      calls.push([...delegateIds]);
      return new Map(delegateIds.filter((id) => statuses[id] !== undefined).map((id) => [id, statuses[id]!]));
    },
  };
  return { verifier, calls };
}
const allActive: BiometricDelegationVerifier = {
  async verify({ delegateIds }) {
    return new Map(delegateIds.map((id) => [id, "active" as const]));
  },
};

function makeConfig(overrides: Partial<BiometricsConfig> = {}): BiometricsConfig {
  const base = biometricsConfigFromEnv();
  return { ...base, enabled: true, ...overrides, scoring: { ...base.scoring, minConfidence: 0.75, minMargin: 0.05, ...overrides.scoring } };
}

function makeApp(over: Partial<BiometricsDeps> = {}) {
  const captured = captureLogger();
  const templatesOpened: Float32Array[] = [];
  const baseOpen = over.openTemplate ?? openPlainTemplate;
  const openTemplate: TemplateOpener = async (raw, extractor, where) => {
    const t = await baseOpen(raw, extractor, where);
    templatesOpened.push(t);
    return t;
  };
  const deps: BiometricsDeps = {
    config: makeConfig(),
    extractor: new FakeExtractor(),
    verifier: allActive,
    log: captured.log,
    ...over,
    openTemplate,
  };
  const app = new Hono().route("/v1/biometrics", biometricsRoutes(deps));
  const post = async (path: string, body: unknown) => {
    const res = await app.request(`/v1/biometrics/voiceprint/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as Record<string, any> };
  };
  return { app, post, deps, logs: captured.lines, templatesOpened };
}

const voiceprintFor = (key: number, extractor: VoiceprintExtractor = new FakeExtractor()) => ({
  schema: VOICEPRINT_SCHEMA,
  embedding_fp32_b64: encodeEmbedding(BASIS[key]!),
  dim: extractor.dim,
  model_id: extractor.modelId,
  model_version: extractor.modelVersion,
  channel_type: "close_talk",
  enrolled_speech_secs: 10,
  calibration_version: "cosine-clip-v1",
  consent_record_id: "consent-1",
});
const candidate = (id: string, key: number, name = `Name ${id}`) => ({ delegate_id: id, display_name: name, voiceprint: voiceprintFor(key) });
/** `mode: null` omits track_mode entirely. */
const track = (id: string, samples: Int16Array, mode: string | null = "isolated_opted_in") => ({
  track_id: id,
  ...(mode === null ? {} : { track_mode: mode }),
  encoding: "pcm_s16le",
  sample_rate: RATE,
  audio_b64: pcmB64(samples),
});

const allZero = (buffers: readonly (Float32Array | Int16Array | Uint8Array)[]) => buffers.every((b) => b.every((v) => v === 0));

/** Walks a JSON value and returns every array that holds a number (an embedding would be one). */
function numericArrays(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.some((v) => typeof v === "number") ? [value] : value.flatMap(numericArrays);
  if (value && typeof value === "object") return Object.values(value).flatMap(numericArrays);
  return [];
}

// ---------- feature flag ----------

describe("BIOMETRICS_ENABLED feature flag", () => {
  const saved = process.env.BIOMETRICS_ENABLED;
  afterEach(() => {
    if (saved === undefined) delete process.env.BIOMETRICS_ENABLED;
    else process.env.BIOMETRICS_ENABLED = saved;
  });

  function batchApp() {
    const { log } = captureLogger();
    const ctx = {
      config: batchConfigFromEnv(),
      db: {} as never, // never touched: the gate answers before authentication
      log,
      provider: null,
      diarizer: null,
      faults: noFaults,
      workerId: "test",
      biometrics: biometricsFromEnv(log),
    } satisfies BatchContext;
    return createBatchRoutes(ctx);
  }

  test("defaults to off; only the exact string \"true\" turns it on", () => {
    delete process.env.BIOMETRICS_ENABLED;
    expect(biometricsConfigFromEnv().enabled).toBe(false);
    for (const value of ["", "1", "TRUE", "yes", " true"]) {
      process.env.BIOMETRICS_ENABLED = value;
      expect(biometricsConfigFromEnv().enabled).toBe(false);
    }
    process.env.BIOMETRICS_ENABLED = "true";
    expect(biometricsConfigFromEnv().enabled).toBe(true);
  });

  test("off: every /v1/biometrics path is 404 biometrics_disabled, before auth and without reading the body", async () => {
    delete process.env.BIOMETRICS_ENABLED;
    const app = batchApp();
    for (const [method, path] of [["POST", "/v1/biometrics/voiceprint/extract"], ["POST", "/v1/biometrics/voiceprint/match"], ["GET", "/v1/biometrics"], ["GET", "/v1/biometrics/anything"]] as const) {
      const res = await app.request(path, { method, ...(method === "POST" ? { body: "{not json", headers: { "content-type": "application/json" } } : {}) });
      expect({ path, status: res.status, body: await res.json() }).toEqual({ path, status: 404, body: { error: "biometrics_disabled" } });
    }
  });

  test("off: existing transcription routes are unaffected (still authenticated)", async () => {
    delete process.env.BIOMETRICS_ENABLED;
    const res = await batchApp().request("/v1/transcriptions", { method: "GET" });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unauthorized");
  });

  test("on: the group is mounted behind bearer authentication", async () => {
    process.env.BIOMETRICS_ENABLED = "true";
    const res = await batchApp().request("/v1/biometrics/voiceprint/extract", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  });

  test("the route group refuses on its own when its config is disabled", async () => {
    const { post } = makeApp({ config: makeConfig({ enabled: false }) });
    const res = await post("extract", {});
    expect(res.status).toBe(404);
    expect(res.json).toEqual({ error: "biometrics_disabled" });
  });

  test("model selection: TitaNet-S is the default, SpectralStats remains registered, and unknown ids/versions fail at startup", () => {
    const defaults = biometricsConfigFromEnv();
    expect(defaults.modelId).toBe("nemo-en-titanet-small");
    expect(defaults.scoring.minConfidence).toBe(0.60);
    const titanet = extractorFromConfig({ modelId: "nemo-en-titanet-small", modelVersion: "" });
    expect([titanet.modelId, titanet.modelVersion, titanet.dim]).toEqual(["nemo-en-titanet-small", "1", 192]);
    const spectral = extractorFromConfig({ modelId: "tinycloud-spectral-stats", modelVersion: "" });
    expect([spectral.modelId, spectral.modelVersion, spectral.dim]).toEqual(["tinycloud-spectral-stats", "1", 64]);
    expect(() => extractorFromConfig({ modelId: "nope", modelVersion: "" })).toThrow("Unknown BIOMETRICS_MODEL_ID");
    expect(() => extractorFromConfig({ modelId: "nemo-en-titanet-small", modelVersion: "9" })).toThrow();
    expect(() => extractorFromConfig({ modelId: "tinycloud-spectral-stats", modelVersion: "9" })).toThrow();
  });
});

// ---------- batch app: scopes and correlation ids ----------

describe("batch app: scoped biometrics routes and correlation ids (Details: TC-4611)", () => {
  const saved = process.env.BIOMETRICS_ENABLED;
  afterEach(() => {
    if (saved === undefined) delete process.env.BIOMETRICS_ENABLED;
    else process.env.BIOMETRICS_ENABLED = saved;
  });

  const BIOMETRICS_KEY = "tc_live_biometrics-test-key";
  const TRANSCRIPTIONS_KEY = "tc_live_transcriptions-test-key";
  const CORRELATION_ID = "0b6f1c9e-7a51-4c1e-9d2b-3f8a6e4d2c10";

  /** Stands in for the api_keys lookup: resolves the key hash bound into the WHERE clause to that key's scopes. */
  function keyDb(scopesByKey: Record<string, string[]>) {
    const byHash = new Map(Object.entries(scopesByKey).map(([key, scopes]) => [hashApiKey(key), scopes]));
    const hashIn = (condition: unknown): string | undefined => {
      const chunks = (condition as { queryChunks?: unknown[] }).queryChunks ?? [];
      for (const chunk of chunks) {
        const value = (chunk as { value?: unknown } | null)?.value;
        if (typeof value === "string" && byHash.has(value)) return value;
      }
      return undefined;
    };
    return {
      select: () => ({
        from: () => ({
          where: (condition: unknown) => ({
            limit: async () => {
              const hash = hashIn(condition);
              return hash ? [{ projectId: "project-1", scopes: byHash.get(hash)! }] : [];
            },
          }),
        }),
      }),
    };
  }

  function scopedBatchApp() {
    process.env.BIOMETRICS_ENABLED = "true";
    const captured = captureLogger();
    const biometrics = { ...biometricsFromEnv(captured.log), extractor: new SpectralStatsExtractor() };
    const ctx = {
      config: batchConfigFromEnv(),
      db: keyDb({ [BIOMETRICS_KEY]: ["biometrics:*"], [TRANSCRIPTIONS_KEY]: ["transcriptions:*"] }) as never,
      log: captured.log,
      provider: null,
      diarizer: null,
      faults: noFaults,
      workerId: "test",
      biometrics,
    } satisfies BatchContext;
    return { app: createBatchRoutes(ctx), logs: captured.lines };
  }

  /** A streamed body carries no Content-Length, so `hono/body-limit` buffers it and replaces `c.req.raw`. */
  const streamed = (text: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });

  const request = (app: ReturnType<typeof createBatchRoutes>, path: string, key: string, body: string) =>
    app.request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-correlation-id": CORRELATION_ID },
      body: streamed(body),
      duplex: "half",
    } as RequestInit);

  test("a transcriptions:* key is refused with 403 insufficient_scope on extract and match", async () => {
    const { app } = scopedBatchApp();
    for (const path of ["/v1/biometrics/voiceprint/extract", "/v1/biometrics/voiceprint/match"]) {
      const res = await request(app, path, TRANSCRIPTIONS_KEY, "{}");
      const body = (await res.json()) as { error: { code: string; correlation_id: string } };
      expect({ path, status: res.status, code: body.error.code }).toEqual({ path, status: 403, code: "insufficient_scope" });
      expect(body.error.correlation_id).toBe(CORRELATION_ID);
    }
  });

  test("a biometrics:* key extracts through the body limit; header and log carry the presented correlation id", async () => {
    const { app, logs } = scopedBatchApp();
    const body = JSON.stringify({ encoding: "pcm_s16le", sample_rate: RATE, audio_b64: pcmB64(VOICE_A(10)), channel_type: "close_talk", consent_record_id: "consent-42" });
    const res = await request(app, "/v1/biometrics/voiceprint/extract", BIOMETRICS_KEY, body);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { schema: string }).schema).toBe(VOICEPRINT_SCHEMA);
    expect(res.headers.get("x-correlation-id")).toBe(CORRELATION_ID);
    const extractLogs = logs.filter((line) => line.msg === "batch biometrics extract");
    expect(extractLogs.map((line) => line.data?.correlationId)).toEqual([CORRELATION_ID]);
    expect(logs.some((line) => line.data?.correlationId === "unknown")).toBe(false);
  });

  test("an invalid request after the body limit reports the presented correlation id in the body, header and log", async () => {
    const { app, logs } = scopedBatchApp();
    const res = await request(app, "/v1/biometrics/voiceprint/extract", BIOMETRICS_KEY, "{not json");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; correlation_id: string } };
    expect(body.error.code).toBe("invalid_request");
    expect(body.error.correlation_id).toBe(CORRELATION_ID);
    expect(res.headers.get("x-correlation-id")).toBe(CORRELATION_ID);
    const refused = logs.filter((line) => line.msg === "batch biometrics refused");
    expect(refused.map((line) => line.data?.correlationId)).toEqual([CORRELATION_ID]);
    expect(logs.some((line) => line.data?.correlationId === "unknown")).toBe(false);
  });
});

// ---------- extract ----------

describe("POST /v1/biometrics/voiceprint/extract", () => {
  const enroll = (samples: Int16Array, extra: Record<string, unknown> = {}) => ({
    encoding: "pcm_s16le",
    sample_rate: RATE,
    audio_b64: pcmB64(samples),
    channel_type: "close_talk",
    consent_record_id: "consent-42",
    ...extra,
  });

  test("happy path: returns exactly the v1 voiceprint with a unit fp32 embedding", async () => {
    const { post, logs } = makeApp({ extractor: new SpectralStatsExtractor() });
    const res = await post("extract", enroll(VOICE_A(10)));
    expect(res.status).toBe(200);
    expect(Object.keys(res.json).sort()).toEqual(
      ["calibration_version", "channel_type", "consent_record_id", "dim", "embedding_fp32_b64", "enrolled_speech_secs", "model_id", "model_version", "schema"].sort(),
    );
    expect(res.json).toMatchObject({
      schema: "tinycloud.biometrics.voiceprint/v1",
      dim: 64,
      model_id: "tinycloud-spectral-stats",
      model_version: "1",
      channel_type: "close_talk",
      calibration_version: "cosine-clip-v1",
      consent_record_id: "consent-42",
    });
    expect(res.json.enrolled_speech_secs).toBeGreaterThanOrEqual(9.9);
    expect(res.json.enrolled_speech_secs).toBeLessThanOrEqual(10);
    const bytes = Buffer.from(res.json.embedding_fp32_b64, "base64");
    expect(bytes.length).toBe(64 * 4);
    const values = Array.from({ length: 64 }, (_, i) => bytes.readFloatLE(i * 4));
    expect(values.every(Number.isFinite)).toBe(true);
    expect(Math.hypot(...values)).toBeCloseTo(1, 4);
    expect(logs).toEqual([{ level: "info", msg: "batch biometrics extract", data: { stage: "biometrics", correlationId: expect.any(String) } }]);
  });

  test("accepts 16 kHz stereo WAV (downmixed) as well as raw PCM", async () => {
    const { post } = makeApp({ extractor: new SpectralStatsExtractor() });
    const res = await post("extract", enroll(new Int16Array(0), { encoding: "wav", audio_b64: wavB64(VOICE_A(8), 2) }));
    expect(res.status).toBe(200);
    expect(res.json.enrolled_speech_secs).toBeGreaterThanOrEqual(7.9);
  });

  test("zeroes the audio it embedded and the embedding buffer after responding", async () => {
    const { extractor, seen } = spying(new SpectralStatsExtractor());
    const { post } = makeApp({ extractor });
    const res = await post("extract", enroll(VOICE_A(10)));
    expect(res.status).toBe(200);
    expect(seen.inputs.length).toBeGreaterThanOrEqual(3);
    expect(seen.inputs.reduce((sum, buf) => sum + buf.length, 0)).toBeGreaterThan(RATE * 9);
    expect(allZero(seen.inputs)).toBe(true);
    expect(allZero(seen.outputs)).toBe(true);
  });

  test("zeroes buffers when extraction fails too", async () => {
    const seen: Float32Array[] = [];
    const failing: VoiceprintExtractor = { modelId: "m", modelVersion: "1", dim: 4, extract: async (pcm) => (seen.push(pcm), Promise.reject(new Error("boom 0.123"))) };
    const { post, logs } = makeApp({ extractor: failing });
    const res = await post("extract", enroll(VOICE_A(10)));
    expect(res.status).toBe(500);
    expect(res.json.error.code).toBe("internal_error");
    expect(res.text).not.toContain("boom");
    expect(allZero(seen)).toBe(true);
    expect(logs).toEqual([{ level: "warn", msg: "batch biometrics refused", data: { stage: "biometrics", code: "internal_error", correlationId: expect.any(String) } }]);
  });

  test("rejects clips with less than 5 s of active speech without running the model", async () => {
    const extractor = new FakeExtractor();
    const { post } = makeApp({ extractor });
    // 3 s of speech padded with 20 s of silence: long clip, short speech.
    const res = await post("extract", enroll(concat(VOICE_A(3), new Int16Array(20 * RATE))));
    expect(res.status).toBe(422);
    expect(res.json.error.code).toBe("biometrics_speech_out_of_range");
    expect(extractor.inputs.length).toBe(0);
  });

  test("rejects clips with more than 30 s of active speech", async () => {
    const { post } = makeApp();
    const res = await post("extract", enroll(VOICE_A(35)));
    expect(res.status).toBe(422);
    expect(res.json.error.code).toBe("biometrics_speech_out_of_range");
  });

  test("validates channel_type, consent_record_id, encoding, sample rate, base64 and the size bound", async () => {
    const { post } = makeApp();
    const ok = enroll(level(1_000, 6));
    const cases: [Record<string, unknown>, number, string][] = [
      [{ channel_type: "studio" }, 400, "invalid_request"],
      [{ channel_type: undefined }, 400, "invalid_request"],
      [{ consent_record_id: undefined }, 400, "invalid_request"],
      [{ consent_record_id: "has space" }, 400, "invalid_request"],
      [{ encoding: "mp3" }, 400, "invalid_request"],
      [{ sample_rate: 44_100 }, 400, "invalid_request"],
      [{ audio_b64: "!!!!" }, 400, "invalid_request"],
      [{ audio_b64: "" }, 400, "invalid_request"],
      [{ encoding: "wav", audio_b64: pcmB64(level(1_000, 6)) }, 400, "invalid_request"],
      [{ audio_b64: pcmB64(level(1_000, 61)) }, 413, "recording_too_large"],
    ];
    for (const [patch, status, code] of cases) {
      const res = await post("extract", { ...ok, ...patch });
      expect({ patch: Object.keys(patch), status: res.status, code: res.json.error?.code }).toEqual({ patch: Object.keys(patch), status, code });
    }
    expect((await post("extract", ok)).status).toBe(200);
  });

  test("an oversized request body is refused by the body limit", async () => {
    const { app } = makeApp();
    const res = await app.request("/v1/biometrics/voiceprint/extract", { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(8 * 1024 * 1024) });
    expect(res.status).toBe(413);
  });
});

// ---------- match ----------

describe("POST /v1/biometrics/voiceprint/match", () => {
  test("mixed-audio gate: a track without isolated_opted_in and no attestation is refused before any work", async () => {
    const extractor = new FakeExtractor();
    const { verifier, calls } = staticVerifier({ d1: "active" });
    const { post, templatesOpened } = makeApp({ extractor, verifier });
    for (const tracks of [[track("t1", level(1_000, 6), null)], [track("t1", level(1_000, 6)), track("t2", level(2_000, 6), "mixed")]]) {
      for (const attestation of [{}, { all_participants_opted_in: false }]) {
        const res = await post("match", { ...attestation, tracks, candidates: [candidate("d1", 1_000)] });
        expect(res.status).toBe(403);
        expect(res.json.error.code).toBe("biometrics_consent_required");
      }
    }
    const res = await post("match", { all_participants_opted_in: "true", tracks: [track("t1", level(1_000, 6), "mixed")], candidates: [candidate("d1", 1_000)] });
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
    expect(extractor.inputs.length).toBe(0);
    expect(templatesOpened.length).toBe(0);
  });

  test("mixed-audio gate: explicit all_participants_opted_in: true admits mixed tracks", async () => {
    const { post } = makeApp();
    const res = await post("match", { all_participants_opted_in: true, tracks: [track("t1", level(1_000, 6), "mixed")], candidates: [candidate("d1", 1_000)] });
    expect(res.status).toBe(200);
    expect(res.json.results[0]).toMatchObject({ track_id: "t1", delegate_id: "d1", matched: true });
  });

  test("candidate roster is bounded to 1..30 and delegate ids must be unique", async () => {
    const { post } = makeApp();
    const tracks = [track("t1", level(1_000, 6))];
    const roster = (n: number) => Array.from({ length: n }, (_, i) => candidate(`d${i}`, 1_000));
    for (const candidates of [roster(31), [], undefined, [candidate("d1", 1_000), candidate("d1", 2_000)]]) {
      const res = await post("match", { tracks, candidates });
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe("invalid_request");
    }
    expect((await post("match", { tracks, candidates: roster(30) })).status).toBe(200);
  });

  test("track count is bounded and track ids must be unique", async () => {
    const { post } = makeApp();
    const t = track("t1", level(1_000, 3));
    for (const tracks of [[], Array.from({ length: 9 }, (_, i) => ({ ...t, track_id: `t${i}` })), [t, t]]) {
      const res = await post("match", { tracks, candidates: [candidate("d1", 1_000)] });
      expect(res.status).toBe(400);
    }
  });

  test("a revoked delegation is refused fail-closed before templates are opened or audio is embedded", async () => {
    const extractor = new FakeExtractor();
    const { verifier, calls } = staticVerifier({ d1: "active", d2: "revoked" });
    const { post, templatesOpened } = makeApp({ extractor, verifier });
    const res = await post("match", { tracks: [track("t1", level(1_000, 6))], candidates: [candidate("d1", 1_000), candidate("d2", 2_000)] });
    expect(res.status).toBe(403);
    expect(res.json.error).toMatchObject({ code: "biometrics_delegation_inactive", delegate_ids: ["d2"] });
    expect(calls).toEqual([["d1", "d2"]]);
    expect(templatesOpened.length).toBe(0);
    expect(extractor.inputs.length).toBe(0);
  });

  test("unknown or omitted statuses, the default verifier and a failing verifier all fail closed", async () => {
    const body = { tracks: [track("t1", level(1_000, 6))], candidates: [candidate("d1", 1_000), candidate("d2", 2_000)] };
    const omitted = await makeApp({ verifier: staticVerifier({ d1: "active" }).verifier }).post("match", body);
    expect([omitted.status, omitted.json.error.code, omitted.json.error.delegate_ids]).toEqual([403, "biometrics_delegation_inactive", ["d2"]]);
    const unknown = await makeApp({ verifier: staticVerifier({ d1: "active", d2: "unknown" }).verifier }).post("match", body);
    expect(unknown.status).toBe(403);
    const byDefault = await makeApp({ verifier: failClosedVerifier }).post("match", body);
    expect([byDefault.status, byDefault.json.error.delegate_ids]).toEqual([403, ["d1", "d2"]]);
    const throwing: BiometricDelegationVerifier = { verify: () => Promise.reject(new Error("network down")) };
    const failed = await makeApp({ verifier: throwing }).post("match", body);
    expect([failed.status, failed.json.error.code]).toEqual([503, "biometrics_verification_unavailable"]);
    expect(failed.text).not.toContain("network down");
  });

  test("HTTP delegation verifier: maps active/revoked, ignores foreign ids, throws on a bad answer", async () => {
    let sent: unknown;
    const fake = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ delegations: [{ delegate_id: "d1", status: "active" }, { delegate_id: "d2", status: "revoked" }, { delegate_id: "zz", status: "active" }, { delegate_id: "d3", status: "weird" }] });
    }) as unknown as typeof fetch;
    const statuses = await httpDelegationVerifier("http://verifier.invalid/check", 1_000, fake).verify({ projectId: "p1", delegateIds: ["d1", "d2", "d3"] });
    expect(sent).toEqual({ project_id: "p1", delegate_ids: ["d1", "d2", "d3"] });
    expect([...statuses]).toEqual([["d1", "active"], ["d2", "revoked"], ["d3", "unknown"]]);
    const failing = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    await expect(httpDelegationVerifier("http://verifier.invalid/check", 1_000, failing).verify({ projectId: null, delegateIds: ["d1"] })).rejects.toThrow();
  });

  test("pooled cosine matching: clear winner matches, ambiguous lead abstains, weak best is a plain non-match", async () => {
    const extractor = new FakeExtractor();
    const { post } = makeApp({ extractor });
    const res = await post("match", {
      tracks: [track("clear", level(2_000, 9)), track("weak", level(4_000, 6)), track("short", level(1_000, 1))],
      candidates: [candidate("d1", 1_000, "Alice"), candidate("d2", 2_000, "Bob")],
    });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      model_id: "fake-model",
      model_version: "7",
      results: [
        { track_id: "clear", delegate_id: "d2", display_name: "Bob", confidence: 1, matched: true, abstained: false },
        { track_id: "weak", delegate_id: null, display_name: null, confidence: 0.7071, matched: false, abstained: false },
        // Below the 2 s minimum of voiced speech: no probe, abstains.
        { track_id: "short", delegate_id: null, display_name: null, confidence: 0, matched: false, abstained: true },
      ],
    });
    // 9 s of voiced audio pooled over three 3 s windows; 6 s over two.
    expect(extractor.inputs.map((x) => x.length)).toEqual([3 * RATE, 3 * RATE, 3 * RATE, 3 * RATE, 3 * RATE]);

    const ambiguous = await post("match", { tracks: [track("t", level(1_000, 6))], candidates: [candidate("d1", 1_000), candidate("d3", 3_000)] });
    expect(ambiguous.json.results).toEqual([{ track_id: "t", delegate_id: null, display_name: null, confidence: 1, matched: false, abstained: true }]);
  });

  test("decide(): thresholds are configurable", () => {
    const [a, b] = [BASIS[1_000]!, BASIS[3_000]!];
    expect(decide(a, [a, b], { minConfidence: 0.75, minMargin: 0.05 })).toMatchObject({ matched: false, abstained: true });
    expect(decide(a, [a, b], { minConfidence: 0.75, minMargin: 0.01 })).toMatchObject({ best: 0, matched: true });
    expect(decide(a, [a], { minConfidence: 0.75, minMargin: 0.05 })).toMatchObject({ best: 0, matched: true });
    expect(decide(null, [a], { minConfidence: 0.75, minMargin: 0.05 })).toMatchObject({ matched: false, abstained: true });
  });

  test("decide(): a score just below the floor never reports a confidence equal to the floor", () => {
    const a = Float32Array.of(1, 0);
    const b = Float32Array.of(0.74999, Math.sqrt(1 - 0.74999 ** 2));
    const decision = decide(a, [b], { minConfidence: 0.75, minMargin: 0.05 });
    expect(decision).toMatchObject({ best: 0, matched: false, abstained: false });
    expect(decision.confidence).toBeLessThan(0.75);
  });

  test("openPlainTemplate rejects a correct-length embedding with non-base64 characters", async () => {
    const extractor = new SpectralStatsExtractor();
    const voiceprint = { ...voiceprintFor(1_000, extractor), embedding_fp32_b64: "A".repeat(342) + "!!" };
    expect(voiceprint.embedding_fp32_b64.length).toBe(Math.ceil((extractor.dim * 4) / 3) * 4);
    const err = await openPlainTemplate(voiceprint, extractor, "candidates[0].").then(
      () => null,
      (e: unknown) => e as { code?: string },
    );
    expect(err?.code).toBe("biometrics_template_incompatible");
  });

  test("zeroes every probe, pooled embedding, audio window and opened template after responding", async () => {
    const extractor = new FakeExtractor();
    const { post, templatesOpened } = makeApp({ extractor });
    const res = await post("match", { tracks: [track("t1", level(1_000, 9)), track("t2", level(2_000, 6))], candidates: [candidate("d1", 1_000), candidate("d2", 2_000)] });
    expect(res.status).toBe(200);
    expect(res.json.results.map((r: { delegate_id: string }) => r.delegate_id)).toEqual(["d1", "d2"]);
    expect(templatesOpened.length).toBe(2);
    expect(allZero(templatesOpened)).toBe(true);
    expect(extractor.inputs.length).toBe(5);
    expect(allZero(extractor.inputs)).toBe(true);
    expect(allZero(extractor.outputs)).toBe(true);
  });

  test("zeroes templates and probes when scoring fails partway", async () => {
    const extractor = new FakeExtractor();
    let opened = 0;
    const opener: TemplateOpener = async (raw, ex, where) => {
      if (++opened === 2) throw new Error("sealed template could not be opened");
      return openPlainTemplate(raw, ex, where);
    };
    const { post, templatesOpened } = makeApp({ extractor, openTemplate: opener });
    const res = await post("match", { tracks: [track("t1", level(1_000, 6))], candidates: [candidate("d1", 1_000), candidate("d2", 2_000)] });
    expect(res.status).toBe(500);
    expect(res.text).not.toContain("sealed");
    expect(templatesOpened.length).toBe(1);
    expect(allZero(templatesOpened)).toBe(true);
    expect(allZero(extractor.inputs)).toBe(true);
    expect(allZero(extractor.outputs)).toBe(true);
  });

  test("templates from another model or malformed templates are refused without echoing them", async () => {
    const { post } = makeApp();
    const foreign = { ...voiceprintFor(1_000), model_id: "other-model" };
    const shortVp = { ...voiceprintFor(1_000), embedding_fp32_b64: "AAAAPw==" };
    for (const voiceprint of [foreign, shortVp, { ...voiceprintFor(1_000), dim: 4 }, { ...voiceprintFor(1_000), schema: "v0" }]) {
      const res = await post("match", { tracks: [track("t1", level(1_000, 6))], candidates: [{ delegate_id: "d1", display_name: "Alice", voiceprint }] });
      expect(res.status).toBe(422);
      expect(res.json.error.code).toBe("biometrics_template_incompatible");
      expect(res.text).not.toContain(voiceprint.embedding_fp32_b64);
      expect(numericArrays(res.json)).toEqual([]);
    }
  });

  test("the response is match-only: no embedding floats, templates or extra fields", async () => {
    const { post } = makeApp();
    const candidates = [candidate("d1", 1_000, "Alice"), candidate("d2", 2_000, "Bob")];
    const res = await post("match", { tracks: [track("t1", level(1_000, 6)), track("t2", level(3_000, 6))], candidates });
    expect(res.status).toBe(200);
    expect(Object.keys(res.json).sort()).toEqual(["model_id", "model_version", "results"]);
    for (const result of res.json.results) expect(Object.keys(result).sort()).toEqual(["abstained", "confidence", "delegate_id", "display_name", "matched", "track_id"]);
    expect(numericArrays(res.json)).toEqual([]);
    expect(res.text).not.toMatch(/embedding|voiceprint|template|fp32/i);
    for (const c of candidates) expect(res.text).not.toContain(c.voiceprint.embedding_fp32_b64);
  });

  test("end to end with the default model: enrolled voices are told apart", async () => {
    const config = makeConfig({ scoring: { poolWindowSecs: 3, minConfidence: 0.5, minMargin: 0.05 } });
    const { post } = makeApp({ extractor: new SpectralStatsExtractor(), config });
    const enroll = async (samples: Int16Array) =>
      (await post("extract", { encoding: "pcm_s16le", sample_rate: RATE, audio_b64: pcmB64(samples), channel_type: "close_talk", consent_record_id: "c1" })).json;
    const candidates = [
      { delegate_id: "alice", display_name: "Alice", voiceprint: await enroll(VOICE_A(10)) },
      { delegate_id: "bob", display_name: "Bob", voiceprint: await enroll(VOICE_B(10)) },
    ];
    const res = await post("match", { tracks: [track("ta", VOICE_A(9, 1.3)), track("tb", VOICE_B(9, 2.1))], candidates });
    expect(res.status).toBe(200);
    expect(res.json.results.map((r: { delegate_id: string; matched: boolean }) => [r.delegate_id, r.matched])).toEqual([["alice", true], ["bob", true]]);
  });

  test("logs carry coded metadata only: no names, ids, audio or embeddings", async () => {
    const { post, logs } = makeApp({ verifier: staticVerifier({ "dlg-secret-1": "active", "dlg-secret-2": "revoked" }).verifier });
    const candidates = [candidate("dlg-secret-1", 1_000, "Secret Person"), candidate("dlg-secret-2", 2_000, "Other Secret")];
    const ok = await post("match", { tracks: [track("trk-secret", level(1_000, 6))], candidates: [candidates[0]!] });
    expect(ok.status).toBe(200);
    await post("match", { tracks: [track("trk-secret", level(1_000, 6))], candidates });
    await post("match", { tracks: [track("trk-secret", level(1_000, 6), null)], candidates });
    expect(logs.map((l) => [l.msg, l.data?.code ?? null])).toEqual([
      ["batch biometrics match", null],
      ["batch biometrics refused", "biometrics_delegation_inactive"],
      ["batch biometrics refused", "biometrics_consent_required"],
    ]);
    expect(logs[0]!.data).toEqual({ stage: "biometrics", correlationId: expect.any(String), track_count: 1, candidate_count: 1, matched_count: 1, abstained_count: 0 });
    const allowedKeys = new Set(["stage", "correlationId", "code", "track_count", "candidate_count", "matched_count", "abstained_count"]);
    for (const line of logs) for (const key of Object.keys(line.data ?? {})) expect(allowedKeys.has(key)).toBe(true);
    const text = JSON.stringify(logs);
    for (const secret of ["Secret", "dlg-secret", "trk-secret", candidates[0]!.voiceprint.embedding_fp32_b64, pcmB64(level(1_000, 1)).slice(0, 40)]) expect(text).not.toContain(secret);
    expect(numericArrays(logs)).toEqual([]);
  });
});

// ---------- in-memory helpers ----------

describe("in-memory audio helpers", () => {
  test("decodeClip returns every buffer it allocated so callers can zero them; zeroAll clears them", () => {
    const clip = decodeClip({ encoding: "wav", sample_rate: RATE, audio_b64: wavB64(level(1_000, 1), 2) }, "", 60);
    expect(clip.samples.length).toBe(RATE);
    expect(clip.samples[0]).toBe(1_000);
    expect(clip.buffers.length).toBe(2);
    zeroAll(clip.buffers);
    expect(allZero(clip.buffers)).toBe(true);
    expect(clip.samples[0]).toBe(0);
  });

  test("voicedSpeech counts only frames above the VAD threshold", () => {
    const speech = voicedSpeech(concat(level(1_000, 4), new Int16Array(6 * RATE)));
    expect(speech.seconds).toBe(4);
    expect(speech.voiced.length).toBe(4 * RATE);
  });

  test("normalizeSpeechGain boosts quiet -59 dBFS mic audio without clipping and leaves silence untouched", () => {
    // Simulate a quiet -59 dBFS laptop microphone (~0.0011 RMS).
    const quiet = Float32Array.from({ length: RATE }, (_, i) => 0.0015 * Math.sin((2 * Math.PI * 200 * i) / RATE));
    const boosted = normalizeSpeechGain(quiet);
    const boostedRms = Math.sqrt(boosted.reduce((s, v) => s + v * v, 0) / boosted.length);
    const boostedPeak = boosted.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(boostedRms).toBeGreaterThan(0.05);
    expect(boostedPeak).toBeLessThanOrEqual(0.9001);
    boosted.fill(0);

    // Silence stays zero.
    const silent = new Float32Array(1_000);
    const silentOut = normalizeSpeechGain(silent);
    expect(allZero([silentOut])).toBe(true);
  });
});

describe("TitaNetSmallExtractor (sherpa-onnx stdin/stdout protocol)", () => {
  test("gain-normalizes PCM, pipes float32 over stdin, parses 192-dim float32 output, and zeroes scratch buffers", async () => {
    let seenStdin: Uint8Array | null = null;
    let seenArgs: string[] = [];
    let returnedOut: Uint8Array | null = null;
    const runner: EmbedRunner = async ({ args, stdinBytes }) => {
      seenArgs = args;
      seenStdin = stdinBytes;
      // Verify stdin contains boosted float32 samples before returning.
      const view = new DataView(stdinBytes.buffer, stdinBytes.byteOffset, stdinBytes.byteLength);
      let peak = 0;
      for (let i = 0; i < stdinBytes.byteLength / 4; i++) peak = Math.max(peak, Math.abs(view.getFloat32(i * 4, true)));
      expect(peak).toBeGreaterThan(0.05);

      const outBytes = new Uint8Array(TitaNetSmallExtractor.DIM * 4);
      const outView = new DataView(outBytes.buffer);
      for (let i = 0; i < TitaNetSmallExtractor.DIM; i++) outView.setFloat32(i * 4, i === 0 ? 3 : i === 1 ? 4 : 0, true);
      returnedOut = outBytes;
      return outBytes;
    };

    const extractor = new TitaNetSmallExtractor({ runner, threads: 2 });
    const quiet = Float32Array.from({ length: RATE }, (_, i) => 0.0015 * Math.sin((2 * Math.PI * 180 * i) / RATE));
    const embedding = await extractor.extract(quiet, RATE);
    expect(seenArgs).toEqual(["/opt/sherpa-onnx/models/embedding.onnx", "/opt/sherpa-onnx/models/onnxruntime.config", "2", "16000"]);
    expect(embedding.length).toBe(192);
    expect(embedding[0]).toBe(3);
    expect(embedding[1]).toBe(4);
    // Both stdinBytes and rawOut must be wiped to zero in finally.
    expect(allZero([seenStdin!, returnedOut!])).toBe(true);
    embedding.fill(0);
  });

  test("rejects truncated, NaN, or zero-norm output and still zeroes buffers", async () => {
    let capturedStdin: Uint8Array | null = null;
    const badLength: EmbedRunner = async ({ stdinBytes }) => {
      capturedStdin = stdinBytes;
      return new Uint8Array(12);
    };
    await expect(new TitaNetSmallExtractor({ runner: badLength }).extract(new Float32Array(RATE).fill(0.1), RATE)).rejects.toThrow("byte length");
    expect(allZero([capturedStdin!])).toBe(true);

    const nanOut: EmbedRunner = async () => {
      const buf = new Uint8Array(TitaNetSmallExtractor.DIM * 4);
      new DataView(buf.buffer).setFloat32(0, Number.NaN, true);
      return buf;
    };
    await expect(new TitaNetSmallExtractor({ runner: nanOut }).extract(new Float32Array(RATE).fill(0.1), RATE)).rejects.toThrow("non-finite");

    const zeroOut: EmbedRunner = async () => new Uint8Array(TitaNetSmallExtractor.DIM * 4);
    await expect(new TitaNetSmallExtractor({ runner: zeroOut }).extract(new Float32Array(RATE).fill(0.1), RATE)).rejects.toThrow("zero-norm");
  });
});

// ---------- zero retention: disk and process output ----------

describe("zero retention (Details: TC-4611)", () => {
  test("the biometrics module has no filesystem, database or network-write path besides the injectable verifier", async () => {
    for (const file of await readdir(join(root, "src/biometrics"))) {
      const source = await readFile(join(root, "src/biometrics", file), "utf8");
      expect({ file, hit: source.match(/node:fs|Bun\.write|Bun\.file|writeFile|createWriteStream|\/db\/|drizzle|console\./)?.[0] ?? null }).toEqual({ file, hit: null });
    }
  });

  test("an extract and a match in a fresh process write no files and print no audio, embeddings or names", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "ptx-bio-"));
    const work = await mkdtemp(join(tmpdir(), "ptx-bio-script-"));
    try {
      const script = join(work, "run.ts");
      const embeddingProbe = encodeEmbedding(BASIS[1_000]!);
      await writeFile(
        script,
        `
        import { Hono } from ${JSON.stringify(Bun.resolveSync("hono", root))};
        import { biometricsRoutes } from ${JSON.stringify(join(root, "src/biometrics/routes.ts"))};
        import { biometricsConfigFromEnv } from ${JSON.stringify(join(root, "src/biometrics/config.ts"))};
        import { SpectralStatsExtractor } from ${JSON.stringify(join(root, "src/biometrics/extractor.ts"))};
        import { openPlainTemplate } from ${JSON.stringify(join(root, "src/biometrics/voiceprint.ts"))};
        import { logger } from ${JSON.stringify(join(root, "src/log.ts"))};
        const config = { ...biometricsConfigFromEnv(), enabled: true };
        const verifier = { verify: async ({ delegateIds }) => new Map(delegateIds.map((id) => [id, "active"])) };
        const app = new Hono().route("/v1/biometrics", biometricsRoutes({ config, extractor: new SpectralStatsExtractor(), verifier, openTemplate: openPlainTemplate, log: logger }));
        const post = (p, b) => app.request("/v1/biometrics/voiceprint/" + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
        const pcm = new Int16Array(10 * 16000);
        for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(4000 * Math.sin(2 * Math.PI * 140 * i / 16000) + 2000 * Math.sin(2 * Math.PI * 900 * i / 16000));
        const audio_b64 = Buffer.from(pcm.buffer).toString("base64");
        const vp = await (await post("extract", { encoding: "pcm_s16le", sample_rate: 16000, audio_b64, channel_type: "far_field", consent_record_id: "c-1" })).json();
        const m = await post("match", { tracks: [{ track_id: "trk-private", track_mode: "isolated_opted_in", encoding: "pcm_s16le", audio_b64 }], candidates: [{ delegate_id: "dlg-private", display_name: "Private Display Name", voiceprint: vp }] });
        const r = await post("match", { tracks: [{ track_id: "trk-private", encoding: "pcm_s16le", audio_b64 }], candidates: [{ delegate_id: "dlg-private", display_name: "Private Display Name", voiceprint: { ...vp, embedding_fp32_b64: ${JSON.stringify(embeddingProbe)} } }] });
        process.stderr.write(JSON.stringify({ match: m.status, refused: r.status, vp: vp.embedding_fp32_b64, audio: audio_b64.slice(0, 64) }));
      `,
      );
      const proc = Bun.spawn([process.execPath, script], { cwd: scratch, env: { ...process.env, TMPDIR: scratch, LOG_LEVEL: "debug" }, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(code).toBe(0);
      const report = JSON.parse(stderr) as { match: number; refused: number; vp: string; audio: string };
      expect([report.match, report.refused]).toEqual([200, 403]);
      const lines = stdout.trim().split("\n").map((line) => JSON.parse(line) as { msg: string });
      expect(lines.map((l) => l.msg)).toEqual(["batch biometrics extract", "batch biometrics match", "batch biometrics refused"]);
      for (const secret of ["Private Display Name", "dlg-private", "trk-private", report.vp, report.audio, embeddingProbe, "c-1"]) expect(stdout).not.toContain(secret);
      expect(numericArrays(lines)).toEqual([]);
      expect(await readdir(scratch)).toEqual([]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
      await rm(work, { recursive: true, force: true });
    }
  });
});

describe("sealed voiceprint templates (AES-256-GCM TemplateOpener)", () => {
  const sealKey = new Uint8Array(32).fill(0x5a);
  const wrongKey = new Uint8Array(32).fill(0xa5);

  test("parseKey32Env parses 64-hex and 32-byte base64url keys and rejects malformed values", () => {
    expect(parseKey32Env("BIOMETRICS_SEAL_KEY", undefined)).toBeNull();
    expect(parseKey32Env("BIOMETRICS_SEAL_KEY", "a".repeat(64))?.byteLength).toBe(32);
    expect(parseKey32Env("BIOMETRICS_SEAL_KEY", Buffer.from(sealKey).toString("base64url"))?.byteLength).toBe(32);
    expect(() => parseKey32Env("BIOMETRICS_SEAL_KEY", "short")).toThrow(/32 bytes/);
  });

  test("extract emits sealed_voiceprint when sealKey is set and createSealedTemplateOpener opens it for /match", async () => {
    const extractor = new FakeExtractor();
    const opener = createSealedTemplateOpener(sealKey, { allowPlain: false });
    const config = { ...makeConfig(), sealKey, requireSealed: true };
    const { post, templatesOpened } = makeApp({ config, extractor, openTemplate: opener });

    const ex = await post("extract", {
      consent_record_id: "c-sealed-1",
      channel_type: "close_talk",
      encoding: "pcm_s16le",
      sample_rate: 16_000,
      audio_b64: pcmB64(level(2_000, 10)),
    });
    expect(ex.status).toBe(200);
    const vp = ex.json as Record<string, any>;
    expect(vp.sealed_voiceprint?.schema).toBe(SEALED_VOICEPRINT_SCHEMA);
    expect(vp.sealed_voiceprint?.alg).toBe("aes-256-gcm");

    // Plain v1 is refused when allowPlain: false (BIOMETRICS_REQUIRE_SEALED=true).
    const plainRes = await post("match", {
      tracks: [track("t1", level(2_000, 6))],
      candidates: [{ delegate_id: "d-plain", display_name: "Plain", voiceprint: vp }],
    });
    expect(plainRes.status).toBe(422);
    expect(plainRes.json.error.code).toBe("biometrics_template_incompatible");

    // Sealed envelope succeeds and zeroes opened template buffer afterwards.
    const sealedRes = await post("match", {
      tracks: [track("t1", level(2_000, 6))],
      candidates: [{ delegate_id: "d-sealed", display_name: "Sealed Speaker", voiceprint: vp.sealed_voiceprint }],
    });
    expect(sealedRes.status).toBe(200);
    expect(sealedRes.json.results[0]).toMatchObject({ track_id: "t1", delegate_id: "d-sealed", display_name: "Sealed Speaker", matched: true });
    expect(allZero(templatesOpened)).toBe(true);
  });

  test("rejects tampered ciphertext, tampered AAD metadata, and wrong sealing key without leaking crypto details", async () => {
    const extractor = new FakeExtractor();
    const vec = l2Normalize(new Float32Array([1, 2, 3, 4]));
    const sealed = sealVoiceprint(vec, {
      dim: 4,
      model_id: extractor.modelId,
      model_version: extractor.modelVersion,
      channel_type: "close_talk",
      enrolled_speech_secs: 10,
      calibration_version: "cosine-clip-v1",
      consent_record_id: "c-tamper",
    }, sealKey);

    const opener = createSealedTemplateOpener(sealKey, { allowPlain: false });
    const wrongOpener = createSealedTemplateOpener(wrongKey, { allowPlain: false });

    // Tamper consent_record_id (bound via AAD)
    await expect(opener({ ...sealed, consent_record_id: "c-other" }, extractor, "candidates[0].")).rejects.toMatchObject({
      code: "biometrics_template_incompatible",
    });
    // Tamper ciphertext byte
    const ct = Buffer.from(sealed.ciphertext_b64, "base64");
    ct[0] = ct[0]! ^ 0xff;
    await expect(opener({ ...sealed, ciphertext_b64: ct.toString("base64") }, extractor, "candidates[0].")).rejects.toMatchObject({
      code: "biometrics_template_incompatible",
    });
    // Wrong key
    await expect(wrongOpener(sealed, extractor, "candidates[0].")).rejects.toMatchObject({
      code: "biometrics_template_incompatible",
    });
  });
});

describe("short-lived browser biometrics match tokens and CORS", () => {
  test("mintMatchToken / verifyMatchToken enforces signature, scope, and expiry", () => {
    const secret = new Uint8Array(32).fill(0x33);
    const now = 1_800_000_000_000;
    const minted = mintMatchToken({ projectId: "tinychat", secret, ttlSeconds: 120, nowMs: now });
    expect(minted.token.startsWith("tcbm_")).toBe(true);
    expect(verifyMatchToken(minted.token, secret, now + 60_000)).toMatchObject({ project_id: "tinychat", scope: "biometrics:match" });
    expect(verifyMatchToken(minted.token, secret, now + 121_000)).toBeNull();
    expect(verifyMatchToken(minted.token + "x", secret, now + 1_000)).toBeNull();
    expect(verifyMatchToken(minted.token, new Uint8Array(32).fill(0x44), now + 1_000)).toBeNull();
  });

  test("batch app: /match-token mints tcbm_* that authenticates /match (with CORS) but is refused on /extract and /match-token", async () => {
    const bioKey = "tc_live_biometrics_token_test_key";
    const matchTokenSecret = new Uint8Array(32).fill(0x77);
    const expectedHash = hashApiKey(bioKey);
    const db = {
      select: () => ({
        from: () => ({
          where: (cond: unknown) => ({
            limit: async () => {
              const chunks = (cond as { queryChunks?: unknown[] }).queryChunks ?? [];
              const hit = chunks.some((ch) => (ch as { value?: unknown } | null)?.value === expectedHash);
              return hit ? [{ projectId: "tinychat", scopes: ["biometrics:*"] }] : [];
            },
          }),
        }),
      }),
    };
    const extractor = new FakeExtractor();
    const app = createBatchRoutes({
      config: { ...batchConfigFromEnv(), corsOrigins: ["http://127.0.0.1:5173"] },
      db: db as never,
      log: captureLogger().log,
      provider: null,
      diarizer: null,
      faults: noFaults,
      workerId: "w-1",
      biometrics: {
        config: { ...makeConfig(), matchTokenSecret },
        extractor,
        verifier: allActive,
        openTemplate: openPlainTemplate,
        matchTokenSecret,
        log: captureLogger().log,
      },
    });

    // CORS preflight succeeds without auth for allowed origin
    const preflight = await app.request("/v1/biometrics/voiceprint/match", {
      method: "OPTIONS",
      headers: { origin: "http://127.0.0.1:5173" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");

    // Server-to-server mint with biometrics:* key
    const mintRes = await app.request("/v1/biometrics/voiceprint/match-token", {
      method: "POST",
      headers: { authorization: `Bearer ${bioKey}`, "content-type": "application/json" },
      body: JSON.stringify({ ttl_seconds: 180 }),
    });
    expect(mintRes.status).toBe(201);
    expect(mintRes.headers.get("cache-control")).toBe("no-store");
    const { token } = (await mintRes.json()) as { token: string; expires_at: string; ttl_seconds: number };
    expect(token.startsWith("tcbm_")).toBe(true);

    // Browser calls /match directly with short-lived tcbm_* token
    const matchRes = await app.request("/v1/biometrics/voiceprint/match", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, origin: "http://127.0.0.1:5173", "content-type": "application/json" },
      body: JSON.stringify({ tracks: [track("t1", level(1_000, 6))], candidates: [candidate("d1", 1_000)] }),
    });
    expect(matchRes.status).toBe(200);
    expect(matchRes.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");

    // tcbm_* token is strictly refused on /extract and /match-token
    const extractWithMatchToken = await app.request("/v1/biometrics/voiceprint/extract", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(extractWithMatchToken.status).toBe(401);

    const mintWithMatchToken = await app.request("/v1/biometrics/voiceprint/match-token", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(mintWithMatchToken.status).toBe(401);
  });
});

describe("biometricsConfigFromEnv sealed-key guard", () => {
  test("allows BIOMETRICS_REQUIRE_SEALED=true without BIOMETRICS_SEAL_KEY while BIOMETRICS_ENABLED is false, and throws once enabled", () => {
    const prev = {
      BIOMETRICS_ENABLED: process.env.BIOMETRICS_ENABLED,
      BIOMETRICS_REQUIRE_SEALED: process.env.BIOMETRICS_REQUIRE_SEALED,
      BIOMETRICS_SEAL_KEY: process.env.BIOMETRICS_SEAL_KEY,
    };
    try {
      process.env.BIOMETRICS_ENABLED = "false";
      process.env.BIOMETRICS_REQUIRE_SEALED = "true";
      process.env.BIOMETRICS_SEAL_KEY = "";
      const off = biometricsConfigFromEnv();
      expect(off.enabled).toBe(false);
      expect(off.requireSealed).toBe(true);
      expect(off.sealKey).toBeNull();

      process.env.BIOMETRICS_ENABLED = "true";
      expect(() => biometricsConfigFromEnv()).toThrow("BIOMETRICS_REQUIRE_SEALED=true requires BIOMETRICS_SEAL_KEY");
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
