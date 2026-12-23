import { afterAll, beforeAll, expect, test } from "bun:test";
import { startMockVexa } from "../../src/providers/vexa/mock-server.ts";
import { VexaClient, VexaHttpError } from "../../src/providers/vexa/client.ts";

let mock: ReturnType<typeof startMockVexa>;
let client: VexaClient;
beforeAll(() => {
  mock = startMockVexa(0);
  client = new VexaClient({ baseUrl: mock.baseUrl, apiKey: mock.apiKey });
});
afterAll(() => mock.stop());

test("createBot / getTranscript / stopBot / deleteMeetingRow against mock", async () => {
  const created = await client.createBot({
    platform: "jitsi",
    native_meeting_id: "Room@jitsi.local",
    meeting_url: "https://jitsi.local/Room",
    bot_name: "TC",
  });
  expect(created.status).toBe("requested");
  expect(created.native_meeting_id).toBe("Room@jitsi.local");

  await mock.control("jitsi", "Room@jitsi.local", {
    status: "active",
    segments: [{ start: 0, end: 1, text: "hi", language: "en", speaker: "Sam", completed: true }],
  });
  const t = await client.getTranscript("jitsi", "Room@jitsi.local");
  expect(t.status).toBe("active");
  expect(t.segments).toHaveLength(1);

  const stopped = await client.stopBot("jitsi", "Room@jitsi.local");
  expect(stopped.status).toBe("stopping");

  // Real v0.12: rows the bot lifecycle owns are not deletable (409); planned rows are.
  await expect(client.deleteMeetingRow(created.id)).rejects.toMatchObject({ status: 409, conflict: true });
  await mock.control("jitsi", "Room@jitsi.local", { planned: true });
  expect(await client.deleteMeetingRow(created.id)).toBeUndefined(); // 204, no body
  await expect(client.getMeetingRow(created.id)).rejects.toMatchObject({ status: 404, confirmedGone: true });
  await expect(client.getTranscript("jitsi", "Room@jitsi.local")).rejects.toBeInstanceOf(VexaHttpError);
});

test("a purged row: the row still answers and does not say it was purged; its transcript and attributed audio are not found", async () => {
  const body = { platform: "jitsi" as const, native_meeting_id: "Reused@jitsi.local", meeting_url: "https://jitsi.local/Reused" };
  const segments = (text: string) => [{ start: 0, end: 1, text, language: "en", completed: true }];
  const older = await client.createBot(body);
  await mock.control("jitsi", "Reused@jitsi.local", { status: "completed", segments: segments("old") });
  const newer = await client.createBot(body);
  await mock.control("jitsi", "Reused@jitsi.local", { status: "completed", segments: segments("new") });
  // The code reaches only the newest row; a row id reaches exactly its own.
  expect((await client.getTranscript("jitsi", "Reused@jitsi.local")).id).toBe(newer.id);
  expect((await client.getTranscriptById(older.id)).segments[0]!.text).toBe("old");

  await client.deleteMeetingRow(older.id);
  await client.deleteMeetingRow(older.id); // a repeat is accepted
  expect(mock.retired.get(older.id)!.data?.artifact_deletion).toMatchObject({ state: "completed" });
  const row = await client.getMeetingRow(older.id);
  expect(row).toMatchObject({ id: older.id, status: "completed", shared: false });
  expect(row.data).not.toHaveProperty("artifact_deletion");
  await expect(client.getTranscriptById(older.id)).rejects.toMatchObject({ status: 404, confirmedGone: true });
  await expect(client.getAttributedAudio(older.id)).rejects.toMatchObject({ status: 404, confirmedGone: true });
  expect((await client.getTranscriptById(newer.id)).segments[0]!.text).toBe("new");
  // Once the newest row is purged the code finds nothing, although older rows exist.
  await client.deleteMeetingRow(newer.id);
  await expect(client.getTranscript("jitsi", "Reused@jitsi.local")).rejects.toMatchObject({ status: 404 });
  const listed = await (await fetch(`${mock.baseUrl}/meetings`, { headers: { "X-API-Key": mock.apiKey } })).json() as { meetings: { id: number; data: object }[] };
  expect(listed.meetings.find((m) => m.id === newer.id)!.data).not.toHaveProperty("artifact_deletion");
});

/** A client whose every request gets this one answer. */
const answering = (body: string | ReadableStream | null, status = 404) => new VexaClient({ baseUrl: "http://vexa.invalid", apiKey: "k", fetch: (async () => new Response(body, { status })) as unknown as typeof fetch });
const rowReads: [string, string, (c: VexaClient) => Promise<unknown>][] = [
  ["getMeetingRow", "Meeting not found", (c) => c.getMeetingRow(41)],
  ["deleteMeetingRow", "Meeting not found", (c) => c.deleteMeetingRow(41)],
  ["getTranscriptById", "Meeting 41 not found", (c) => c.getTranscriptById(41)],
  ["getAttributedAudio", "attributed audio manifest not found", (c) => c.getAttributedAudio(41)],
];

