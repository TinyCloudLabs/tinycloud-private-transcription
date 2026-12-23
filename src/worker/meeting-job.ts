import type { AppContext } from "../context.ts";
import type { MeetingRow } from "../db/schema.ts";
import { ApiError } from "../domain/errors.ts";
import type { Platform } from "../domain/platform.ts";
import { clientStatus, isTerminal, mapVexaFailure, mapVexaStatus, type MeetingStatus } from "../domain/state.ts";
import { effectiveJoinDeadline, isJoinObservation, isJoinOpen, JOIN_DEADLINE_FAILURE } from "../domain/join-deadline.ts";
import { VexaHttpError } from "../providers/vexa/client.ts";
import { adaptVexaSegments, completionReasonOf } from "../providers/vexa/adapter.ts";
import { toVexaPlatform } from "../providers/vexa/platform-map.ts";
import { completeMeetingWithTranscript, failMeeting, findLiveMeetingForNativeId, getMeetingById, loadJoinClock, setDispatchFallback, startJoinClock, stopMeetingIfDurationElapsed, transition } from "../services/meetings.ts";
import { enqueueMeetingWebhook } from "../webhooks/dispatcher.ts";
import { observeCapture, recordCapture } from "../services/capture.ts";
import { meetingLockCodes, withVexaCodeLock } from "../services/vexa-code-lock.ts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { attributedTranscriptionRuns, meetings } from "../db/schema.ts";
import { normalizeSegments } from "../domain/transcript.ts";
import { openSignalCapability } from "../providers/signal/capability.ts";
import { AttributedStagingError, markAttributedRecovery, resumeAttributedRun, stageAttributedManifest, type AttributedStageOutcome } from "../services/attributed-transcription.ts";
import { admitRecordingRecovery, failMeetingUnlessRecoveryLive, fetchRetainedRecording, heartbeatRecordingRecovery, RecoveryRecordingNotReadyError, recoveryAckBudgetMs, releaseRecordingRecovery, settleRecordingRecovery } from "../services/recording-recovery.ts";
import type { VexaAttributedAudioManifest, VexaTranscriptionResponse } from "../providers/vexa/types.ts";
import type { TranscriptionInput } from "../providers/transcription/types.ts";
import type { Job } from "./queue.ts";

const MAX_START_ATTEMPTS = 3;
const MAX_RECOVERY_ATTEMPTS = 3;
const usesAttributedCapture = (ctx: AppContext, meeting: MeetingRow) => ctx.config.attributedTranscriptionEnabled && meeting.platform === "google_meet";
// The only Vexa container shape we retain is its documented opaque runtime handle. Provider
// responses are untrusted: URLs, text, and arbitrary identifiers must never become SQL data.
const safeVexaBotId = (value: unknown): string | undefined =>
  typeof value === "string" && value.length <= 128 && /^[a-z0-9][a-z0-9._:-]*$/i.test(value) && !/private|credential|secret|token|https?:/i.test(value) ? value : undefined;
const safeProviderNativeId = (value: unknown): string | undefined =>
  typeof value === "string" && /^[a-z0-9][a-z0-9.@-]{0,127}$/i.test(value) && !/private|credential|secret|token|https?:/i.test(value) ? value : undefined;
const safeVexaMeetingId = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : undefined;

// The TTL bounds how long an orphaned lease (worker crash, dropped job) can suppress wakeup
// reconciliation before expiry re-arms it — it never bounds how long a job may run, because the
// owning job renews it continuously (see handleMeetingPoll, handleMeetingStart). Three poll
// intervals keeps repairs at ~3x the normal wakeup latency while giving each renewal two
// missed-beat margin, independent of the Vexa request timeout (15 s by default) since renewal
// covers provider stalls too. Start chains share the TTL: seat waits re-enqueue at most one
// poll interval out and a start job's provider call is bounded by the same timeout.
const chainLeaseTtlMs = (ctx: AppContext) => ctx.config.vexa.pollIntervalMs * 3;

/**
 * Starts a poll chain for a freshly dispatched capture. The lease is claimed before the delayed
 * job lands so the job already owns the chain; a live lease means a chain is polling already and
 * needs no wakeup. If Redis blips mid-claim a tokenless job is still pushed — it no-ops on a live
 * lease and claims an expired one itself. After pushing, ownership is re-verified so a wakeup that
 * raced in between cannot ride the fresh chain's tail.
 */
async function startPollChain(ctx: AppContext, meetingId: string, delayMs: number): Promise<void> {
  const token = crypto.randomUUID();
  const claimed = await ctx.queue.claimPollLease(meetingId, token, chainLeaseTtlMs(ctx)).catch(() => null);
  if (claimed === false) return;
  const job: Job = { type: "meeting.poll", meetingId, ...(claimed ? { pollToken: token } : {}) };
  await ctx.queue.push(job, delayMs);
  if (claimed && (await ctx.queue.renewPollLease(meetingId, token, delayMs + chainLeaseTtlMs(ctx)).catch(() => null)) === false) {
    await ctx.queue.removeDelayed(job).catch(() => {});
  }
}

/**
 * Job: meeting.start — ask Vexa to send a bot, or reserve a Signal seat. One live start chain
 * per meeting: the job claims the lease before anything else (a Signal seat wait re-enqueues
 * itself under this token, so every hop — including a heartbeat wakeup — shares the attempt
 * counter and the join-timeout bound fires once). A wakeup that cannot claim exits; an orphaned
 * lease expires and reconciliation starts a fresh chain.
 */
