/**
 * The manual batch deploy waits only for queued and processing jobs (the ones holding audio). A job still awaiting
 * its upload expires on its own after 2 h and must neither hold the drain nor block reopening admission.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = Bun.YAML.parse(readFileSync(new URL("../../.github/workflows/deploy-batch.yml", import.meta.url), "utf8")) as {
  env: Record<string, string>;
  on: { workflow_dispatch: { inputs: Record<string, { default?: unknown }> } };
  jobs: { deploy: { steps: { name?: string; run?: string }[] } };
};
const script = (name: string) => workflow.jobs.deploy.steps.find((step) => step.name === name)!.run!;
const counts = (awaiting: number, queued: number, processing: number, mode = "drain") =>
  JSON.stringify({ mode, active: { awaiting_upload: awaiting, queued, processing }, retention_lag_seconds: 0 });

/** Runs a workflow step under bash with a fake curl that answers PUT with `putBody` and each GET with the next of `gets`. */
function run(name: string, env: Record<string, string>, putBody: string, gets: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "ptx-drain-awaiting-"));
  try {
    writeFileSync(join(dir, "gets"), gets.join("\n") + "\n");
    writeFileSync(join(dir, "curl"), `#!/usr/bin/env bash
if [[ " $* " == *" -X PUT "* ]]; then printf '%s' '${putBody}'; exit 0; fi
n=$(cat "${dir}/n" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/n"
sed -n "$((n + 1))p" "${dir}/gets"
`);
    chmodSync(join(dir, "curl"), 0o755);
    const result = Bun.spawnSync(["bash", "-c", script(name)], {
      env: {
        ...process.env, PATH: `${dir}:${process.env.PATH}`, BATCH_URL: "https://batch.test", PTX_BATCH_ADMIN_KEY: "k",
        DRAIN_POLL_SECONDS: "0", ADMISSION_ACTIVE_JQ: workflow.env.ADMISSION_ACTIVE_JQ!, ...env,
      },
      stdout: "pipe", stderr: "pipe",
    });
    return { exitCode: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const drain = (put: string, gets: string[], timeout = "60") =>
  run("Drain admission and wait for zero active jobs", { DRAIN_TIMEOUT_MINUTES: timeout }, put, gets);
const gate = (body: string) =>
  run("Admission gate (the deployed service is not open)", { MODE: "update", REOPEN_ONLY: "true" }, "{}", [body]);

describe("ptx-batch deploy and jobs awaiting an upload", () => {
  test("the drain does not wait for awaiting_upload jobs", () => {
    const result = drain(counts(3, 0, 0), [counts(3, 0, 0)]);
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("active=0 (awaiting_upload=3 queued=0 processing=0)");
    expect(result.out).not.toContain("::warning title=Drain may time out::");
  });

  test("the drain still waits for queued and processing jobs and times out with admission left in drain", () => {
    const waits = drain(counts(2, 1, 0), [counts(2, 0, 1), counts(2, 0, 0)]);
    expect(waits.exitCode).toBe(0);
    expect(waits.out).toContain("active=1 (awaiting_upload=2 queued=0 processing=1)");
    const timesOut = drain(counts(0, 0, 1), [counts(0, 0, 1)], "0");
    expect(timesOut.exitCode).toBe(1);
    expect(timesOut.out).toContain("::error title=Drain timeout::1 job(s) still active; admission is left in drain");
  });

  test("the worst case counts only queued and processing jobs", () => {
    expect(drain(counts(5, 0, 0), [counts(5, 0, 0)]).out).toContain("worst case 0 min");
    expect(drain(counts(5, 1, 1), [counts(5, 0, 0)]).out).toContain("worst case 480 min");
  });

  test("reopen_only opens with awaiting_upload jobs present and refuses while queued or processing jobs remain", () => {
    expect(gate(counts(4, 0, 0)).exitCode).toBe(0);
    for (const body of [counts(0, 1, 0), counts(4, 0, 1)]) {
      expect({ body, exitCode: gate(body).exitCode }).toEqual({ body, exitCode: 1 });
    }
  });

  test("the default wait is capped in minutes and still an input", () => {
    expect(workflow.on.workflow_dispatch.inputs.drain_timeout_minutes!.default).toBe("60");
  });
});
