import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { AppContext } from "../context.ts";
import { attributedBatches, attributedTranscriptionRuns, meetingJoinClocks, meetings, transcripts, type MeetingRow, type TranscriptRow } from "../db/schema.ts";
import type { Db } from "../db/client.ts";
import { ApiError, type ErrorCode, errorTypeFor } from "../domain/errors.ts";
import { newMeetingId } from "../domain/ids.ts";
import { detectPlatform, normalizeMeetingUrl, type Platform } from "../domain/platform.ts";
import { canTransition, clientStatus, isTerminal, mapVexaStatus, NEEDS_HELP_MESSAGE, type MeetingStatus } from "../domain/state.ts";
import { clientCaptureView } from "../domain/capture.ts";
import type { JoinClock } from "../domain/join-deadline.ts";
import type { NormalizedTranscript } from "../domain/transcript.ts";
import { recordCapture } from "./capture.ts";
import { resetRecordingRecovery } from "./recording-recovery.ts";
import { VexaHttpError } from "../providers/vexa/client.ts";
import { toVexaPlatform } from "../providers/vexa/platform-map.ts";
import type { VexaMeetingResponse } from "../providers/vexa/types.ts";
import { findUnrecordedRows, otherRowUntouched, planProviderDelete, purgeMeetingObjects, purgeObjectStore, sendProviderDelete, snapshotVexaMeeting, unverified, vexaPurgeGap, type VexaPurgeSnapshot } from "./vexa-purge.ts";
import { CodeBusyError, meetingLockCodes, withVexaCodeLock } from "./vexa-code-lock.ts";
import { sealSignalCapability } from "../providers/signal/capability.ts";
import { wakeWebhookDelivery, webhookDeliveryValues } from "../webhooks/dispatcher.ts";
import { DEFAULT_MEETING_DURATION_SECONDS, MAX_MEETING_DURATION_SECONDS, type MeetingDurationUpdate } from "../domain/meeting-duration.ts";

export interface CreateMeetingInput {
  meeting_url: string;
  max_duration_seconds?: number | null;
  bot_name?: string;
  language?: string;
  webhook_url?: string;
  platform?: string;
  metadata?: Record<string, unknown>;
}

const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
};
export const hashCreateRequest = (input: CreateMeetingInput) => createHash("sha256").update(canonical(input)).digest("hex");

export async function createMeeting(
  ctx: AppContext,
  projectId: string,
  rawInput: CreateMeetingInput,
  idempotencyKey: string | null,
): Promise<{ meeting: MeetingRow; created: boolean }> {
  const input = { ...rawInput, meeting_url: normalizeMeetingUrl(rawInput.meeting_url) };
  const detected = detectPlatform(input.meeting_url, input.platform);
  const signalUrl = detected.platform === "signal" ? new URL(input.meeting_url) : null;
  const signalCapability = signalUrl?.hash.slice(1) ?? null;
  // Never retain a raw Signal fragment in an idempotency hash, URL column, API object, webhook, or log.
  if (signalUrl) signalUrl.hash = "";
  const storedMeetingUrl = signalUrl?.toString() ?? input.meeting_url;
  const requestHash = hashCreateRequest({ ...input, meeting_url: storedMeetingUrl });
  if (idempotencyKey) {
    const [existing] = await ctx.db
      .select()
      .from(meetings)
      .where(and(eq(meetings.projectId, projectId), eq(meetings.idempotencyKey, idempotencyKey)))
      .limit(1);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new ApiError("idempotency_conflict", "Idempotency-Key was already used with a different request body");
      }
      return { meeting: existing, created: false };
    }
  }
  // Detection recognizes every platform; deployments only accept the ones in ENABLED_PLATFORMS
  // (default jitsi — the others are detected but not serviceable yet, see .context/ptx-demo-readiness.md #8).
  if (!ctx.config.enabledPlatforms.includes(detected.platform)) {
    throw new ApiError(
      "unsupported_platform",
      `The ${detected.platform} platform was detected but is not enabled on this deployment.`,
    );
  }
  const createdAt = new Date();
  const maxDurationSeconds = input.max_duration_seconds === null ? MAX_MEETING_DURATION_SECONDS : input.max_duration_seconds ?? DEFAULT_MEETING_DURATION_SECONDS;
  const values: typeof meetings.$inferInsert = {
    id: newMeetingId(),
    projectId,
    meetingUrl: storedMeetingUrl,
    platform: detected.platform,
    status: "queued",
    createdAt,
    maxDurationSeconds,
    scheduledStopAt: new Date(createdAt.getTime() + maxDurationSeconds * 1000),
    botName: input.bot_name ?? null,
    language: input.language ?? null,
    webhookUrl: input.webhook_url ?? null,
    vexaNativeMeetingId: detected.nativeMeetingId,
    metadata: input.metadata ?? {},
    idempotencyKey,
    requestHash,
    ...(signalCapability ? { signalCapability: sealSignalCapability(signalCapability, ctx.config.signal.capabilityKey) } : {}),
  };
  // A Signal call waits in the worker for a free Desktop seat; every other platform gets its own
  // Vexa bot container and is admitted only within the bot cap.
  const [row] = detected.platform === "signal"
    ? await ctx.db.insert(meetings).values(values).onConflictDoNothing().returning()
    : await insertWithinBotCapacity(ctx, projectId, idempotencyKey, values);
  if (!row) {
    // Lost a race on the idempotency key; return the winner.
    return createMeeting(ctx, projectId, input, idempotencyKey);
  }
  // Redis is only a wakeup. The worker's durable meeting scanner will resume this queued row if
  // the acknowledgement is lost or Redis is briefly unavailable.
  await ctx.queue.push({ type: "meeting.start", meetingId: row.id }).catch(() => {
    ctx.log.warn("meeting start wakeup deferred", { meetingId: row.id, stage: "queue_wakeup" });
  });
  return { meeting: row, created: true };
}