export async function handleMeetingStart(ctx: AppContext, meetingId: string, attempt = 1, startToken?: string, wakeupId?: string): Promise<void> {
  const token = startToken ?? crypto.randomUUID();
  // A tracked wakeup deletes only its own marker: untracked tokenless jobs (create/stop/recover
  // pushes) carry no wakeupId and must not free a marker they do not own.
  if (wakeupId) await ctx.queue.releaseStartWakeup(meetingId, wakeupId).catch(() => {});
  if (!(await ctx.queue.claimStartLease(meetingId, token, chainLeaseTtlMs(ctx)))) return;
  let chainAlive = false;
  const continueStart = async (delayMs: number, nextAttempt: number) => {
    // Re-verify and extend ownership to cover the delay plus the next job's own TTL before the
    // push lands; a lost lease (or Redis outage) ends this chain and reconciliation re-arms it.
    if (await ctx.queue.renewStartLease(meetingId, token, delayMs + chainLeaseTtlMs(ctx))) {
      const job: Job = { type: "meeting.start", meetingId, attempt: nextAttempt, startToken: token };
      await ctx.queue.push(job, delayMs);
      // Re-verify after the push; failure means the lease was already lost and the just-pushed
      // hop must not survive as a zombie chain.
      if (await ctx.queue.renewStartLease(meetingId, token, delayMs + chainLeaseTtlMs(ctx))) {
        chainAlive = true;
        return;
      }
      await ctx.queue.removeDelayed(job).catch(() => {});
    }
    ctx.log.warn("start chain lost its lease; not re-enqueueing", { meetingId, stage: "start", code: "lease_lost" });
  };
  // Renewal while the job works keeps the lease alive through provider stalls longer than the
  // TTL (a Vexa createBot or Signal dispatch may take up to the request timeout). A failed beat
  // only means Redis or ownership is gone; continueStart's own renewal is the authoritative gate.
  const renewal = setInterval(() => {
    ctx.queue.renewStartLease(meetingId, token, chainLeaseTtlMs(ctx)).catch(() => {});
  }, Math.max(10, Math.floor(chainLeaseTtlMs(ctx) / 3)));
  try {
    let meeting = await getMeetingById(ctx, meetingId);
    if (!meeting || meeting.status !== "queued") return;
    if (meeting.scheduledStopAt && meeting.scheduledStopAt <= new Date()) {
      await stopMeetingIfDurationElapsed(ctx, meeting.id);
      meeting = await getMeetingById(ctx, meetingId);
      if (!meeting || meeting.status !== "queued") return;
    }
    if (meeting.platform === "signal") return await handleSignalStart(ctx, meeting, attempt, continueStart);
    const vexaPlatform = toVexaPlatform(meeting.platform as Exclude<Platform, "signal">);
    try {
      // Held across the provider call: a code-addressed delete of an older meeting on the same code is
      // refused while this start is in flight, and afterwards sees the newer row instead of purging it
      // (TC-3136). A start waits behind a delete's short check-and-send.
      const created = await withVexaCodeLock(ctx, vexaPlatform, meetingLockCodes(meeting), "wait", async () => !await mayStart(ctx, meetingId) ? null : ctx.vexa.createBot({
        platform: vexaPlatform,
        native_meeting_id: meeting.vexaNativeMeetingId,
        meeting_url: meeting.meetingUrl,
        bot_name: meeting.botName ?? undefined,
        language: meeting.language ?? undefined,
        // Keep the established Vexa contract untouched unless the new producer was explicitly
        // selected.  A disabled flag is a compatibility boundary, not a partial rollout.
        ...(usesAttributedCapture(ctx, meeting)
          ? { transcribe_enabled: false, recording_enabled: true, attributed_audio_enabled: true }
          : { transcribe_enabled: true, ...(ctx.transcriptRecovery ? { recording_enabled: true } : {}) }),
        // Vexa otherwise applies its ten-minute deployment fallback. Pin every TinyCloud meeting to
        // our configurable audio-silence window. This can expire with humans still connected;
        // participant presence does not veto Vexa's silence verdict.
        automatic_leave: { max_time_left_alone: ctx.config.vexa.maxTimeLeftAloneMs },
      }));
      if (!created) return;
      // Prefer our already-validated, request-derived identity. A provider-derived replacement is
      // retained only when it is a narrow opaque identifier, never arbitrary returned text/URLs.
      const vexaNativeMeetingId = created.native_meeting_id === meeting.vexaNativeMeetingId
        ? meeting.vexaNativeMeetingId
        : safeProviderNativeId(created.native_meeting_id) ?? meeting.vexaNativeMeetingId;
      // Attributed audio is addressed by Vexa's numeric row id.  Do not put an untrusted provider
      // handle in SQL and never fall back to a value which can later enter an API/webhook payload.
      const vexaMeetingId = usesAttributedCapture(ctx, meeting) ? safeVexaMeetingId(created.id) : undefined;
      if (usesAttributedCapture(ctx, meeting) && !vexaMeetingId) throw new ApiError("provider_unavailable", "Capture provider returned an invalid meeting identity.");
      const dispatched = await recordCapture(ctx, meeting, {
        silence_timeout_ms: ctx.config.vexa.maxTimeLeftAloneMs,
        live_transcription_requested: !usesAttributedCapture(ctx, meeting),
      });
      const providerRow = {
        // Platform is request-derived and allowlisted. A provider response must not replace it.
        vexaPlatform,
        vexaNativeMeetingId,
        ...(vexaMeetingId ? { vexaMeetingId } : {}),
        ...(safeVexaBotId(created.bot_container_id) ? { vexaBotId: safeVexaBotId(created.bot_container_id) } : {}),
      };
      const { meeting: updated, changed } = await transition(ctx, dispatched, "joining", providerRow);
      if (changed) {
        ctx.log.info("bot dispatched", { meetingId, stage: "dispatch_admitted" });
        await setDispatchFallback(ctx, meetingId, new Date(Date.now() + ctx.config.joinDispatchFallbackSeconds * 1000));
        await startPollChain(ctx, meetingId, ctx.config.vexa.pollIntervalMs);
        // Worker-side join deadline: Vexa's awaiting_admission timeout is opaque, so a never-admitted
        // bot needs a backstop. It fires at the dispatch fallback; the first observation starts the real clock.
        await ctx.queue.push({ type: "meeting.join_deadline", meetingId }, ctx.config.joinDispatchFallbackSeconds * 1000);
      } else {
        // Stopped while we were dispatching the bot: record its provider row anyway, for a later delete, and
        // don't leave it orphaned in Vexa.
        await ctx.db.update(meetings).set(providerRow).where(and(eq(meetings.id, meetingId), isNull(meetings.vexaPlatform)));
        if (updated.status === "cancelled" && vexaNativeMeetingId) await ctx.vexa.stopBot(vexaPlatform, vexaNativeMeetingId).catch(() => {});
      }
    } catch (e) {
      await handleStartError(ctx, meeting, e, attempt, continueStart);
    }
  } finally {
    clearInterval(renewal);
    // No continuation was enqueued: free the lease so heartbeat reconciliation can start a fresh
    // chain on the next heartbeat instead of waiting out the TTL.
    if (!chainAlive) await ctx.queue.releaseStartLease(meetingId, token).catch(() => {});
  }
}

/**
 * Read under the code lock: waiting for it can outlast a stop or a delete of this meeting, and no bot may start
 * after either. A queued meeting has a provider row only when an unfinished delete found and recorded it.
 */
async function mayStart(ctx: AppContext, meetingId: string): Promise<boolean> {
  const meeting = await getMeetingById(ctx, meetingId);
  return meeting?.status === "queued" && !meeting.dispatchBlocked && !meeting.vexaPlatform;
}

type ContinueStart = (delayMs: number, nextAttempt: number) => Promise<void>;

