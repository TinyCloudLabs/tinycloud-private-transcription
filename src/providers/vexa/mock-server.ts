/**
 * Mock Vexa API gateway for tests and local dev. Implements the subset of Vexa's public API we
 * use, mirroring Vexa's public shapes (epoch or meeting-relative segment timing, turn:N:x
 * segment ids, `data.completion_reason`, `{running,running_bots,count}` bot status, 409 on deleting a
 * bot-lifecycle row), plus `/_mock/*` control endpoints so tests can drive the meeting lifecycle.
 * Control segments retain their supplied timing convention, exactly as meeting-api does, while the
 * mock fills the corresponding absolute timestamps.
 *
 * Meeting routes follow meeting-api at the pinned commit a4be1f020264 (paths under
 * core/meetings/services/meeting-api/src/meeting_api/), which the gateway passes through unchanged:
 * - reads and deletes are scoped to the API key's user: collector/adapters.py 468-495, 1581-1655;
 * - DELETE /meetings/{id} answers 204 with no body, 404 or 409: collector/app.py 586-666;
 * - DELETE /meetings/{platform}/{native id} runs the same delete on the newest owned row, 200: collector/app.py 795-826;
 * - GET /transcripts/by-id/{id} answers 404 once that row's artifacts are deleted: collector/app.py 143-165, adapters.py 496-530.
 */
import { Hono } from "hono";
import type {
  VexaMeetingCreate,
  VexaMeetingResponse,
  VexaMeetingStatus,
  VexaTranscriptionSegment,
  VexaCompletionReason,
} from "./types.ts";
import type { AttributedManifest } from "../transcription/attributed.ts";

interface MockMeeting extends VexaMeetingResponse {
  segments: VexaTranscriptionSegment[];
  bot_name?: string;
  language?: string;
  meeting_url?: string;
  transcribe_enabled?: boolean;
  automatic_leave?: VexaMeetingCreate["automatic_leave"];
  recording_enabled?: boolean;
  recording?: { bytes: Uint8Array; contentType: string };
  /** Test-only: forces GET /transcripts to 404 while the meeting row and recording remain. */
  transcript_missing?: boolean;
  attributed_audio_manifest?: AttributedManifest;
  attributed_audio?: Map<string, Uint8Array>;
  /** Deletable via DELETE /meetings (real Vexa: idle/scheduled rows only). */
  planned?: boolean;
  /**
   * Test-only: DELETE is accepted but keeps data. `true` keeps everything (a provider that did not purge);
   * `"recording"` marks the row deleted and keeps its recording, which Vexa does when the recording list
   * changed while it was deleting (collector/adapters.py 1648-1720).
   */
  retain_on_delete?: boolean | "recording";
}

/** The user behind the API key. Vexa answers only for this user's rows. */
const API_USER = 1;
const isPurged = (m: MockMeeting) => m.data?.artifact_deletion?.state === "completed";
const isTerminal = (m: MockMeeting) => ["completed", "failed"].includes(m.status);

export interface MockVexaOptions {
  apiKey?: string;
  /** The user's max_concurrent_bots: POST /bots answers 429 at the cap, like meeting-api (TC-902). */
  maxConcurrentBots?: number;
  /** Overrides the container name Vexa reports (a name that embeds meeting text, for the privacy test). */
  botContainerName?: (nativeId: string, rowId: number) => string;
}