/** Statuses in which a non-Signal meeting holds, or is about to be given, a Vexa bot container. */
const BOT_HOLDING_STATUSES = ["queued", "joining", "waiting_for_admission", "needs_help", "in_progress"] as const;
const CAPACITY_RETRY_AFTER_SECONDS = 60;

/**
 * Each Vexa bot is a ~1-1.2 GB Chromium; one too many OOMs the CVM and every live meeting with
 * it (TC-900). Count-and-insert is serialized across API processes so concurrent requests cannot
 * oversubscribe VEXA_MAX_CONCURRENT_BOTS; a request over the cap fails fast with 429 (TC-902).
 * Returns no row when a concurrent create with the same Idempotency-Key committed first.
 */
async function insertWithinBotCapacity(
  ctx: AppContext,
  projectId: string,
  idempotencyKey: string | null,
  values: typeof meetings.$inferInsert,
): Promise<MeetingRow[]> {
  return ctx.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ptx-vexa-bot-capacity'))`);
    if (idempotencyKey) {
      const [winner] = await tx.select({ id: meetings.id }).from(meetings)
        .where(and(eq(meetings.projectId, projectId), eq(meetings.idempotencyKey, idempotencyKey))).limit(1);
      if (winner) return [];
    }
    const [usage] = await tx.execute<{ running: string }>(sql`
      select count(*)::text as running from ${meetings}
      where ${meetings.platform} <> 'signal'
        and ${meetings.status} in (${sql.join(BOT_HOLDING_STATUSES.map((status) => sql`${status}`), sql`, `)})
    `);
    const running = Number(usage?.running ?? 0);
    const max = ctx.config.vexa.maxConcurrentBots;
    if (running >= max) {
      ctx.log.warn("meeting bot capacity reached", { stage: "admission", code: "capacity_exhausted", running, max });
      throw new ApiError(
        "capacity_exhausted",
        `All ${max} meeting notetakers are busy right now. Try again when one of the current meetings ends.`,
        undefined,
        CAPACITY_RETRY_AFTER_SECONDS,
      );
    }
    return tx.insert(meetings).values(values).onConflictDoNothing().returning();
  });
}

export async function getMeeting(ctx: AppContext, projectId: string, id: string): Promise<MeetingRow> {
  const [row] = await ctx.db
    .select()
    .from(meetings)
    .where(and(eq(meetings.id, id), eq(meetings.projectId, projectId)))
    .limit(1);
  if (!row) throw new ApiError("meeting_not_found", `No meeting with id ${id}`);
  return row;
}

/** Read-only recovery of a possibly committed create. Never enqueue or retry dispatch here. */
export async function getMeetingByIdempotencyKey(
  ctx: AppContext,
  projectId: string,
  idempotencyKey: string,
): Promise<MeetingRow> {
  const [row] = await ctx.db
    .select()
    .from(meetings)
    .where(and(eq(meetings.projectId, projectId), eq(meetings.idempotencyKey, idempotencyKey)))
    .limit(1);
  if (!row) throw new ApiError("meeting_not_found", "No meeting with this idempotency key");
  return row;
}

export async function getMeetingById(ctx: AppContext, id: string): Promise<MeetingRow | null> {
  const [row] = await ctx.db.select().from(meetings).where(eq(meetings.id, id)).limit(1);
  return row ?? null;
}

export async function getTranscript(ctx: AppContext, meetingId: string): Promise<TranscriptRow | null> {
  const [row] = await ctx.db.select().from(transcripts).where(eq(transcripts.meetingId, meetingId)).limit(1);
  return row ?? null;
}

/**
 * Apply a status transition if the state machine allows it. Returns the updated row (or the
 * unchanged row when the transition is not allowed). Timestamps are set on first entry.
 */
export async function transition(
  ctx: AppContext,
  meeting: MeetingRow,
  to: MeetingStatus,
  extra: Partial<typeof meetings.$inferInsert> = {},
): Promise<{ meeting: MeetingRow; changed: boolean }> {
  if (!canTransition(meeting.status as MeetingStatus, to)) return { meeting, changed: false };
  const now = new Date();
  const patch: Partial<typeof meetings.$inferInsert> = { status: to, ...extra };
  if (to === "in_progress" && !meeting.startedAt) patch.startedAt = now;
  if ((to === "processing" || isTerminal(to)) && !meeting.endedAt) patch.endedAt = now;
  if (to === "completed") patch.completedAt = now;
  // The Signal fragment is only needed until a terminal worker result. It must not outlive capture.
  if (isTerminal(to) && meeting.platform === "signal") patch.signalCapability = null;
  if (isTerminal(to)) {
    const out = await terminalTransition(ctx, meeting, to, patch);
    // Unguarded transitions never defer; the union is for failMeetingUnlessRecoveryLive.
    return out === "deferred" ? { meeting, changed: false } : out;
  }
  const [row] = await ctx.db
    .update(meetings)
    .set(patch)
    .where(and(eq(meetings.id, meeting.id), eq(meetings.status, meeting.status)))
    .returning();
  // If another writer moved it first, re-read and report unchanged.
  if (!row) return { meeting: (await getMeetingById(ctx, meeting.id)) ?? meeting, changed: false };
  if (to === "in_progress") {
    // in_progress is outside the join deadline. Deleting the clock row keeps it from outliving the join.
    await ctx.db.delete(meetingJoinClocks).where(eq(meetingJoinClocks.meetingId, meeting.id));
  }
  ctx.log.info("meeting status changed", { meetingId: row.id, stage: "status_transition" });
  return { meeting: row, changed: true };
}