async function handleStartError(ctx: AppContext, meeting: MeetingRow, e: unknown, attempt: number, continueStart: ContinueStart) {
  // Vexa answers 429 at its user's max_concurrent_bots. PTX admission already reserved this
  // meeting's slot, so the refusal is transient (e.g. a leaving bot Vexa still counts): retry while
  // the row stays queued, bounded by a durable deadline on the row, and keep the 5xx budget intact.
  if (e instanceof VexaHttpError && e.status === 429) {
    const delayMs = ctx.config.vexa.capacityRetryIntervalMs;
    if (Date.now() + delayMs <= meeting.createdAt.getTime() + ctx.config.vexa.capacityRetryWindowMs) {
      ctx.log.info("vexa bot capacity busy; retrying", { meetingId: meeting.id, attempt, stage: "create", code: "capacity_exhausted" });
      // A queue/Redis failure must not fail the meeting: reconciliation re-arms the start chain.
      await continueStart(delayMs, attempt).catch(() =>
        ctx.log.warn("vexa capacity wait lost its wakeup; reconciliation will re-arm", { meetingId: meeting.id, stage: "start", code: "queue_unavailable" }));
      return;
    }
  }
  const retryable = e instanceof ApiError && (e.code === "provider_unavailable" || e.code === "provider_timeout");
  const vexa5xx = e instanceof VexaHttpError && e.status >= 500;
  if ((retryable || vexa5xx) && attempt < MAX_START_ATTEMPTS) {
    ctx.log.warn("vexa createBot failed, retrying", { meetingId: meeting.id, attempt, stage: "create", code: e instanceof ApiError ? e.code : "provider_error" });
    await continueStart(1_000 * attempt, attempt + 1);
    return;
  }
  // Vexa answers 409 when its one user already has a bot in this meeting. If that bot is another
  // live PTX meeting (any project: they all share the Vexa user), say so without naming it (TC-581).
  if (e instanceof VexaHttpError && e.status === 409 && meeting.vexaNativeMeetingId) {
    const vexaPlatform = toVexaPlatform(meeting.platform as Exclude<Platform, "signal">);
    if (await findLiveMeetingForNativeId(ctx, vexaPlatform, meeting.vexaNativeMeetingId, meeting.id)) {
      ctx.log.warn("vexa createBot refused: meeting already captured", { meetingId: meeting.id, stage: "create", code: "meeting_already_captured" });
      const { meeting: failed, changed } = await failMeeting(ctx, meeting, "meeting_already_captured", "Another notetaker from this service is already in this meeting.");
      if (changed) await enqueueMeetingWebhook(ctx, failed, "meeting.failed");
      return;
    }
  }
  ctx.log.error("vexa createBot failed", { meetingId: meeting.id, stage: "create", code: e instanceof ApiError ? e.code : "provider_error" });
  // Vexa still refused after the capacity retry window (its max_concurrent_bots is kept equal to
  // VEXA_MAX_CONCURRENT_BOTS; API admission normally rejects first) (TC-902).
  const code = e instanceof ApiError ? e.code
    : e instanceof VexaHttpError && e.status === 409 ? "meeting_join_failed"
    : e instanceof VexaHttpError && e.status === 429 ? "capacity_exhausted"
    : "provider_unavailable";
  const message =
    code === "meeting_join_failed"
      ? "A bot is already in this meeting or the meeting could not be joined."
      : code === "capacity_exhausted"
        ? "All meeting notetakers were busy when this meeting started. Try again when one of the current meetings ends."
      : e instanceof ApiError
        ? e.message
        : "Meeting capture provider is unavailable.";
  const { meeting: failed, changed } = await failMeeting(ctx, meeting, code, message);
  if (changed) await enqueueMeetingWebhook(ctx, failed, "meeting.failed");
}

/**
 * Job: meeting.join_deadline — fires at the end of the join window. The window opens at the first
 * observed pre-admission state (joinTimeoutSeconds from that observation; needs_help is extended to
 * joinNeedsHelpMaxSeconds from it), or at the dispatch fallback until one is observed. While the
 * window is still open the job re-arms for the remaining time. Once it has passed, the meeting is
 * failed and its bot stopped. in_progress is never touched.
 */
export async function handleJoinDeadline(ctx: AppContext, meetingId: string): Promise<void> {
  const meeting = await getMeetingById(ctx, meetingId);
  if (!meeting || !isJoinOpen(meeting.status)) return;
  const clock = await loadJoinClock(ctx, meeting);
  const remainingMs = effectiveJoinDeadline(clock, ctx.config).getTime() - Date.now();
  if (remainingMs > 0) {
    await ctx.queue.push({ type: "meeting.join_deadline", meetingId }, remainingMs);
    return;
  }
  await failJoinDeadline(ctx, meeting);
}

/**
 * Fails a join attempt whose window has closed, then stops its bot. Returns whether this call failed
 * the meeting. The failure runs first: its row lock re-checks that the meeting is still in the join-open
 * status read here, and only a transition that lands stops the bot. A bot that went active in between is
 * left running. Shared by the job and the poll.
 */
export async function failJoinDeadline(ctx: AppContext, meeting: MeetingRow): Promise<boolean> {
  const open = clientStatus(meeting.status as MeetingStatus, ctx.config.needsHelpStateEnabled);
  if (!isJoinOpen(open)) return false;
  const f = JOIN_DEADLINE_FAILURE[open];
  const { meeting: failed, changed } = await failMeeting(ctx, meeting, f.code, f.message);
  if (!changed) return false;
  const stopping = await recordCapture(ctx, failed, { stop_requested_at: new Date().toISOString(), stop_requested_by: "join_deadline" });
  ctx.log.warn("join deadline exceeded; failing meeting", { meetingId: meeting.id, status: open });
  if (stopping.platform === "signal" && stopping.signalSessionId) {
    await ctx.signal.leave(stopping.signalSessionId).catch(() => {});
  } else if (stopping.vexaPlatform && stopping.vexaNativeMeetingId) {
    await ctx.vexa.stopBot(stopping.vexaPlatform, stopping.vexaNativeMeetingId).catch((e) => {
      if (!(e instanceof VexaHttpError && e.notFound)) ctx.log.warn("vexa stopBot failed at join deadline", { meetingId: meeting.id, stage: "join_deadline_stop", code: "provider_error" });
    });
  }
  await enqueueMeetingWebhook(ctx, stopping, "meeting.failed");
  return true;
}

