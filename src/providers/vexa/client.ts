import { open } from "node:fs/promises";
import { ApiError } from "../../domain/errors.ts";
import type {
  VexaMeetingCreate,
  VexaMeetingResponse,
  VexaTranscriptionResponse,
  VexaBotStatusResponse,
  VexaRecording,
  VexaRecordingsResponse,
  VexaRecordingMasterResponse,
  VexaStopBotResponse,
  VexaDeleteMeetingResponse,
  VexaAttributedAudioManifest,
} from "./types.ts";

/** Vexa's maximum /recordings page size. */
const RECORDINGS_PAGE_LIMIT = 200;

export interface VexaClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Thrown for any non-2xx from Vexa. Provider paths and bodies are deliberately never retained. */
export class VexaHttpError extends Error {
  constructor(readonly status: number) {
    super(`Vexa request failed with HTTP ${status}`);
  }
  get notFound() {
    return this.status === 404;
  }
  /** Vexa v0.12 refuses to delete rows the bot lifecycle owns ("Meeting is no longer planned"). */
  get conflict() {
    return this.status === 409;
  }
}

export class VexaClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: VexaClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  private async raw(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          "X-API-Key": this.apiKey,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timeout = e instanceof Error && e.name === "TimeoutError";
      throw new ApiError(
        timeout ? "provider_timeout" : "provider_unavailable",
        timeout ? "Meeting capture provider timed out" : "Meeting capture provider is unavailable",
      );
    }
    if (!res.ok) {
      // Error pages regularly echo meeting URLs, native IDs, and authorization failures. Do not
      // place any provider-controlled response or request identity on an Error object/stack.
      await res.body?.cancel().catch(() => {});
      throw new VexaHttpError(res.status);
    }
    return res;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, path, body);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  createBot(body: VexaMeetingCreate) {
    return this.request<VexaMeetingResponse>("POST", "/bots", body);
  }

  getTranscript(platform: string, nativeMeetingId: string) {
    return this.request<VexaTranscriptionResponse>(
      "GET",
      `/transcripts/${encodeURIComponent(platform)}/${encodeURIComponent(nativeMeetingId)}`,
    );
  }

  /** GET /transcripts/by-id/{row id} → exactly that row's transcript; 404 once the row is gone or its artifacts are deleted. */
  getTranscriptById(meetingId: number) {
    if (!Number.isSafeInteger(meetingId) || meetingId <= 0) throw new ApiError("transcription_failed", "Invalid Vexa meeting identifier");
    return this.request<VexaTranscriptionResponse>("GET", `/transcripts/by-id/${meetingId}`);
  }

  /** Contract endpoint. Range URLs are deliberately resolved only by this authenticated client. */
  getAttributedAudio(meetingId: number) {
    if (!Number.isSafeInteger(meetingId) || meetingId <= 0) throw new ApiError("transcription_failed", "Invalid Vexa meeting identifier");
    return this.request<VexaAttributedAudioManifest>("GET", `/meetings/${meetingId}/attributed-audio`);
  }

  /** DELETE /bots/{p}/{id} → {status:"stopping", meeting_id, native_meeting_id}; 404 once no bot is active. */
  stopBot(platform: string, nativeMeetingId: string) {
    return this.request<VexaStopBotResponse>(
      "DELETE",
      `/bots/${encodeURIComponent(platform)}/${encodeURIComponent(nativeMeetingId)}`,
    );
  }

  /**
   * DELETE /meetings/{p}/{id}. A PLANNED (idle/scheduled) row is removed; a terminal (completed/failed)
   * row has its recordings, attributed audio and transcript purged and stays as a content-free
   * tombstone (meeting-api, upstream #1293); a row the bot lifecycle still owns answers 409 (retry
   * once it is terminal). The 200 receipt is not proof: callers verify with `getMeetingRow` and
   * `listRecordings` before treating the provider copy as gone.
   */
  deleteMeeting(platform: string, nativeMeetingId: string) {
    return this.request<VexaDeleteMeetingResponse>(
      "DELETE",
      `/meetings/${encodeURIComponent(platform)}/${encodeURIComponent(nativeMeetingId)}`,
    );
  }

  /** DELETE /meetings/{row id} → 204. The same delete as `deleteMeeting`, for exactly this row, whatever its code resolves to. */
  deleteMeetingRow(meetingId: number) {
    if (!Number.isSafeInteger(meetingId) || meetingId <= 0) throw new ApiError("transcription_failed", "Invalid Vexa meeting identifier");
    return this.request<void>("DELETE", `/meetings/${meetingId}`);
  }

  /** GET /meetings/{row id} → the owner's row with its `data` (carries `artifact_deletion` once purged); 404 once the row is gone. */
  getMeetingRow(meetingId: number) {
    if (!Number.isSafeInteger(meetingId) || meetingId <= 0) throw new ApiError("transcription_failed", "Invalid Vexa meeting identifier");
    return this.request<VexaMeetingResponse>("GET", `/meetings/${meetingId}`);
  }

  /**
   * GET /meetings → one page (at most 100) of our user's rows on a platform: rows in progress first, then newest
   * first. The answer has no `has_more`: a page shorter than `limit` is the last one.
   */
  listMeetings(opts: { platform: string; limit: number; offset: number }) {
    const query = new URLSearchParams({ platform: opts.platform, limit: String(opts.limit), offset: String(opts.offset) });
    return this.request<{ meetings: VexaMeetingResponse[] }>("GET", `/meetings?${query}`);
  }

  botStatus() {
    return this.request<VexaBotStatusResponse>("GET", "/bots/status");
  }

  /**
   * Every recording, or only `meetingId`'s (Vexa's server-side filter). GET /recordings is paged
   * (default 50, max 200, newest first) and says `has_more`; reading one page silently dropped older
   * recordings. A Vexa without paging ignores the parameters and returns everything with no `has_more`.
   */
  async listRecordings(opts: { meetingId?: number } = {}): Promise<VexaRecordingsResponse> {
    const recordings: VexaRecording[] = [];
    for (let offset = 0; ;) {
      const query = new URLSearchParams({ limit: String(RECORDINGS_PAGE_LIMIT), offset: String(offset) });
      if (opts.meetingId !== undefined) query.set("meeting_id", String(opts.meetingId));
      const page = await this.request<VexaRecordingsResponse & { has_more?: boolean }>("GET", `/recordings?${query}`);
      recordings.push(...page.recordings);
      if (page.has_more !== true || !page.recordings.length) return { recordings };
      offset += page.recordings.length;
    }
  }
  recordingMaster(recordingId: number) { return this.request<VexaRecordingMasterResponse>("GET", `/recordings/${recordingId}/master?type=audio`); }
  async fetchBytes(path: string): Promise<{ bytes: Uint8Array; contentType: string }> {
    const res = await this.raw("GET", path, undefined, 60_000);
    return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get("content-type") ?? "application/octet-stream" };
  }

  /**
   * Streams a retained file to disk instead of memory (recordings can be large, TC-758). Returns its
   * size. The body is read chunk by chunk under the request's abort timeout: `Bun.write(path,
   * response)` was seen to stall indefinitely on a streamed body.
   */
  async fetchToFile(path: string, destination: string): Promise<number> {
    const res = await this.raw("GET", path, undefined, 300_000);
    const file = await open(destination, "w", 0o600);
    let size = 0;
    try {
      if (res.body) for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) { await file.write(chunk); size += chunk.byteLength; }
    } finally { await file.close(); }
    // A connection cut mid-body can end the stream quietly; a short file must never be cached as
    // the recording. Not-ready is retried on the caller's fetch budget (TC-758).
    // (A content-encoded body's length is the encoded size, so it cannot be compared.)
    const declared = res.headers.get("content-length"), encoding = res.headers.get("content-encoding");
    if (declared !== null && (!encoding || encoding === "identity") && Number(declared) !== size) throw new ApiError("provider_unavailable", "Retained file download was truncated");
    return size;
  }

  async health(): Promise<boolean> {
    try {
      await this.botStatus();
      return true;
    } catch {
      return false;
    }
  }
}
