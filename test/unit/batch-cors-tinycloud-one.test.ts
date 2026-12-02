/** The main web origin may PUT uploads directly; lookalike origins may not. Reads the batch compose as written. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { corsOriginMatcher, parseCorsOrigins } from "../../src/uploads/cors.ts";

const compose = readFileSync(new URL("../../infra/dstack-batch/app-compose.yaml", import.meta.url), "utf8");
const configured = compose.match(/^\s*BATCH_CORS_ORIGINS:\s*"([^"]*)"/m)?.[1] ?? "";

test("tinycloud.one is allowed to upload from the browser, lookalikes are not", () => {
  const allowed = corsOriginMatcher(parseCorsOrigins(configured));
  expect(allowed("https://tinycloud.one")).toBe(true);
  for (const origin of ["http://tinycloud.one", "https://tinycloud.one.evil.example", "https://eviltinycloud.one", "https://app.tinycloud.one"]) {
    expect({ origin, allowed: allowed(origin) }).toEqual({ origin, allowed: false });
  }
});