/** Job: meeting.poll — sync status from Vexa; finalize when the bot has left. */
export async function handleMeetingPoll(ctx: AppContext, meetingId: string, recoveryAttempt = 1, pollToken?: string, stagingAttempt = 0, wakeupId?: string): Promise<void> {
  // One live poll chain per meeting. Claim before anything else (including the meeting read):
  // every millisecond between pop and claim eats the lease TTL the previous hop reserved, and a
  // chain job that finds the meeting gone or finished still frees the lease it carried so a
  // recover/stop wakeup inside the TTL window is not swallowed as a duplicate of a dead chain.
  const token = pollToken ?? crypto.randomUUID();
  // A tracked wakeup deletes only its own marker; untracked tokenless jobs carry no wakeupId.
  if (wakeupId) await ctx.queue.releasePollWakeup(meetingId, wakeupId).catch(() => {});
  if (!(await ctx.queue.claimPollLease(meetingId, token, chainLeaseTtlMs(ctx)))) return;
  // Lease loss observed anywhere downstream (a renewal that definitively returns false). Once
  // ownership is gone it cannot come back under this token, so the flag only ever turns on.
  let leaseLost = false;
  let chainAlive = false;
  const noteRenewal = (renewed: boolean) => {
    // A definitive false means the token no longer owns the lease; it can never own it again.
    if (!renewed) leaseLost = true;
    return renewed;
  };
  const continuePoll = async (delayMs: number, attempt = recoveryAttempt, nextStagingAttempt = stagingAttempt) => {
    // Re-verify and extend ownership to cover the delay plus the next job's own TTL before the
    // push lands. If the lease was lost (or Redis is down), letting this hop fail is cheaper than
    // spawning a chain that cannot renew: the job exits chainless and reconciliation re-arms it.
    if (noteRenewal(await ctx.queue.renewPollLease(meetingId, token, delayMs + chainLeaseTtlMs(ctx)))) {
      const job: Job = { type: "meeting.poll", meetingId, recoveryAttempt: attempt, ...(nextStagingAttempt ? { stagingAttempt: nextStagingAttempt } : {}), pollToken: token };
      await ctx.queue.push(job, delayMs);
      // Re-verify after the push; a wakeup cannot claim a live lease, so failure here means the
      // lease was already lost and the just-pushed hop must not survive as a zombie chain.
      if (noteRenewal(await ctx.queue.renewPollLease(meetingId, token, delayMs + chainLeaseTtlMs(ctx)))) {
        chainAlive = true;
        return;
      }
      await ctx.queue.removeDelayed(job).catch(() => {});
    }
    ctx.log.warn("poll chain lost its lease; not re-enqueueing", { meetingId, stage: "poll", code: "lease_lost" });
  };
  /**
   * Fail-closed ownership re-check at paid work boundaries (TC-574). A definitive false — or a
   * prior renewal's definitive false — marks this chain a zombie; a Redis error is treated the
   * same because an unverifiable lease may already be owned by another worker. Losing chains
   * must exit: the new owner's poll or heartbeat reconciliation continues the meeting.
   */
  const stillOwnsLease = async (): Promise<boolean> => {
    if (leaseLost) return false;
    try {
      if (noteRenewal(await ctx.queue.renewPollLease(meetingId, token, chainLeaseTtlMs(ctx)))) return true;
    } catch {
      // Ownership is unverifiable without Redis; paid work stays skipped either way.
    }
    ctx.log.warn("poll chain lost its lease before paid work; skipping", { meetingId, stage: "poll", code: "lease_lost" });
    return false;
  };
  // Renewal while the job works keeps the lease alive through provider stalls longer than the TTL
  // (Vexa calls may take up to the request timeout) and through queue backpressure. A failed beat
  // only means Redis or ownership is gone; continuePoll's own renewal is the authoritative gate.
  const renewal = setInterval(() => {
    ctx.queue.renewPollLease(meetingId, token, chainLeaseTtlMs(ctx)).then(noteRenewal).catch(() => {});
  }, Math.max(10, Math.floor(chainLeaseTtlMs(ctx) / 3)));
  try {
    const meeting = await getMeetingById(ctx, meetingId);
    if (!meeting || isTerminal(meeting.status as MeetingStatus)) return;
    await pollMeeting(ctx, meeting, recoveryAttempt, continuePoll, stagingAttempt, stillOwnsLease);
  } finally {
    clearInterval(renewal);
    // No continuation was enqueued: free the lease so heartbeat reconciliation can start a fresh
    // chain on the next heartbeat instead of waiting out the TTL.
    if (!chainAlive) await ctx.queue.releasePollLease(meetingId, token).catch(() => {});
  }
}

