import { describe, expect, test } from "bun:test";
import { hashCreateRequest, parseCreateBody } from "../../src/uploads/service.ts";

const VALID = {
  content_type: "audio/mpeg",
  byte_size: 4096,
  sha256: "a".repeat(64),
  channel_mode: "separate",
  channel_labels: ["Me", "Them"],
};
const TENANT = "b".repeat(64);

describe("stereo single-channel diarization create validation", () => {
  test("accepts diarize_channel 0 or 1 with channel_mode separate", () => {
    const parsed = parseCreateBody({ ...VALID, diarize_channel: 1 }, 10_000_000);
    expect(parsed.channel_mode).toBe("separate");
    expect(parsed.diarize).toBe(false);
    expect(parsed.diarize_channel).toBe(1);

    const ch0 = parseCreateBody({ ...VALID, diarize_channel: 0 }, 10_000_000);
    expect(ch0.diarize_channel).toBe(0);
  });

  test("rejects invalid diarize_channel values or incompatible modes", () => {
    expect(() => parseCreateBody({ ...VALID, diarize_channel: 2 }, 10_000_000)).toThrow();
    expect(() => parseCreateBody({ ...VALID, diarize_channel: "1" }, 10_000_000)).toThrow();
    expect(() => parseCreateBody({ ...VALID, channel_mode: "mixed", diarize_channel: 1 }, 10_000_000)).toThrow();
    expect(() => parseCreateBody({ ...VALID, diarize: true, diarize_channel: 1 }, 10_000_000)).toThrow();
    expect(() => parseCreateBody({ ...VALID, diarize: true }, 10_000_000)).toThrow();
  });

  test("preserves idempotency request hash when diarize_channel is absent and distinguishes when set", () => {
    const plain = parseCreateBody(VALID, 10_000_000);
    const stereo = parseCreateBody({ ...VALID, diarize_channel: 1 }, 10_000_000);
    expect(plain.diarize_channel).toBeUndefined();
    expect(hashCreateRequest(plain, TENANT)).not.toBe(hashCreateRequest(stereo, TENANT));
  });
});
