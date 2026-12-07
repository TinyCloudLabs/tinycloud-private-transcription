import { describe, expect, test } from "bun:test";
import { captureObservation, clientCaptureView, MAX_JOIN_LABEL_MASK, type CaptureDiagnostics } from "../../src/domain/capture.ts";
import type { VexaTranscriptionResponse } from "../../src/providers/vexa/types.ts";

describe("capture diagnostics", () => {
  test.each(["browser_crashed", "browser_closed"])("retains %s without exposing free-form error text", (reason) => {
    const capture = captureObservation({
      id: 1, status: "failed", segments: [],
      data: { failure_stage: "active", last_error: { reason: `${reason}: private provider output`, exit_code: 1 } },
    } as unknown as VexaTranscriptionResponse);
    expect(capture.failure_reason).toBe(reason);
    expect(capture.completion_reason).toBeNull();
    expect(JSON.stringify(capture)).not.toContain("private provider output");
  });

  test("does not infer a browser crash from arbitrary error text or an exit code", () => {
    const capture = captureObservation({
      id: 1, status: "failed", segments: [],
      data: { last_error: { reason: "someone mentioned browser_crashed: in private output", exit_code: 137 } },
    } as unknown as VexaTranscriptionResponse);
    expect(capture.failure_reason).toBeUndefined();
  });
  test("retains operational evidence without copying private provider payloads", () => {
    const response = {
      id: 42, status: "failed", start_time: "2026-09-07T10:00:00Z", end_time: "2026-09-07T10:14:14Z",
      constructed_meeting_url: "https://private.invalid/secret", segments: [{ text: "private words" }],
      data: {
        completion_reason: "evicted", failure_stage: "active",
        last_error: { reason: "private error", error_details: "secret credential", exit_code: 137 },
        bot_logs: "private log",
        status_transition: [{ from: "active", to: "failed", timestamp: "2026-09-07T10:14:14Z", source: "bot_callback", completion_reason: "evicted", error_details: "private detail" }],
      },
    } as unknown as VexaTranscriptionResponse;
    const capture = captureObservation(response);
    expect(capture).toMatchObject({ completion_reason: "evicted", failure_stage: "active", exit_code: 137, transcript_segment_count: 1, audio_activity: "not_reported" });
    expect(capture.transitions).toEqual([{ from: "active", to: "failed", at: "2026-09-07T10:14:14.000Z", source: "bot_callback", completion_reason: "evicted" }]);
    expect(JSON.stringify(capture)).not.toMatch(/private|secret/);
  });

  test("missing audio telemetry and words do not become a silence verdict", () => {
    const capture = captureObservation({ id: 1, status: "completed", segments: [], start_time: null, end_time: null } as unknown as VexaTranscriptionResponse);
    expect(capture.completion_reason).toBeNull();
    expect(capture.exit_code).toBeNull();
    expect(capture.audio_activity).toBe("not_reported");
  });

  test("bounds the timeline and rejects free-form codes", () => {
    const capture = captureObservation({
      id: 1, status: "completed", segments: [], start_time: "bad timestamp", end_time: null,
      data: { completion_reason: "secret text", status_transition: Array.from({ length: 100 }, () => ({ from: null, to: "active", source: "private output", timestamp: "bad timestamp" })) },
    } as unknown as VexaTranscriptionResponse);
    expect(capture.transitions).toHaveLength(20);
    expect(capture.completion_reason).toBe("unknown");
    expect(capture.started_at).toBeNull();
    expect(JSON.stringify(capture)).not.toMatch(/secret|private/);
  });
});

const failedJoin = (data: Record<string, unknown>, status = "failed") =>
  captureObservation({ id: 1, status, segments: [], data } as unknown as VexaTranscriptionResponse);
const CANARY = "CANARY-7f3a https://meet.invalid/abc-defg-hij Bot Name tenant_label";