type ContinuePoll = (delayMs: number, attempt?: number, nextStagingAttempt?: number) => Promise<void>;
async function pollMeeting(ctx: AppContext, meeting: MeetingRow, recoveryAttempt: number, continuePoll: ContinuePoll, stagingAttempt: number, stillOwnsLease: () => Promise<boolean>): Promise<void> {
  if (meeting.platform === "signal") return handleSignalPoll(ctx, meeting, continuePoll);
  if (!meeting.vexaPlatform || !meeting.vexaNativeMeetingId) return;
  let vexa;
  try {
    vexa = await ctx.vexa.getTranscript(meeting.vexaPlatform, meeting.vexaNativeMeetingId);
  } catch (e) {
    if (e instanceof VexaHttpError && e.notFound) {
      meeting = await recordCapture(ctx, meeting, { provider_record_missing_at: new Date().toISOString() });
      ctx.log.warn("capture provider record missing", { meetingId: meeting.id, stage: "poll", code: "provider_not_found" });
      // Check-and-fail run under the recovery advisory lock: a live paid admission defers the
      // write; otherwise the transition commits before any admission can grant (TC-574).
      const out = await failMeetingUnlessRecoveryLive(ctx, meeting, "capture_failed", "The capture provider lost track of this meeting.");
      if (out === "deferred") {
        await continuePoll(ctx.config.vexa.pollIntervalMs);
        return;
      }
      if (out.changed) await enqueueMeetingWebhook(ctx, out.meeting, "meeting.failed");
      return;
    }
    ctx.log.warn("vexa poll failed; will retry", { meetingId: meeting.id, stage: "poll", code: e instanceof ApiError ? e.code : "provider_error" });
    await continuePoll(ctx.config.vexa.pollIntervalMs);
    return;
  }
  meeting = await observeCapture(ctx, meeting, vexa);

  // completion_reason lives under `data` on transcript rows (top-level only on MeetingResponse rows).
  const reason = completionReasonOf(vexa);
  const mapped = mapVexaStatus(vexa.status, ctx.config.needsHelpStateEnabled);

  const failureStage = vexa.data?.failure_stage;
  // Explicit provider evidence outranks our local state. Local in_progress/processing is only a
  // fallback when Vexa omitted failure_stage entirely (including manual recovery of an old row).
  const failedAfterAdmission = mapped === "failed" && (
    failureStage === "active"
    || (failureStage == null && (meeting.status === "in_progress" || meeting.status === "processing"))
  );
  if (mapped === "failed" && !failedAfterAdmission) {
    const f = mapVexaFailure(reason);
    const out = await failMeetingUnlessRecoveryLive(ctx, meeting, f.code, f.message);
    if (out === "deferred") {
      await continuePoll(ctx.config.vexa.pollIntervalMs);
      return;
    }
    if (out.changed) await enqueueMeetingWebhook(ctx, out.meeting, "meeting.failed");
    return;
  }

  if (vexa.status !== "completed" && mapped !== "failed") {
    const { meeting: updated } = await transition(ctx, meeting, mapped);
    meeting = updated;
    let clock = await loadJoinClock(ctx, meeting);
    if (isJoinOpen(meeting.status) && !clock.joinObservedAt && isJoinObservation(vexa.status) && (await startJoinClock(ctx, meeting.id, ctx.config.joinTimeoutSeconds))) {
      // The first raw pre-admission observation starts the join clock; `requested` does not. The job pushed here backstops a stalled poll chain.
      await ctx.queue.push({ type: "meeting.join_deadline", meetingId: meeting.id }, ctx.config.joinTimeoutSeconds * 1000);
      clock = await loadJoinClock(ctx, meeting);
    }
    // The poll enforces the window as well as the job, so a return from needs_help cannot outlive it.
    if (isJoinOpen(meeting.status) && effectiveJoinDeadline(clock, ctx.config).getTime() <= Date.now()) {
      // Return only when this poll failed the meeting; a meeting that moved on under the lock keeps polling.
      if (await failJoinDeadline(ctx, meeting)) return;
    }
    await continuePoll(ctx.config.vexa.pollIntervalMs);
    return;
  }

  if (usesAttributedCapture(ctx, meeting)) {
    await handleAttributedCompletion(ctx, meeting, vexa, recoveryAttempt, stagingAttempt, continuePoll, stillOwnsLease);
    return;
  }


  // Feature-off is the pre-existing native/recovery finalization path.
  let segments: ReturnType<typeof adaptVexaSegments>;
  try {
    segments = adaptVexaSegments(vexa);
  } catch {
    const out = await failMeetingUnlessRecoveryLive(ctx, meeting, "transcription_failed", "The capture provider returned an invalid transcript.");
    if (out === "deferred") {
      await continuePoll(ctx.config.vexa.pollIntervalMs);
      return;
    }
    if (out.changed) await enqueueMeetingWebhook(ctx, out.meeting, "meeting.failed");
    return;
  }
  const hasLiveWords = segments.some((segment) => segment.text.trim().length > 0);
  const recover = !!ctx.transcriptRecovery && isMateriallyIncomplete(vexa, segments);
  if (!hasLiveWords && !recover) {
    const failure = reason ? mapVexaFailure(reason) : { code: "capture_failed" as const, message: "No usable audio was captured for this meeting." };
    const out = await failMeetingUnlessRecoveryLive(ctx, meeting, failure.code, failure.message);
    if (out === "deferred") {
      await continuePoll(ctx.config.vexa.pollIntervalMs);
      return;
    }
    if (out.changed) await enqueueMeetingWebhook(ctx, out.meeting, "meeting.failed");
    return;
  }
  ({ meeting } = await transition(ctx, meeting, "processing"));
  await finalize(ctx, meeting, vexa, segments, recover, recoveryAttempt, continuePoll, stillOwnsLease);
}
/**
 * Attributed finalization. A committed run is always resumed on its own ledger and never
 * re-sent to the paid provider. Whole-recording recovery is only reachable once no run exists
 * AND the manifest is verifiably non-stageable (open after bounded retries, invalid, missing
 * capability or capture identity); the durable `fallback` marker is committed under the same
 * advisory lock as staging so the two paths cannot interleave (TC-559).
 */
const MAX_STAGING_ATTEMPTS = 3;
const STAGING_RETRYABLE = new Set(["open", "transport", "db"]);

async function handleAttributedCompletion(ctx: AppContext, meeting: MeetingRow, vexa: VexaTranscriptionResponse, recoveryAttempt: number, stagingAttempt: number, continuePoll: ContinuePoll, stillOwnsLease: () => Promise<boolean>) {
  ({ meeting } = await transition(ctx, meeting, "processing"));
  const vexaMeetingId = meeting.vexaMeetingId;
  if (!vexaMeetingId) {
    // Without the capture identity no manifest can be verified at all.
    const outcome = await markAttributedRecovery(ctx, meeting.id);
    if (outcome === "ineligible") return;
    if (outcome === "resumed") { await resumeAttributedRun(ctx, meeting.id); return; }
    return recoverFromRecording(ctx, meeting, vexa, recoveryAttempt, continuePoll, stillOwnsLease);
  }
  const [existing] = await ctx.db.select().from(attributedTranscriptionRuns).where(eq(attributedTranscriptionRuns.meetingId, meeting.id));
  if (existing) {
    if (existing.status === "fallback") return recoverFromRecording(ctx, meeting, vexa, recoveryAttempt, continuePoll, stillOwnsLease);
    if (existing.status !== "processing") return;
    // The ledger already owns this meeting; a re-staged or conflicting manifest is never
    // verified again and never falls back to the recording.
    return resumeAttributedRun(ctx, meeting.id);
  }
  let fetched: VexaAttributedAudioManifest;
  try {
    fetched = await ctx.vexa.getAttributedAudio(vexaMeetingId);
  } catch (e) {
    if (stagingAttempt + 1 < MAX_STAGING_ATTEMPTS) {
      ctx.log.warn("attributed manifest fetch failed; retrying", { meetingId: meeting.id, stage: "attributed_staging", staging_attempt: stagingAttempt + 1, code: "transport" });
      await continuePoll(ctx.config.vexa.pollIntervalMs, recoveryAttempt, stagingAttempt + 1);
      return;
    }
    ctx.log.error("attributed manifest staging failed", { meetingId: meeting.id, stage: "attributed_staging", code: "transport" });
    const outcome = await markAttributedRecovery(ctx, meeting.id);
    if (outcome === "ineligible") return;
    if (outcome === "resumed") { await resumeAttributedRun(ctx, meeting.id); return; }
    return recoverFromRecording(ctx, meeting, vexa, recoveryAttempt, continuePoll, stillOwnsLease);
  }
  let outcome: AttributedStageOutcome | "ineligible" | "fallback";
  try {
    // Sealed producer evidence is the preferred enabled-path source of canonical text.
    outcome = await stageAttributedManifest(ctx, meeting.id, vexaMeetingId, fetched, vexa.data?.attributed_audio_capability);
  } catch (e) {
    const reason = e instanceof AttributedStagingError ? e.reason : "db";
    if (STAGING_RETRYABLE.has(reason) && stagingAttempt + 1 < MAX_STAGING_ATTEMPTS) {
      ctx.log.warn("attributed manifest not stageable yet; retrying", { meetingId: meeting.id, stage: "attributed_staging", staging_attempt: stagingAttempt + 1, code: reason });
      await continuePoll(ctx.config.vexa.pollIntervalMs, recoveryAttempt, stagingAttempt + 1);
      return;
    }
    ctx.log.error("attributed manifest staging failed", { meetingId: meeting.id, stage: "attributed_staging", code: reason });
    outcome = await markAttributedRecovery(ctx, meeting.id);
  }
  if (outcome === "ineligible") return;
  if (outcome === "resumed") { await resumeAttributedRun(ctx, meeting.id); return; }
  if (outcome === "staged") return;
  return recoverFromRecording(ctx, meeting, vexa, recoveryAttempt, continuePoll, stillOwnsLease);
}

