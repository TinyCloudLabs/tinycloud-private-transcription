import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { meetings, projects } from "../../src/db/schema.ts";
import { ApiError } from "../../src/domain/errors.ts";
import { VexaHttpError } from "../../src/providers/vexa/client.ts";
import type { ArtifactStore } from "../../src/services/artifact-retention.ts";
import { deleteMeeting, getMeetingById } from "../../src/services/meetings.ts";
import { toVexaPlatform } from "../../src/providers/vexa/platform-map.ts";
import { meetingLockCodes, withVexaCodeLock } from "../../src/services/vexa-code-lock.ts";
import { handleMeetingStart } from "../../src/worker/meeting-job.ts";
import { emptyArtifactStore, startHarness, type Harness } from "./harness.ts";

// TC-3136: deleting a meeting must purge the capture provider's copy and PROVE it. The mock Vexa mirrors
// the pinned meeting-api (terminal meeting -> purged tombstone, non-terminal -> 409); the object store is an
// in-memory fake. Nothing here touches a real recording.

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => h.stop());
beforeEach(() => { h.vexa.requests.length = 0; });
afterEach(() => { h.ctx.artifactStore = emptyArtifactStore; });
/** Every meeting delete the mock has received, by code or by row id. */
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
  // Vexa's tombstone remains; deleting again at the provider and re-verifying must not throw.
  await h.ctx.vexa.deleteMeeting(m.platform, m.native);
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(404);
});

test("a provider that answers 200 but keeps the data fails the delete and keeps our row; the retry converges", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  await h.vexa.control(m.platform, m.native, { retain_on_delete: true });
  const failed = await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" });
  expect(failed.status).toBe(503);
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

test("after an earlier attempt of unknown outcome, the retry verifies, finds the data, and sends the delete again", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  // A previous owner was admitted at the provider, then crashed: outcome unknown, data still there.
  await h.ctx.db.update(meetings).set({
    dispatchBlocked: true, deletionToken: "crashed", deletionOwnerId: "crashed-owner",
    deletionLeaseAt: new Date(Date.now() - 16_000), deletionProviderAdmittedAt: new Date(Date.now() - 60_000),
  }).where(eq(meetings.id, m.id));
  const first = await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" });
  expect(first.status).toBe(503);
  expect(await getMeetingById(h.ctx, m.id)).not.toBeNull();
  expect((await h.api(`/v1/meetings/${m.id}`, { method: "DELETE" })).status).toBe(204);
  expect(h.vexa.meetings.get(`${m.platform}/${m.native}`)!.data?.artifact_deletion).toMatchObject({ state: "completed" });
});

// ---- F1: a meeting code can recur, and one Vexa user serves every project. ----

/** Two meetings on one recurring code, both under our Vexa user: M1 is old and terminal, the code resolves to M2. */
async function sharedCode() {
  const room = `Shared${++n}`;
  const m1 = await completed(room);
  const m2 = await completed(room);
  expect(m2.vexa.id).not.toBe(m1.vexa.id);
  expect(h.vexa.meetings.get(`${m1.platform}/${m1.native}`)).toBe(m2.vexa); // the code now resolves to M2's row
  expect(h.vexa.retired.get(m1.vexa.id)).toBe(m1.vexa);
  return { m1, m2 };
}

const recordOf = async (id: string) => (await h.ctx.db.select().from(meetings).where(eq(meetings.id, id)))[0]!;
const remove = (id: string) => h.api(`/v1/meetings/${id}`, { method: "DELETE" });
/** A refused delete: 503 with the reason, our record kept and its fence released for the next attempt. */
async function refused(id: string, reason: string) {
  const response = await remove(id);
  expect(response.status).toBe(503);
  expect((await response.json()).error.message).toContain(`(${reason})`);
  expect(await recordOf(id)).toMatchObject({ dispatchBlocked: false, deletionToken: null, deletionProviderAdmittedAt: null });
}
/** Everything a delete of another meeting could have changed on this one. */
const contents = (m: { vexa: Awaited<ReturnType<typeof completed>>["vexa"] }) => structuredClone({
  status: m.vexa.status, data: m.vexa.data, segments: m.vexa.segments, recording: m.vexa.recording,
});