/** The join clock for a meeting. An absent side row reads as no observation yet. */
export async function loadJoinClock(ctx: AppContext, meeting: MeetingRow): Promise<JoinClock> {
  const [row] = await ctx.db.select().from(meetingJoinClocks).where(eq(meetingJoinClocks.meetingId, meeting.id)).limit(1);
  // The clock reads the raw Vexa status, so the needs_help ceiling holds whatever the client flag says.
  const raw = meeting.captureDiagnostics?.provider_status;
  return {
    status: raw ? mapVexaStatus(raw, true) : meeting.status,
    createdAt: meeting.createdAt,
    joinObservedAt: row?.joinObservedAt ?? null,
    joinDeadlineAt: row?.joinDeadlineAt ?? null,
    dispatchFallbackAt: row?.dispatchFallbackAt ?? null,
  };
}

/** Sets the dispatch-time fallback. It governs only until a pre-admission state is observed. */
export async function setDispatchFallback(ctx: AppContext, meetingId: string, dispatchFallbackAt: Date): Promise<void> {
  await ctx.db
    .insert(meetingJoinClocks)
    .values({ meetingId, dispatchFallbackAt })
    .onConflictDoUpdate({ target: meetingJoinClocks.meetingId, set: { dispatchFallbackAt } });
}

/**
 * Starts the join clock on the first observation of a pre-admission state. The conditional upsert
 * writes only while no observation exists, so repeated polls, restarts and lost jobs cannot move the
 * deadline. Returns true when this call started it. Callers gate on the meeting being join-open.
 */
export async function startJoinClock(ctx: AppContext, meetingId: string, joinTimeoutSeconds: number): Promise<boolean> {
  const observedAt = new Date();
  const joinDeadlineAt = new Date(observedAt.getTime() + joinTimeoutSeconds * 1000);
  const started = await ctx.db
    .insert(meetingJoinClocks)
    .values({ meetingId, joinObservedAt: observedAt, joinDeadlineAt })
    .onConflictDoUpdate({
      target: meetingJoinClocks.meetingId,
      set: { joinObservedAt: observedAt, joinDeadlineAt },
      setWhere: isNull(meetingJoinClocks.joinObservedAt),
    })
    .returning({ meetingId: meetingJoinClocks.meetingId });
  return started.length > 0;
}

/**
 * A paid attributed request is durably marked on its batch before it leaves PostgreSQL. Terminal
 * transitions serialize on the meeting row and wait for that marker to settle. This gives a real
 * ordering fence without holding a database transaction open around a provider request.
 */
export async function terminalTransition(
  ctx: AppContext,
  meeting: MeetingRow,
  to: MeetingStatus,
  patch: Partial<typeof meetings.$inferInsert>,
  /**
   * Optional serialized preamble inside each attempt's transaction, evaluated before the
   * meeting row lock is taken so callers that need additional locks keep a consistent
   * acquisition order. Returning "deferred" abandons the attempt without waiting or writing.
   */
  guard?: (tx: Pick<Db, "update" | "select" | "insert" | "delete" | "execute">) => Promise<"deferred" | void>,
): Promise<{ meeting: MeetingRow; changed: boolean } | "deferred"> {
  for (;;) {
    const result: { meeting: MeetingRow; changed: boolean; waiting: boolean; deferred: boolean } = await ctx.db.transaction(async (tx) => {
      if (await guard?.(tx)) return { meeting, changed: false, waiting: false, deferred: true };
      const [current] = await tx.select().from(meetings).where(eq(meetings.id, meeting.id)).for("update");
      if (!current || current.status !== meeting.status || !canTransition(current.status as MeetingStatus, to)) {
        return { meeting: current ?? meeting, changed: false, waiting: false, deferred: false };
      }
      const [run] = await tx.select().from(attributedTranscriptionRuns)
        .where(eq(attributedTranscriptionRuns.meetingId, meeting.id)).for("update");
      if (run) {
        const active = await tx.select({ id: attributedBatches.id }).from(attributedBatches)
          .where(and(eq(attributedBatches.meetingId, meeting.id), isNotNull(attributedBatches.dispatchToken))).for("update");
        if (active.length) return { meeting: current, changed: false, waiting: true, deferred: false };
      }
      const [row] = await tx.update(meetings).set(patch)
        .where(and(eq(meetings.id, meeting.id), eq(meetings.status, meeting.status))).returning();
      return { meeting: row ?? current, changed: !!row, waiting: false, deferred: false };
    });
    if (result.deferred) return "deferred";
    if (!result.waiting) {
      if (result.changed) ctx.log.info("meeting status changed", { meetingId: result.meeting.id, stage: "status_transition" });
      return { meeting: result.meeting, changed: result.changed };
    }
    // No transaction is held while a provider call is in flight. A settled request clears its
    // marker atomically; an abandoned process is recovered by the durable claim reconciler.
    await Bun.sleep(10);
  }
}

/** Statuses in which a meeting's Vexa bot is (or was just) in the call. */
const LIVE_CAPTURE_STATUSES = ["joining", "waiting_for_admission", "needs_help", "in_progress", "processing"] as const;

/**
 * Another meeting, in any project, that is capturing the same Vexa meeting. Vexa answers 409 when
 * its single user already has a bot there, and every project shares that user (TC-581). The
 * result only says a sibling exists; callers must not expose its id or project.
 */