/** Completes the meeting from the retained mixed recording when no attributed run exists. */
async function recoverFromRecording(ctx: AppContext, meeting: MeetingRow, vexa: VexaTranscriptionResponse, recoveryAttempt: number, continuePoll: ContinuePoll, stillOwnsLease: () => Promise<boolean>) {
  if (meeting.status !== "processing") return;
  if (!ctx.transcriptRecovery) {
    const { meeting: failed, changed } = await failMeeting(ctx, meeting, "transcription_failed", "Attributed source evidence could not be reconciled.");
    if (changed) await enqueueMeetingWebhook(ctx, failed, "meeting.failed");
    return;
  }
  let segments: ReturnType<typeof adaptVexaSegments>;
  try {
    segments = adaptVexaSegments(vexa);
  } catch {
    segments = [];
  }
  await finalize(ctx, meeting, vexa, segments, true, recoveryAttempt, continuePoll, stillOwnsLease, true);
}

async function handleSignalStart(ctx: AppContext, meeting: MeetingRow, attempt: number, continueStart: ContinueStart) {
  try {
    if (!meeting.signalCapability) throw new ApiError("capture_failed", "Signal call capability is unavailable.");
    const capability = meeting.signalCapability;
    const reserved = await reserveSignalSeat(ctx, meeting.id);
    // A full rig is a queue, not a failure: wait for a seat until the join deadline would elapse.
    if (!reserved) return await requeueForSignalSeat(ctx, meeting, attempt, "capacity", continueStart);
    meeting = reserved;
    // Reconstruct at the last possible boundary; never emit this URL in a log or persisted field.
    const callUrl = `${meeting.meetingUrl}#${openSignalCapability(capability, ctx.config.signal.capabilityKey)}`;
    let created;
    try {
      created = await ctx.signal.start({ meetingId: meeting.id, callUrl, botName: meeting.botName ?? undefined, language: meeting.language ?? undefined });
    } catch (error) {
      // The worker is the authority on its own seats and provisioning. When it says "busy" or "not
      // ready", give the PTX seat back rather than holding it against a capture that never started.
      if (error instanceof ApiError && (error.code === "provider_unavailable" || error.code === "provider_timeout") && (await releaseSignalSeat(ctx, meeting.id))) {
        return await requeueForSignalSeat(ctx, meeting, attempt, error.code, continueStart);
      }
      throw error;
    }
    const [updated] = await ctx.db.update(meetings).set({ signalSessionId: created.sessionId })
      .where(and(eq(meetings.id, meeting.id), eq(meetings.status, "joining"))).returning();
    if (!updated) {
      // Stopped or deleted while we were dispatching: don't leave the seat held in the worker.
      await ctx.signal.leave(created.sessionId).catch(() => {});
      await ctx.signal.remove(created.sessionId).catch(() => {});
      return;
    }
    // Signal has no pre-admission observation before dispatch, so its join clock starts here, matching the deadline pushed below.
    await startJoinClock(ctx, meeting.id, ctx.config.joinTimeoutSeconds);
    ctx.log.info("signal capture dispatched", { meetingId: meeting.id, stage: "dispatch_admitted" });
    await startPollChain(ctx, meeting.id, ctx.config.vexa.pollIntervalMs);
    await ctx.queue.push({ type: "meeting.join_deadline", meetingId: meeting.id }, ctx.config.joinTimeoutSeconds * 1000);
  } catch (error) {
    const { meeting: failed, changed } = await failMeeting(ctx, meeting, error instanceof ApiError ? error.code : "provider_unavailable", "Signal capture could not be started.");
    if (changed) await enqueueMeetingWebhook(ctx, failed, "meeting.failed");
  }
}

/**
 * Bounded wait for a Signal seat. Attempts are spaced by the poll interval and the wait ends at
 * a durable deadline — createdAt + JOIN_TIMEOUT_SECONDS — the same one a dispatched meeting gets
 * for admission. The deadline rides the row, not the attempt counter, so a replacement chain
 * (lease expiry, worker restart) cannot restart the budget.
 */
async function requeueForSignalSeat(ctx: AppContext, meeting: MeetingRow, attempt: number, reason: string, continueStart: ContinueStart) {
  const delayMs = Math.max(ctx.config.vexa.pollIntervalMs, 1_000);
  const deadlineMs = meeting.createdAt.getTime() + ctx.config.joinTimeoutSeconds * 1000;
  if (Date.now() + delayMs <= deadlineMs) {
    ctx.log.info("waiting for a signal capture seat", { meetingId: meeting.id, attempt, reason });
    // A queue/Redis failure inside continueStart must not fail the meeting: the chain ends
    // leaseless and heartbeat reconciliation re-arms it (see the comment on continueStart).
    await continueStart(delayMs, attempt + 1).catch(() =>
      ctx.log.warn("signal seat wait lost its wakeup; reconciliation will re-arm", { meetingId: meeting.id, stage: "start", code: "queue_unavailable" }));
    return;
  }
  const fresh = (await getMeetingById(ctx, meeting.id)) ?? meeting;
  const { meeting: failed, changed } = await failMeeting(ctx, fresh, "provider_unavailable", "No Signal capture seat became available in time.");
  if (changed) await enqueueMeetingWebhook(ctx, failed, "meeting.failed");
}

/** Hands a reserved-but-unused seat back to the queue. Only safe while no worker session exists. */
async function releaseSignalSeat(ctx: AppContext, meetingId: string): Promise<boolean> {
  const released = await ctx.db
    .update(meetings)
    .set({ status: "queued" })
    .where(and(eq(meetings.id, meetingId), eq(meetings.status, "joining"), isNull(meetings.signalSessionId)))
    .returning();
  return released.length > 0;
}

