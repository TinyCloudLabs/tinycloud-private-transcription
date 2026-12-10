import { eq, sql } from "drizzle-orm";
import type { AppContext } from "../context.ts";
import { meetings, type MeetingRow } from "../db/schema.ts";
import { captureObservation, type CaptureDiagnostics } from "../domain/capture.ts";
import type { VexaTranscriptionResponse } from "../providers/vexa/types.ts";

/** Merge in SQL so an in-flight provider poll cannot erase a concurrent user stop request. */
export async function recordCapture(ctx: AppContext, meeting: MeetingRow, patch: CaptureDiagnostics): Promise<MeetingRow> {
  // Bind JSON as text before casting: the Bun SQL driver also encodes JSON-typed parameters.
  // Terminal observations can race with a retry using a stale MeetingRow. Once terminal
  // evidence exists, null fields from that stale retry must not erase it (while a direct,
  // non-null terminal observation can still refine it).
  const patchJson = sql`${JSON.stringify(patch)}::text::jsonb`;
  const [updated] = await ctx.db.update(meetings).set({
    captureDiagnostics: sql`coalesce(${meetings.captureDiagnostics}, '{}'::jsonb) || case
      when coalesce(${meetings.captureDiagnostics}->>'provider_status', '') in ('completed', 'failed')
      then jsonb_strip_nulls(${patchJson})
      else ${patchJson}
    end`,
  }).where(eq(meetings.id, meeting.id)).returning();
  return updated ?? meeting;
}

export async function observeCapture(ctx: AppContext, meeting: MeetingRow, vexa: VexaTranscriptionResponse): Promise<MeetingRow> {
  const previous = meeting.captureDiagnostics;
  const next = captureObservation(vexa);
  // Retain terminal evidence through transcription retries, even if a later provider response
  // omits it. Capture state and transcript state are independent.
  if (previous?.provider_status === "completed" || previous?.provider_status === "failed") {
    if (next.provider_status !== "completed" && next.provider_status !== "failed") return meeting;
    if (next.completion_reason === "unknown" && previous.completion_reason) delete next.completion_reason;
    for (const key of ["completion_reason", "failure_stage", "exit_code", "started_at", "ended_at", "join_error_code", "join_label_mask"] as const) {
      if (next[key] == null) delete next[key];
    }
    if (!next.transitions?.length) delete next.transitions;
  }
  const changed = previous?.provider_status !== next.provider_status
    || (next.failure_reason != null && previous?.failure_reason !== next.failure_reason)
    || (next.completion_reason != null && previous?.completion_reason !== next.completion_reason)
    || (next.exit_code != null && previous?.exit_code !== next.exit_code)
    || (next.escalation_reason != null && previous?.escalation_reason !== next.escalation_reason)
    || (next.join_error_code != null && previous?.join_error_code !== next.join_error_code)
    || (next.join_label_mask != null && previous?.join_label_mask !== next.join_label_mask);
  const heartbeatDue = !previous?.observed_at || Date.now() - Date.parse(previous.observed_at) >= 60_000;
  if (!changed && !heartbeatDue) return meeting;
  const updated = await recordCapture(ctx, meeting, next);
  ctx.log.info(changed ? "capture status observed" : "capture heartbeat", {
    // Provider diagnostics can contain arbitrary identifiers and error text. They remain in the
    // protected meeting record/API contract, but lifecycle logs are intentionally bounded.
    meetingId: meeting.id, stage: changed ? "capture_status" : "capture_heartbeat",
  });
  return updated;
}