export async function findLiveMeetingForNativeId(
  ctx: AppContext,
  vexaPlatform: string,
  vexaNativeMeetingId: string,
  excludeId: string,
): Promise<{ id: string } | null> {
  const [row] = await ctx.db.select({ id: meetings.id }).from(meetings)
    .where(and(
      eq(meetings.vexaPlatform, vexaPlatform),
      eq(meetings.vexaNativeMeetingId, vexaNativeMeetingId),
      ne(meetings.id, excludeId),
      inArray(meetings.status, [...LIVE_CAPTURE_STATUSES]),
    ))
    .limit(1);
  return row ?? null;
}

export async function failMeeting(ctx: AppContext, meeting: MeetingRow, code: ErrorCode, message: string) {
  return transition(ctx, meeting, "failed", { errorCode: code, errorMessage: message });
}

export async function storeTranscript(
  ctx: AppContext,
  meetingId: string,
  t: NormalizedTranscript,
  provider: string,
) {
  // Bun's SQL driver binds a JavaScript object as a JSON string. Cast that JSON text explicitly so
  // Postgres stores a jsonb object instead of a jsonb string containing encoded JSON.
  const segmentsJson = sql`${JSON.stringify({ speakers: t.speakers, segments: t.segments, text: t.text, ...(t.partial ? { partial: true } : {}) })}::text::jsonb`;
  const row = {
    language: t.language,
    durationSeconds: t.duration_seconds,
    segmentsJson,
    provider,
  };
  await ctx.db
    .insert(transcripts)
    .values({ meetingId, ...row })
    .onConflictDoUpdate({ target: transcripts.meetingId, set: row });
}

/** Commit canonical text, terminal state, and completion delivery intent together. */
export async function completeMeetingWithTranscript(
  ctx: AppContext,
  meetingId: string,
  t: NormalizedTranscript,
  provider: string,
  extra: Partial<typeof meetings.$inferInsert> = {},
): Promise<{ meeting: MeetingRow | null; changed: boolean }> {
  const result = await ctx.db.transaction(async (tx) => {
    const [current] = await tx.select().from(meetings).where(eq(meetings.id, meetingId)).for("update");
    if (!current || current.status !== "processing") return { meeting: current ?? null, changed: false, deliveryId: null };
    const payload = { speakers: t.speakers, segments: t.segments, text: t.text, ...(t.partial ? { partial: true } : {}) };
    const segmentsJson = sql`${JSON.stringify(payload)}::text::jsonb`;
    const [stored] = await tx.insert(transcripts).values({ meetingId, language: t.language, durationSeconds: t.duration_seconds, segmentsJson, provider, publishedAt: sql`now()` })
      .onConflictDoUpdate({ target: transcripts.meetingId, set: { language: t.language, durationSeconds: t.duration_seconds, segmentsJson, provider, publishedAt: sql`now()` } }).returning();
    const [completed] = await tx.update(meetings).set({ status: "completed", completedAt: new Date(), ...extra })
      .where(and(eq(meetings.id, meetingId), eq(meetings.status, "processing"))).returning();
    if (!completed) return { meeting: null, changed: false, deliveryId: null };
    const intent = webhookDeliveryValues(completed, "meeting.completed", stored!, ctx.config.needsHelpStateEnabled);
    if (intent) await tx.execute(sql`
      INSERT INTO webhook_deliveries (id, meeting_id, event_id, event_type, endpoint, payload, attempt, status, next_attempt_at)
      VALUES (${intent.id}, ${intent.meetingId}, ${intent.eventId}, ${intent.eventType}, ${intent.endpoint}, ${intent.payload}, 0, 'pending', ${intent.nextAttemptAt})
      ON CONFLICT (meeting_id, event_type) DO NOTHING
    `);
    return { meeting: completed, changed: true, deliveryId: intent?.id ?? null };
  });
  // The intent is already committed; a Redis outage must not turn completed canonical text into a
  // failed meeting.  Worker reconciliation will wake this pending delivery later.
  if (result.deliveryId) await wakeWebhookDelivery(ctx, result.deliveryId, new Date()).catch(() => {
    ctx.log.warn("completion webhook wakeup deferred", { meetingId, stage: "webhook_wakeup" });
  });
  return result;
}

/** Idempotent stop: cancels before admission, otherwise asks Vexa to leave and moves to processing. */
export async function stopMeeting(ctx: AppContext, meeting: MeetingRow, source: "user" | "duration_limit" = "user"): Promise<MeetingRow> {
  const status = meeting.status as MeetingStatus;
  if (isTerminal(status) || status === "processing") return meeting;
  meeting = await recordCapture(ctx, meeting, { stop_requested_at: new Date().toISOString(), stop_requested_by: source });
  ctx.log.info("bot stop requested", { meetingId: meeting.id, stage: "stop_requested" });
  if (meeting.platform === "signal") await stopInSignal(ctx, meeting);
  else await stopInVexa(ctx, meeting);
  if (status === "in_progress") {
    const { meeting: updated } = await transition(ctx, meeting, "processing");
    await ctx.queue.push({ type: "meeting.poll", meetingId: meeting.id }).catch(() => {
      ctx.log.warn("meeting poll wakeup deferred", { meetingId: meeting.id, stage: "queue_wakeup" });
    });
    return updated;
  }
  const { meeting: updated } = await transition(ctx, meeting, "cancelled");
  return updated;
}