/** Serializes check-and-reserve so concurrent queued jobs cannot oversubscribe Signal Desktop seats. */
async function reserveSignalSeat(ctx: AppContext, meetingId: string): Promise<MeetingRow | null> {
  return ctx.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('ptx-signal-capture-capacity'))`);
    const capacity = await tx.execute<{ running: string }>(sql`
      select count(*)::text as running from ${meetings}
      where ${meetings.platform} = 'signal'
        and ${meetings.status} in ('joining', 'waiting_for_admission', 'in_progress', 'processing')
    `);
    if (Number(capacity[0]?.running ?? 0) >= ctx.config.signal.maxConcurrentCalls) return null;
    const [reserved] = await tx.update(meetings).set({ status: "joining" }).where(and(eq(meetings.id, meetingId), eq(meetings.status, "queued"))).returning();
    return reserved ?? null;
  });
}

async function handleSignalPoll(ctx: AppContext, meeting: MeetingRow, continuePoll: (delayMs: number) => Promise<void>) {
  if (!meeting.signalSessionId) return;
  try {
    const snapshot = await ctx.signal.status(meeting.signalSessionId);
    if (snapshot.status === "joining" || snapshot.status === "waiting_for_admission" || snapshot.status === "in_progress") {
      const { meeting: updated } = await transition(ctx, meeting, snapshot.status);
      await continuePoll(ctx.config.vexa.pollIntervalMs);
      return;
    }
    if (snapshot.status === "failed") {
      const { meeting: failed, changed } = await failMeeting(ctx, meeting, snapshot.errorCode ?? "capture_failed", "Signal capture ended before transcription completed.");
      if (changed) await enqueueMeetingWebhook(ctx, failed, "meeting.failed");
      return;
    }
    const transcript = normalizeSegments((snapshot.segments ?? []).map((segment) => ({ ...segment, speaker: null, speakerKey: "unknown", attribution: "unknown" })), meeting.language);
    if (!transcript.text.trim()) throw new ApiError("transcription_failed", "Signal capture returned no words.");
    // A poll can observe only a terminal worker snapshot; preserve PTX's ordered lifecycle even
    // when Signal Desktop joined and left between polls.
    if (meeting.status === "joining" || meeting.status === "waiting_for_admission") ({ meeting } = await transition(ctx, meeting, "in_progress"));
    ({ meeting } = await transition(ctx, meeting, "processing"));
    await completeMeetingWithTranscript(ctx, meeting.id, transcript, "signal", { signalCapability: null });
  } catch (error) {
    // Do not stringify worker errors here: a malformed local-worker error can include the call URL.
    ctx.log.warn("signal capture finalization failed", { meetingId: meeting.id });
    const { meeting: failed, changed } = await failMeeting(ctx, meeting, error instanceof ApiError ? error.code : "capture_failed", "Signal capture could not be completed.");
    if (changed) await enqueueMeetingWebhook(ctx, failed, "meeting.failed");
  }
}

async function finalize(
  ctx: AppContext,
  meeting: MeetingRow,
  vexa: VexaTranscriptionResponse,
  vexaSegments: ReturnType<typeof adaptVexaSegments>,
  recover: boolean,
  recoveryAttempt: number,
  continuePoll: (delayMs: number, attempt?: number) => Promise<void>,
  stillOwnsLease: () => Promise<boolean>,
  degraded = false,
) {
  // Ends the meeting without re-entering the paid call, in precedence order: preserve the
  // unpaid native transcript when it has words, then fail the meeting. Used when the paid
  // request's outcome is already settled (failed/ambiguous/exhausted) or the paid call errored.
  const settleWithoutPaidResult = async (notReady: boolean, code?: string): Promise<void> => {
    if (vexaSegments.some((segment) => segment.text.trim().length > 0)) {
      ctx.log.warn("recording recovery unavailable; preserving vexa transcript", { meetingId: meeting.id, recoveryAttempt, stage: "recording_recovery", code: "provider_error" });
      const transcript = await ctx.transcription.transcribe(input);
      if (degraded) transcript.partial = true;
      if (transcript.text.trim()) {
        await completeMeetingWithTranscript(ctx, meeting.id, transcript, ctx.transcription.name);
        return;
      }
    }
    if (notReady) {
      const failure = mapVexaFailure(completionReasonOf(vexa));
      ctx.log.error("recording recovery exhausted without retained audio", { meetingId: meeting.id, recoveryAttempt });
      const { meeting: failed, changed } = await failMeeting(ctx, meeting, failure.code, failure.message);
      if (changed) await enqueueMeetingWebhook(ctx, failed, "meeting.failed");
      return;
    }
    ctx.log.error("transcription failed", { meetingId: meeting.id, stage: "transcription", code: code ?? "provider_error" });
    const { meeting: failed, changed } = await failMeeting(
      ctx,
      meeting,
      "transcription_failed",
      "Transcription could not be completed for this meeting.",
    );
    if (changed) await enqueueMeetingWebhook(ctx, failed, "meeting.failed");
  };

  const input: TranscriptionInput = {
    meetingId: meeting.id,
    language: meeting.language,
    vexaSegments,
    fetchAudio: () => fetchVexaAudio(ctx, vexa),
  };
  let admission: { token: string } | null = null;
  let admissionAlive = true;
  // True once the paid provider request may have left this process; anything before it is
  // unpaid work and frees the admission instead of settling it.
  let dispatched = false;
  try {
    if (recover) {
      // The admission row is checked before any Vexa fetch: a live foreign admission defers
      // without spending a readiness attempt or risking a competing failure write (TC-574).
      // Failures inside this gate (the admission transaction, the deferral enqueue) are job
      // errors, not transcription failures: they must never settle the meeting.
      const granted = await admitRecordingRecovery(ctx, meeting.id);
      if (granted.kind === "ineligible") return;
      if (granted.kind === "deferred") {
        // Another worker's admission owns the paid call right now; re-check on the next hop.
        await continuePoll(ctx.config.vexa.pollIntervalMs);
        return;
      }
      if (granted.kind === "settled") {
        // The durable outcome is terminal and only ever records "succeeded" once publication
        // moved the meeting, so a settled row while still processing means the paid request
        // ended without canonical text: end on the native transcript or a failure.
        await settleWithoutPaidResult(false);
        return;
      }
      admission = granted;
      // Freshness bound (TC-574): an acknowledgement that committed on time but arrived late —
      // its update landed while a stale re-admission was already possible — must not authorize
      // the next wave. The owner can only be re-admitted once `admitted_at` has aged past
      // admissionMs, so a heartbeat round trip is honored only while enough of the window
      // remains to run one full wave plus margin. Elapsed time is monotonic (performance.now):
      // a backward wall-clock step must never resurrect an expired acknowledgement.
      const ackBudgetMs = recoveryAckBudgetMs(ctx);
      let firstBeat = true;
      input.dispatchHeartbeat = async () => {
        const startedAt = performance.now();
        // A non-positive budget means the configured window can never cover a wave; nothing is
        // authorized, including a same-millisecond ack.
        const alive = ackBudgetMs > 0 && await heartbeatRecordingRecovery(ctx, meeting.id, granted.token);
        await ctx.recoveryHeartbeatDelay?.(meeting.id);
        const fresh = alive && performance.now() - startedAt <= ackBudgetMs;
        // The first beat precedes any paid dispatch: a live-but-late ack frees the slot so a
        // waiting poll retries immediately instead of spending the bounded re-admission (Opus).
        const first = firstBeat;
        firstBeat = false;
        if (alive && !fresh && first) await releaseRecordingRecovery(ctx, meeting.id, granted.token).catch(() => {});
        if (!fresh) admissionAlive = false;
        return fresh;
      };
      // Paid work may only leave under a live lease (TC-574): a zombie chain that lost its
      // token to another worker frees its admission and exits.
      if (!(await stillOwnsLease())) {
        await releaseRecordingRecovery(ctx, meeting.id, granted.token);
        return;
      }
      // Between admission and dispatch only unpaid local work runs: fetching and decoding the
      // retained recording. A not-ready recording frees the slot and retries on the next hop.
      const audio = await fetchVexaAudio(ctx, vexa);
      input.fetchAudio = async () => audio;
      dispatched = true;
    }
    const provider = recover ? ctx.transcriptRecovery! : ctx.transcription;
    const transcript = await provider.transcribe(input);
    if (degraded) transcript.partial = true;
    if (!transcript.text.trim()) {
      throw new ApiError("transcription_failed", "Transcription provider returned no words");
    }
    // The fence no longer names this call: publication belongs to whoever took the admission.
    if (admission && !admissionAlive) return;
    const { changed } = await completeMeetingWithTranscript(ctx, meeting.id, transcript, provider.name);
    // "succeeded" only when publication moved the meeting; otherwise the call's outcome is
    // genuinely uncertain (its result may already be stored by another path) and stays fenced.
    if (admission) await settleRecordingRecovery(ctx, meeting.id, admission.token, changed ? "succeeded" : "ambiguous");
  } catch (e) {
    if (!admission) {
      // Recovery gate errors (admission transaction, deferral enqueue) and unpaid native-path
      // failures never write a recovery outcome: a live foreign admission owns the meeting.
      if (recover) throw e;
      ctx.log.error("transcription failed", { meetingId: meeting.id, stage: "transcription", code: e instanceof ApiError ? e.code : "provider_error" });
      const { meeting: failed, changed } = await failMeeting(
        ctx,
        meeting,
        "transcription_failed",
        "Transcription could not be completed for this meeting.",
      );
      if (changed) await enqueueMeetingWebhook(ctx, failed, "meeting.failed");
      return;
    }
    if (recover && e instanceof RecoveryRecordingNotReadyError && recoveryAttempt < MAX_RECOVERY_ATTEMPTS) {
      // Pre-dispatch only: the admission is freed so a concurrent poll is never locked out of
      // retrying a not-ready recording.
      await releaseRecordingRecovery(ctx, meeting.id, admission.token).catch(() => {});
      ctx.log.warn("vexa recording is not ready; retrying recovery", { meetingId: meeting.id, recoveryAttempt });
      await continuePoll(ctx.config.vexa.pollIntervalMs * recoveryAttempt, recoveryAttempt + 1);
      return;
    }
    if (!admissionAlive) {
      // The admission was settled or re-admitted by another worker; it owns the meeting now.
      ctx.log.warn("recording recovery admission lost during paid call", { meetingId: meeting.id, stage: "recording_recovery", code: "admission_lost" });
      return;
    }
    if (!dispatched) {
      // The error happened before the paid request could leave: free the slot.
      await releaseRecordingRecovery(ctx, meeting.id, admission.token).catch(() => {});
    } else {
      // The provider was (or may have been) dispatched: a definitive failure (rejection,
      // unusable recording, empty text) is recorded "failed"; timeouts and transport errors
      // stay "ambiguous" because the remote outcome is unknown. The call is never re-sent.
      await settleRecordingRecovery(ctx, meeting.id, admission.token,
        e instanceof ApiError && e.code === "transcription_failed" ? "failed" : "ambiguous").catch(() => {});
    }
    await settleWithoutPaidResult(e instanceof RecoveryRecordingNotReadyError, e instanceof ApiError ? e.code : undefined);
  }
}

const MATERIAL_GAP_SECONDS = 15;
const MATERIAL_GAP_RATIO = 0.2;
const MIN_MATERIAL_COVERAGE_RATIO = 0.2;

/**
 * Terminal duration is the coverage boundary. A single uncovered interval is material only when it
 * exceeds both 15 seconds and 20% of the recording. As a conservative backstop for distributed
 * loss, merged word intervals covering less than 20% of a recording are also incomplete when more
 * than 15 seconds are uncovered. This avoids treating ordinary pauses as loss while catching sparse
 * fragments whose individual gaps remain below the ratio threshold.
 */
export function isMateriallyIncomplete(vexa: VexaTranscriptionResponse, segments: ReturnType<typeof adaptVexaSegments>) {
  const words = segments.filter((segment) => segment.text.trim().length > 0);
  // Empty native output is never evidence of silence. Recovery decodes the actual recording before
  // making that determination, including for short calls and rows with missing terminal timestamps.
  if (words.length === 0) return true;
  const start = vexa.start_time ? Date.parse(vexa.start_time) : NaN;
  const end = vexa.end_time ? Date.parse(vexa.end_time) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return false;
  const duration = (end - start) / 1000;
  const ordered = words
    .map((segment) => ({ start: Math.max(0, Math.min(duration, segment.start)), end: Math.max(0, Math.min(duration, segment.end)) }))
    .filter((segment) => segment.end > segment.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (ordered.length === 0) return true;

  const merged: { start: number; end: number }[] = [];
  for (const interval of ordered) {
    const previous = merged.at(-1);
    if (previous && interval.start <= previous.end) previous.end = Math.max(previous.end, interval.end);
    else merged.push({ ...interval });
  }

  let previousEnd = 0;
  let largestGap = 0;
  let covered = 0;
  for (const interval of merged) {
    largestGap = Math.max(largestGap, interval.start - previousEnd);
    covered += interval.end - interval.start;
    previousEnd = interval.end;
  }
  largestGap = Math.max(largestGap, duration - previousEnd);
  const uncovered = duration - covered;
  return (largestGap > MATERIAL_GAP_SECONDS && largestGap / duration > MATERIAL_GAP_RATIO)
    || (uncovered > MATERIAL_GAP_SECONDS && covered / duration < MIN_MATERIAL_COVERAGE_RATIO);
}

/** The retained mixed recording of this Vexa meeting (shared with attributed gap fill, TC-758). */
const fetchVexaAudio = (ctx: AppContext, vexa: VexaTranscriptionResponse) => fetchRetainedRecording(ctx, vexa.id);