test("an old meeting whose code now resolves to a later meeting is deleted by its own row id; the later one is untouched (F1)", async () => {
  const { m1, m2 } = await sharedCode();
  const store = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
  h.ctx.artifactStore = store;
  const later = contents(m2);
  expect((await remove(m1.id)).status).toBe(204);
  expect(await getMeetingById(h.ctx, m1.id)).toBeNull();
  // One delete, addressed by M1's row id; nothing was sent for the code.
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m1.vexa.id}`]);
  expect(m1.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
  expect(m1.vexa.segments).toEqual([]);
  expect(m1.vexa.recording).toBeUndefined();
  expect(await getMeetingById(h.ctx, m2.id)).not.toBeNull();
  expect(contents(m2)).toEqual(later);
  expect(later.segments.length).toBeGreaterThan(0);
  expect(later.recording).toBeDefined();
  expect([...store.objects].sort()).toEqual(objectsFor(m2).sort());
  // The later meeting still deletes the usual way afterwards.
  expect((await remove(m2.id)).status).toBe(204);
  expect([...store.objects]).toEqual([]);
});

test("a later meeting of another provider user on the same code is neither resolved nor touched (F1)", async () => {
  const { m1, m2 } = await sharedCode();
  m2.vexa.user_id = 2;
  const store = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
  h.ctx.artifactStore = store;
  const later = contents(m2);
  expect((await remove(m1.id)).status).toBe(204);
  expect(m1.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
  expect(contents(m2)).toEqual(later);
  expect([...store.objects].sort()).toEqual(objectsFor(m2).sort());
});

test("our row deletes by id when the code's newest row is an already deleted one", async () => {
  const { m1, m2 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
  expect((await remove(m2.id)).status).toBe(204); // the code now resolves to nothing
  h.vexa.requests.length = 0;
  expect((await remove(m1.id)).status).toBe(204);
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m1.vexa.id}`]);
  expect(m1.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
});

// Each case changes one fact on the row under M1's recorded id. The row is then not provably M1's, so nothing
// is sent for it or for the row the code resolves to.
type Vexa = Awaited<ReturnType<typeof completed>>["vexa"];
const at = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();
const HOUR = 3_600_000;
const NOT_OURS: Array<[string, string, (row: Vexa) => void]> = [
  ["another platform", "provider_row_not_ours", (row) => { row.platform = "zoom"; }],
  ["another code", "provider_row_not_ours", (row) => { row.native_meeting_id = "someone-else"; }],
  ["another bot", "provider_row_not_ours", (row) => { row.bot_container_id = `mtg-${row.id}-other`; }],
  ["created before our meeting", "provider_row_not_ours", (row) => { row.created_at = at(row.created_at, -HOUR); }],
  ["created after our meeting", "provider_row_not_ours", (row) => { row.created_at = at(row.created_at, HOUR); }],
  ["no creation time", "provider_row_unproven", (row) => { row.created_at = null as unknown as string; }],
];
for (const [name, reason, change] of NOT_OURS) {
  test(`a row that is not provably ours is never deleted: ${name} (${reason})`, async () => {
    const { m1, m2 } = await sharedCode();
    const store = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
    h.ctx.artifactStore = store;
    change(m1.vexa);
    const before = [contents(m1), contents(m2)];
    await refused(m1.id, reason);
    expect(deleteRequests()).toEqual([]);
    expect([contents(m1), contents(m2)]).toEqual(before);
    expect(store.deletes).toEqual([]);
    expect(store.objects.size).toBe(6);
  });
}

test("a row whose owner differs from the one saved at an earlier attempt is never deleted", async () => {
  const { m1, m2 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
  await h.ctx.db.update(meetings).set({ deletionSnapshot: { ids: [m1.vexa.id], users: { [m1.vexa.id]: 7 }, recordings: {} } }).where(eq(meetings.id, m1.id));
  await refused(m1.id, "provider_row_not_ours");
  expect(deleteRequests()).toEqual([]);
  expect((await recordOf(m1.id)).deletionSnapshot?.users).toEqual({ [m1.vexa.id]: 7 }); // the saved owner is kept
});

test("a missing bot id on the provider row is allowed when everything else fits", async () => {
  const { m1 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)));
  m1.vexa.bot_container_id = null;
  expect((await remove(m1.id)).status).toBe(204);
  expect(m1.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
});

