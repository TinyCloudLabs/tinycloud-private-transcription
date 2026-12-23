import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { meetingJoinClocks, meetings } from "../../src/db/schema.ts";
import type { ArtifactStore } from "../../src/services/artifact-retention.ts";
import { deleteMeeting, getMeetingById } from "../../src/services/meetings.ts";
import { toVexaPlatform } from "../../src/providers/vexa/platform-map.ts";
import { meetingLockCodes, withVexaCodeLock } from "../../src/services/vexa-code-lock.ts";
import { emptyArtifactStore, startHarness, type Harness } from "./harness.ts";

// TC-3136: deleting a meeting must purge the capture provider's copy and PROVE it. The mock Vexa mirrors
// the pinned meeting-api (terminal meeting -> purged tombstone, non-terminal -> 409); the object store is an
// in-memory fake. Nothing here touches a real recording.

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => h.stop());
beforeEach(() => { h.vexa.requests.length = 0; });
afterEach(() => { h.ctx.artifactStore = emptyArtifactStore; });
/** Meeting deletes the mock has received. */
const deleteRequests = () => h.vexa.requests.filter((r) => r.method === "DELETE" && r.path.startsWith("/meetings/"));

class FakeStore implements ArtifactStore {
  readonly deletes: string[] = [];
  constructor(readonly objects: Set<string>, private readonly opts: { ignoreDeletes?: boolean; failList?: boolean } = {}) {}
  async *list(prefix: string) {
    if (this.opts.failList) throw new Error("store unreachable");
    for (const key of [...this.objects].filter((k) => k.startsWith(prefix))) yield { key, lastModified: new Date(0), size: 1 };
  }
  async delete(key: string) {
    this.deletes.push(key);
    if (!this.opts.ignoreDeletes) this.objects.delete(key);
  }
}

let n = 0;
/** A completed, recorded meeting. Vexa's mock numbers rows from 1 and records under id*1000. */
async function completed(room = `Purge${++n}`) {
  const created = await h.api("/v1/meetings", { method: "POST", json: { meeting_url: `https://jitsi.local/${room}` } });
  const id = (await created.json()).id as string;
  const meeting = await h.waitFor(async () => { const m = await getMeetingById(h.ctx, id); return m?.status === "joining" ? m : null; });
  const platform = meeting.vexaPlatform!;
  const native = meeting.vexaNativeMeetingId!;
  await h.vexa.control(platform, native, { status: "active" });
  await h.waitFor(async () => (await getMeetingById(h.ctx, id))?.status === "in_progress");
  await h.vexa.control(platform, native, {
    status: "completed", completion_reason: "stopped", recording_base64: "AAAA",
    segments: [{ start: 0, end: 2, text: "hello", language: "en", speaker: "A", completed: true }],
  });
  const done = await h.waitFor(async () => { const m = await getMeetingById(h.ctx, id); return m?.status === "completed" ? m : null; });
  const vexa = h.vexa.meetings.get(`${platform}/${native}`)!;
  return { id, meeting: done, platform, native, vexa, recordingId: vexa.id * 1000 };
}

/** Deletes through the API and returns the bracketed reason it was refused with, or null when it finished. */
async function refusal(id: string): Promise<string | null> {
  const r = await h.api(`/v1/meetings/${id}`, { method: "DELETE" });
  if (r.status === 204) return null;
  expect(r.status).toBe(503);
  const message = (await r.json()).error.message as string;
  return message.match(/\((\w+)\)$/)?.[1] ?? message;
}

const objectsFor = (m: { vexa: { id: number; user_id: number }; recordingId: number }) => [
  `recordings/${m.vexa.user_id}/${m.recordingId}/audio.wav`,
  `attributed-audio/${m.vexa.user_id}/${m.vexa.id}/range-0`,
  `signal/${m.vexa.user_id}/${m.vexa.id}/session-1/tape.bin`,
];

