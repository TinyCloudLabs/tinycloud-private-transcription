import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { transcriptions } from "../../src/db/schema.ts";
import { activeJobStats } from "../../src/uploads/ledger.ts";
import { audio, startBatchHarness, tenant, type BatchHarness } from "./batch-harness.ts";

let h: BatchHarness;
beforeAll(async () => {
  h = await startBatchHarness();
});
afterAll(async () => h.stop());
afterEach(async () => {
  await h.ctx.db.execute(sql`truncate table transcriptions, transcription_tenant_usage cascade`);
});

const hours = (n: number) => new Date(Date.now() - n * 3_600_000);
const minutes = (n: number) => new Date(Date.now() - n * 60_000);

const health = async () => (await h.api("/health")).json().then((body: any) => body.checks.upload_transcription);

async function job(n: number, patch: Partial<typeof transcriptions.$inferInsert>) {
  const created = await h.create(await audio("stereo"), { tenant: tenant(n) });
  expect(created.status).toBe(201);
  const id = (await created.json()).id as string;
  await h.ctx.db.update(transcriptions).set(patch).where(eq(transcriptions.id, id));
  return id;
}

describe("health reports aggregates of stuck active jobs", () => {
  test("an empty table reports null ages and zero counts", async () => {
    expect(await health()).toMatchObject({
      oldest_active_age_seconds: { awaiting_upload: null, queued: null, processing: null },
      over_4h: { queued: 0, processing: 0 },
      expired_awaiting_upload: 0,
      stale_claims: 0,
    });
  });

  test("ages and counts follow each job's own clock", async () => {
    await job(1, { status: "queued", createdAt: hours(30), uploadedAt: hours(6) });
    await job(2, { status: "queued", createdAt: hours(2), uploadedAt: hours(1) });
    await job(3, { status: "processing", createdAt: hours(9), uploadedAt: hours(5), processingStartedAt: hours(5), claimHeartbeatAt: minutes(30) });
    await job(4, { status: "processing", createdAt: hours(1), uploadedAt: minutes(50), processingStartedAt: minutes(40), claimHeartbeatAt: minutes(1) });
    await job(5, { status: "awaiting_upload", createdAt: hours(3), uploadDeadlineAt: minutes(60) });
    await job(6, { status: "awaiting_upload", createdAt: minutes(5), uploadDeadlineAt: new Date(Date.now() + 3_600_000) });
    const body = await health();
    expect(body.over_4h).toEqual({ queued: 1, processing: 1 });
    expect(body.expired_awaiting_upload).toBe(1);
    expect(body.stale_claims).toBe(1);
    expect(body.oldest_active_age_seconds.queued).toBeGreaterThanOrEqual(6 * 3600 - 5);
    expect(body.oldest_active_age_seconds.queued).toBeLessThan(6 * 3600 + 120);
    expect(body.oldest_active_age_seconds.processing).toBeGreaterThanOrEqual(5 * 3600 - 5);
    expect(body.oldest_active_age_seconds.awaiting_upload).toBeGreaterThanOrEqual(3 * 3600 - 5);
    // The 15 minute grace: a deadline that passed 5 minutes ago is not yet a missed sweep.
    await job(7, { status: "awaiting_upload", createdAt: minutes(125), uploadDeadlineAt: minutes(5) });
    expect((await health()).expired_awaiting_upload).toBe(1);
  });

  test("terminal jobs and the payload carry no identity", async () => {
    await job(8, { status: "failed", createdAt: hours(50), uploadedAt: hours(49), terminalAt: hours(48) });
    const stats = await activeJobStats(h.ctx.db);
    expect(stats.over_4h).toEqual({ queued: 0, processing: 0 });
    expect(stats.oldest_active_age_seconds.queued).toBeNull();
    const text = JSON.stringify(await health());
    expect(text).not.toContain(tenant(8));
    expect(text).not.toMatch(/tenant|idempotency|sha256/i);
  });
});