test("our row already gone is success only once its recordings and objects are proven gone too", async () => {
  const { m1, m2 } = await sharedCode();
  // Attempt 1 is refused by the provider, but what it held is saved.
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)));
  m1.vexa.status = "stopping";
  expect((await remove(m1.id)).status).toBe(503);
  expect((await recordOf(m1.id)).deletionSnapshot).toEqual({ ids: [m1.vexa.id], users: { [m1.vexa.id]: 1 }, recordings: { [m1.vexa.id]: [m1.recordingId] } });
  h.vexa.retired.delete(m1.vexa.id); // the provider row disappears
  h.vexa.requests.length = 0;
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)), { ignoreDeletes: true });
  await refused(m1.id, "objects_remain");
  const store = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
  h.ctx.artifactStore = store;
  expect((await remove(m1.id)).status).toBe(204);
  expect(deleteRequests()).toEqual([]);
  expect([...store.objects].sort()).toEqual(objectsFor(m2).sort());
});

test("a delete by row id that the provider accepts without deleting is not confirmed; the retry sends it again", async () => {
  const { m1, m2 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)));
  const later = contents(m2);
  m1.vexa.retain_on_delete = true;
  await refused(m1.id, "row_not_purged");
  m1.vexa.retain_on_delete = false;
  expect((await remove(m1.id)).status).toBe(204);
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m1.vexa.id}`, `/meetings/${m1.vexa.id}`]);
  expect(contents(m2)).toEqual(later);
});

test("a recording still listed on a deleted row is sent again by row id, so the retry converges", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  m.vexa.retain_on_delete = "recording";
  await refused(m.id, "recordings_remain");
  expect(m.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
  m.vexa.retain_on_delete = false;
  expect((await remove(m.id)).status).toBe(204);
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m.platform}/${encodeURIComponent(m.native)}`, `/meetings/${m.vexa.id}`]);
  expect(m.vexa.recording).toBeUndefined();
});

test("a transcript still readable by row id is not confirmed", async () => {
  const { m1 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)));
  const original = h.ctx.vexa.getTranscriptById.bind(h.ctx.vexa);
  const kept = await original(m1.vexa.id);
  h.ctx.vexa.getTranscriptById = async () => kept;
  try {
    await refused(m1.id, "transcript_remains");
  } finally {
    h.ctx.vexa.getTranscriptById = original;
  }
  expect((await remove(m1.id)).status).toBe(204);
});