test("delete purges the provider's recording, transcript and signal tape, verified, then removes our row", async () => {
  const m = await completed();
  const keep = `signal/${m.vexa.user_id}/${m.vexa.id + 100}/session-1/other-meeting.bin`;
  const store = new FakeStore(new Set([...objectsFor(m), keep]));
  h.ctx.artifactStore = store;
  const r = await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" });
  expect(r.status).toBe(204);
  expect(await getMeetingById(h.ctx, m.id)).toBeNull();
  const tombstone = h.vexa.meetings.get(`${m.platform}/${m.native}`)!;
  expect(tombstone.data?.artifact_deletion).toMatchObject({ state: "completed" });
  expect(tombstone.segments).toEqual([]);
  expect(tombstone.recording).toBeUndefined();
  // Only this meeting's objects went; another meeting's tape is untouched.
  expect([...store.objects]).toEqual([keep]);
});

test("a second delete of an already-purged meeting is a clean no-op (idempotent)", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  const row = (await getMeetingById(h.ctx, m.id))!;
  await deleteMeeting(h.ctx, row);
  expect(await getMeetingById(h.ctx, m.id)).toBeNull();
  // Vexa's tombstone remains; deleting again at the provider must not throw.
  await h.ctx.vexa.deleteMeetingRow(m.vexa.id);
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(404);
});

test("a provider that accepts the delete but keeps the data fails the delete and keeps our row; the retry converges", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  await h.vexa.control(m.platform, m.native, { retain_on_delete: true });
  expect(await refusal(m.id)).toBe("recordings_remain");
  const [row] = await h.ctx.db.select().from(meetings).where(eq(meetings.id, m.id));
  expect(row).toMatchObject({ dispatchBlocked: false, deletionToken: null, deletionProviderAdmittedAt: null });
  await h.vexa.control(m.platform, m.native, { retain_on_delete: false });
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(204);
  expect(await getMeetingById(h.ctx, m.id)).toBeNull();
});

test("a 409 (bot still stopping at the provider) is surfaced and keeps our row, not logged-and-dropped", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  // Our row says completed but the provider still owns the lifecycle: this was the silent-retention hole.
  await h.vexa.control(m.platform, m.native, { status: "stopping" });
  const failed = await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" });
  expect(failed.status).toBe(503);
  expect(await getMeetingById(h.ctx, m.id)).not.toBeNull();
  await h.vexa.control(m.platform, m.native, { status: "completed" });
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(204);
});

test("an object store that is unreachable, or that keeps objects after delete, fails the delete and keeps our row", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)), { failList: true });
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(503);
  expect(await getMeetingById(h.ctx, m.id)).not.toBeNull();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)), { ignoreDeletes: true });
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(503);
  expect(await getMeetingById(h.ctx, m.id)).not.toBeNull();
  const healthy = new FakeStore(new Set(objectsFor(m)));
  h.ctx.artifactStore = healthy;
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(204);
  expect(healthy.objects.size).toBe(0);
});

test("a retry after an object-store failure still purges the recording objects Vexa's tombstone no longer lists (F2)", async () => {
  const m = await completed();
  // Attempt 1: Vexa's delete succeeds (it clears the recording list), then the store is unreachable.
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)), { failList: true });
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(503);
  expect(h.vexa.meetings.get(`${m.platform}/${m.native}`)!.data?.artifact_deletion).toMatchObject({ state: "completed" });
  expect((await h.ctx.vexa.listRecordings({ meetingId: m.vexa.id })).recordings).toEqual([]);
  // What the provider held was saved on our row at the first attempt: ids only.
  const [saved] = await h.ctx.db.select({ s: meetings.deletionSnapshot }).from(meetings).where(eq(meetings.id, m.id));
  expect(saved!.s).toEqual({ ids: [m.vexa.id], users: { [m.vexa.id]: m.vexa.user_id }, recordings: { [m.vexa.id]: [m.recordingId] } });
  // Attempt 2: the store is back; all three prefixes, including recordings/, must be emptied before the row goes.
  const healthy = new FakeStore(new Set(objectsFor(m)));
  h.ctx.artifactStore = healthy;
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(204);
  expect([...healthy.objects]).toEqual([]);
  expect(await getMeetingById(h.ctx, m.id)).toBeNull();
});

