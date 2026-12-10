import { BatchError } from "../uploads/errors.ts";
import { VAD, vadThreshold } from "../uploads/vad.ts";

/**
 * In-memory audio handling for the voiceprint endpoints (Details: TC-4611). Nothing here touches the filesystem: clips
 * arrive base64-encoded in the request body, are decoded into buffers the caller owns, and the caller zeroes every
 * buffer listed in `DecodedClip.buffers` in a `finally`.
 */
export const BIOMETRIC_SAMPLE_RATE = 16_000;
export const AUDIO_ENCODINGS = ["pcm_s16le", "wav"] as const;
export type AudioEncoding = (typeof AUDIO_ENCODINGS)[number];

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const FRAME_SAMPLES = (BIOMETRIC_SAMPLE_RATE * VAD.frameMs) / 1000;

export interface ClipInput {
  encoding: AudioEncoding;
  sample_rate: number;
  audio_b64: string;
}

export interface DecodedClip {
  /** 16 kHz mono samples. */
  samples: Int16Array;
  /** Every buffer that held audio for this clip (raw bytes, downmix). Zero each with `zeroAll`. */
  buffers: (Uint8Array | Int16Array | Float32Array)[];
}

/** Overwrites every buffer with zeros. Safe to call on buffers that are already zero. */
export function zeroAll(buffers: Iterable<Uint8Array | Int16Array | Float32Array | Float64Array>) {
  for (const buffer of buffers) buffer.fill(0);
}

/** Validates the clip descriptor fields shared by enrollment and match tracks (`where` prefixes error messages). */
export function parseClipInput(raw: Record<string, unknown>, where: string, maxClipSecs: number): ClipInput {
  const encoding = raw.encoding;
  if (!(AUDIO_ENCODINGS as readonly unknown[]).includes(encoding)) throw new BatchError("invalid_request", `${where}encoding must be one of ${AUDIO_ENCODINGS.join(", ")}`);
  const sampleRate = raw.sample_rate ?? BIOMETRIC_SAMPLE_RATE;
  if (sampleRate !== BIOMETRIC_SAMPLE_RATE) throw new BatchError("invalid_request", `${where}sample_rate must be ${BIOMETRIC_SAMPLE_RATE}`);
  const audio = raw.audio_b64;
  if (typeof audio !== "string" || audio.length === 0 || audio.length % 4 !== 0) throw new BatchError("invalid_request", `${where}audio_b64 must be non-empty base64`);
  // Stereo WAV is the largest accepted layout: 4 bytes per sample frame, plus a generous header allowance.
  const maxBytes = maxClipSecs * BIOMETRIC_SAMPLE_RATE * 4 + 4_096;
  if ((audio.length / 4) * 3 > maxBytes) throw new BatchError("recording_too_large", `${where}audio exceeds ${maxClipSecs} seconds`);
  if (!BASE64.test(audio)) throw new BatchError("invalid_request", `${where}audio_b64 must be non-empty base64`);
  return { encoding: encoding as AudioEncoding, sample_rate: BIOMETRIC_SAMPLE_RATE, audio_b64: audio };
}

const invalidAudio = (where: string) => new BatchError("invalid_request", `${where}audio is not 16 kHz 16-bit PCM`);

/** Decodes a clip to 16 kHz mono s16. The returned buffers must be zeroed by the caller. */
export function decodeClip(input: ClipInput, where: string, maxClipSecs: number): DecodedClip {
  const raw = Buffer.from(input.audio_b64, "base64");
  const buffers: DecodedClip["buffers"] = [raw];
  try {
    let offset = 0, length = raw.byteLength, channels = 1;
    if (input.encoding === "wav") ({ offset, length, channels } = wavData(raw, where));
    const frames = Math.floor(length / (2 * channels));
    if (frames === 0) throw invalidAudio(where);
    if (frames > maxClipSecs * BIOMETRIC_SAMPLE_RATE) throw new BatchError("recording_too_large", `${where}audio exceeds ${maxClipSecs} seconds`);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const samples = new Int16Array(frames);
    buffers.push(samples);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) sum += view.getInt16(offset + (i * channels + ch) * 2, true);
      samples[i] = Math.round(sum / channels);
    }
    return { samples, buffers };
  } catch (err) {
    zeroAll(buffers);
    throw err;
  }
}

