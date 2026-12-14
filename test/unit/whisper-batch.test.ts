import { describe, expect, test } from "bun:test";
import { belowSpeechLevelDb, FAINT_REGION, isFaintInvention, isWhisperSilenceArtifact, speechLevelDbfs } from "../../src/domain/hallucination.ts";
import { isWhisperModel } from "../../src/uploads/provider.ts";
import { channelSpeechLevels, shouldMeasureChannelSpeechLevels } from "../../src/uploads/worker.ts";
import { detectSpeech, regionsFromEnergies, VAD } from "../../src/uploads/vad.ts";

/** Whisper rejects audio over 600 s (HTTP 400); the batch client stays under it with this margin. */
const WHISPER_MAX_REGION_MS = 580_000;
const FRAMES_PER_HOUR = 3_600_000 / VAD.frameMs;

describe("isWhisperSilenceArtifact", () => {
  test("whole-text silence captions are artifacts, whatever the case, spacing or punctuation", () => {
    for (const text of [
      " you", "You.", "you!", "Thank you for watching", "Thank you for watching.", "thanks for watching!", "Bye.", "bye bye", "Bye-bye!",
      "Subtitles by the Amara.org community", "subtitles by the amara.org community.", "...", " . ", "—", "   ", "",
    ]) expect({ text, artifact: isWhisperSilenceArtifact(text) }).toEqual({ text, artifact: true });
  });

  test("anything else is kept, including a lone 'thank you' and captions inside longer speech", () => {
    for (const text of [
      "Thank you", "Thank you.", "you know", "bye for now", "Thanks for watching the demo", "Thank you for watching, see you next week",
      "I said bye", "Subtitles by someone else", "Okay", "you you",
    ]) expect({ text, artifact: isWhisperSilenceArtifact(text) }).toEqual({ text, artifact: false });
  });
});

describe("isFaintInvention", () => {
  test("a region of at most 3 s, 20 dB or more under its channel's speech level, is an invention whatever its text", () => {
    for (const text of ["See you next time.", "It's technical.", "Okay.", "Thank you."]) {
      expect({ text, dropped: isFaintInvention(text, 1_500, 20) }).toEqual({ text, dropped: true });
      expect({ text, dropped: isFaintInvention(text, FAINT_REGION.maxMs, 35) }).toEqual({ text, dropped: true });
    }
  });

  test("between 10 and 20 dB under, only a bare 'thank you' or 'thanks' is", () => {
    for (const text of ["Thank you.", " thank you", "Thanks!", "Thank you so much.", "Thank you very much"]) {
      expect({ text, dropped: isFaintInvention(text, 1_200, 10) }).toEqual({ text, dropped: true });
    }
    for (const text of ["Okay.", "Yeah.", "Thank you, Sam.", "Thanks for that", "See you next time."]) {
      expect({ text, dropped: isFaintInvention(text, 1_200, 19.9) }).toEqual({ text, dropped: false });
    }
  });

  test("speech at the channel's level, and any region over 3 s, is kept", () => {
    expect(isFaintInvention("Thank you.", 1_200, 9.9)).toBe(false);
    expect(isFaintInvention("Thank you.", 1_200, -4)).toBe(false);
    expect(isFaintInvention("Thank you.", FAINT_REGION.maxMs + 1, 40)).toBe(false);
    expect(isFaintInvention("See you next time.", 8_000, 30)).toBe(false);
  });
});

describe("speechLevelDbfs", () => {
  test("is the level of the channel's speech, not of the faint pieces between it", () => {
    const speech = Array.from({ length: 12 }, (_, i) => ({ durationMs: 6_000, dbfs: -22 + (i % 3) }));
    const faint = Array.from({ length: 30 }, () => ({ durationMs: 900, dbfs: -47 }));
    expect(speechLevelDbfs([...faint, ...speech])).toBe(-20);
  });

  test("a quiet channel is measured against itself, and one loud click does not set the level", () => {
    const quiet = Array.from({ length: 20 }, () => ({ durationMs: 4_000, dbfs: -57 }));
    expect(speechLevelDbfs([...quiet, { durationMs: 500, dbfs: -8 }])).toBe(-57);
    expect(speechLevelDbfs([])).toBe(-120);
  });
});

describe("belowSpeechLevelDb", () => {
  test("rounds floating-point dB differences to 0.1 dB at exact 10 dB and 20 dB boundaries", () => {
    expect(-20.3 - -40.3).toBeLessThan(20);
    expect(belowSpeechLevelDb(-20.3, -40.3)).toBe(20);
    expect(isFaintInvention("See you next time.", 1_500, belowSpeechLevelDb(-20.3, -40.3))).toBe(true);

    expect(-10.4 - -20.4).toBeLessThan(10);
    expect(belowSpeechLevelDb(-10.4, -20.4)).toBe(10);
    expect(isFaintInvention("Thank you.", 1_500, belowSpeechLevelDb(-10.4, -20.4))).toBe(true);

    expect(belowSpeechLevelDb(-20.3, -40.2)).toBe(19.9);
    expect(isFaintInvention("See you next time.", 1_500, belowSpeechLevelDb(-20.3, -40.2))).toBe(false);

    expect(belowSpeechLevelDb(-10.4, -20.3)).toBe(9.9);
    expect(isFaintInvention("Thank you.", 1_500, belowSpeechLevelDb(-10.4, -20.3))).toBe(false);
  });
});