test("a configured endpoint with unprovisioned credentials fails the delete before anything is sent", async () => {
  const m = await completed();
  const config = { ...h.ctx.config, artifactRetention: { ...h.ctx.config.artifactRetention, s3: { ...h.ctx.config.artifactRetention.s3, endpoint: "http://127.0.0.1:1", secretAccessKey: "", accessKeyId: "ptx-retention", secretAccessKeyFile: "/nonexistent/secret-key" } } };
  const { artifactStore: _none, ...rest } = h.ctx;
  const failed = await deleteMeeting({ ...rest, config }, (await getMeetingById(h.ctx, m.id))!).then(() => null, (e) => e);
  expect(failed).toMatchObject({ code: "provider_unavailable" });
  expect(await getMeetingById(h.ctx, m.id)).not.toBeNull();
  expect(deleteRequests()).toEqual([]);
});

test("an unset object-store endpoint fails closed on a Vexa-backed meeting: nothing is sent, our row stays (F3)", async () => {
  const m = await completed();
  const { artifactStore: _none, ...rest } = h.ctx;
  expect(rest.config.artifactRetention.s3.endpoint).toBe("");
  const failed = await deleteMeeting(rest, (await getMeetingById(h.ctx, m.id))!).then(() => null, (e) => e);
  expect(failed).toMatchObject({ code: "provider_unavailable", message: expect.stringContaining("object_store_unconfigured") });
  expect(await getMeetingById(h.ctx, m.id)).not.toBeNull();
  expect(deleteRequests()).toEqual([]);
  expect(h.vexa.meetings.get(`${m.platform}/${m.native}`)!.data?.artifact_deletion).toBeUndefined();
});

test("after an earlier attempt of unknown outcome, the retry sends the delete again and verifies it", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  // A previous owner was admitted at the provider, then crashed: outcome unknown, data still there.
  await h.ctx.db.update(meetings).set({
    dispatchBlocked: true, deletionToken: "crashed", deletionOwnerId: "crashed-owner",
    deletionLeaseAt: new Date(Date.now() - 16_000), deletionProviderAdmittedAt: new Date(Date.now() - 60_000),
  }).where(eq(meetings.id, m.id));
  // The delete can be repeated, so the takeover sends it instead of waiting for another attempt.
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(204);
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m.vexa.id}`]);
  expect(h.vexa.meetings.get(`${m.platform}/${m.native}`)!.data?.artifact_deletion).toMatchObject({ state: "completed" });
});

// ---- F1: a code can recur, and one Vexa user serves every project. ----

/** Two projects' meetings on one recurring code: M1 is old and terminal, M2 is later, with its own data. */
async function sharedCode() {
  const room = `Shared${++n}`;
  const m1 = await completed(room);
  const m2 = await completed(room);
  expect(m2.vexa.id).not.toBe(m1.vexa.id);
  expect(h.vexa.meetings.get(`${m1.platform}/${m1.native}`)).toBe(m2.vexa); // the code now resolves to M2's row
  expect(h.vexa.retired.get(m1.vexa.id)).toBe(m1.vexa);
  return { m1, m2 };
}

test("deleting an old meeting deletes its own row by id and leaves a later meeting that reuses its code alone (F1)", async () => {
  const { m1, m2 } = await sharedCode();
  const store = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
  h.ctx.artifactStore = store;
  expect(await refusal(m1.id)).toBeNull();
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m1.vexa.id}`]);
  expect(await getMeetingById(h.ctx, m1.id)).toBeNull();
  expect(m1.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
  // M2's row, recording, transcript and objects are untouched.
  expect(await getMeetingById(h.ctx, m2.id)).not.toBeNull();
  expect(m2.vexa.data?.artifact_deletion).toBeUndefined();
  expect(m2.vexa.segments.length).toBeGreaterThan(0);
  expect(m2.vexa.recording).toBeDefined();
  expect([...store.objects].sort()).toEqual(objectsFor(m2).sort());
});