/** Locates the PCM payload of a RIFF/WAVE clip: format 1, 16-bit, 16 kHz, one or two channels. */
function wavData(bytes: Uint8Array, where: string): { offset: number; length: number; channels: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
  if (bytes.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw invalidAudio(where);
  let channels = 0;
  for (let at = 12; at + 8 <= bytes.byteLength;) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > bytes.byteLength) throw invalidAudio(where);
      const format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      const rate = view.getUint32(body + 4, true);
      const bits = view.getUint16(body + 14, true);
      if (format !== 1 || bits !== 16 || rate !== BIOMETRIC_SAMPLE_RATE || channels < 1 || channels > 2) throw invalidAudio(where);
    } else if (id === "data") {
      if (channels === 0) throw invalidAudio(where);
      return { offset: body, length: Math.min(size, bytes.byteLength - body), channels };
    }
    at = body + size + (size % 2);
  }
  throw invalidAudio(where);
}

export interface Speech {
  /** Voiced (active speech) seconds under the batch VAD threshold. */
  seconds: number;
  /** Voiced samples only, as floats in [-1, 1). Zero after use. */
  voiced: Float32Array;
}

/**
 * Measures active speech with the batch energy VAD's threshold over 100 ms frames and gathers the voiced frames. Only
 * voiced audio is ever embedded, so silence and padding cannot inflate the enrolled duration.
 */
export function voicedSpeech(samples: Int16Array): Speech {
  const frames = Math.floor(samples.length / FRAME_SAMPLES);
  const energies = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * FRAME_SAMPLES; i < (f + 1) * FRAME_SAMPLES; i++) sum += (samples[i]! / 32768) ** 2;
    const rms = Math.sqrt(sum / FRAME_SAMPLES);
    energies[f] = rms === 0 ? -120 : Math.max(-120, 20 * Math.log10(rms));
  }
  const threshold = vadThreshold(energies);
  let voicedFrames = 0;
  for (const energy of energies) if (energy >= threshold) voicedFrames++;
  const voiced = new Float32Array(voicedFrames * FRAME_SAMPLES);
  let at = 0;
  for (let f = 0; f < frames; f++) {
    if (energies[f]! < threshold) continue;
    for (let i = f * FRAME_SAMPLES; i < (f + 1) * FRAME_SAMPLES; i++) voiced[at++] = samples[i]! / 32768;
  }
  energies.fill(0);
  return { seconds: Math.round(voicedFrames * VAD.frameMs) / 1000, voiced };
}

/**
 * Normalizes quiet speech (e.g. low-gain laptop microphones at -50..-60 dBFS) into a consistent amplitude band
 * before neural mel-filterbank extraction, while capping gain so peaks never exceed 0.9 and leaving silence intact.
 * Returns a newly allocated Float32Array that the caller owns and must zero in `finally`.
 */
export function normalizeSpeechGain(samples: Float32Array, targetRms = 0.06): Float32Array {
  const out = new Float32Array(samples.length);
  if (samples.length === 0) return out;
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]!;
    sumSq += v * v;
    const abs = Math.abs(v);
    if (abs > peak) peak = abs;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  if (rms < 1e-5 || peak < 1e-6) {
    out.set(samples);
    return out;
  }
  const gain = Math.min(targetRms / rms, 0.9 / peak);
  if (gain <= 1.5 && peak >= 0.15) {
    out.set(samples);
    return out;
  }
  for (let i = 0; i < samples.length; i++) {
    const scaled = samples[i]! * gain;
    out[i] = scaled > 1 ? 1 : scaled < -1 ? -1 : scaled;
  }
  return out;
}