test("objects that remain after a delete by row id are not confirmed; the retry clears them without a second delete", async () => {
  const { m1, m2 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)), { ignoreDeletes: true });
  await refused(m1.id, "objects_remain");
  const store = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
  h.ctx.artifactStore = store;
  expect((await remove(m1.id)).status).toBe(204);
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m1.vexa.id}`]);
  expect([...store.objects].sort()).toEqual(objectsFor(m2).sort());
});

test("a provider error on the delete by row id releases the fence, and the retry completes", async () => {
  const { m1, m2 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)));
  const later = contents(m2);
  const original = h.ctx.vexa.deleteMeetingRow.bind(h.ctx.vexa);
  h.ctx.vexa.deleteMeetingRow = async () => { throw new VexaHttpError(500); };
  try {
    expect((await remove(m1.id)).status).toBe(503);
    expect(await recordOf(m1.id)).toMatchObject({ dispatchBlocked: false, deletionToken: null, deletionProviderAdmittedAt: null });
  } finally {
    h.ctx.vexa.deleteMeetingRow = original;
  }
  expect((await remove(m1.id)).status).toBe(204);
  expect(contents(m2)).toEqual(later);
});

for (const performed of [true, false]) {
  test(`a delete by row id that times out ${performed ? "after" : "before"} the provider ran it converges on later attempts`, async () => {
    const { m1, m2 } = await sharedCode();
    h.ctx.artifactStore = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
    const later = contents(m2);
    const original = h.ctx.vexa.deleteMeetingRow.bind(h.ctx.vexa);
    let calls = 0;
    h.ctx.vexa.deleteMeetingRow = async (id) => {
      calls++;
      if (performed) await original(id);
      throw new ApiError("provider_timeout", "Meeting capture provider timed out");
    };
    try {
      expect((await remove(m1.id)).status).toBe(503);
    } finally {
      h.ctx.vexa.deleteMeetingRow = async (id) => { calls++; return original(id); };
    }
    try {
      // Outcome unknown: the admission is kept, and the next attempt reads the provider before anything else.
      expect((await recordOf(m1.id)).deletionProviderAdmittedAt).not.toBeNull();
      const expire = () => h.ctx.db.update(meetings).set({ deletionLeaseAt: new Date(0) }).where(eq(meetings.id, m1.id));
      await expire();
      if (!performed) {
        await refused(m1.id, "row_not_purged");
        expect(calls).toBe(1);
      }
      expect((await remove(m1.id)).status).toBe(204);
      expect(calls).toBe(performed ? 1 : 2);
      expect(contents(m2)).toEqual(later);
    } finally {
      h.ctx.vexa.deleteMeetingRow = original;
    }
  });
}

test("a provider that stops answering after the delete was sent leaves the outcome open; the retry confirms it", async () => {
  const { m1 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)));
  const originalDelete = h.ctx.vexa.deleteMeetingRow.bind(h.ctx.vexa);
  const originalRead = h.ctx.vexa.getMeetingRow.bind(h.ctx.vexa);
  h.ctx.vexa.deleteMeetingRow = async (id) => {
    await originalDelete(id);
    h.ctx.vexa.getMeetingRow = async () => { throw new VexaHttpError(502); };
  };
  try {
    expect((await remove(m1.id)).ok).toBe(false);
  } finally {
    h.ctx.vexa.deleteMeetingRow = originalDelete;
    h.ctx.vexa.getMeetingRow = originalRead;
  }
  expect(await getMeetingById(h.ctx, m1.id)).not.toBeNull();
  await h.ctx.db.update(meetings).set({ deletionLeaseAt: new Date(0) }).where(eq(meetings.id, m1.id));
  expect((await remove(m1.id)).status).toBe(204);
});

test("two deletes of the same old meeting at once send one delete by row id, and both end with it gone", async () => {
  const { m1, m2 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)));
  const later = contents(m2);
  const record = await recordOf(m1.id);
  await Promise.all(["a", "b"].map((owner) => deleteMeeting({ ...h.ctx, attributedWorkerId: `delete-${owner}` }, record)));
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m1.vexa.id}`]);
  expect(await getMeetingById(h.ctx, m1.id)).toBeNull();
  expect(contents(m2)).toEqual(later);
});

test("a delete that also changed the row the code resolves to is not confirmed", async () => {
  const { m1, m2 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)));
  const original = h.ctx.vexa.deleteMeetingRow.bind(h.ctx.vexa);
  h.ctx.vexa.deleteMeetingRow = async (id) => { await original(id); await original(m2.vexa.id); };
  try {
    await refused(m1.id, "other_row_changed");
  } finally {
    h.ctx.vexa.deleteMeetingRow = original;
  }
});

test("a row id reused by a newer meeting on the same code is not deleted as the old meeting's", async () => {
  const { m1, m2 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m1)));
  // The provider's rows were recreated: M1's id now belongs to a meeting held long after M1, on the same code.
  m1.vexa.created_at = at(m1.vexa.created_at, 48 * HOUR);
  m1.vexa.bot_container_id = null;
  const before = [contents(m1), contents(m2)];
  await refused(m1.id, "provider_row_not_ours");
  expect(deleteRequests()).toEqual([]);
  expect([contents(m1), contents(m2)]).toEqual(before);
});

for (const [name, change] of [
  ["created long after our meeting", (row: Vexa) => { row.created_at = at(row.created_at, 48 * HOUR); }],
  ["joined by another bot", (row: Vexa) => { row.bot_container_id = `mtg-${row.id}-other`; }],
] as const) {
  test(`a reused row id is refused even when the code resolves to it: ${name}`, async () => {
    const m = await completed();
    const store = new FakeStore(new Set(objectsFor(m)));
    h.ctx.artifactStore = store;
    change(m.vexa);
    const before = contents(m);
    await refused(m.id, "provider_row_not_ours");
    expect(deleteRequests()).toEqual([]);
    expect(contents(m)).toEqual(before);
    expect(store.deletes).toEqual([]);
  });
}