test("an old meeting whose own row is already purged gets the repeatable delete and finishes while a later meeting holds its code (F1)", async () => {
  const room = `Shared${++n}`;
  const m1 = await completed(room);
  await h.ctx.vexa.deleteMeetingRow(m1.vexa.id);
  const m2 = await completed(room);
  // Vexa's own purge already removed M1's recording objects (only signal/attributed tapes are ptx's to clear).
  const store = new FakeStore(new Set([...objectsFor(m1).filter((k) => !k.startsWith("recordings/")), ...objectsFor(m2)]));
  h.ctx.artifactStore = store;
  h.vexa.requests.length = 0;
  expect(await refusal(m1.id)).toBeNull();
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m1.vexa.id}`]);
  expect([...store.objects].sort()).toEqual(objectsFor(m2).sort()); // only M1's objects went
  expect(m2.vexa.data?.artifact_deletion).toBeUndefined();
  expect(m2.vexa.segments.length).toBeGreaterThan(0);
});

// ---- What proves that a row is purged, and that it is ours. ----

/** Answers `path` with this body and status instead of the mock; every other request passes. */
function intercept(answers: Record<string, () => Response>) {
  const { fetchImpl } = h.ctx.vexa as unknown as { fetchImpl: typeof fetch };
  (h.ctx.vexa as unknown as { fetchImpl: unknown }).fetchImpl = async (input: string, init?: RequestInit) => {
    const answer = answers[`${init?.method ?? "GET"} ${new URL(input).pathname}`];
    return answer ? answer() : fetchImpl(input, init);
  };
  return () => { (h.ctx.vexa as unknown as { fetchImpl: unknown }).fetchImpl = fetchImpl; };
}
const noRoute = () => Response.json({ detail: "Not Found" }, { status: 404 });

test("a snapshot saved by an earlier attempt and an already purged row: leftover signal objects go and the delete finishes", async () => {
  const m = await completed();
  await h.ctx.db.update(meetings).set({
    deletionSnapshot: { ids: [m.vexa.id], users: { [m.vexa.id]: m.vexa.user_id }, recordings: { [m.vexa.id]: [m.recordingId] } },
  }).where(eq(meetings.id, m.id));
  await h.ctx.vexa.deleteMeetingRow(m.vexa.id);
  expect((await h.ctx.vexa.getMeetingRow(m.vexa.id)).data).not.toHaveProperty("artifact_deletion");
  await expect(h.ctx.vexa.getTranscriptById(m.vexa.id)).rejects.toMatchObject({ confirmedGone: true });
  await expect(h.ctx.vexa.getTranscript(m.platform, m.native)).rejects.toMatchObject({ status: 404 });
  expect((await h.ctx.vexa.listRecordings({ meetingId: m.vexa.id })).recordings).toEqual([]);
  const keep = `signal/${m.vexa.user_id}/${m.vexa.id}9/session-1/tape.bin`;
  const store = new FakeStore(new Set([...objectsFor(m).filter((k) => k.startsWith("signal/")), keep]));
  h.ctx.artifactStore = store;
  h.vexa.requests.length = 0;
  expect(await refusal(m.id)).toBeNull();
  expect([...store.objects]).toEqual([keep]);
  expect(await getMeetingById(h.ctx, m.id)).toBeNull();
  // The row still answers, so the delete is sent again: a repeat finishes what the first one left.
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m.vexa.id}`]);
});

test("a retry whose provider row is gone still empties the prefixes from the rows and owner saved earlier", async () => {
  const m = await completed();
  const store = new FakeStore(new Set(objectsFor(m)));
  h.ctx.artifactStore = store;
  await h.ctx.db.update(meetings).set({
    vexaMeetingId: null, vexaBotId: null,
    deletionSnapshot: { ids: [m.vexa.id], users: { [m.vexa.id]: m.vexa.user_id }, recordings: { [m.vexa.id]: [m.recordingId] } },
  }).where(eq(meetings.id, m.id));
  h.vexa.meetings.delete(`${m.platform}/${m.native}`);
  expect(await refusal(m.id)).toBeNull();
  expect([...store.objects]).toEqual([]);
  expect(deleteRequests()).toEqual([]);
});

