import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { Logger } from "../../src/log.ts";
import { sherpaWindowRunner, WindowedDiarizer } from "../../src/uploads/diarize.ts";
import { leakingFiles, leaks, writeStandInDiarizer, type StandInMode } from "../support/diarizer-stand-in.ts";
import { audio, startBatchHarness, type BatchHarness } from "./batch-harness.ts";

/**
 * A diarized job, through the real window runner and a stand-in diarize-window that prints speaker embeddings, leaves
 * no embedding value or diarizer stdout line in any database table, API response, log record or job file, whether the
 * diarizer succeeds or fails. Details: TC-4602.
 */

const records: string[] = [];
const capture = (level: string): Logger[keyof Logger] => (msg, data) => records.push(JSON.stringify({ level, msg, ...data }));
const log: Logger = { debug: capture("debug"), info: capture("info"), warn: capture("warn"), error: capture("error") };

let h: BatchHarness;
let dir: string;
beforeAll(async () => {
  h = await startBatchHarness({ log });
  dir = await mkdtemp(join(tmpdir(), "ptx-diarize-ephemeral-"));
});
afterAll(async () => {
  await h.stop();
  await rm(dir, { recursive: true, force: true });
});
afterEach(async () => {
  h.ctx.diarizer = null;
  h.faults.clear();
  h.tinfoil.calls = [];
  records.length = 0;
  await h.ctx.db.execute(sql`truncate table transcriptions, transcription_tenant_usage cascade`);
});

/** Every row of every table in the schema, as text. */
async function databaseText(): Promise<string> {
  const tables = await h.ctx.db.execute<{ name: string }>(sql`select quote_ident(table_name) as name from information_schema.tables
    where table_schema = current_schema() and table_type = 'BASE TABLE'`);
  const dumps: string[] = [];
  for (const { name } of tables) {
    const [row] = await h.ctx.db.execute<{ text: string | null }>(sql.raw(`select string_agg(t::text, E'\\n') as text from ${name} t`));
    dumps.push(`${name}: ${row?.text ?? ""}`);
  }
  return dumps.join("\n");
}

async function run(mode: StandInMode) {
  const sub = await mkdtemp(join(dir, `${mode}-`));
  // mono_wav: one tone from 0 to 1 s.
  const command = await writeStandInDiarizer(sub, mode, [[0, 1, 0]]);
  h.ctx.diarizer = new WindowedDiarizer(sherpaWindowRunner({ command, segmentation: "s.onnx", embedding: "e.onnx", onnxruntime: "o.config" }));
  const id = await h.submit(await audio("mono_wav"), { contentType: "audio/wav", body: { diarize: true } });
  // Mid-job, after diarization and before any dispatch: the job's files hold only the upload and its decoded PCM.
  let midJob: string[] | null = null;
  h.faults.on("worker.after_regions", async () => {
    midJob = await leakingFiles(h.uploadDir);
  });
  await h.work();
  return { id, midJob: midJob as string[] | null };
}

async function expectNoLeak(id: string) {
  expect(leaks(await databaseText())).toBeNull();
  for (const path of [`/v1/transcriptions/${id}`, `/v1/transcriptions/${id}/result`]) {
    expect(leaks(await (await h.api(path)).text())).toBeNull();
  }
  expect(leaks(records.join("\n"))).toBeNull();
  expect(await leakingFiles(h.uploadDir)).toEqual([]);
}

describe("diarized jobs keep speaker embeddings in memory (TC-4602)", () => {
  test("a completed job persists speaker turns and ids only", async () => {
    const { id, midJob } = await run("ok");
    expect(await h.row(id)).toMatchObject({ status: "completed" });
    expect(midJob).toEqual([]);
    const body = await (await h.api(`/v1/transcriptions/${id}/result`)).json();
    expect(body).toMatchObject({ status: "completed", diarized: true, speakers: [{ id: "speaker_0", name: "Speaker 1", channel: 0 }] });
    await expectNoLeak(id);
  });

  test.each(["exit", "malformed"] as const)("a diarizer that prints embeddings and then fails (%s) leaves none behind", async (mode) => {
    const { id } = await run(mode);
    expect(await h.row(id)).toMatchObject({ status: "failed", errorCode: "processing_failed", errorMessage: "Speaker diarization failed" });
    expect(h.tinfoil.calls).toEqual([]);
    const failed = records.map((line) => JSON.parse(line)).filter((r) => r.msg === "batch diarization failed");
    expect(failed).toHaveLength(1);
    expect(Object.keys(failed[0]).sort()).toEqual(["alert", "installed", "level", "msg", "stage", "transcriptionId"]);
    await expectNoLeak(id);
  });
});
