import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { meetings } from "../../src/db/schema.ts";
import type { CaptureDiagnostics } from "../../src/domain/capture.ts";
import type { VexaTranscriptionResponse } from "../../src/providers/vexa/types.ts";
import { observeCapture } from "../../src/services/capture.ts";
import { joinHealth24h, summarizeJoinHealth } from "../../src/services/join-health.ts";
import { startHarness, type Harness } from "./harness.ts";

// needs_help is enabled so the meeting view takes its pass-through branch: internal join
// diagnostics must still be withheld there.
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ needsHelpStateEnabled: true });
});
afterAll(async () => h.stop());
afterEach(async () => {
  await h.ctx.db.execute(sql`truncate table webhook_deliveries, transcripts, meetings cascade`);
});

const hours = (n: number) => new Date(Date.now() - n * 3_600_000);
const ZERO = { completed: 0, selector_not_found: 0, join_refused: 0, join_exception: 0, consecutive_join_failures: 0, last_label_mask: null };
const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
let seq = 0;

interface Seed { status: "completed" | "failed" | "active"; ageHours: number; capture?: Record<string, unknown>; platform?: string }
type Inserted = Seed & { id: string; at: Date };

async function seed(rows: Seed[], extra: Partial<typeof meetings.$inferInsert> = {}): Promise<Inserted[]> {
  const inserted = rows.map((r) => ({ ...r, id: `mtg_jh_${run}_${String(++seq).padStart(4, "0")}`, at: hours(r.ageHours) }));
  await h.ctx.db.insert(meetings).values(inserted.map((r) => ({
    id: r.id, projectId: "demo", platform: r.platform ?? "jitsi", meetingUrl: "https://jitsi.local/JoinHealth",
    status: r.status, createdAt: new Date(r.at.getTime() - 600_000), endedAt: r.at, completedAt: r.status === "completed" ? r.at : null,
    // Bind jsonb as text before casting so Bun.SQL stores a JSONB object rather than a JSON string.
    captureDiagnostics: sql<CaptureDiagnostics>`${JSON.stringify({ provider_status: r.status, ...r.capture })}::text::jsonb`,
    ...extra,
  })));
  return inserted;
}
const health = async () => {
  const r = await h.api("/health", { key: null });
  return { status: r.status, body: await r.json() };
};

describe("GET /health checks.join_health_24h", () => {
  test("an empty table reports zeros and a null label mask", async () => {
    const { status, body } = await health();
    expect(status).toBe(200);
    expect(body.checks.join_health_24h).toEqual(ZERO);
  });

  test("mixed meetings yield exact counts, streak, and newest label mask", async () => {
    const rows = await seed([
      // Newest first: user stops never break or extend the streak.
      { status: "failed", ageHours: 0.5, capture: { stop_requested_by: "user", completion_reason: "stopped", join_error_code: "join_refused" } },
      { status: "failed", ageHours: 1, capture: { join_error_code: "selector_not_found", join_label_mask: 1073741824 } },
      { status: "failed", ageHours: 2, capture: { join_error_code: "join_refused" } },
      { status: "failed", ageHours: 3, capture: { failure_stage: "joining", completion_reason: "join_failure" } },
      { status: "failed", ageHours: 4, capture: { join_error_code: "selector_not_found", join_label_mask: 8 } },
      { status: "failed", ageHours: 5, capture: { join_error_code: "join_exception" } },
      { status: "completed", ageHours: 6, capture: { completion_reason: "left_alone" } },
      { status: "failed", ageHours: 7, capture: { join_error_code: "selector_not_found", join_label_mask: 3 } },
      { status: "completed", ageHours: 8, capture: { completion_reason: "stopped" } },
      { status: "failed", ageHours: 9, capture: { failure_stage: "active", completion_reason: "evicted" } },
      // Outside the window or scope.
      { status: "failed", ageHours: 25, capture: { join_error_code: "selector_not_found", join_label_mask: 99 } },
      { status: "completed", ageHours: 30 },
      { status: "failed", ageHours: 0.1, platform: "signal", capture: { join_error_code: "join_refused" } },
      { status: "completed", ageHours: 0.2, platform: "signal" },
      { status: "active", ageHours: 0.3, capture: { join_error_code: "join_refused" } },
    ]);
    const expected = { completed: 2, selector_not_found: 3, join_refused: 1, join_exception: 2, consecutive_join_failures: 5, last_label_mask: 8 };
    const { status, body } = await health();
    expect(status).toBe(200);
    expect(body.checks.join_health_24h).toEqual(expected);
    expect(await joinHealth24h(h.ctx.db)).toEqual(expected);
    // The pure reference mirrors the SQL classification exactly.
    expect(summarizeJoinHealth(rows.map((r) => ({ platform: r.platform ?? "jitsi", status: r.status, at: r.at, order: r.id, capture: { provider_status: r.status, ...r.capture } })))).toEqual(expected);

    // A newer completed meeting (even one ended by a user Stop) resets the streak.
    await seed([{ status: "completed", ageHours: 0.05, capture: { stop_requested_by: "user", completion_reason: "stopped" } }]);
    expect((await health()).body.checks.join_health_24h).toEqual({ ...expected, completed: 3, consecutive_join_failures: 0 });
  });

  test("health and the meeting view leak no identities or provider text", async () => {
    const CANARY = `canary${run}`;
    const [failed] = await seed([{
      status: "failed", ageHours: 1, platform: "google_meet", capture: { provider_status: "joining" },
    }], {
      meetingUrl: `https://jitsi.local/${CANARY}-url`, botName: `${CANARY}-bot`, metadata: { tenant: `${CANARY}-meta` },
      errorCode: "join_failed", errorMessage: `${CANARY}-error`, webhookUrl: `https://hooks.invalid/${CANARY}-hook`,
    });
    const [row] = await h.ctx.db.select().from(meetings).where(sql`${meetings.id} = ${failed!.id}`);
    await observeCapture(h.ctx, row!, {
      id: 42, platform: "google_meet", native_meeting_id: `${CANARY}-native`, constructed_meeting_url: null,
      status: "failed", start_time: null, end_time: null, segments: [],
      data: {
        failure_stage: "joining",
        last_error: { reason: `capture failed (stage=joining code=selector_not_found label_mask=8) ${CANARY}-reason` },
      },
    } as unknown as VexaTranscriptionResponse);
    const { status, body } = await health();
    expect(status).toBe(200);
    expect(body.checks.join_health_24h).toMatchObject({ selector_not_found: 1, consecutive_join_failures: 1, last_label_mask: 8 });
    const text = JSON.stringify(body);
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain(failed!.id);
    expect(text).not.toMatch(/mtg_|https?:|jitsi\.local/);
    expect(Object.keys(body.checks.join_health_24h).sort()).toEqual(Object.keys(ZERO).sort());
    for (const value of Object.values(body.checks.join_health_24h)) expect(typeof value === "number" || value === null).toBe(true);

    const meeting = await (await h.api(`/v1/meetings/${failed!.id}`)).json();
    expect(meeting.capture).toBeDefined();
    expect(meeting.capture).not.toHaveProperty("join_error_code");
    expect(meeting.capture).not.toHaveProperty("join_label_mask");
  });
});