test("each thing the provider still serves after its delete keeps our row, by name; once it is gone the retry finishes", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  const id = m.vexa.id;
  const row = await h.ctx.vexa.getMeetingRow(id);
  const emptyTranscript = { ...await h.ctx.vexa.getTranscriptById(id), segments: [] };
  const cases: [string, Record<string, () => Response>][] = [
    ["row_not_purged", { [`GET /transcripts/by-id/${id}`]: () => Response.json(emptyTranscript) }], // no segments is not proof
    ["transcript_remains", { [`GET /transcripts/by-id/${id}`]: () => Response.json({ ...emptyTranscript, segments: [{}] }) }],
    ["attributed_audio_remains", { [`GET /meetings/${id}/attributed-audio`]: () => Response.json({}) }],
    ["recordings_remain", { "GET /recordings": () => Response.json({ recordings: [{ id: m.recordingId, meeting_id: id, media_files: [] }] }) }],
    ["row_not_purged", { [`GET /meetings/${id}`]: () => Response.json({ ...row, data: { artifact_deletion: { state: "pending" } } }) }],
    ["row_not_purged", { [`GET /meetings/${id}`]: () => Response.json({ ...row, data: { artifact_deletion: {} } }) }],
    // A 404 that is not about this meeting (no such route) never counts as gone, whichever read it answers.
    ["not_found_unproven", { [`GET /meetings/${id}`]: noRoute }],
    ["not_found_unproven", { [`GET /transcripts/by-id/${id}`]: noRoute }],
    ["not_found_unproven", { [`GET /meetings/${id}/attributed-audio`]: noRoute }],
    ["Could not delete the meeting from the capture provider", { [`DELETE /meetings/${id}`]: noRoute }],
    ["Could not delete the meeting from the capture provider", { [`DELETE /meetings/${id}`]: () => Response.json({ status: "deleted" }) }],
  ];
  for (const [reason, answers] of cases) {
    const restore = intercept(answers);
    try { expect([Object.keys(answers)[0], await refusal(m.id)]).toEqual([Object.keys(answers)[0], reason]); } finally { restore(); }
    const [kept] = await h.ctx.db.select().from(meetings).where(eq(meetings.id, m.id));
    expect(kept).toMatchObject({ dispatchBlocked: false, deletionToken: null, deletionProviderAdmittedAt: null });
  }
  // A marker that says completed is accepted too.
  const restore = intercept({ [`GET /meetings/${id}`]: () => Response.json({ ...row, data: { artifact_deletion: { state: "completed" } } }) });
  try { expect(await refusal(m.id)).toBeNull(); } finally { restore(); }
});

test("a row that goes away between the check and the delete is settled by the read-back", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  const restore = intercept({ [`DELETE /meetings/${m.vexa.id}`]: () => {
    h.vexa.meetings.delete(`${m.platform}/${m.native}`);
    return Response.json({ detail: "Meeting not found" }, { status: 404 });
  } });
  try { expect(await refusal(m.id)).toBeNull(); } finally { restore(); }
  // The same answer while the row is still there is not enough.
  const kept = await completed();
  const again = intercept({ [`DELETE /meetings/${kept.vexa.id}`]: () => Response.json({ detail: "Meeting not found" }, { status: 404 }) });
  try { expect(await refusal(kept.id)).toBe("recordings_remain"); } finally { again(); }
});

