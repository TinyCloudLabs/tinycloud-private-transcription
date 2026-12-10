import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectDiarizedSpeech, sherpaWindowRunner, WindowedDiarizer, type Window } from "../../src/uploads/diarize.ts";
import { VAD } from "../../src/uploads/vad.ts";
import type { Schema } from "../../scripts/ptx-vector-schema.ts";
import { EMBEDDINGS, errorSurface, leakingFiles, leaks, writeStandInDiarizer as standIn } from "../support/diarizer-stand-in.ts";

/**
 * Speaker voice embeddings and diarize-window stdout live only in the worker's memory for the length of a job: the
 * diarizer hands on speaker segments (times and integer ids) and nothing else, and no embedding value or raw stdout
 * line reaches a file, an error, the process's own output streams or the log shipper. Details: TC-4602.
 */

const root = join(import.meta.dir, "../..");
const files = (command: string) => ({ command, segmentation: "s.onnx", embedding: "e.onnx", onnxruntime: "o.config" });
const WINDOW: Window = { startMs: 0, endMs: 10_000, ownStartMs: 0, ownEndMs: 10_000 };

async function withDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "ptx-ephemeral-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("speaker embeddings stay in memory (TC-4602)", () => {
  test("the window runner reads embeddings into memory and writes nothing next to the PCM", () => withDir(async (dir) => {
    const pcm = join(dir, "ch0.pcm");
    await writeFile(pcm, new Uint8Array(32_000 * 10));
    const command = await standIn(dir);
    const before = await readdir(dir);
    const result = await sherpaWindowRunner(files(command))(pcm, WINDOW, new AbortController().signal);
    expect(result.speakers.map((s) => Array.from(s.embedding!))).toEqual(EMBEDDINGS);
    expect(await readdir(dir)).toEqual(before);
    expect((await leakingFiles(dir)).filter((path) => path !== command)).toEqual([]);
  }));

  test("the diarizer hands on speaker segments only: times and integer ids, never an embedding", () => withDir(async (dir) => {
    const pcm = join(dir, "ch0.pcm");
    await writeFile(pcm, new Uint8Array(32_000 * 10));
    const segments = await new WindowedDiarizer(sherpaWindowRunner(files(await standIn(dir)))).diarize(pcm, new AbortController().signal);
    expect(segments.length).toBeGreaterThan(0);
    for (const segment of segments) {
      expect(Object.keys(segment).sort()).toEqual(["endMs", "speaker", "startMs"]);
      expect(Number.isInteger(segment.speaker)).toBe(true);
    }
    expect(leaks(JSON.stringify(segments))).toBeNull();

    // What the worker persists for a diarized job: the turns (transcription_regions) and the VAD stats (vad_stats).
    const energies = new Float64Array((10_000 / VAD.frameMs)).fill(1e-3);
    const detection = detectDiarizedSpeech(segments, energies);
    for (const turn of detection.turns) expect(Object.keys(turn).sort()).toEqual(["endMs", "speaker", "startMs"]);
    expect(leaks(JSON.stringify(detection.turns))).toBeNull();
    expect(leaks(JSON.stringify(detection.stats))).toBeNull();
  }));

  test.each([
    ["a non-zero exit after printing embeddings", "exit", "diarizer exited 3"],
    ["unreadable output that carries embedding values", "malformed", "unreadable diarizer output"],
  ] as const)("%s fails with a fixed message and no diarizer output", (_label, mode, message) => withDir(async (dir) => {
    const pcm = join(dir, "ch0.pcm");
    await writeFile(pcm, new Uint8Array(32_000 * 10));
    const error = await sherpaWindowRunner(files(await standIn(dir, mode)))(pcm, WINDOW, new AbortController().signal).then(() => null, (e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toBe(message);
    expect((error as { cause?: unknown }).cause).toBeUndefined();
    expect(leaks(errorSurface(error!))).toBeNull();
    // The windowed diarizer passes the same error through unchanged.
    const outer = await new WindowedDiarizer(sherpaWindowRunner(files(join(dir, "diarize")))).diarize(pcm, new AbortController().signal).then(() => null, (e: Error) => e);
    expect(outer!.message).toBe(message);
    expect(leaks(errorSurface(outer!))).toBeNull();
  }));

  test("an abort after the diarizer has printed embeddings fails with a fixed message", () => withDir(async (dir) => {
    const pcm = join(dir, "ch0.pcm");
    await writeFile(pcm, new Uint8Array(32_000 * 10));
    const abort = new AbortController();
    const running = sherpaWindowRunner(files(await standIn(dir, "hang")))(pcm, WINDOW, abort.signal).then(() => null, (e: Error) => e);
    await Bun.sleep(200);
    abort.abort();
    const error = await running;
    expect(error!.message).toBe("diarization aborted");
    expect(leaks(errorSurface(error!))).toBeNull();
  }));

  test("the worker process's own stdout and stderr (the container log stream) never carry diarizer output", () => withDir(async (dir) => {
    // A separate process runs every runner outcome with a private TMPDIR and cwd; its output streams are what the
    // container log driver would ship.
    const scratch = join(dir, "scratch");
    await mkdir(scratch, { mode: 0o700 });
    const pcm = join(dir, "ch0.pcm");
    await writeFile(pcm, new Uint8Array(32_000 * 10));
    const commands = {} as Record<"ok" | "exit" | "malformed" | "hang", string>;
    for (const mode of ["ok", "exit", "malformed", "hang"] as const) {
      const sub = join(dir, mode);
      await mkdir(sub);
      commands[mode] = await standIn(sub, mode);
    }
    const script = join(dir, "run.ts");
    await writeFile(script, `
      import { sherpaWindowRunner, WindowedDiarizer } from ${JSON.stringify(join(root, "src/uploads/diarize.ts"))};
      import { logger } from ${JSON.stringify(join(root, "src/log.ts"))};
      const commands = ${JSON.stringify(commands)};
      const pcm = ${JSON.stringify(pcm)};
      const files = (command) => ({ command, segmentation: "s.onnx", embedding: "e.onnx", onnxruntime: "o.config" });
      for (const mode of ["ok", "exit", "malformed", "hang"]) {
        const abort = new AbortController();
        if (mode === "hang") setTimeout(() => abort.abort(), 200);
        try {
          const segments = await new WindowedDiarizer(sherpaWindowRunner(files(commands[mode]))).diarize(pcm, abort.signal);
          logger.info("window done", { mode, segments: segments.length });
        } catch (error) {
          logger.error("window failed", { mode, message: error.message });
        }
      }
    `);
    const proc = Bun.spawn([process.execPath, script], { cwd: scratch, env: { ...process.env, TMPDIR: scratch, LOG_LEVEL: "debug" }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    expect(stdout.trim().split("\n").map((line) => JSON.parse(line).mode)).toEqual(["ok", "exit", "malformed", "hang"]);
    expect(leaks(stdout)).toBeNull();
    expect(leaks(stderr)).toBeNull();
    expect(await readdir(scratch)).toEqual([]);
  }));
});

describe("the log shipper cannot carry speaker embeddings (TC-4602)", () => {
  const schema = JSON.parse(readFileSync(join(root, "infra/dstack-batch/log-shipper/fields.json"), "utf8")) as Schema;
  const batch = schema.services["ptx-batch"]!;
  const vector = readFileSync(join(root, "infra/dstack-batch/log-shipper/vector.yaml"), "utf8");

  test("no allowlisted field or event names an embedding, a vector or diarizer output", () => {
    const names = [...Object.keys(schema.common), ...Object.keys(batch.fields), ...batch.events];
    for (const name of names) expect(name).not.toMatch(/embed|vector|centroid|stdout|stderr|voiceprint|speaker|segment_text/i);
  });

  test("every allowlisted string field is an enum or a bounded pattern that rejects serialized embeddings", () => {
    const serialized = [
      EMBEDDINGS[0]!.slice(0, 4).join(" "),
      JSON.stringify(EMBEDDINGS[0]!.slice(0, 4)),
      `speaker 0 3.500 ${EMBEDDINGS[0]!.slice(0, 4).join(" ")}`,
      "segment 0.500 4.000 0",
    ];
    for (const [name, field] of [...Object.entries(schema.common), ...Object.entries(batch.fields)]) {
      if (field.type === "enum") {
        for (const value of serialized) expect(field.values, name).not.toContain(value);
      } else if (field.type === "string") {
        expect(field.regex, name).toBeString();
        expect(field.max_len, name).toBeLessThanOrEqual(40);
        for (const value of serialized) expect(new RegExp(field.regex!).test(value), `${name}: ${value}`).toBe(false);
      } else {
        expect(["integer", "number", "boolean", "event"], name).toContain(field.type);
      }
    }
  });

  test("the shipped record is rebuilt from allowlisted fields only", () => {
    expect(vector).toContain("out = {\"svc\": svc, \"event\": event}");
    expect(vector).toMatch(/\n\s+\. = out\n\s+# END GENERATED FROM fields\.json/);
    expect(vector).not.toMatch(/embed|centroid|stdout/i);
  });
});
