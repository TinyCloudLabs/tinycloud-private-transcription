import { expect, test } from "bun:test";
import type { MeetingRow } from "../../src/db/schema.ts";
import type { VexaMeetingResponse } from "../../src/providers/vexa/types.ts";
import { ownRowRefusal } from "../../src/services/vexa-purge.ts";

const meeting = {
  meetingUrl: "https://meet.google.com/abc-defg-hij",
  vexaPlatform: "google_meet", vexaNativeMeetingId: "abc-defg-hij", vexaBotId: "mtg-41-aaaaaaaa",
  createdAt: new Date("2026-03-01T10:00:00Z"), startedAt: new Date("2026-03-01T10:02:00Z"), endedAt: new Date("2026-03-01T11:00:00Z"),
} as MeetingRow;
const row = {
  id: 41, user_id: 1, shared: false, platform: "google_meet", native_meeting_id: "abc-defg-hij",
  bot_container_id: "mtg-41-aaaaaaaa", created_at: "2026-03-01T10:00:05Z",
} as VexaMeetingResponse;
const check = (rowChange: object = {}, owner?: number, meetingChange: object = {}) =>
  ownRowRefusal({ ...meeting, ...meetingChange }, { ...row, ...rowChange }, owner);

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

test("our own missing code is not proof either", () => {
  expect(check({}, undefined, { vexaNativeMeetingId: null })).toEqual({ reason: "provider_row_unproven", check: "row_code_missing" });
});

test("when our link names no code, the row must carry the exact URL we sent", () => {
  const url = { constructed_meeting_url: meeting.meetingUrl };
  expect(check(url, undefined, { vexaNativeMeetingId: null })).toBeNull();
  expect(check({ constructed_meeting_url: `${meeting.meetingUrl}?x` }, undefined, { vexaNativeMeetingId: null })).toMatchObject({ check: "row_code_missing" });
  expect(check({ ...url, native_meeting_id: "abc-defg-hik" })).toMatchObject({ check: "row_code" }); // a known code always decides
});

test("a bot id missing on either side is allowed when the rest fits", () => {
  expect(check({ bot_container_id: null })).toBeNull();
  expect(check({}, undefined, { vexaBotId: null })).toBeNull();
});

test("the creation window: five minutes of slack around creation and start, then end, then now", () => {
  expect(check({ created_at: "2026-03-01T09:55:00Z" })).toBeNull();
  expect(check({ created_at: "2026-03-01T10:07:00Z" })).toBeNull();
  expect(check({ created_at: "2026-03-01T11:05:00Z" }, undefined, { startedAt: null })).toBeNull();
  expect(check({ created_at: "2026-03-01T11:05:01Z" }, undefined, { startedAt: null })).toMatchObject({ check: "row_created" });
  expect(check({ created_at: new Date().toISOString() }, undefined, { startedAt: null, endedAt: null })).toBeNull();
});

test("a creation time without a zone is UTC", () => {
  expect(check({ created_at: "2026-03-01T10:00:05.123456" })).toBeNull();
  expect(check({ created_at: "2026-03-01T12:00:05+02:00" })).toBeNull();
});