test("a row under our recorded id that is another meeting's gets no delete, on the first attempt, a retry, or right before the delete", async () => {
  const m = await completed();
  const store = new FakeStore(new Set(objectsFor(m)));
  h.ctx.artifactStore = store;
  const original = { ...m.vexa };
  const changes: [Partial<typeof m.vexa>, string][] = [
    [{ user_id: 2 }, "provider_row_not_ours"],
    [{ platform: "zoom" }, "provider_row_not_ours"],
    [{ native_meeting_id: "someone-else" }, "provider_row_not_ours"],
    [{ bot_container_id: `mtg-${m.vexa.id}-other` }, "provider_row_not_ours"],
    [{ created_at: new Date(Date.now() - 3_600_000).toISOString() }, "provider_row_not_ours"],
    [{ created_at: "" }, "provider_row_unproven"],
  ];
  for (const [change, reason] of changes) {
    Object.assign(m.vexa, change);
    expect(await refusal(m.id)).toBe(reason);
    Object.assign(m.vexa, original);
  }
  // Nothing about a refused row is saved for a later attempt.
  expect((await getMeetingById(h.ctx, m.id))!.deletionSnapshot).toBeNull();
  // It changes after the snapshot was read: the check right before the delete still refuses.
  let reads = 0;
  const row = await h.ctx.vexa.getMeetingRow(m.vexa.id);
  const restore = intercept({ [`GET /meetings/${m.vexa.id}`]: () => Response.json(++reads === 1 ? row : { ...row, bot_container_id: "mtg-other" }) });
  try { expect(await refusal(m.id)).toBe("provider_row_not_ours"); } finally { restore(); }
  expect(reads).toBe(2);
  expect(deleteRequests()).toEqual([]);
  expect(store.deletes).toEqual([]);
  // It changes after the delete: nothing under that id is taken as proof about this meeting.
  reads = 0;
  const after = intercept({ [`GET /meetings/${m.vexa.id}`]: () => Response.json(++reads < 3 ? row : { ...row, bot_container_id: "mtg-other" }) });
  try { expect(await refusal(m.id)).toBe("provider_row_not_ours"); } finally { after(); }
  expect(store.deletes).toEqual([]);
  expect(await refusal(m.id)).toBeNull();
});

test("without a start time, the row's creation is bounded by the end, then by when the dispatch was recorded, then by now", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
  await h.ctx.db.update(meetings).set({ startedAt: null, endedAt: null, createdAt: at(-120) }).where(eq(meetings.id, m.id));
  const clock = async (joinObservedAt: Date | null, dispatchFallbackAt: Date | null) => {
    await h.ctx.db.insert(meetingJoinClocks).values({ meetingId: m.id, joinObservedAt, dispatchFallbackAt })
      .onConflictDoUpdate({ target: meetingJoinClocks.meetingId, set: { joinObservedAt, dispatchFallbackAt } });
  };
  const retained = intercept({ "GET /recordings": () => Response.json({ recordings: [{ id: m.recordingId, meeting_id: m.vexa.id, media_files: [] }] }) });
  try {
    await clock(at(-10), at(0));
    expect(await refusal(m.id)).toBe("provider_row_not_ours"); // made ten minutes after our bot was seen joining
    await clock(null, at(-10));
    expect(await refusal(m.id)).toBe("provider_row_not_ours");
    await clock(at(-3), null);
    expect(await refusal(m.id)).toBe("recordings_remain"); // within the slack: the own-row check passes
    await h.ctx.db.delete(meetingJoinClocks).where(eq(meetingJoinClocks.meetingId, m.id));
    await h.ctx.db.update(meetings).set({ endedAt: at(-10) }).where(eq(meetings.id, m.id));
    expect(await refusal(m.id)).toBe("provider_row_not_ours"); // made ten minutes after our meeting ended
    await h.ctx.db.update(meetings).set({ endedAt: null }).where(eq(meetings.id, m.id));
    expect(await refusal(m.id)).toBe("recordings_remain"); // nothing stored: now
  } finally { retained(); }
  expect(await refusal(m.id)).toBeNull();
});

