import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { healthRoutes } from "../../src/api/routes/health.ts";
import { config as baseConfig } from "../../src/config.ts";
import type { AppContext } from "../../src/context.ts";
import type { Db } from "../../src/db/client.ts";
import { MAX_JOIN_LABEL_MASK } from "../../src/domain/capture.ts";
import { joinHealth24h, summarizeJoinHealth, toJoinHealth24h, type JoinHealthRow } from "../../src/services/join-health.ts";

const NOW = new Date("2026-12-07T12:00:00.000Z");
const hoursAgo = (n: number) => new Date(NOW.getTime() - n * 3_600_000);
let seq = 0;
const row = (at: Date, status: string, capture: JoinHealthRow["capture"] = {}, platform = "jitsi"): JoinHealthRow =>
  ({ platform, status, at, order: `mtg_${String(++seq).padStart(4, "0")}`, capture });
const selector = (at: Date, mask?: unknown) => row(at, "failed", { join_error_code: "selector_not_found", ...(mask === undefined ? {} : { join_label_mask: mask }) });
const ZERO = { completed: 0, selector_not_found: 0, join_refused: 0, join_exception: 0, consecutive_join_failures: 0, last_label_mask: null };

describe("summarizeJoinHealth", () => {
  test("an empty window reports zeros and no label mask", () => {
    expect(summarizeJoinHealth([], NOW)).toEqual(ZERO);
  });

  test("classifies each join failure code and the legacy joining/join_failure shape", () => {
    const summary = summarizeJoinHealth([
      row(hoursAgo(1), "failed", { join_error_code: "join_refused" }),
      row(hoursAgo(2), "failed", { join_error_code: "join_exception" }),
      row(hoursAgo(3), "failed", { failure_stage: "joining", completion_reason: "join_failure" }),
      selector(hoursAgo(4), 8),
      row(hoursAgo(5), "completed"),
      row(hoursAgo(6), "failed", { failure_stage: "active", completion_reason: "evicted" }),
    ], NOW);
    expect(summary).toEqual({ completed: 1, selector_not_found: 1, join_refused: 1, join_exception: 2, consecutive_join_failures: 4, last_label_mask: 8 });
  });

  test("a row exactly at the 24h cutoff is inside the window; older rows are not", () => {
    expect(summarizeJoinHealth([selector(hoursAgo(24), 3)], NOW)).toMatchObject({ selector_not_found: 1, last_label_mask: 3 });
    expect(summarizeJoinHealth([selector(new Date(hoursAgo(24).getTime() - 1), 3)], NOW)).toEqual(ZERO);
  });

  test("the streak counts newest-first and resets at a completed or other row", () => {
    const summary = summarizeJoinHealth([
      selector(hoursAgo(1)),
      row(hoursAgo(2), "failed", { join_error_code: "join_refused" }),
      row(hoursAgo(3), "completed"),
      selector(hoursAgo(4)),
      selector(hoursAgo(5)),
    ], NOW);
    expect(summary.consecutive_join_failures).toBe(2);
    expect(summarizeJoinHealth([row(hoursAgo(1), "failed", { completion_reason: "evicted" }), selector(hoursAgo(2))], NOW).consecutive_join_failures).toBe(0);
  });

  test("user-stopped failed meetings neither count nor break the streak, while user-ended completed meetings reset it", () => {
    const failedStopSummary = summarizeJoinHealth([
      row(hoursAgo(1), "failed", { stop_requested_by: "user", join_error_code: "selector_not_found", join_label_mask: 5 }),
      selector(hoursAgo(2)),
      row(hoursAgo(3), "completed"),
    ], NOW);
    expect(failedStopSummary).toEqual({ completed: 1, selector_not_found: 1, join_refused: 0, join_exception: 0, consecutive_join_failures: 1, last_label_mask: null });

    const completedStopSummary = summarizeJoinHealth([
      row(hoursAgo(1), "completed", { stop_requested_by: "user", completion_reason: "stopped" }),
      selector(hoursAgo(2)),
    ], NOW);
    expect(completedStopSummary).toEqual({ completed: 1, selector_not_found: 1, join_refused: 0, join_exception: 0, consecutive_join_failures: 0, last_label_mask: null });
  });

  test("Signal meetings and non-terminal meetings are excluded", () => {
    expect(summarizeJoinHealth([
      row(hoursAgo(1), "failed", { join_error_code: "join_refused" }, "signal"),
      row(hoursAgo(1), "completed", {}, "signal"),
      row(hoursAgo(1), "active", { join_error_code: "join_refused" }),
    ], NOW)).toEqual(ZERO);
  });

  test("last_label_mask is the newest in-range integer from a selector_not_found row", () => {
    const summary = summarizeJoinHealth([
      selector(hoursAgo(1), MAX_JOIN_LABEL_MASK + 1),
      selector(hoursAgo(2), -1),
      selector(hoursAgo(3), "12abc"),
      selector(hoursAgo(4), 8.5),
      selector(hoursAgo(5), MAX_JOIN_LABEL_MASK),
      selector(hoursAgo(6), 7),
    ], NOW);
    expect(summary.last_label_mask).toBe(MAX_JOIN_LABEL_MASK);
    expect(summarizeJoinHealth([selector(hoursAgo(1), 0)], NOW).last_label_mask).toBe(0);
    expect(summarizeJoinHealth([row(hoursAgo(1), "failed", { join_error_code: "join_refused", join_label_mask: 9 })], NOW).last_label_mask).toBeNull();
  });

  test("equal timestamps fall back to the id ordering", () => {
    const at = hoursAgo(1);
    const older = selector(at, 1);
    const newer = selector(at, 2);
    expect(summarizeJoinHealth([newer, older], NOW).last_label_mask).toBe(2);
  });
});