export async function updateMeetingDuration(ctx: AppContext, projectId: string, meetingId: string, update: MeetingDurationUpdate): Promise<MeetingRow> {
  return ctx.db.transaction(async (tx) => {
    const [meeting] = await tx.select().from(meetings)
      .where(and(eq(meetings.id, meetingId), eq(meetings.projectId, projectId))).for("update");
    if (!meeting) throw new ApiError("meeting_not_found", "Meeting not found. Details: TC-2185");
    if (isTerminal(meeting.status as MeetingStatus) || meeting.status === "processing") {
      throw new ApiError("invalid_request", "Duration can be changed while the notetaker is live. Details: TC-2185");
    }
    const maxDurationSeconds = "extend_by_seconds" in update
      ? Math.min(MAX_MEETING_DURATION_SECONDS, meeting.maxDurationSeconds + update.extend_by_seconds)
      : update.max_duration_seconds ?? MAX_MEETING_DURATION_SECONDS;
    const [updated] = await tx.update(meetings).set({
      maxDurationSeconds,
      scheduledStopAt: new Date(meeting.createdAt.getTime() + maxDurationSeconds * 1000),
    }).where(eq(meetings.id, meeting.id)).returning();
    return updated!;
  });
}

export async function stopMeetingIfDurationElapsed(ctx: AppContext, meetingId: string, now = new Date()): Promise<boolean> {
  return ctx.db.transaction(async (tx) => {
    const [meeting] = await tx.select().from(meetings).where(eq(meetings.id, meetingId)).for("update");
    if (!meeting?.scheduledStopAt || meeting.scheduledStopAt > now
      || isTerminal(meeting.status as MeetingStatus) || meeting.status === "processing") return false;
    // The stop path uses the transaction's query methods, not the database client's pool. Details: TC-2185
    await stopMeeting({ ...ctx, db: tx as unknown as Db }, meeting, "duration_limit");
    return true;
  });
}

/**
 * Re-run finalization for a failed meeting whose capture-provider row is still retained.
 * The compare-and-set makes concurrent calls idempotent: only the caller that moves failed →
 * processing enqueues a poll. Completed and already-processing meetings are successful no-ops.
 */
export async function recoverMeeting(ctx: AppContext, meeting: MeetingRow): Promise<MeetingRow> {
  const status = meeting.status as MeetingStatus;
  if (status === "completed") return meeting;
  if (status === "processing") {
    // Repairs the crash window between the failed → processing commit and Redis delivery. A
    // duplicate poll is safe: transcript storage is an upsert and webhooks require the winning
    // terminal state transition.
    await ctx.queue.push({ type: "meeting.poll", meetingId: meeting.id }).catch(() => {
      ctx.log.warn("meeting recovery wakeup deferred", { meetingId: meeting.id, stage: "queue_wakeup" });
    });
    return meeting;
  }
  if (status !== "failed") {
    throw new ApiError("invalid_request", "Only failed meetings can be recovered.");
  }
  const hasRetainedCapture = meeting.platform === "signal" ? !!meeting.signalSessionId : !!meeting.vexaPlatform && !!meeting.vexaNativeMeetingId;
  if (!hasRetainedCapture) {
    throw new ApiError("invalid_request", "This meeting has no retained capture-provider record to recover.");
  }
  const updated = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(meetings)
      .set({
        status: "processing",
        errorCode: null,
        errorMessage: null,
      })
      .where(and(eq(meetings.id, meeting.id), eq(meetings.projectId, meeting.projectId), eq(meetings.status, "failed")))
      .returning();
    // A recovered meeting gets a fresh bounded recording-recovery round — but only over a
    // terminal outcome (TC-574): a live or unsettled admission is never reset, and the CAS on
    // status keeps duplicate recover calls from doing either transition or reset twice.
    if (row) await resetRecordingRecovery(tx, meeting.id);
    return row ?? null;
  });
  if (!updated) return (await getMeetingById(ctx, meeting.id)) ?? meeting;
  await ctx.queue.push({ type: "meeting.poll", meetingId: meeting.id }).catch(() => {
    // The processing row is durable and the worker scanner handles both lost acknowledgements and
    // a Redis outage. Returning it avoids falsely reporting a failed recovery to the caller.
    ctx.log.warn("meeting recovery wakeup deferred", { meetingId: meeting.id, stage: "queue_wakeup" });
  });
  return updated;
}

async function stopInVexa(ctx: AppContext, meeting: MeetingRow) {
  if (!meeting.vexaPlatform || !meeting.vexaNativeMeetingId) return;
  try {
    await ctx.vexa.stopBot(meeting.vexaPlatform, meeting.vexaNativeMeetingId);
  } catch (e) {
    if (e instanceof VexaHttpError && e.notFound) return;
    ctx.log.warn("vexa stopBot failed", { stage: "stop_provider", code: "provider_unavailable" });
  }
}

async function stopInSignal(ctx: AppContext, meeting: MeetingRow) {
  if (!meeting.signalSessionId) return;
  try { await ctx.signal.leave(meeting.signalSessionId); }
  catch { ctx.log.warn("signal leave failed", { stage: "stop_signal", code: "provider_unavailable" }); }
}

/**
 * Removes our record + transcript and the capture provider's copy (TC-3136): Vexa's audio, video,
 * attributed audio and transcript (its DELETE purges a terminal meeting and keeps a content-free
 * tombstone), plus signal tapes under the shared object prefixes. Our row is deleted LAST, and only
 * after the provider is read back and every object prefix lists empty; anything unconfirmed (a 409 while the
 * bot is still stopping, a provider that kept data, an unreachable object store) throws a retryable
 * `provider_unavailable` and keeps the row so the owner's retry resumes. Idempotent: every provider
 * call tolerates "already gone". A 404 row (planned, or already removed) verifies as gone. A meeting CODE can
 * recur, so only rows ptx recorded for this meeting are ever deleted: by code while the code resolves to our
 * row, otherwise by our row id once the row is checked to be this meeting's (`provider_row_not_ours`,
 * `provider_row_unproven` and `provider_row_unlinked` fail closed). When no row was recorded, the provider's
 * list is searched for one first (`findUnrecordedRows`).
 */
