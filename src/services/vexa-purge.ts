import { and, eq, inArray, ne, or } from "drizzle-orm";
import type { AppContext } from "../context.ts";
import { meetings } from "../db/schema.ts";
import { ApiError } from "../domain/errors.ts";
import { VexaHttpError } from "../providers/vexa/client.ts";
import { artifactStoreFromConfig, linkedVexaMeetingIds, type ArtifactStore } from "./artifact-retention.ts";
import type { MeetingRow, VexaPurgeSnapshot } from "../db/schema.ts";
import type { VexaMeetingResponse } from "../providers/vexa/types.ts";

export type { VexaPurgeSnapshot };

/**
 * Proof that the capture provider no longer holds a deleted meeting (TC-3136).
 *
 * Vexa's DELETE receipt is not evidence: a 200 can come from a provider that kept the data, and the
 * least-privilege MinIO user ptx already has is the only way to see signal tapes. So after the delete
 * we READ BACK: the meeting row is gone or marked `artifact_deletion = completed`, no recording is
 * listed, the transcript is empty or gone (all three read by row id), and every object prefix that
 * belongs to the meeting lists empty.
 * Anything else is "unverified": the caller keeps its own row and surfaces a retryable error, so the
 * owner's next delete (idempotent) runs the whole check again. Nothing here ever logs ids, URLs,
 * object keys or transcript text.
 *
 * Every project shares one Vexa user, and a meeting CODE can recur (a standing room), so nothing here ever
 * works from the code alone: the Vexa row ids come only from what ptx recorded for THIS meeting. While the
 * code still resolves to that row the delete is addressed by code; once it resolves to another row, or to
 * none, the delete is addressed by our own row id. Either way `ownRowRefusal` first checks that the row under
 * our id is this meeting's. The other row is never sent a delete. Anything else fails closed.
 */

export const unverified = (reason: PurgeGap) => new ApiError("provider_unavailable", `Could not confirm the capture provider deleted the recording (${reason})`);

export type PurgeGap =
  | "row_not_purged"
  | "recordings_remain"
  | "transcript_remains"
  | "objects_remain"
  | "object_store_unavailable"
  | "object_store_unconfigured"
  /** ptx recorded no Vexa row for a meeting that reached Vexa: nothing proves which row is ours. */
  | "provider_row_unlinked"
  /** The row under our recorded id is another meeting's: owner, platform, code, bot or creation time differs. */
  | "provider_row_not_ours"
  /** The row under our recorded id lacks a fact needed to tell whether it is this meeting's. */
  | "provider_row_unproven"
  /** The row was gone before its owner was saved, so its object prefixes cannot be named or checked. */
  | "provider_owner_unknown"
  /** The row the code resolves to was deleted or marked deleted while we deleted ours. */
  | "other_row_changed";