test("a meeting with two recorded rows deletes and checks both", async () => {
  const { m1, m2 } = await sharedCode();
  // The older row is recorded on our meeting next to its own (a capture that was started twice).
  await h.ctx.db.update(meetings).set({ vexaMeetingId: m1.vexa.id, vexaBotId: m2.vexa.bot_container_id, createdAt: m1.meeting.createdAt }).where(eq(meetings.id, m2.id));
  m1.vexa.bot_container_id = null;
  h.ctx.artifactStore = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
  expect(await refusal(m2.id)).toBeNull();
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m1.vexa.id}`, `/meetings/${m2.vexa.id}`]);
  expect([m1.vexa, m2.vexa].map((r) => r.data?.artifact_deletion?.state)).toEqual(["completed", "completed"]);
});

test("a meeting that reached Vexa but has no recorded Vexa row sends no delete and touches no objects (F1)", async () => {
  const m = await completed();
  const store = new FakeStore(new Set(objectsFor(m)));
  h.ctx.artifactStore = store;
  await h.ctx.db.update(meetings).set({ vexaMeetingId: null, vexaBotId: null }).where(eq(meetings.id, m.id));
  const failed = await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" });
  expect(failed.status).toBe(503);
  expect((await failed.json()).error.message).toContain("provider_row_unlinked");
  expect(deleteRequests()).toEqual([]);
  expect(store.deletes).toEqual([]);
  expect(await getMeetingById(h.ctx, m.id)).not.toBeNull();
});

test("a delete is refused while a bot start for the same code is in flight, and a retry then leaves the newer meeting alone (R1)", async () => {
  const a = await completed();
  const store = new FakeStore(new Set(objectsFor(a)));
  h.ctx.artifactStore = store;
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let newerId = 0;
  // What a start does: hold the per-code lock across the provider call that creates the newer row.
  const start = withVexaCodeLock(h.ctx, a.platform, a.native, "wait", async () => {
    holding.resolve();
    await release.promise;
    newerId = (await h.ctx.vexa.createBot({ platform: toVexaPlatform("jitsi"), native_meeting_id: a.native, meeting_url: a.meeting.meetingUrl })).id;
  });
  await holding.promise;
  // Busy code: the delete aborts at once, retryably, having sent nothing (it does not race the start).
  await expect(deleteMeeting(h.ctx, a.meeting)).rejects.toMatchObject({ code: "provider_unavailable" });
  expect(deleteRequests()).toEqual([]);
  release.resolve();
  await start;
  // The start has landed: the code now names the newer meeting's row. Ours is deleted by its own id.
  await deleteMeeting(h.ctx, (await getMeetingById(h.ctx, a.id))!);
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${a.vexa.id}`]);
  const newer = h.vexa.meetings.get(`${a.platform}/${a.native}`)!;
  expect(newer.id).toBe(newerId);
  expect(newer.status).toBe("requested");
  expect(newer.data?.artifact_deletion).toBeUndefined();
  expect(await getMeetingById(h.ctx, a.id)).toBeNull();
});

test("a bot start waits for an in-flight delete of the same code (R1)", async () => {
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  const del = withVexaCodeLock(h.ctx, "google_meet", "lock-d", "try", async () => { events.push("delete in"); holding.resolve(); await release.promise; events.push("delete out"); });
  await holding.promise;
  const start = withVexaCodeLock(h.ctx, "google_meet", "lock-d", "wait", async () => { events.push("start in"); });
  // Observable proof the start is queued on the lock (an ungranted advisory lock), not a guessed delay.
  await h.waitFor(async () => (await h.ctx.db.execute(sql`select 1 from pg_locks where locktype = 'advisory' and not granted`)).length > 0);
  expect(events).toEqual(["delete in"]); // the start has not run
  release.resolve();
  await Promise.all([del, start]);
  expect(events).toEqual(["delete in", "delete out", "start in"]);
});