describe("join diagnostics", () => {
  test("parses an explicit selector_not_found code and its label mask", () => {
    const capture = failedJoin({ failure_stage: "joining", last_error: { reason: `code=selector_not_found label_mask=8 ${CANARY}` } });
    expect(capture.join_error_code).toBe("selector_not_found");
    expect(capture.join_label_mask).toBe(8);
    expect(JSON.stringify(capture)).not.toMatch(/CANARY|meet\.invalid|Bot Name|tenant_label/);
  });

  test.each(["join_refused", "join_exception"] as const)("parses an explicit %s code without a label mask", (code) => {
    const capture = failedJoin({ last_error: { reason: `${CANARY} code=${code} label_mask=8` } });
    expect(capture.join_error_code).toBe(code);
    expect(capture.join_label_mask).toBeUndefined();
    expect(JSON.stringify(capture)).not.toContain("CANARY");
  });

  test.each(["google_join_refused:", "google_meet_join_refused:"])("maps %s discriminator to join_refused", (prefix) => {
    const capture = failedJoin({ last_error: { reason: `${prefix} ${CANARY}` } });
    expect(capture.join_error_code).toBe("join_refused");
    expect(JSON.stringify(capture)).not.toContain("CANARY");
  });

  test("the discriminator must lead the reason", () => {
    expect(failedJoin({ last_error: { reason: `${CANARY} google_join_refused: x` } }).join_error_code).toBeUndefined();
    expect(failedJoin({ last_error: { reason: `${CANARY} google_meet_join_refused: x` } }).join_error_code).toBeUndefined();
  });

  test("a legacy joining/join_failure failure is a join_exception", () => {
    const capture = failedJoin({ failure_stage: "joining", completion_reason: "join_failure", last_error: { reason: CANARY } });
    expect(capture.join_error_code).toBe("join_exception");
    expect(JSON.stringify(capture)).not.toContain("CANARY");
  });

  test("falls back to join_evidence.detail when last_error.reason is absent", () => {
    const capture = failedJoin({ join_evidence: { detail: `code=selector_not_found label_mask=${MAX_JOIN_LABEL_MASK}` } });
    expect(capture.join_error_code).toBe("selector_not_found");
    expect(capture.join_label_mask).toBe(MAX_JOIN_LABEL_MASK);
    expect(failedJoin({ join_evidence: { detail: 42 } }).join_error_code).toBeUndefined();
  });

  test.each(["-1", "1073741824", "99999999999", "8.5", "0x8", "abc", ""])("ignores malformed or out-of-range label_mask=%s", (mask) => {
    const capture = failedJoin({ last_error: { reason: `code=selector_not_found label_mask=${mask}` } });
    expect(capture.join_error_code).toBe("selector_not_found");
    expect(capture.join_label_mask).toBeUndefined();
  });

  test("rejects unknown codes and only reads failed captures", () => {
    expect(failedJoin({ last_error: { reason: "code=selector_not_foundx" } }).join_error_code).toBeUndefined();
    expect(failedJoin({ last_error: { reason: "code=private_thing" } }).join_error_code).toBeUndefined();
    const live = failedJoin({ last_error: { reason: "code=selector_not_found label_mask=8" } }, "joining");
    expect(live.join_error_code).toBeUndefined();
    expect(live.join_label_mask).toBeUndefined();
  });

  test.each([true, false])("clientCaptureView(needsHelpEnabled=%p) withholds internal join diagnostics", (enabled) => {
    const stored: CaptureDiagnostics = { provider_status: "failed", failure_stage: "joining", join_error_code: "selector_not_found", join_label_mask: 8 };
    const view = clientCaptureView(stored, enabled);
    expect(view).not.toHaveProperty("join_error_code");
    expect(view).not.toHaveProperty("join_label_mask");
    expect(view).toMatchObject({ provider_status: "failed", failure_stage: "joining" });
    expect(stored.join_error_code).toBe("selector_not_found");
  });
});