const DELETION_LEASE_MS = 15_000;

export async function deleteMeeting(ctx: AppContext, meeting: MeetingRow): Promise<void> {
  const fenced = await fenceAttributedDeletion(ctx, meeting.id);
  if (!fenced) return;
  const { token: deletionToken, providerAlreadyAdmitted } = fenced;
  let owns = true;
  const renewLease = async () => {
    if (!owns) return false;
    try {
      const renewed = await ctx.db.update(meetings).set({ deletionLeaseAt: new Date() })
        .where(and(eq(meetings.id, meeting.id), eq(meetings.deletionToken, deletionToken), eq(meetings.deletionOwnerId, ctx.attributedWorkerId)))
        .returning({ id: meetings.id });
      owns = renewed.length === 1;
    } catch {
      // A failed renewal cannot prove ownership. Stop rather than letting a stale caller perform
      // a provider operation or remove the successor's local row.
      owns = false;
    }
    return owns;
  };
  const leaseTimer = setInterval(() => { void renewLease(); }, Math.max(1_000, Math.floor(DELETION_LEASE_MS / 3)));
  try {
    if (meeting.platform === "signal") {
      if (!await renewLease()) return;
      if (!isTerminal(meeting.status as MeetingStatus)) await stopInSignal(ctx, meeting);
      if (!await renewLease()) return;
      if (meeting.signalSessionId && !providerAlreadyAdmitted) {
        const admitted = await admitProviderDeletion(ctx, meeting.id, deletionToken);
        if (admitted === "lost") return;
        if (admitted === "new") await ctx.signal.remove(meeting.signalSessionId);
      }
      await deleteLocalMeetingIfOwned(ctx, meeting.id, deletionToken);
      return;
    }
    let running = !isTerminal(meeting.status as MeetingStatus);
    if (!meeting.vexaPlatform) {
      // No start of this meeting recorded a provider row. Look for one before trusting that, and record it.
      if (!await renewLease()) return;
      const platform = toVexaPlatform(meeting.platform as Exclude<Platform, "signal">);
      const rows = await withVexaCodeLock(ctx, platform, meetingLockCodes(meeting), "try", () => findUnrecordedRows(ctx, meeting, platform)).catch((e) => {
        throw e instanceof VexaHttpError ? new ApiError("provider_unavailable", "Could not look up the meeting at the capture provider") : e;
      });
      if (rows.length) {
        const linked = await saveProviderRows(ctx, meeting.id, deletionToken, platform, rows);
        if (!linked) return;
        meeting = linked;
        running ||= rows.some((row) => row.status !== "completed" && row.status !== "failed");
      }
    }
    if (meeting.vexaPlatform) {
      // Resolve the object store first: if it is unconfigured or unprovisioned nothing can be verified, so
      // nothing is sent to the provider (no half-purged state for a delete that can only fail).
      purgeObjectStore(ctx);
      if (!await renewLease()) return;
      // The stop is code-addressed too (Vexa stops whichever bot the code names), so it takes the same lock a
      // start holds; a busy code aborts this attempt before anything is sent.
      if (running) await withVexaCodeLock(ctx, meeting.vexaPlatform, meetingLockCodes(meeting), "try", () => stopInVexa(ctx, meeting));
      if (!await renewLease()) return;
      // The provider's handles for THIS meeting (from ptx's own record, never from the meeting code), read
      // BEFORE its delete and saved on our row at the first attempt so every retry checks the same objects.
      const saved = (await ctx.db.select({ saved: meetings.deletionSnapshot }).from(meetings).where(eq(meetings.id, meeting.id)))[0]?.saved ?? null;
      const snapshot = await snapshotVexaMeeting(ctx, meeting, saved);
      if (!await saveDeletionSnapshot(ctx, meeting.id, deletionToken, saved, snapshot)) return;
      if (!await renewLease()) return;
      // The delete goes by code only when Vexa resolves that code to our own row, otherwise by our row id. Hold
      // the per-code lock from that check until the delete returns, so no bot start for the same code can
      // slip a newer row in between. A busy code aborts this attempt (retryable, nothing sent).
      const sent = await withVexaCodeLock(ctx, meeting.vexaPlatform, meetingLockCodes(meeting), "try", async () => {
        const plan = await planProviderDelete(ctx, meeting, snapshot);
        const admitted = !plan.rows.length ? "skipped" : providerAlreadyAdmitted ? "already" : await admitProviderDeletion(ctx, meeting.id, deletionToken);
        if (admitted === "lost") return "lost" as const;
        if (admitted === "new") {
          try {
            await sendProviderDelete(ctx, meeting, plan);
          } catch (e) {
            ctx.log.warn("vexa deleteMeeting failed", { stage: "delete_provider", code: e instanceof VexaHttpError && e.conflict ? "provider_conflict" : "provider_unavailable" });
            // A received HTTP rejection (409: the bot lifecycle still owns the row; or a 5xx) means the delete
            // did not finish, so release the admission and the fence for a later attempt, which checks the rows
            // again. A timeout or transport loss is an unknown outcome and keeps the admission (fail closed).
            if (e instanceof VexaHttpError) await releaseRejectedProviderDeletion(ctx, meeting.id, deletionToken);
            throw new ApiError("provider_unavailable", "Could not delete the meeting from the capture provider");
          }
          if (!await otherRowUntouched(ctx, plan)) return "other_row_changed" as const;
        }
        return "sent" as const;
      });
      if (sent === "lost") return;
      if (!await renewLease()) return;
      // The receipt is not proof, and an admitted-but-unknown earlier attempt is not proof either: read
      // the provider back. Our row (the only handle on the owner's retry) stays until everything is gone.
      const gap = sent === "other_row_changed" ? sent : await vexaPurgeGap(ctx, snapshot);
      if (gap) {
        ctx.log.warn("capture provider delete not confirmed", { stage: "delete_verify", code: gap });
        // Clear the admission so the next attempt sends the (idempotent) delete again, and free the fence.
        await releaseRejectedProviderDeletion(ctx, meeting.id, deletionToken);
        await releaseUnadmittedDeletion(ctx, meeting.id, deletionToken);
        throw unverified(gap);
      }
      try {
        await purgeMeetingObjects(ctx, snapshot);
      } catch (e) {
        ctx.log.warn("capture object purge not confirmed", { stage: "delete_objects", code: e instanceof ApiError ? "objects_unverified" : "object_store_unavailable" });
        // The provider is verified purged; only objects remain. Free the fence so the owner's retry runs at once.
        await releaseRejectedProviderDeletion(ctx, meeting.id, deletionToken);
        await releaseUnadmittedDeletion(ctx, meeting.id, deletionToken);
        if (!(e instanceof ApiError)) throw unverified("object_store_unavailable");
        throw e;
      }
      if (!await renewLease()) return;
    }
    await deleteLocalMeetingIfOwned(ctx, meeting.id, deletionToken);
  } catch (error) {
    // Unknown provider outcomes retain the admission marker and therefore stay fail-closed. A
    // stale owner cannot clear its successor's fence, and a later owner reconciles the admitted
    // deletion without sending it again.
    // A busy code sent nothing: expire the lease so the owner's retry takes over at once instead of waiting
    // it out (an admission an earlier attempt left is kept; the takeover reconciles it).
    if (error instanceof CodeBusyError) await expireDeletionLease(ctx, meeting.id, deletionToken);
    if (!providerAlreadyAdmitted) await releaseUnadmittedDeletion(ctx, meeting.id, deletionToken);
    throw error;
  } finally {
    clearInterval(leaseTimer);
  }
}

