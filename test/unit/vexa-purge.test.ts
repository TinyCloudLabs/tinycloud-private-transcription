import { expect, test } from "bun:test";
import type { MeetingRow } from "../../src/db/schema.ts";
import type { VexaMeetingResponse } from "../../src/providers/vexa/types.ts";
import { ownRowRefusal } from "../../src/services/vexa-purge.ts";

const meeting = {
  vexaPlatform: "google_meet", vexaNativeMeetingId: "abc-defg-hij", vexaBotId: "mtg-41-aaaaaaaa",
  createdAt: new Date("2026-03-01T10:00:00Z"),
} as MeetingRow;
const row = {
  id: 41, user_id: 1, shared: false, platform: "google_meet", native_meeting_id: "abc-defg-hij",
  bot_container_id: "mtg-41-aaaaaaaa", created_at: "2026-03-01T10:00:05Z",
} as VexaMeetingResponse;
const createdBy = new Date("2026-03-01T10:02:00Z");
const check = (rowChange: object = {}, owner?: number, meetingChange: object = {}) =>
  ownRowRefusal({ ...meeting, ...meetingChange }, { ...row, ...rowChange }, owner, createdBy);

test("a row that matches in every fact is this meeting's", () => {
  expect(check()).toBeNull();
  expect(check({}, 1)).toBeNull();
});

test.each([
  ["shared with us, not ours", { shared: true }, undefined, "row_owner"],
  ["owner differs from the saved one", {}, 2, "row_owner"],
  ["platform", { platform: "zoom" }, undefined, "row_platform"],
  ["no platform", { platform: null }, undefined, "row_platform"],
  ["code", { native_meeting_id: "abc-defg-hik" }, undefined, "row_code"],
  ["bot", { bot_container_id: "mtg-41-bbbbbbbb" }, undefined, "row_bot"],
  ["created too early", { created_at: "2026-03-01T09:54:59Z" }, undefined, "row_created"],
  ["created too late", { created_at: "2026-03-01T10:07:01Z" }, undefined, "row_created"],
])("a row that differs is refused: %s", (_name, change, owner, code) => {
  expect(check(change, owner)).toEqual({ reason: "provider_row_not_ours", check: code });
});

test.each([
  ["whether we own it", { shared: undefined }, "row_owner_missing"],
  ["owner id", { user_id: null }, "row_owner_missing"],
  ["code", { native_meeting_id: null }, "row_code_missing"],
  ["creation time", { created_at: null }, "row_created_missing"],
  ["readable creation time", { created_at: "yesterday" }, "row_created_missing"],
])("a row that lacks a needed fact is refused: %s", (_name, change, code) => {
  expect(check(change)).toEqual({ reason: "provider_row_unproven", check: code });
});

test("a bot id missing on either side is allowed when the rest fits", () => {
  expect(check({ bot_container_id: null })).toBeNull();
  expect(check({}, undefined, { vexaBotId: null })).toBeNull();
});

test("the creation window has five minutes of slack on both sides", () => {
  expect(check({ created_at: "2026-03-01T09:55:00Z" })).toBeNull();
  expect(check({ created_at: "2026-03-01T10:07:00Z" })).toBeNull();
});

test("a creation time without a zone is UTC, whatever zone ptx runs in", () => {
  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    expect(new Date("2026-03-01T10:00:05").toISOString()).toBe("2026-03-01T15:00:05.000Z");
    expect(check({ created_at: "2026-03-01T10:00:05.123456" })).toBeNull();
    expect(check({ created_at: "2026-03-01T12:00:05+02:00" })).toBeNull();
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
