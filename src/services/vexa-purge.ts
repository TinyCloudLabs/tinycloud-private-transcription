import { eq } from "drizzle-orm";
import type { AppContext } from "../context.ts";
import { meetingJoinClocks } from "../db/schema.ts";
import { ApiError } from "../domain/errors.ts";
import { VexaHttpError } from "../providers/vexa/client.ts";
import { artifactStoreFromConfig, linkedVexaMeetingIds, type ArtifactStore } from "./artifact-retention.ts";
import type { MeetingRow, VexaPurgeSnapshot } from "../db/schema.ts";
import type { VexaMeetingResponse } from "../providers/vexa/types.ts";

export type { VexaPurgeSnapshot };

/**
 * Proof that the capture provider no longer holds a deleted meeting (TC-3136).
 *
 * Vexa's DELETE receipt is not evidence: a 204 can come from a provider that kept the data, and the
 * least-privilege MinIO user ptx already has is the only way to see signal tapes. So after the delete
 * we READ BACK, by row id: the transcript and the attributed audio are not found, no recording is listed,
 * and every object prefix that belongs to the meeting lists empty. The row itself may still answer: Vexa
 * keeps a purged row and does not say on it that it was purged. "Not found" counts only in Vexa's own words
 * for that meeting (`confirmedGone`), never as a plain 404.
 * Anything else is "unverified": the caller keeps its own row and surfaces a retryable error, so the
 * owner's next delete (idempotent) runs the whole check again. Nothing here ever logs ids, URLs,
 * object keys or transcript text.
 *
 * Every project shares one Vexa user and a meeting CODE can recur, so nothing here works from the code: the
 * Vexa row ids come only from what ptx recorded for THIS meeting, the delete is addressed by row id, and
 * `ownRowRefusal` first checks that the row under that id is this meeting's. Anything else fails closed.
 */

export class PurgeUnverified extends ApiError {
  constructor(readonly gap: PurgeGap) {
    super("provider_unavailable", `Could not confirm the capture provider deleted the recording (${gap})`);
  }
}
export const unverified = (gap: PurgeGap) => new PurgeUnverified(gap);

export type PurgeGap =
  | "row_not_purged"
  | "recordings_remain"
  | "transcript_remains"
  | "attributed_audio_remains"
  | "objects_remain"
  | "object_store_unavailable"
  | "object_store_unconfigured"
  /** ptx recorded no Vexa row for a meeting that reached Vexa: nothing proves which row is ours. */
  | "provider_row_unlinked"
  /** The row under our recorded id is another meeting's: owner, platform, code, bot or creation time differs. */
  | "provider_row_not_ours"
  /** The row under our recorded id lacks a fact needed to tell whether it is this meeting's. */
  | "provider_row_unproven"
  /** A 404 that is not Vexa's own "not found" for this meeting, such as a route that does not exist. */
  | "not_found_unproven";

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

/** The answer, or null when Vexa itself says that what was asked for does not exist. Any other 404 proves nothing. */
async function orGone<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    if (!(error instanceof VexaHttpError && error.notFound)) throw error;
    if (!error.confirmedGone) throw unverified("not_found_unproven");
    return null;
  }
}

/** Allowed distance between ptx's clock and Vexa's `created_at`. */
const ROW_CREATED_SLACK_MS = 5 * 60_000;

/** Epoch ms of a Vexa timestamp. Vexa stores UTC; one without a zone is read as UTC, not as local time. */
function vexaTime(value: unknown): number {
  if (typeof value !== "string") return NaN;
  return Date.parse(/(?:z|[+-]\d\d:?\d\d)$/i.test(value) ? value : `${value}Z`);
}

/**
 * Why a Vexa row must not be deleted as this meeting's, or null when it is this meeting's. The row must
 * belong to our Vexa user (and to the owner saved by an earlier attempt), carry our platform and code, name
 * our bot where both sides recorded one, and be created between this meeting's creation and `createdBy`.
 */