test("a provider row gone before any attempt saved its owner is not confirmed, and no object is touched", async () => {
  const m = await completed();
  const store = new FakeStore(new Set(objectsFor(m)));
  h.ctx.artifactStore = store;
  h.vexa.meetings.delete(`${m.platform}/${m.native}`);
  await refused(m.id, "provider_owner_unknown");
  await refused(m.id, "provider_owner_unknown"); // the same answer every time
  expect(deleteRequests()).toEqual([]);
  expect(store.deletes).toEqual([]);
});

test("an old meeting whose own row is already purged deletes cleanly while a later meeting holds its code (F1)", async () => {
  const room = `Shared${++n}`;
  const m1 = await completed(room);
  await h.ctx.vexa.deleteMeeting(m1.platform, m1.native); // M1's row is purged while the code still resolves to it
  const m2 = await completed(room);
  // Vexa's own purge already removed M1's recording objects (only signal/attributed tapes are ptx's to clear).
  const store = new FakeStore(new Set([...objectsFor(m1).filter((k) => !k.startsWith("recordings/")), ...objectsFor(m2)]));
  h.ctx.artifactStore = store;
  const sent = deleteRequests().length;
  expect((await h.api(`/v1/meetings/${m1.id}`, { method: "DELETE" })).status).toBe(204);
  expect(deleteRequests().length).toBe(sent); // nothing left to delete by code, so nothing was sent
  expect(await getMeetingById(h.ctx, m1.id)).toBeNull();
  expect([...store.objects].sort()).toEqual(objectsFor(m2).sort()); // only M1's objects went
  expect(m2.vexa.data?.artifact_deletion).toBeUndefined();
  expect(m2.vexa.segments.length).toBeGreaterThan(0);
});

test("a meeting that reached Vexa but has no recorded Vexa row never deletes by code or touches objects (F1)", async () => {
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

// ---- A meeting whose start ended before ptx recorded a provider row. ----

/** Undo what the start recorded, as when the provider made the row but its answer never reached us. */
async function unrecorded(m: { id: string }, change: Partial<typeof meetings.$inferInsert> = {}) {
  await h.ctx.db.update(meetings).set({ vexaPlatform: null, vexaMeetingId: null, vexaBotId: null, status: "failed", ...change }).where(eq(meetings.id, m.id));
}
const listRequests = () => h.vexa.requests.filter((r) => r.method === "GET" && r.path === "/meetings");
/** A meeting that never reached the provider: failed right after it was queued. */
async function neverStarted(room = `Never${++n}`) {
  const id = `mtg_never${n}`;
  const projectId = (await h.ctx.db.select({ id: projects.id }).from(projects))[0]!.id;
  await h.ctx.db.insert(meetings).values({
    id, projectId, platform: "jitsi", status: "failed", meetingUrl: `https://jitsi.local/${room}`, vexaNativeMeetingId: `${room}@jitsi.local`, endedAt: new Date(),
  });
  return id;
}

test("a provider row that was never recorded is found by the delete, purged and verified", async () => {
  const m = await completed();
  const store = new FakeStore(new Set(objectsFor(m)));
  h.ctx.artifactStore = store;
  await unrecorded(m);
  expect((await remove(m.id)).status).toBe(204);
  expect(m.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
  expect(m.vexa.recording).toBeUndefined();
  expect([...store.objects]).toEqual([]);
  expect(await getMeetingById(h.ctx, m.id)).toBeNull();
});

test("a found row is recorded, so a refused delete continues with it", async () => {
  const m = await completed();
  await unrecorded(m);
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)), { failList: true });
  await refused(m.id, "object_store_unavailable");
  expect(await recordOf(m.id)).toMatchObject({ vexaPlatform: "jitsi", deletionSnapshot: { ids: [m.vexa.id], users: { [m.vexa.id]: 1 }, recordings: { [m.vexa.id]: [m.recordingId] } } });
  const store = new FakeStore(new Set(objectsFor(m)));
  h.ctx.artifactStore = store;
  expect((await remove(m.id)).status).toBe(204);
  expect([...store.objects]).toEqual([]);
});