describe("shouldMeasureChannelSpeechLevels", () => {
  test("runs only for two-channel Whisper jobs with at least one pending region", () => {
    expect(shouldMeasureChannelSpeechLevels(2, "whisper-large-v3-turbo", [{ status: "pending" }])).toBe(true);
    expect(shouldMeasureChannelSpeechLevels(2, "Whisper-Large-V3", [{ status: "completed" }, { status: "pending" }])).toBe(true);
    expect(shouldMeasureChannelSpeechLevels(2, "voxtral-small-24b", [{ status: "pending" }])).toBe(false);
    expect(shouldMeasureChannelSpeechLevels(2, "whisper-large-v3-turbo", [{ status: "completed" }])).toBe(false);
    expect(shouldMeasureChannelSpeechLevels(2, "whisper-large-v3-turbo", [])).toBe(false);
    expect(shouldMeasureChannelSpeechLevels(1, "whisper-large-v3-turbo", [{ status: "pending" }])).toBe(false);
  });
});

describe("channelSpeechLevels", () => {
  const pcmFromDb = (dbfs: number): Int16Array => {
    const sample = Math.round(10 ** (dbfs / 20) * 32768);
    return new Int16Array([sample, -sample]);
  };

  test("reads one region at a time sequentially across channels", async () => {
    const regions = [
      { channel: 0, startMs: 0, endMs: 4_000 },
      { channel: 1, startMs: 1_000, endMs: 2_000 },
      { channel: 0, startMs: 5_000, endMs: 6_000 },
      { channel: 1, startMs: 3_000, endMs: 9_000 },
    ];
    let inFlight = 0;
    let maxInFlight = 0;
    const seen: string[] = [];
    const levels = await channelSpeechLevels(regions, ["/tmp/ch0.pcm", "/tmp/ch1.pcm"], undefined, async (path, startMs, endMs) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Bun.sleep(1);
      seen.push(`${path}:${startMs}-${endMs}`);
      inFlight--;
      return pcmFromDb(startMs === 1_000 ? -45 : -20);
    });
    expect(maxInFlight).toBe(1);
    expect(seen).toEqual([
      "/tmp/ch0.pcm:0-4000",
      "/tmp/ch0.pcm:5000-6000",
      "/tmp/ch1.pcm:1000-2000",
      "/tmp/ch1.pcm:3000-9000",
    ]);
    expect(levels).toEqual([-20, -20]);
  });

  test("stops immediately when aborted before or during measurement", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("cancelled"));
    let preCalls = 0;
    await expect(channelSpeechLevels(
      [{ channel: 0, startMs: 0, endMs: 1_000 }],
      ["/tmp/ch0.pcm", "/tmp/ch1.pcm"],
      preAborted.signal,
      async () => { preCalls++; return new Int16Array(2); },
    )).rejects.toThrow("cancelled");
    expect(preCalls).toBe(0);

    const midAbort = new AbortController();
    const regions = [
      { channel: 0, startMs: 0, endMs: 1_000 },
      { channel: 0, startMs: 1_000, endMs: 2_000 },
      { channel: 0, startMs: 2_000, endMs: 3_000 },
      { channel: 1, startMs: 0, endMs: 1_000 },
    ];
    let midCalls = 0;
    await expect(channelSpeechLevels(
      regions,
      ["/tmp/ch0.pcm", "/tmp/ch1.pcm"],
      midAbort.signal,
      async () => {
        midCalls++;
        if (midCalls === 2) midAbort.abort(new Error("fence lost"));
        return new Int16Array(2);
      },
    )).rejects.toThrow("fence lost");
    expect(midCalls).toBe(2);
  });
});

describe("isWhisperModel", () => {
  test("a model is Whisper-class when its name starts with whisper", () => {
    expect(isWhisperModel("whisper-large-v3-turbo")).toBe(true);
    expect(isWhisperModel("Whisper-Large-V3")).toBe(true);
    expect(isWhisperModel("voxtral-small-24b")).toBe(false);
    expect(isWhisperModel("not-whisper-x")).toBe(false);
  });
});

describe("no ptx-batch region can reach Whisper's 600 s limit", () => {
  const regionsFor = (hours: number, dbfs: number) => regionsFromEnergies(new Float64Array(hours * FRAMES_PER_HOUR).fill(dbfs));

  test("a 3 h recording of continuous speech is cut into many short regions that cover it without a gap", () => {
    const regions = regionsFor(3, -20);
    expect(regions.length).toBeGreaterThan(300);
    for (const region of regions) expect(region.endMs - region.startMs).toBeLessThanOrEqual(WHISPER_MAX_REGION_MS);
    for (const [i, region] of regions.entries()) if (i > 0) expect(region.startMs).toBe(regions[i - 1]!.endMs);
    expect(regions[0]!.startMs).toBe(0);
    expect(regions.at(-1)!.endMs).toBe(3 * 3_600_000);
  });

  test("the same holds through the full detector (quiet mode, fallback) for continuous quiet speech", () => {
    for (const dbfs of [-20, -45, -55]) {
      const regions = detectSpeech(new Float64Array(3 * FRAMES_PER_HOUR).fill(dbfs)).regions;
      expect({ dbfs, longest: Math.max(...regions.map((r) => r.endMs - r.startMs)) <= WHISPER_MAX_REGION_MS }).toEqual({ dbfs, longest: true });
    }
  });
});