export function ownRowRefusal(meeting: MeetingRow, row: VexaMeetingResponse, savedOwner: number | undefined, createdBy: Date): { reason: PurgeGap; check: string } | null {
  const created = vexaTime(row.created_at);
  const notOurs = (check: string) => ({ reason: "provider_row_not_ours" as const, check });
  const unproven = (check: string) => ({ reason: "provider_row_unproven" as const, check });
  if (row.shared === true || (savedOwner !== undefined && validId(row.user_id) && row.user_id !== savedOwner)) return notOurs("row_owner");
  if (row.platform !== meeting.vexaPlatform) return notOurs("row_platform");
  if (row.native_meeting_id && row.native_meeting_id !== meeting.vexaNativeMeetingId) return notOurs("row_code");
  if (row.bot_container_id && meeting.vexaBotId && row.bot_container_id !== meeting.vexaBotId) return notOurs("row_bot");
  if (created < meeting.createdAt.getTime() - ROW_CREATED_SLACK_MS || created > createdBy.getTime() + ROW_CREATED_SLACK_MS) return notOurs("row_created");
  if (row.shared !== false || !validId(row.user_id)) return unproven("row_owner_missing");
  if (!row.native_meeting_id) return unproven("row_code_missing");
  if (Number.isNaN(created)) return unproven("row_created_missing");
  return null;
}

/** The earliest time ptx stored for this meeting that cannot be before Vexa created its row; now when there is none. */
async function rowCreatedBy(ctx: AppContext, meeting: MeetingRow): Promise<Date> {
  const ran = meeting.startedAt ?? meeting.endedAt;
  if (ran) return ran;
  const [clock] = await ctx.db.select().from(meetingJoinClocks).where(eq(meetingJoinClocks.meetingId, meeting.id));
  return clock?.joinObservedAt ?? clock?.dispatchFallbackAt ?? new Date();
}

/** This meeting's own row under a recorded id, or null when Vexa no longer has it. Another meeting's row is refused. */
export async function ownVexaRow(ctx: AppContext, meeting: MeetingRow, id: number, savedOwner: number | undefined): Promise<VexaMeetingResponse | null> {
  const row = await orGone(ctx.vexa.getMeetingRow(id));
  const refusal = row && ownRowRefusal(meeting, row, savedOwner, await rowCreatedBy(ctx, meeting));
  if (!refusal) return row;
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
    // A reset Vexa database reuses ids: a row that is not this meeting's must never steer a delete.
    const row = await ownVexaRow(ctx, meeting, id, stored?.users[id]);
    if (row) users[id] = row.user_id;
    const live = (await ctx.vexa.listRecordings({ meetingId: id })).recordings.map((r) => r.id);
    recordings[id] = [...new Set([...(stored?.recordings[id] ?? []), ...live])].filter(validId).sort((a, b) => a - b);
  }
  return { ids, users, recordings };
}

function prefixesOf(snapshot: VexaPurgeSnapshot): string[] {
  const prefixes: string[] = [];
  for (const id of snapshot.ids) {
    const user = snapshot.users[id];
    if (user === undefined) continue; // a planned row never had objects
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

/**
 * Returns once the provider is verified to hold nothing under any of this meeting's rows; throws the first
 * thing it still holds. A transcript that answers 200 is not proof, even without segments: Vexa answers 404
 * for a purged row.
 */
export async function requireVexaPurged(ctx: AppContext, meeting: MeetingRow, snapshot: VexaPurgeSnapshot): Promise<void> {
  for (const id of snapshot.ids) {
    const row = await ownVexaRow(ctx, meeting, id, snapshot.users[id]);
    const deletion = row?.data?.artifact_deletion;
    if (deletion && deletion.state !== "completed") throw unverified("row_not_purged");
    if ((await ctx.vexa.listRecordings({ meetingId: id })).recordings.length) throw unverified("recordings_remain");
    const transcript = await orGone(ctx.vexa.getTranscriptById(id));
    if (transcript) throw unverified(transcript.segments?.length ? "transcript_remains" : "row_not_purged");
    if (await orGone(ctx.vexa.getAttributedAudio(id))) throw unverified("attributed_audio_remains");
  }
}