async function admitProviderDeletion(ctx: AppContext, meetingId: string, token: string): Promise<"new" | "already" | "lost"> {
  return ctx.db.transaction(async (tx) => {
    const [current] = await tx.select().from(meetings).where(eq(meetings.id, meetingId)).for("update");
    if (!current || current.deletionToken !== token || current.deletionOwnerId !== ctx.attributedWorkerId) return "lost";
    if (current.deletionProviderAdmittedAt) return "already";
    await tx.update(meetings).set({ deletionProviderAdmittedAt: new Date(), deletionLeaseAt: new Date() })
      .where(and(eq(meetings.id, meetingId), eq(meetings.deletionToken, token), eq(meetings.deletionOwnerId, ctx.attributedWorkerId)));
    return "new";
  });
}

async function deleteLocalMeetingIfOwned(ctx: AppContext, meetingId: string, token: string): Promise<boolean> {
  const deleted = await ctx.db.delete(meetings).where(and(eq(meetings.id, meetingId), eq(meetings.deletionToken, token), eq(meetings.deletionOwnerId, ctx.attributedWorkerId))).returning({ id: meetings.id });
  return deleted.length === 1;
}

/** Records the provider rows found for a meeting that had none, under the deletion fence; null when this caller no longer owns it. */
async function saveProviderRows(ctx: AppContext, meetingId: string, token: string, platform: string, rows: VexaMeetingResponse[]): Promise<MeetingRow | null> {
  const [linked] = await ctx.db.update(meetings).set({
    vexaPlatform: platform,
    deletionSnapshot: { ids: rows.map((row) => row.id).sort((a, b) => a - b), users: {}, recordings: {} },
  }).where(and(eq(meetings.id, meetingId), eq(meetings.deletionToken, token), eq(meetings.deletionOwnerId, ctx.attributedWorkerId))).returning();
  return linked ?? null;
}

/** Persists what the provider held, under the deletion fence; false when this caller no longer owns it. */
async function saveDeletionSnapshot(ctx: AppContext, meetingId: string, token: string, saved: VexaPurgeSnapshot | null, next: VexaPurgeSnapshot): Promise<boolean> {
  if (saved && JSON.stringify(saved) === JSON.stringify(next)) return true;
  const written = await ctx.db.update(meetings).set({ deletionSnapshot: next })
    .where(and(eq(meetings.id, meetingId), eq(meetings.deletionToken, token), eq(meetings.deletionOwnerId, ctx.attributedWorkerId)))
    .returning({ id: meetings.id });
  return written.length === 1;
}

async function expireDeletionLease(ctx: AppContext, meetingId: string, token: string): Promise<void> {
  await ctx.db.update(meetings).set({ deletionLeaseAt: new Date(0) })
    .where(and(eq(meetings.id, meetingId), eq(meetings.deletionToken, token), eq(meetings.deletionOwnerId, ctx.attributedWorkerId)));
}

async function releaseUnadmittedDeletion(ctx: AppContext, meetingId: string, token: string): Promise<void> {
  await ctx.db.update(meetings).set({ dispatchBlocked: false, deletionToken: null, deletionOwnerId: null, deletionLeaseAt: null })
    .where(and(eq(meetings.id, meetingId), eq(meetings.deletionToken, token), eq(meetings.deletionOwnerId, ctx.attributedWorkerId), sql`${meetings.deletionProviderAdmittedAt} is null`));
}

async function releaseRejectedProviderDeletion(ctx: AppContext, meetingId: string, token: string): Promise<void> {
  await ctx.db.update(meetings).set({ deletionProviderAdmittedAt: null })
    .where(and(eq(meetings.id, meetingId), eq(meetings.deletionToken, token), eq(meetings.deletionOwnerId, ctx.attributedWorkerId)));
}