test("every unrecorded row of one meeting is purged, by row id", async () => {
  const { m1, m2 } = await sharedCode();
  const store = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
  h.ctx.artifactStore = store;
  await h.ctx.db.delete(meetings).where(eq(meetings.id, m1.id));
  await unrecorded(m2);
  expect((await remove(m2.id)).status).toBe(204);
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m1.vexa.id}`, `/meetings/${m2.vexa.id}`]);
  expect([...store.objects]).toEqual([]);
});

test("a bot still running on an unrecorded row is stopped first; the retry then purges it", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  await unrecorded(m);
  m.vexa.status = "active";
  expect((await remove(m.id)).status).toBe(503);
  expect(m.vexa.status as string).toBe("stopping");
  m.vexa.status = "completed";
  expect((await remove(m.id)).status).toBe(204);
  expect(m.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
});

test("a meeting that never reached the provider deletes after one look at the provider's list, and sends no delete", async () => {
  const id = await neverStarted();
  const { artifactStore: _none, ...rest } = h.ctx; // needs no object store either
  await deleteMeeting(rest, (await getMeetingById(h.ctx, id))!);
  expect(await getMeetingById(h.ctx, id)).toBeNull();
  expect(listRequests().length).toBe(1);
  expect(deleteRequests()).toEqual([]);
});

test("a provider that cannot be searched keeps the meeting for a retry", async () => {
  const id = await neverStarted();
  const original = h.ctx.vexa.listMeetings.bind(h.ctx.vexa);
  h.ctx.vexa.listMeetings = async () => { throw new VexaHttpError(502); };
  try {
    expect((await remove(id)).status).toBe(503);
    expect(await recordOf(id)).toMatchObject({ dispatchBlocked: false, deletionToken: null });
  } finally {
    h.ctx.vexa.listMeetings = original;
  }
  expect((await remove(id)).status).toBe(204);
});

test("rows of other meetings on the same code are left alone: one recorded for another meeting, one from long before", async () => {
  const room = `Never${++n}`;
  const recorded = await completed(room);
  const old = await completed(room);
  old.vexa.created_at = at(old.vexa.created_at, -HOUR);
  await h.ctx.db.delete(meetings).where(eq(meetings.id, old.id));
  const before = [contents(recorded), contents(old)];
  const id = await neverStarted(room);
  expect((await remove(id)).status).toBe(204);
  expect(deleteRequests()).toEqual([]);
  expect([contents(recorded), contents(old)]).toEqual(before);
});

test("a row that fits two meetings without a recorded row is not deleted; one that captured nothing does not hold them up", async () => {
  const { m1, m2 } = await sharedCode();
  h.ctx.artifactStore = new FakeStore(new Set([...objectsFor(m1), ...objectsFor(m2)]));
  h.vexa.meetings.delete(`${m2.platform}/${m2.native}`);
  await unrecorded(m1);
  await unrecorded(m2);
  const before = contents(m1);
  await refused(m1.id, "provider_row_unproven");
  await refused(m2.id, "provider_row_unproven");
  expect(contents(m1)).toEqual(before);
  Object.assign(m1.vexa, { status: "failed", start_time: null, segments: [], recording: undefined });
  expect((await remove(m1.id)).status).toBe(204);
  expect(deleteRequests()).toEqual([]);
  // Only M2 is left to fit that row now, so its delete takes the row with it.
  expect((await remove(m2.id)).status).toBe(204);
  expect(m1.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
});

test("an unrecorded row is found behind more than a page of newer rows, also when a row finishes between pages", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  await unrecorded(m);
  const newer = (id: number, status: "completed" | "active") => h.vexa.retired.set(id, {
    ...structuredClone(m.vexa), id, native_meeting_id: `other-${id}`, constructed_meeting_url: `https://jitsi.local/other-${id}`,
    status, start_time: null, created_at: at(m.vexa.created_at, HOUR + id),
  });
  // 100 rows are ahead of ours, the first in progress: our row opens page 2 unless that one finishes meanwhile.
  for (let i = 0; i < 100; i++) newer(900_000 + i, i ? "completed" : "active");
  const original = h.ctx.vexa.listMeetings.bind(h.ctx.vexa);
  h.ctx.vexa.listMeetings = async (opts) => {
    const page = await original(opts);
    if (opts.offset === 0) Object.assign(h.vexa.retired.get(900_000)!, { status: "completed", created_at: at(m.vexa.created_at, -2 * HOUR) });
    return page;
  };
  try {
    expect((await remove(m.id)).status).toBe(204);
  } finally {
    h.ctx.vexa.listMeetings = original;
    for (let i = 0; i < 100; i++) h.vexa.retired.delete(900_000 + i);
  }
  expect(m.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
});