export function createMockVexa(opts: MockVexaOptions = {}) {
  const apiKey = opts.apiKey ?? "vxa_mock";
  /** The newest row per code, which is what Vexa's code-addressed routes resolve. */
  const meetings = new Map<string, MockMeeting>();
  /** Older rows whose code was reused: still readable and deletable by row id. */
  const retired = new Map<number, MockMeeting>();
  const allRows = () => [...meetings.values(), ...retired.values()];
  const ownedRows = () => allRows().filter((m) => m.user_id === API_USER);
  const ownedRow = (id: string) => ownedRows().find((m) => m.id === Number(id));
  /** The newest owned row for a code: what every code-addressed route resolves (collector/adapters.py 468-486). */
  const resolveCode = (platform: string, native: string) =>
    ownedRows().filter((m) => m.platform === platform && m.native_meeting_id === native).sort((a, b) => b.id - a.id)[0];
  const requests: { method: string; path: string; body?: unknown }[] = [];
  let nextId = 1;
  const key = (p: string, n: string) => `${p}/${n}`;
  const now = () => new Date().toISOString();

  const app = new Hono();

  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/_mock")) return next();
    const k = c.req.header("X-API-Key");
    if (!k) return c.json({ detail: "Missing API key" }, 401);
    if (k !== apiKey) return c.json({ detail: "Invalid API key" }, 401);
    // POST /bots is recorded by its handler after parsing so tests can assert the exact create
    // payload rather than inferring it from the mock's derived meeting state.
    if (c.req.method !== "POST" || c.req.path !== "/bots") requests.push({ method: c.req.method, path: c.req.path });
    return next();
  });

  app.post("/bots", async (c) => {
    const body = (await c.req.json()) as VexaMeetingCreate;
    requests.push({ method: c.req.method, path: c.req.path, body });
    if (!body.platform) return c.json({ detail: "platform required" }, 422);
    // Vexa parses meeting_url when native_meeting_id is missing; emulate for teams.
    const nativeId =
      body.native_meeting_id ?? (body.meeting_url ? `parsed-${Buffer.from(body.meeting_url).toString("hex").slice(0, 12)}` : null);
    if (!nativeId) return c.json({ detail: "native_meeting_id or meeting_url required" }, 422);
    const k = key(body.platform, nativeId);
    const existing = meetings.get(k);
    if (existing && existing.user_id === API_USER && !isTerminal(existing)) {
      return c.json({ detail: "Bot already exists for this meeting" }, 409);
    }
    // Counts a leaving (stopping) bot too: PTX must not assume Vexa freed a slot when PTX did.
    const live = [...meetings.values()].filter((x) => ["requested", "joining", "awaiting_admission", "active", "stopping"].includes(x.status)).length;
    if (opts.maxConcurrentBots !== undefined && live >= opts.maxConcurrentBots) {
      return c.json({ detail: `User has reached the maximum concurrent bot limit (${opts.maxConcurrentBots}).` }, 429);
    }
    const id = nextId++;
    // A terminal row stays in Vexa when its code is reused: the new meeting is a NEW row, and the code
    // (platform + native id) resolves to the newest one. Row-id reads still reach the old row.
    if (existing) retired.set(existing.id, existing);
    const m: MockMeeting = {
      id,
      user_id: API_USER,
      platform: body.platform,
      native_meeting_id: nativeId,
      constructed_meeting_url: body.meeting_url ?? null,
      status: "requested",
      // Vexa's container name embeds the row id (`mtg-<id>-<suffix>`), which ptx reads it back from.
      bot_container_id: opts.botContainerName?.(nativeId, id) ?? `mtg-${id}-bot`,
      start_time: null,
      end_time: null,
      completion_reason: null,
      failure_stage: null,
      data: body.attributed_audio_enabled && body.platform === "google_meet"
        ? { attributed_audio_capability: { requested_version: 1, status: "pending" } } : {},
      created_at: now(),
      updated_at: now(),
      segments: [],
      bot_name: body.bot_name,
      language: body.language,
      meeting_url: body.meeting_url,
      transcribe_enabled: body.transcribe_enabled,
      recording_enabled: body.recording_enabled,
      attributed_audio_manifest: undefined,
      automatic_leave: body.automatic_leave,
    };
    meetings.set(k, m);
    return c.json(strip(m), 201);
  });

  app.get("/bots/status", (c) => {
    const running = [...meetings.values()]
      .filter((m) => ["requested", "joining", "awaiting_admission", "active", "stopping"].includes(m.status))
      .map(strip);
    return c.json({ running, running_bots: running, count: running.length });
  });

  // Rows still in progress first, then newest event first (collector/adapters.py 560-640); the list drops
  // the heavy keys and the deletion marker from `data` (collector/projection.py 55-67).
  app.get("/meetings", (c) => {
    const platform = c.req.query("platform");
    const offset = Number(c.req.query("offset") ?? 0);
    const event = (m: MockMeeting) => Date.parse(m.start_time ?? m.created_at);
    const rows = ownedRows().filter((m) => !platform || m.platform === platform)
      .sort((a, b) => Number(isTerminal(a)) - Number(isTerminal(b)) || event(b) - event(a) || b.id - a.id);
    return c.json({
      meetings: rows.slice(offset, offset + Number(c.req.query("limit") ?? 50)).map((m) => {
        const { artifact_deletion: _d, ...data } = m.data ?? {};
        return { ...strip(m), shared: false, data };
      }),
    });
  });

  app.get("/meetings/:id/attributed-audio", (c) => {
    const m = allRows().find((meeting) => meeting.id === Number(c.req.param("id")));
    return m?.attributed_audio_manifest ? c.json(m.attributed_audio_manifest) : c.json({ detail: "Attributed audio not found" }, 404);
  });
  app.get("/meetings/:id/attributed-audio/ranges/:sequence", (c) => {
    const m = allRows().find((meeting) => meeting.id === Number(c.req.param("id")));
    const path = c.req.path;
    const bytes = m?.attributed_audio?.get(path);
    return bytes ? new Response(bytes as unknown as ArrayBuffer, { headers: { "content-type": "application/octet-stream" } }) : c.json({ detail: "range not found" }, 404);
  });

  const transcriptOf = (m: MockMeeting) => ({
    id: m.id,
    platform: m.platform,
    native_meeting_id: m.native_meeting_id,
    constructed_meeting_url: m.constructed_meeting_url,
    status: m.status,
    start_time: m.start_time,
    end_time: m.end_time,
    notes: null,
    data: { ...m.data, completion_reason: m.completion_reason, failure_stage: m.failure_stage },
    segments: m.segments,
  });
  // Registered before the code route, as in Vexa, so `by-id` is not read as a platform.
  app.get("/transcripts/by-id/:id", (c) => {
    const m = ownedRow(c.req.param("id"));
    if (!m || m.transcript_missing || isPurged(m)) return c.json({ detail: `Meeting ${c.req.param("id")} not found` }, 404);
    return c.json(transcriptOf(m));
  });
  app.get("/transcripts/:platform/:native_meeting_id", (c) => {
    const platform = c.req.param("platform");
    const native = c.req.param("native_meeting_id");
    const m = resolveCode(platform, native);
    if (!m || m.transcript_missing || isPurged(m)) return c.json({ detail: `Meeting not found for platform ${platform} and ID ${native}` }, 404);
    return c.json(transcriptOf(m));
  });

  const recordingsOf = (m: MockMeeting) => m.recording ? [{ id: m.id * 1000, meeting_id: m.id, media_files: [{ id: m.id * 1000 + 1, type: "audio" }] }] : [];
  // Paged like Vexa (default 50, max 200, newest first) with its meeting_id filter.
  app.get("/recordings", (c) => {
    const limit = Math.min(Number(c.req.query("limit") ?? 50), 200);
    const offset = Number(c.req.query("offset") ?? 0);
    const meetingId = c.req.query("meeting_id");
    const all = ownedRows().flatMap(recordingsOf)
      .filter((r) => meetingId === undefined || r.meeting_id === Number(meetingId))
      .sort((a, b) => b.id - a.id);
    const page = all.slice(offset, offset + limit);
    return c.json({ recordings: page, total: all.length, limit, offset, has_more: offset + page.length < all.length });
  });
  app.get("/recordings/:id/master", (c) => {
    const m = allRows().find((meeting) => meeting.id * 1000 === Number(c.req.param("id")));
    return m?.recording ? c.json({ raw_url: `/recordings/${m.id * 1000}/raw` }) : c.json({ detail: "Recording not found" }, 404);
  });
  app.get("/recordings/:id/raw", (c) => {
    const m = allRows().find((meeting) => meeting.id * 1000 === Number(c.req.param("id")));
    return m?.recording ? new Response(m.recording.bytes as unknown as ArrayBuffer, { headers: { "content-type": m.recording.contentType } }) : c.json({ detail: "Recording not found" }, 404);
  });

  app.delete("/bots/:platform/:native_meeting_id", (c) => {
    const m = resolveCode(c.req.param("platform"), c.req.param("native_meeting_id"));
    if (!m || isTerminal(m)) return c.json({ detail: "No active meeting for this bot" }, 404);
    m.status = "stopping";
    m.updated_at = now();
    return c.json({ status: "stopping", meeting_id: m.id, native_meeting_id: m.native_meeting_id });
  });

  // Mirrors the pinned meeting-api (upstream #1293): a PLANNED (idle/scheduled) row is removed; a
  // terminal (completed/failed) row has its recording, attributed audio and transcript purged and
  // is kept as a tombstone (`data.artifact_deletion.state = "completed"`), idempotently; any other
  // row the bot lifecycle still owns answers 409. `/_mock/*` can flip `planned` to exercise the
  // planned path, and `retain_on_delete` simulates a provider that accepts the delete but keeps data.
  // Both routes run the same delete; they differ in how the row is addressed and in the answer.
  const deleteRow = (m: MockMeeting): { kind: "plan" } | { kind: "artifacts"; objects: number } | null => {
    if (m.planned) {
      for (const [k, row] of meetings) if (row === m) meetings.delete(k);
      retired.delete(m.id);
      return { kind: "plan" };
    }
    if (!isTerminal(m)) return null;
    let objects = 0;
    if (m.retain_on_delete !== true) {
      m.segments = [];
      if (m.retain_on_delete !== "recording") {
        objects = (m.recording ? 1 : 0) + (m.attributed_audio?.size ?? 0);
        m.recording = undefined;
      }
      m.attributed_audio = undefined;
      m.attributed_audio_manifest = undefined;
      m.data = { ...m.data, artifact_deletion: { state: "completed", scope: "primary_transcript_and_recording_storage" } };
    }
    return { kind: "artifacts", objects };
  };
  const NOT_TERMINAL = { detail: "Meeting artifacts can only be deleted after the lifecycle is terminal" };
  app.delete("/meetings/:platform/:native_meeting_id", (c) => {
    const m = resolveCode(c.req.param("platform"), c.req.param("native_meeting_id"));
    if (!m) return c.json({ detail: `Meeting not found for platform ${c.req.param("platform")} and ID ${c.req.param("native_meeting_id")}` }, 404);
    const deleted = deleteRow(m);
    if (!deleted) return c.json(NOT_TERMINAL, 409);
    return c.json({
      status: "deleted", id: m.id, platform: m.platform, native_meeting_id: m.native_meeting_id,
      ...(deleted.kind === "artifacts" ? {
        deleted: "completed_meeting_artifacts", objects_deleted: deleted.objects, backup_residuals: "expire_under_deployment_retention_policy",
      } : {}),
    });
  });
  app.delete("/meetings/:id", (c) => {
    const m = ownedRow(c.req.param("id"));
    if (!m) return c.json({ detail: "Meeting not found" }, 404);
    return deleteRow(m) ? c.body(null, 204) : c.json(NOT_TERMINAL, 409);
  });

  // Row-id read: the owner's row with its `data`, and `shared: false` because the caller owns it
  // (collector/app.py 349-373, adapters.py 654-680).
  app.get("/meetings/:id", (c) => {
    const m = ownedRow(c.req.param("id"));
    return m ? c.json({ ...strip(m), shared: false }) : c.json({ detail: "Meeting not found" }, 404);
  });

  // ---- test control ----
  app.post("/_mock/meetings/:platform/:native_meeting_id", async (c) => {
    const m = meetings.get(key(c.req.param("platform"), c.req.param("native_meeting_id")));
    if (!m) return c.json({ detail: "not found" }, 404);
    const body = (await c.req.json()) as {
      status?: VexaMeetingStatus;
      segments?: VexaTranscriptionSegment[];
      append_segments?: VexaTranscriptionSegment[];
      completion_reason?: VexaCompletionReason | null;
      failure_stage?: MockMeeting["failure_stage"];
      recording_base64?: string;
      recording_content_type?: string;
      transcript_missing?: boolean;
      planned?: boolean;
      retain_on_delete?: MockMeeting["retain_on_delete"];
      user_id?: number;
      start_time?: string | null;
      end_time?: string | null;
      attributed_audio_manifest?: AttributedManifest;
      attributed_audio_base64?: Record<string, string>;
      attributed_audio_capability?: { requested_version: 1; supported_version: 1; status: "supported" };
      escalation_reason?: string;
    };
    if (body.recording_base64 !== undefined) m.recording = { bytes: new Uint8Array(Buffer.from(body.recording_base64, "base64")), contentType: body.recording_content_type ?? "audio/wav" };
    if (body.transcript_missing !== undefined) m.transcript_missing = body.transcript_missing;
    if (body.status) {
      m.status = body.status;
      if (["active", "completed"].includes(body.status) && !m.start_time) m.start_time = now();
      if (["completed", "failed"].includes(body.status)) m.end_time = now();
    }
    if (body.segments || body.append_segments) {
      if (!m.start_time) m.start_time = now();
      const originSec = Date.parse(m.start_time) / 1000;
      const toReal = (seg: VexaTranscriptionSegment, i: number): VexaTranscriptionSegment => {
        const epoch = seg.start >= 1e9;
        const absoluteStart = epoch ? seg.start : originSec + seg.start;
        const absoluteEnd = epoch ? seg.end : originSec + seg.end;
        return {
          ...seg,
          segment_id: seg.segment_id ?? `turn:${i}:0`,
          absolute_start_time: seg.absolute_start_time ?? new Date(absoluteStart * 1000).toISOString(),
          absolute_end_time: seg.absolute_end_time ?? new Date(absoluteEnd * 1000).toISOString(),
        };
      };
      if (body.segments) m.segments = body.segments.map(toReal);
      if (body.append_segments) m.segments.push(...body.append_segments.map((s, i) => toReal(s, m.segments.length + i)));
    }
    if (body.completion_reason !== undefined) m.completion_reason = body.completion_reason;
    if (body.failure_stage !== undefined) m.failure_stage = body.failure_stage;
    if (body.planned !== undefined) m.planned = body.planned;
    if (body.retain_on_delete !== undefined) m.retain_on_delete = body.retain_on_delete;
    if (body.user_id !== undefined) m.user_id = body.user_id;
    if (body.start_time !== undefined) m.start_time = body.start_time;
    if (body.end_time !== undefined) m.end_time = body.end_time;
    if (body.attributed_audio_manifest !== undefined) m.attributed_audio_manifest = body.attributed_audio_manifest;
    if (body.attributed_audio_capability !== undefined) m.data = { ...m.data, attributed_audio_capability: body.attributed_audio_capability };
    if (body.escalation_reason !== undefined) m.data = { ...m.data, escalation_reason: body.escalation_reason };
    if (body.attributed_audio_base64 !== undefined) {
      m.attributed_audio = new Map(Object.entries(body.attributed_audio_base64).map(([path, data]) => [path, new Uint8Array(Buffer.from(data, "base64"))]));
    }
    m.updated_at = now();
    return c.json(strip(m));
  });
  app.get("/_mock/meetings/:platform/:native_meeting_id", (c) => {
    const m = meetings.get(key(c.req.param("platform"), c.req.param("native_meeting_id")));
    return m ? c.json(m) : c.json({ detail: "not found" }, 404);
  });
  app.get("/_mock/requests", (c) => c.json(requests));
  app.post("/_mock/reset", (c) => {
    meetings.clear();
    retired.clear();
    requests.length = 0;
    return c.json({ ok: true });
  });

  return { app, meetings, retired, requests, apiKey };
}