test.each(rowReads)("%s: only Vexa's own not-found body confirms that it is gone", async (_name, detail, call) => {
  const outcome = async (body: string | ReadableStream | null, status = 404) => call(answering(body, status)).then(() => null, (e: VexaHttpError) => ({ status: e.status, gone: e.confirmedGone }));
  expect(await outcome(JSON.stringify({ detail }))).toEqual({ status: 404, gone: true });
  for (const body of [
    JSON.stringify({ detail: "Not Found" }), // FastAPI: no such route
    JSON.stringify({ detail: "Meeting 4 not found" }),
    JSON.stringify({ detail: [detail] }),
    JSON.stringify(detail), "null", "<html>Not Found</html>", "", null,
    JSON.stringify({ detail, padding: "x".repeat(2_000) }),
  ]) expect(await outcome(body)).toEqual({ status: 404, gone: false });
  expect(await outcome(JSON.stringify({ detail }), 500)).toEqual({ status: 500, gone: false });
});

test("a not-found body that breaks off confirms nothing", async () => {
  const broken = new ReadableStream({ pull(controller) { controller.error(new Error("cut")); } });
  await expect(answering(broken).getMeetingRow(41)).rejects.toMatchObject({ status: 404, confirmedGone: false });
});

test("a delete by row id accepts 204 only, and a row id must be a positive integer", async () => {
  await expect(answering(JSON.stringify({ status: "deleted" }), 200).deleteMeetingRow(41)).rejects.toMatchObject({ status: 200, confirmedGone: false });
  const c = answering(null);
  for (const id of [0, -1, 1.5, NaN]) {
    await expect(c.deleteMeetingRow(id)).rejects.toThrow("Invalid Vexa meeting identifier");
    expect(() => c.getMeetingRow(id)).toThrow("Invalid Vexa meeting identifier");
    expect(() => c.getTranscriptById(id)).toThrow("Invalid Vexa meeting identifier");
    expect(() => c.getAttributedAudio(id)).toThrow("Invalid Vexa meeting identifier");
  }
});

test("real-shape transcript: epoch timing, turn ids, data.completion_reason", async () => {
  await client.createBot({ platform: "jitsi", native_meeting_id: "Shape@jitsi.local", meeting_url: "https://jitsi.local/Shape" });
  const epoch = Date.now() / 1000;
  await mock.control("jitsi", "Shape@jitsi.local", {
    status: "completed",
    completion_reason: "stopped",
    segments: [{ start: epoch, end: epoch + 5, text: "The quick brown fox jumps over the lazy dog.", language: "en", speaker: "Alice", completed: true }],
  });
  const t = await client.getTranscript("jitsi", "Shape@jitsi.local");
  expect(t.data?.completion_reason).toBe("stopped");
  expect(t.segments[0].start).toBeGreaterThan(1e9);
  expect(t.segments[0].segment_id).toBe("turn:0:0");
  expect(t.segments[0].absolute_start_time).toBeTruthy();
  const st = await client.botStatus();
  expect(st).toMatchObject({ count: expect.any(Number), running: expect.any(Array), running_bots: expect.any(Array) });
});

test("bad api key -> VexaHttpError 401", async () => {
  const bad = new VexaClient({ baseUrl: mock.baseUrl, apiKey: "nope" });
  await expect(bad.botStatus()).rejects.toMatchObject({ status: 401 });
});

test("provider identifiers and bodies never enter Vexa errors or stacks", async () => {
  const marker = "PRIVATE_TRANSCRIPT https://private.example/token";
  const hostile = new VexaClient({
    baseUrl: "http://127.0.0.1:1",
    apiKey: "PRIVATE_AUTHORIZATION",
    fetch: (async () => new Response(marker, { status: 502 })) as unknown as typeof fetch,
  });
  try {
    await hostile.getTranscript("jitsi", marker);
    throw new Error("expected Vexa request to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(VexaHttpError);
    expect(String(error)).not.toContain("PRIVATE_TRANSCRIPT");
    expect((error as Error).stack ?? "").not.toContain("PRIVATE_TRANSCRIPT");
    expect(String(error)).not.toContain("PRIVATE_AUTHORIZATION");
  }
});

test("listRecordings reads every page of Vexa's paged /recordings and passes the meeting filter (TC-904)", async () => {
  const all = Array.from({ length: 450 }, (_, i) => ({ id: 1000 + i, meeting_id: i % 7, media_files: [{ id: i, type: "audio" }] }));
  const queries: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      queries.push(url.search);
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), 200);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const meetingId = url.searchParams.get("meeting_id");
      const rows = all.filter((r) => meetingId === null || r.meeting_id === Number(meetingId));
      const page = rows.slice(offset, offset + limit);
      return Response.json({ recordings: page, total: rows.length, limit, offset, has_more: offset + page.length < rows.length });
    },
  });
  try {
    const paged = new VexaClient({ baseUrl: `http://localhost:${server.port}`, apiKey: "k" });
    const every = await paged.listRecordings();
    expect(every.recordings.map((r) => r.id)).toEqual(all.map((r) => r.id));
    expect(queries).toEqual(["?limit=200&offset=0", "?limit=200&offset=200", "?limit=200&offset=400"]);
    queries.length = 0;
    const one = await paged.listRecordings({ meetingId: 3 });
    expect(one.recordings.length).toBe(all.filter((r) => r.meeting_id === 3).length);
    expect(queries).toEqual(["?limit=200&offset=0&meeting_id=3"]);
  } finally {
    server.stop(true);
  }
});