test("a link that names no code is matched by the exact URL we sent", async () => {
  const m = await completed();
  h.ctx.artifactStore = new FakeStore(new Set(objectsFor(m)));
  await unrecorded(m, { vexaNativeMeetingId: null });
  expect((await remove(m.id)).status).toBe(204);
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${m.vexa.id}`]);
  expect(m.vexa.data?.artifact_deletion).toMatchObject({ state: "completed" });
});

test("a start that waited behind a delete of the same meeting makes no bot", async () => {
  const id = await neverStarted();
  await h.ctx.db.update(meetings).set({ status: "queued", endedAt: null }).where(eq(meetings.id, id));
  // A queued meeting whose row an unfinished delete already found is not started either.
  await h.ctx.db.update(meetings).set({ vexaPlatform: "jitsi" }).where(eq(meetings.id, id));
  await handleMeetingStart(h.ctx, id);
  await h.ctx.db.update(meetings).set({ vexaPlatform: null }).where(eq(meetings.id, id));
  const row = await recordOf(id);
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = withVexaCodeLock(h.ctx, "jitsi", meetingLockCodes(row), "try", async () => { holding.resolve(); await release.promise; });
  await holding.promise;
  const start = handleMeetingStart(h.ctx, id);
  await h.waitFor(async () => (await h.ctx.db.execute(sql`select 1 from pg_locks where locktype = 'advisory' and not granted`)).length > 0);
  await h.ctx.db.delete(meetings).where(eq(meetings.id, id));
  release.resolve();
  await Promise.all([held, start]);
  expect(h.vexa.requests.filter((r) => r.method === "POST" && r.path === "/bots")).toEqual([]);
});

test("a meeting stopped while its bot was being made still records the provider row", async () => {
  const id = await neverStarted();
  await h.ctx.db.update(meetings).set({ status: "queued", endedAt: null }).where(eq(meetings.id, id));
  const original = h.ctx.vexa.createBot.bind(h.ctx.vexa);
  h.ctx.vexa.createBot = async (body) => {
    const created = await original(body);
    await h.ctx.db.update(meetings).set({ status: "cancelled", endedAt: new Date() }).where(eq(meetings.id, id));
    return created;
  };
  try {
    await handleMeetingStart(h.ctx, id);
  } finally {
    h.ctx.vexa.createBot = original;
  }
  const made = [...h.vexa.meetings.values()].find((row) => row.native_meeting_id === (`Never${n}@jitsi.local`))!;
  expect(await recordOf(id)).toMatchObject({ status: "cancelled", vexaPlatform: "jitsi", vexaBotId: made.bot_container_id });
  expect(made.status).toBe("stopping");
});

test("a delete is refused while a bot start for the same code is in flight, and a retry then deletes only the older row (R1)", async () => {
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
  // The start has landed: the code now names the newer meeting's row, so ours is deleted by its own id.
  await deleteMeeting(h.ctx, (await getMeetingById(h.ctx, a.id))!);
  expect(await getMeetingById(h.ctx, a.id)).toBeNull();
  expect(deleteRequests().map((r) => r.path)).toEqual([`/meetings/${a.vexa.id}`]);
  const newer = h.vexa.meetings.get(`${a.platform}/${a.native}`)!;
  expect(newer.id).toBe(newerId);
  expect(newer.status).toBe("requested");
  expect(newer.data?.artifact_deletion).toBeUndefined();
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