function strip(m: { segments?: unknown; bot_name?: unknown; language?: unknown; meeting_url?: unknown; automatic_leave?: unknown; planned?: unknown; retain_on_delete?: unknown } & VexaMeetingResponse): VexaMeetingResponse {
  const { segments: _s, bot_name: _b, language: _l, meeting_url: _u, automatic_leave: _a, planned: _p, retain_on_delete: _r, ...rest } = m;
  return rest;
}

/** Start the mock on a port; returns the server + a control helper. */
export function startMockVexa(port = 0, opts: MockVexaOptions = {}) {
  const mock = createMockVexa(opts);
  const server = Bun.serve({ port, fetch: mock.app.fetch });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  return {
    ...mock,
    server,
    baseUrl,
    async control(platform: string, nativeMeetingId: string, body: Record<string, unknown>) {
      const r = await fetch(`${baseUrl}/_mock/meetings/${platform}/${encodeURIComponent(nativeMeetingId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`mock control failed: ${r.status} ${await r.text()}`);
      return r.json();
    },
    stop: () => server.stop(true),
  };
}

if (import.meta.main) {
  const port = Number(process.env.MOCK_VEXA_PORT ?? 18056);
  const m = startMockVexa(port, { apiKey: process.env.VEXA_API_KEY || "vxa_mock" });
  console.log(`mock vexa listening on ${m.baseUrl} (X-API-Key: ${m.apiKey})`);
}