/** Claim deletion only after any admitted attributed request has settled. */
async function fenceAttributedDeletion(ctx: AppContext, meetingId: string): Promise<{ token: string; providerAlreadyAdmitted: boolean } | null> {
  const token = crypto.randomUUID();
  for (;;) {
    const result = await ctx.db.transaction(async (tx) => {
      const [current] = await tx.select().from(meetings).where(eq(meetings.id, meetingId)).for("update");
      if (!current) return { token: null, waiting: false, providerAlreadyAdmitted: false };
      // Another deletion owns the provider call while its renewable lease is fresh. A dead owner
      // that crashed immediately after fencing is safely replaced under this row lock.
      const leaseLive = !!current.deletionLeaseAt && current.deletionLeaseAt.getTime() > Date.now() - DELETION_LEASE_MS;
      if (current.deletionToken && leaseLive) return { token: null, waiting: true, providerAlreadyAdmitted: false };
      if (current.dispatchBlocked && !current.deletionToken) return { token: null, waiting: true, providerAlreadyAdmitted: false };
      const active = await tx.select({ id: attributedBatches.id }).from(attributedBatches)
        .where(and(eq(attributedBatches.meetingId, meetingId), isNotNull(attributedBatches.dispatchToken))).for("update");
      if (active.length) return { token: null, waiting: true, providerAlreadyAdmitted: false };
      await tx.update(meetings).set({ dispatchBlocked: true, deletionToken: token, deletionOwnerId: ctx.attributedWorkerId, deletionLeaseAt: new Date() }).where(eq(meetings.id, meetingId));
      return { token, waiting: false, providerAlreadyAdmitted: !!current.deletionProviderAdmittedAt };
    });
    if (!result.waiting) return result.token ? { token: result.token, providerAlreadyAdmitted: result.providerAlreadyAdmitted } : null;
    await Bun.sleep(10);
  }
}

// ---- serialization ----

export function serializeMeeting(m: MeetingRow, transcript: TranscriptRow | null | undefined, needsHelpEnabled: boolean) {
  const status = clientStatus(m.status as MeetingStatus, needsHelpEnabled);
  return {
    id: m.id,
    object: "meeting",
    status,
    platform: m.platform as Platform,
    meeting_url: m.meetingUrl,
    bot: { name: m.botName, joined_at: m.startedAt?.toISOString() ?? null },
    transcript: { status: transcriptStatus(status, !!transcript), ...(transcript ? { version: transcript.version } : {}) },
    created_at: m.createdAt.toISOString(),
    started_at: m.startedAt?.toISOString() ?? null,
    max_duration_seconds: m.maxDurationSeconds,
    scheduled_stop_at: m.scheduledStopAt?.toISOString() ?? null,
    ended_at: m.endedAt?.toISOString() ?? null,
    completed_at: m.completedAt?.toISOString() ?? null,
    metadata: m.metadata ?? {},
    ...(m.captureDiagnostics ? { capture: clientCaptureView(m.captureDiagnostics, needsHelpEnabled) } : {}),
    ...(status === "needs_help" ? { status_message: NEEDS_HELP_MESSAGE } : {}),
    ...(transcript ? transcriptProviderFields(transcript) : {}),
    ...(status === "failed" && m.errorCode
      ? { error: { type: errorTypeFor(m.errorCode as ErrorCode), code: m.errorCode, message: m.errorMessage ?? "" } }
      : {}),
  };
}

/** An unresolved-speaker range or recording fallback marks the transcript partial, never failed. */
export function transcriptIsPartial(t: TranscriptRow): boolean {
  const value: unknown = typeof t.segmentsJson === "string" ? JSON.parse(t.segmentsJson) : t.segmentsJson;
  return !!value && typeof value === "object" && "partial" in value && value.partial === true;
}

/** The provider that produced the stored Vexa transcript. */
export function transcriptProviderFields(t: TranscriptRow) {
  return {
    transcript_provider: t.provider,
    ...(transcriptIsPartial(t) ? { transcript_partial: true } : {}),
  };
}

function transcriptStatus(status: MeetingStatus, hasTranscript: boolean) {
  if (hasTranscript) return "completed";
  if (status === "processing") return "processing";
  if (status === "failed" || status === "cancelled") return "unavailable";
  return "pending";
}

export function serializeTranscript(m: MeetingRow, t: TranscriptRow, needsHelpEnabled: boolean) {
  // jsonb drivers return objects for new rows. Earlier writers double-encoded this value, so
  // accept a legacy JSON string on reads until those rows are naturally replaced.
  const value = typeof t.segmentsJson === "string" ? JSON.parse(t.segmentsJson) : t.segmentsJson;
  const body = value as { speakers: unknown[]; segments: unknown[]; text: string; partial?: boolean; gaps?: unknown[] };
  return {
    meeting_id: m.id,
    status: "completed",
    version: t.version,
    published_at: (t.publishedAt ?? t.createdAt).toISOString(),
    language: t.language,
    duration_seconds: t.durationSeconds,
    provider: t.provider,
    ...(m.captureDiagnostics ? { capture: clientCaptureView(m.captureDiagnostics, needsHelpEnabled) } : {}),
    speakers: body.speakers,
    segments: body.segments,
    text: body.text,
    ...(body.partial === true ? { partial: true } : {}),
    // Captured speech no path could transcribe (TC-758); present only when there is some.
    ...(Array.isArray(body.gaps) && body.gaps.length ? { gaps: body.gaps } : {}),
    created_at: t.createdAt.toISOString(),
  };
}