describe("toJoinHealth24h", () => {
  test("missing or garbage values clamp to zero/null", () => {
    expect(toJoinHealth24h(undefined)).toEqual(ZERO);
    expect(toJoinHealth24h({ completed: "-4", selector_not_found: "NaN", join_refused: null, join_exception: Infinity, consecutive_join_failures: 2.5, last_label_mask: MAX_JOIN_LABEL_MASK + 1 }))
      .toEqual(ZERO);
  });

  test("valid counts and masks pass through as numbers", () => {
    expect(toJoinHealth24h({ completed: "3", selector_not_found: 2, join_refused: 1, join_exception: 0, consecutive_join_failures: 2, last_label_mask: "8" }))
      .toEqual({ completed: 3, selector_not_found: 2, join_refused: 1, join_exception: 0, consecutive_join_failures: 2, last_label_mask: 8 });
  });
});

const dialect = new PgDialect();
const text = (q: SQL) => dialect.sqlToQuery(q);

describe("joinHealth24h query", () => {
  test("selects only aggregates and binds the rolling cutoff", async () => {
    let captured: ReturnType<typeof text> | undefined;
    const db = { execute: async (q: SQL) => { captured = text(q); return [{ completed: 1, selector_not_found: 0, join_refused: 0, join_exception: 0, consecutive_join_failures: 0, last_label_mask: null }]; } } as unknown as Db;
    expect(await joinHealth24h(db, NOW)).toEqual({ ...ZERO, completed: 1 });
    expect(captured?.params).toContain(hoursAgo(24).toISOString());
    expect(captured!.sql).not.toMatch(/\b(project_id|meeting_url|bot_name|metadata|error_message|webhook_url|vexa_native_meeting_id)\b/);
    expect(captured!.sql).toContain("platform <> 'signal'");
  });
});

function healthCtx(execute: (q: string) => Promise<unknown>, vexaOk = true): AppContext {
  return {
    config: { ...baseConfig, enabledPlatforms: ["jitsi"], attributedTranscriptionEnabled: false, disk: { ...baseConfig.disk, path: "/" } },
    db: { execute: (q: SQL) => execute(text(q).sql) },
    redis: { ping: async () => "PONG" },
    vexa: { botStatus: async () => { if (!vexaOk) throw new Error("down"); return { running_bots: [] }; } },
    transcription: { name: "vexa" },
    transcriptRecovery: null,
  } as unknown as AppContext;
}
const isJoinQuery = (q: string) => q.includes("join_kind");

describe("GET /health join_health_24h", () => {
  test("reports the aggregate alongside disk on a healthy deployment", async () => {
    const res = await healthRoutes(healthCtx(async (q) => isJoinQuery(q) ? [{ completed: 2, selector_not_found: 1, join_refused: 0, join_exception: 0, consecutive_join_failures: 1, last_label_mask: 8 }] : [{ "?column?": 1 }])).request("/health");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.checks.join_health_24h).toEqual({ completed: 2, selector_not_found: 1, join_refused: 0, join_exception: 0, consecutive_join_failures: 1, last_label_mask: 8 });
    expect(body.checks.disk).toBeDefined();
  });

  test("a failing aggregate is null and leaves a 200 status untouched", async () => {
    const res = await healthRoutes(healthCtx(async (q) => { if (isJoinQuery(q)) throw new Error("boom"); return [{}]; })).request("/health");
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.status).toBe("ok");
    expect(body.checks.join_health_24h).toBeNull();
  });

  test("with Postgres down the aggregate is null and the status stays 503", async () => {
    const res = await healthRoutes(healthCtx(async () => { throw new Error("down"); })).request("/health");
    expect(res.status).toBe(503);
    const body = await res.json() as any;
    expect(body.status).toBe("error");
    expect(body.checks.join_health_24h).toBeNull();
  });

  test("a degraded deployment keeps 503 while still reporting the aggregate", async () => {
    const res = await healthRoutes(healthCtx(async (q) => isJoinQuery(q) ? [{}] : [{}], false)).request("/health");
    expect(res.status).toBe(503);
    expect((await res.json() as any).checks.join_health_24h).toEqual(ZERO);
  });

  test("/health/live is unchanged", async () => {
    const res = await healthRoutes(healthCtx(async () => [{}])).request("/health/live");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", checks: { postgres: true, redis: true } });
  });
});