const notFound = (error: unknown) => error instanceof VexaHttpError && error.notFound;
const validId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * The store holding this meeting's bulky objects. A Vexa-backed delete cannot be verified without it, so
 * an unset endpoint (a typo, a dropped env, a deployment without Vexa's MinIO) and an unprovisioned
 * credential both fail closed and retryable, never a silent skip.
 */
export function purgeObjectStore(ctx: AppContext): ArtifactStore {
  if (ctx.artifactStore) return ctx.artifactStore;
  const s3 = ctx.config.artifactRetention.s3;
  if (!s3.endpoint) throw unverified("object_store_unconfigured");
  const store = artifactStoreFromConfig(s3);
  if (!store) throw unverified("object_store_unavailable");
  return store;
}

/** Allowed distance between ptx's clock and Vexa's `created_at`, plus the time a dispatch can lag a stop. */
const ROW_CREATED_SLACK_MS = 5 * 60_000;

/** Epoch ms of a Vexa timestamp. Vexa stores UTC; one without a zone is read as UTC, not as local time. */
function vexaTime(value: unknown): number {
  if (typeof value !== "string") return NaN;
  return Date.parse(/(?:z|[+-]\d\d:?\d\d)$/i.test(value) ? value : `${value}Z`);
}

/** Whether a Vexa row was created while this meeting could have been dispatched. */
function createdForMeeting(meeting: Pick<MeetingRow, "createdAt" | "startedAt" | "endedAt">, created: number): boolean {
  const until = (meeting.startedAt ?? meeting.endedAt ?? new Date()).getTime();
  return created >= meeting.createdAt.getTime() - ROW_CREATED_SLACK_MS && created <= until + ROW_CREATED_SLACK_MS;
}

/**
 * Why a Vexa row must not be deleted as this meeting's, or null when it is this meeting's. The row must
 * belong to our Vexa user (and to the owner saved by an earlier attempt), carry our platform and code, be
 * created while this meeting was being dispatched, and name our bot where both sides recorded one.
 */
export function ownRowRefusal(meeting: MeetingRow, row: VexaMeetingResponse, savedOwner: number | undefined): { reason: PurgeGap; check: string } | null {
  const created = vexaTime(row.created_at);
  const notOurs = (check: string) => ({ reason: "provider_row_not_ours" as const, check });
  const unproven = (check: string) => ({ reason: "provider_row_unproven" as const, check });
  if (row.shared === true || (savedOwner !== undefined && validId(row.user_id) && row.user_id !== savedOwner)) return notOurs("row_owner");
  if (row.platform !== meeting.vexaPlatform) return notOurs("row_platform");
  if (row.native_meeting_id && meeting.vexaNativeMeetingId && row.native_meeting_id !== meeting.vexaNativeMeetingId) return notOurs("row_code");
  if (row.bot_container_id && meeting.vexaBotId && row.bot_container_id !== meeting.vexaBotId) return notOurs("row_bot");
  if (!Number.isNaN(created) && !createdForMeeting(meeting, created)) return notOurs("row_created");
  if (row.shared !== false || !validId(row.user_id)) return unproven("row_owner_missing");
  // A link that names no code (Teams) leaves ours empty; then the row must carry the exact URL we sent.
  if (!row.native_meeting_id || (!meeting.vexaNativeMeetingId && row.constructed_meeting_url !== meeting.meetingUrl)) return unproven("row_code_missing");
  if (Number.isNaN(created)) return unproven("row_created_missing");
  return null;
}

function requireOwnRow(ctx: AppContext, meeting: MeetingRow, row: VexaMeetingResponse, savedOwner: number | undefined): void {
  const refusal = ownRowRefusal(meeting, row, savedOwner);
  if (!refusal) return;
  ctx.log.warn("capture provider row is not proven to be this meeting's", { meetingId: meeting.id, stage: "delete_row_check", code: refusal.check });
  throw unverified(refusal.reason);
}

/**
 * What the provider holds for this meeting, from the Vexa rows ptx itself recorded for it. Read BEFORE
 * the provider delete (a purged tombstone no longer lists its recordings) and unioned with the snapshot
 * saved by an earlier attempt, so a retry after a partial failure still knows every recording.
 */
export async function snapshotVexaMeeting(ctx: AppContext, meeting: MeetingRow, stored: VexaPurgeSnapshot | null): Promise<VexaPurgeSnapshot> {
  const ids = [...new Set([...linkedVexaMeetingIds(meeting), ...(stored?.ids ?? [])])].sort((a, b) => a - b);
  if (!ids.length) throw unverified("provider_row_unlinked");
  const users: Record<string, number> = { ...stored?.users };
  const recordings: Record<string, number[]> = {};
  for (const id of ids) {
    try {
      const row = await ctx.vexa.getMeetingRow(id);
      // A reset Vexa database reuses ids: a row that is not this meeting's must never steer a delete.
      requireOwnRow(ctx, meeting, row, stored?.users[id]);
      users[id] = row.user_id;
    } catch (error) {
      if (!notFound(error)) throw error;
    }
    const live = (await ctx.vexa.listRecordings({ meetingId: id })).recordings.map((r) => r.id);
    recordings[id] = [...new Set([...(stored?.recordings[id] ?? []), ...live])].filter(validId).sort((a, b) => a - b);
  }
  return { ids, users, recordings };
}

const PAGE = 100;
/** Rows read twice between pages, so one that moves up while we read (a bot that just finished) is not skipped. */
const PAGE_OVERLAP = 20;
const isTerminalRow = (row: VexaMeetingResponse) => row.status === "completed" || row.status === "failed";

/**
 * The provider rows made for a meeting whose start ended before ptx recorded one (the create call timed out
 * or was refused after the row was made, or the worker stopped in between): same user and platform, our code
 * or our exact URL, created while this meeting could be dispatched, not deleted yet, and not recorded for
 * another ptx meeting. An empty list is the proof that there is nothing to delete at the provider. Call it
 * under the code lock with the meeting fenced, so no start for it is running or can follow.
 */
export async function findUnrecordedRows(ctx: AppContext, meeting: MeetingRow, platform: string): Promise<VexaMeetingResponse[]> {
  const code = meeting.vexaNativeMeetingId;
  const found = new Map<number, VexaMeetingResponse>();
  for (let offset = 0; ; offset += PAGE - PAGE_OVERLAP) {
    const page = (await ctx.vexa.listMeetings({ platform, limit: PAGE, offset })).meetings;
    for (const row of page) {
      const created = vexaTime(row.created_at);
      if (row.shared !== false || !((code && row.native_meeting_id === code) || row.constructed_meeting_url === meeting.meetingUrl)) continue;
      if (Number.isNaN(created) || createdForMeeting(meeting, created)) found.set(row.id, row);
    }
    // Past the rows in progress the list runs from new to old, by a time that is never before the creation time.
    const last = page.at(-1);
    if (page.length < PAGE || !last || (isTerminalRow(last) && vexaTime(last.start_time ?? last.created_at) < meeting.createdAt.getTime() - ROW_CREATED_SLACK_MS)) break;
  }
  if (!found.size) return [];
  const codes = [code, ...[...found.values()].map((row) => row.native_meeting_id)].filter((value): value is string => !!value);
  const others = (await ctx.db.select().from(meetings).where(and(ne(meetings.id, meeting.id), eq(meetings.platform, meeting.platform),
    or(eq(meetings.meetingUrl, meeting.meetingUrl), inArray(meetings.vexaNativeMeetingId, codes)))))
    .map((other) => ({ other, ids: [...linkedVexaMeetingIds(other), ...(other.deletionSnapshot?.ids ?? [])] }));
  const rows: VexaMeetingResponse[] = [];
  for (const listed of found.values()) {
    const created = vexaTime(listed.created_at);
    const near = others.filter(({ other }) => createdForMeeting(other, created));
    if (near.some(({ ids }) => ids.includes(listed.id))) continue; // recorded for that meeting
    const row = await rowOrNull(ctx, listed.id); // the list leaves out the deletion marker
    if (!row || !await rowGap(ctx, row.id, row)) continue;
    if (near.some(({ ids }) => !ids.length)) {
      // Another meeting without a recorded row fits as well. A row that never captured anything holds nothing
      // of either meeting; any other row cannot be told apart, so nothing is deleted.
      if (await capturedNothing(ctx, row)) continue;
      ctx.log.warn("capture provider row is not proven to be this meeting's", { meetingId: meeting.id, stage: "delete_row_check", code: "row_shared_window" });
      throw unverified("provider_row_unproven");
    }
    rows.push(row);
  }
  return rows;
}

async function capturedNothing(ctx: AppContext, row: VexaMeetingResponse): Promise<boolean> {
  return isTerminalRow(row) && !row.start_time && !await contentGap(ctx, row.id);
}

function prefixesOf(snapshot: VexaPurgeSnapshot): string[] {
  const prefixes: string[] = [];
  for (const id of snapshot.ids) {
    const user = snapshot.users[id];
    // The owner is part of every prefix, and the row that named it was gone before any attempt could save it.
    if (user === undefined) throw unverified("provider_owner_unknown");
    prefixes.push(`attributed-audio/${user}/${id}/`, `signal/${user}/${id}/`);
    for (const recording of snapshot.recordings[id] ?? []) prefixes.push(`recordings/${user}/${recording}/`);
  }
  return prefixes;
}

async function keysUnder(store: ArtifactStore, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  for await (const object of store.list(prefix)) keys.push(object.key);
  return keys;
}

/**
 * Deletes whatever Vexa's own delete left under this meeting's object prefixes (signal tapes are
 * outside its delete) and proves each prefix lists empty. Prefixes end in "/", so one meeting id can
 * never match another's (`.../12/` vs `.../123/`).
 */
export async function purgeMeetingObjects(ctx: AppContext, snapshot: VexaPurgeSnapshot): Promise<void> {
  const store = purgeObjectStore(ctx);
  for (const prefix of prefixesOf(snapshot)) {
    const keys = await keysUnder(store, prefix);
    for (const key of keys) await store.delete(key);
    if ((await keysUnder(store, prefix)).length) throw unverified("objects_remain");
  }
}

async function rowOrNull(ctx: AppContext, id: number) {
  try {
    return await ctx.vexa.getMeetingRow(id);
  } catch (error) {
    if (notFound(error)) return null;
    throw error;
  }
}

const purged = (row: VexaMeetingResponse) => row.data?.artifact_deletion?.state === "completed";

/** The first thing Vexa still holds under one row id, or null once the row, its recordings and its transcript are gone. */
async function rowGap(ctx: AppContext, id: number, row: VexaMeetingResponse | null): Promise<PurgeGap | null> {
  // A planned row is removed outright (404). A terminal row stays as a tombstone that says it was purged.
  if (row && !purged(row)) return "row_not_purged";
  return contentGap(ctx, id);
}

/** A recording or transcript Vexa still serves under one row id. */
async function contentGap(ctx: AppContext, id: number): Promise<PurgeGap | null> {
  if ((await ctx.vexa.listRecordings({ meetingId: id })).recordings.length) return "recordings_remain";
  try {
    if ((await ctx.vexa.getTranscriptById(id)).segments?.length) return "transcript_remains";
  } catch (error) {
    if (!notFound(error)) throw error;
  }
  return null;
}

export interface ProviderDeletePlan {
  /** This meeting's own rows that still hold data; empty when there is nothing left to delete. */
  rows: number[];
  /** The code resolves to our only remaining row, so the code-addressed delete reaches exactly that row. */
  byCode: boolean;
  /** The row the code resolves to when that is not one of ours, as it was before our delete. */
  other: { id: number; state: string } | null;
}

/** The part of a row that any Vexa delete changes: its existence and its deletion marker. */
const deletionState = (row: VexaMeetingResponse | null) => row ? JSON.stringify(row.data?.artifact_deletion ?? null) : "gone";

/**
 * Which rows to delete and how. Only rows ptx recorded for this meeting are ever listed. When the code no
 * longer resolves to our only remaining row (a later meeting reused it, or its newest row is a tombstone),
 * they are deleted by row id, each checked again right before (`ownRowRefusal`). Call it, and `sendProviderDelete`, under the code lock.
 */
export async function planProviderDelete(ctx: AppContext, meeting: MeetingRow, snapshot: VexaPurgeSnapshot): Promise<ProviderDeletePlan> {
  const holding: VexaMeetingResponse[] = [];
  for (const id of snapshot.ids) {
    const row = await rowOrNull(ctx, id);
    if (row && await rowGap(ctx, id, row)) holding.push(row);
  }
  const rows = holding.map((row) => row.id);
  if (!rows.length) return { rows, byCode: false, other: null };
  let resolved: number | null = null;
  if (meeting.vexaNativeMeetingId) try {
    resolved = (await ctx.vexa.getTranscript(meeting.vexaPlatform!, meeting.vexaNativeMeetingId)).id;
  } catch (error) {
    if (!notFound(error)) throw error;
  }
  if (rows.length === 1 && rows[0] === resolved) return { rows, byCode: true, other: null };
  for (const row of holding) requireOwnRow(ctx, meeting, row, snapshot.users[row.id]);
  const other = resolved !== null && !snapshot.ids.includes(resolved)
    ? { id: resolved, state: deletionState(await rowOrNull(ctx, resolved)) } : null;
  return { rows, byCode: false, other };
}

/** Sends the planned delete. A 404 means the row is already gone; any other failure is the caller's. */
export async function sendProviderDelete(ctx: AppContext, meeting: MeetingRow, plan: ProviderDeletePlan): Promise<void> {
  const send = async (request: Promise<unknown>) => {
    try { await request; } catch (error) { if (!notFound(error)) throw error; }
  };
  if (plan.byCode) return send(ctx.vexa.deleteMeeting(meeting.vexaPlatform!, meeting.vexaNativeMeetingId!));
  for (const id of plan.rows) await send(ctx.vexa.deleteMeetingRow(id));
}

/** Whether the row the code resolves to is as it was before our delete. */
export async function otherRowUntouched(ctx: AppContext, plan: ProviderDeletePlan): Promise<boolean> {
  return !plan.other || deletionState(await rowOrNull(ctx, plan.other.id)) === plan.other.state;
}

/** The first thing the provider still holds for this meeting, or null once everything is verified gone. */
export async function vexaPurgeGap(ctx: AppContext, snapshot: VexaPurgeSnapshot): Promise<PurgeGap | null> {
  for (const id of snapshot.ids) {
    const gap = await rowGap(ctx, id, await rowOrNull(ctx, id));
    if (gap) return gap;
  }
  return null;
}