test("a second delete on the same code aborts, a different code is independent, and the lock is released on failure (R1)", async () => {
  const gate = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const first = withVexaCodeLock(h.ctx, "google_meet", "lock-a", "try", async () => { held.resolve(); await gate.promise; });
  await held.promise;
  await expect(withVexaCodeLock(h.ctx, "google_meet", "lock-a", "try", async () => "never")).rejects.toMatchObject({ code: "provider_unavailable" });
  expect(await withVexaCodeLock(h.ctx, "google_meet", "lock-b", "try", async () => "other code ran")).toBe("other code ran");
  gate.resolve();
  await first;
  await expect(withVexaCodeLock(h.ctx, "google_meet", "lock-a", "try", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  expect(await withVexaCodeLock(h.ctx, "google_meet", "lock-a", "try", async () => "after failure")).toBe("after failure");
});

test("a delete locks the code its URL names as well as the stored provider code, so a start on the URL's code still blocks it (L1)", async () => {
  const a = await completed();
  const urlCode = meetingLockCodes({ meetingUrl: a.meeting.meetingUrl, vexaNativeMeetingId: null })[0]!;
  // The provider normalised the code: Vexa's row, and so our row, store a different one than the URL (and a
  // later start) names.
  const stored = `${urlCode}-normalised`;
  h.vexa.meetings.delete(`${a.platform}/${a.native}`);
  a.vexa.native_meeting_id = stored;
  h.vexa.meetings.set(`${a.platform}/${stored}`, a.vexa);
  await h.ctx.db.update(meetings).set({ vexaNativeMeetingId: stored }).where(eq(meetings.id, a.id));
  const row = (await getMeetingById(h.ctx, a.id))!;
  expect(meetingLockCodes(row).sort()).toEqual([stored, urlCode].sort());
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(a)));
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const start = withVexaCodeLock(h.ctx, a.platform, urlCode, "wait", async () => { holding.resolve(); await release.promise; });
  await holding.promise;
  const refused = await deleteMeeting(h.ctx, row).then(() => null, (e: unknown) => e as Error);
  // Refused by the busy URL code (not by a later row check), having sent nothing.
  expect(refused).toMatchObject({ code: "provider_unavailable" });
  expect(refused?.message).toContain("Another request");
  expect(deleteRequests()).toEqual([]);
  release.resolve();
  await start;
  // With the code free the same delete goes through.
  await deleteMeeting(h.ctx, row);
  expect(await getMeetingById(h.ctx, a.id)).toBeNull();
});

test("locking several codes: all or none, and opposite orders never deadlock (L1)", async () => {
  const held = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const holder = withVexaCodeLock(h.ctx, "google_meet", "multi-x", "try", async () => { held.resolve(); await gate.promise; });
  await held.promise;
  // One of the two is busy: refused, and the free one is not left locked.
  await expect(withVexaCodeLock(h.ctx, "google_meet", ["multi-w", "multi-x"], "try", async () => "never")).rejects.toMatchObject({ code: "provider_unavailable" });
  expect(await withVexaCodeLock(h.ctx, "google_meet", "multi-w", "try", async () => "w was free")).toBe("w was free");
  gate.resolve();
  await holder;
  const results = await Promise.all([
    withVexaCodeLock(h.ctx, "google_meet", ["multi-p", "multi-q"], "wait", async () => "pq"),
    withVexaCodeLock(h.ctx, "google_meet", ["multi-q", "multi-p"], "wait", async () => "qp"),
  ]);
  expect(results).toEqual(["pq", "qp"]);
});

test("the stop a delete sends to a live meeting is refused while a start holds its code, and nothing is sent (R3)", async () => {
  const created = await h.api("/v1/meetings", { method: "POST", json: { meeting_url: `https://jitsi.local/Purge${++n}` } });
  const id = (await created.json()).id as string;
  const live = await h.waitFor(async () => { const m = await getMeetingById(h.ctx, id); return m?.status === "joining" ? m : null; });
  await h.vexa.control(live.vexaPlatform!, live.vexaNativeMeetingId!, { status: "active" });
  const running = await h.waitFor(async () => { const m = await getMeetingById(h.ctx, id); return m?.status === "in_progress" ? m : null; });
  h.vexa.requests.length = 0;
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const start = withVexaCodeLock(h.ctx, running.vexaPlatform!, running.vexaNativeMeetingId, "wait", async () => { holding.resolve(); await release.promise; });
  await holding.promise;
  await expect(deleteMeeting(h.ctx, running)).rejects.toMatchObject({ code: "provider_unavailable" });
  // No stop (DELETE /bots/...) and no delete reached Vexa: the live bot is untouched and our row stays.
  expect(h.vexa.requests.filter((r) => r.method === "DELETE")).toEqual([]);
  expect(await getMeetingById(h.ctx, id)).not.toBeNull();
  release.resolve();
  await start;
  // Let the meeting finish so it does not hold a bot slot for the tests that follow.
  await h.vexa.control(running.vexaPlatform!, running.vexaNativeMeetingId!, {
    status: "completed", completion_reason: "stopped", recording_base64: "AAAA",
    segments: [{ start: 0, end: 2, text: "hello", language: "en", speaker: "A", completed: true }],
  });
  await h.waitFor(async () => (await getMeetingById(h.ctx, id))?.status === "completed");
});
