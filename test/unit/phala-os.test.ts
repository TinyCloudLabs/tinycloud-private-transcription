/**
 * TC-962: ptx-dev and ptx-batch run the dstack OS pinned in infra/phala-os.env, with Phala's official pre-launch
 * script. A CVM on exactly the previous pin is moved by infra/phala-os.sh after the deploy; any other OS fails closed.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../", import.meta.url).pathname;
const read = (path: string) => readFileSync(join(root, path), "utf8");
const pins = Object.fromEntries(
  read("infra/phala-os.env")
    .split("\n")
    .filter((line) => /^[A-Z0-9_]+=/.test(line))
    .map((line) => line.split("=", 2) as [string, string]),
);
const script = join(root, "infra/phala-os.sh");

const cvm = (name: string, hash: string, status = "running", isDev = false) =>
  JSON.stringify({ id: "cvm-test", status, os: { name, os_image_hash: hash, is_dev: isDev } });
const pinned = (status = "running") => cvm(pins.PHALA_OS_IMAGE!, pins.PHALA_OS_IMAGE_HASH!, status);
const previous = (status = "running") => cvm(pins.PHALA_OS_SWITCH_FROM!, pins.PHALA_OS_SWITCH_FROM_HASH!, status);

function check(input: string) {
  const result = Bun.spawnSync(["bash", script, "check", "before deploy"], { stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString() };
}

/** Runs `phala-os.sh switch` with a fake phala CLI that answers each `cvms get` with the next of `reads` (the last repeats). */
function runSwitch(reads: string[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ptx-phala-os-"));
  try {
    reads.forEach((body, i) => writeFileSync(join(dir, `read-${i}`), body));
    writeFileSync(join(dir, "phala"), `#!/usr/bin/env bash
if [ "$1" = api ]; then echo "$*" >> "${dir}/api"; exit "\${FAKE_API_EXIT:-0}"; fi
n=$(cat "${dir}/n" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/n"
last=${reads.length - 1}; [ "$n" -le "$last" ] || n=$last
cat "${dir}/read-$n"
`);
    chmodSync(join(dir, "phala"), 0o755);
    const result = Bun.spawnSync(["bash", script, "switch", "cvm-test"], {
      env: {
        ...process.env, PHALA: join(dir, "phala"), PHALA_OS_SWITCH_POLL: "0", PHALA_OS_SWITCH_MIN_WAIT: "0",
        PHALA_OS_SWITCH_TIMEOUT: "5", ...env,
      },
      stdout: "pipe", stderr: "pipe",
    });
    let api = "";
    try { api = readFileSync(join(dir, "api"), "utf8"); } catch { /* no api call */ }
    return { exitCode: result.exitCode, out: result.stdout.toString() + result.stderr.toString(), api };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("OS pin and start-up script", () => {
  test("both servers pin dstack-0.6.6 with its image hash, moving only from dstack-0.5.15", () => {
    expect(pins.PHALA_OS_IMAGE).toBe("dstack-0.6.6");
    expect(pins.PHALA_OS_IMAGE_HASH).toBe("5aa762ee7cddc62174c13e1081d56f7ab2a9aebc513973a1d63b3775fda250ec");
    expect(pins.PHALA_OS_SWITCH_FROM).toBe("dstack-0.5.15");
    expect(pins.PHALA_OS_SWITCH_FROM_HASH).toBe("4597735f1a38ad8ec9f781356b88737fc052062deb7c9aaa4be89bf1b35643ca");
  });

  test("the start-up script is Phala's official one, byte for byte", () => {
    expect(pins.PHALA_PRELAUNCH).toBe("infra/phala-prelaunch.sh");
    const sha = createHash("sha256").update(readFileSync(join(root, pins.PHALA_PRELAUNCH!))).digest("hex");
    expect(sha).toBe("c452d7122315255914858880fa3d7931f965f57d04631ead4b7164736bcd0765");
    expect(pins.PHALA_PRELAUNCH_SHA256).toBe(sha);
    expect(Bun.spawnSync(["bash", script, "prelaunch"]).exitCode).toBe(0);
  });

  test("a changed start-up script fails the prelaunch check", () => {
    const dir = mkdtempSync(join(tmpdir(), "ptx-prelaunch-"));
    try {
      mkdirSync(join(dir, "infra"));
      for (const file of ["phala-os.sh", "phala-os.env"]) copyFileSync(join(root, "infra", file), join(dir, "infra", file));
      cpSync(join(root, "infra/phala-prelaunch.sh"), join(dir, "infra/phala-prelaunch.sh"));
      writeFileSync(join(dir, "infra/phala-prelaunch.sh"), readFileSync(join(dir, "infra/phala-prelaunch.sh"), "utf8") + "\n");
      const result = Bun.spawnSync(["bash", join(dir, "infra/phala-os.sh"), "prelaunch"], { stderr: "pipe" });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("not the pinned");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("phala-os.sh check", () => {
  test("pinned and previous pin", () => {
    expect(check(pinned())).toMatchObject({ exitCode: 0, out: "pinned" });
    expect(check(previous())).toMatchObject({ exitCode: 0, out: "switch" });
  });

  test("anything else fails closed", () => {
    for (const input of [
      cvm(pins.PHALA_OS_IMAGE!, pins.PHALA_OS_IMAGE_HASH!, "running", true), // dev image
      cvm(pins.PHALA_OS_IMAGE!, "0".repeat(64)), // right name, wrong hash
      cvm(pins.PHALA_OS_SWITCH_FROM!, pins.PHALA_OS_IMAGE_HASH!), // mixed name and hash
      cvm("dstack-0.5.3", pins.PHALA_OS_SWITCH_FROM_HASH!),
      JSON.stringify({ id: "cvm-test", status: "running" }), // no os
      "not json",
    ]) {
      const result = check(input);
      expect(result.exitCode).not.toBe(0);
      expect(result.out).toBe("");
    }
  });
});

describe("phala-os.sh switch", () => {
  test("moves a CVM on the previous pin and waits until it runs the new one", () => {
    const result = runSwitch([previous(), previous(), cvm(pins.PHALA_OS_IMAGE!, pins.PHALA_OS_IMAGE_HASH!, "stopped"), pinned()]);
    expect(result.exitCode).toBe(0);
    expect(result.api.trim()).toBe("api -X PATCH /cvms/cvm-test/os-image -F os_image_name=dstack-0.6.6");
    expect(result.out).toContain("runs dstack-0.6.6");
  });

  test("a stale running read right after the request does not pass before the minimum wait", () => {
    const result = runSwitch([previous(), pinned()], { PHALA_OS_SWITCH_MIN_WAIT: "60", PHALA_OS_SWITCH_TIMEOUT: "1" });
    expect(result.exitCode).not.toBe(0);
    expect(result.out).toContain("did not come back");
  });

  test("an already pinned CVM is left alone", () => {
    const result = runSwitch([pinned()]);
    expect(result.exitCode).toBe(0);
    expect(result.api).toBe("");
  });

  test("an unexpected OS or a stopped CVM is not touched", () => {
    expect(runSwitch([cvm("dstack-0.5.3", "1".repeat(64))])).toMatchObject({ api: "" });
    expect(runSwitch([cvm("dstack-0.5.3", "1".repeat(64))]).exitCode).not.toBe(0);
    const stopped = runSwitch([previous("stopped")]);
    expect(stopped.exitCode).not.toBe(0);
    expect(stopped.api).toBe("");
  });

  test("a refused request, a failed boot, or a timeout fails", () => {
    expect(runSwitch([previous()], { FAKE_API_EXIT: "1" }).exitCode).not.toBe(0);
    expect(runSwitch([previous(), cvm(pins.PHALA_OS_IMAGE!, pins.PHALA_OS_IMAGE_HASH!, "failed")]).exitCode).not.toBe(0);
    const timeout = runSwitch([previous(), previous()], { PHALA_OS_SWITCH_TIMEOUT: "1" });
    expect(timeout.exitCode).not.toBe(0);
    expect(timeout.out).toContain("did not come back");
  });
});

describe("deploys use the pin, the script and the switch in order", () => {
  const workflow = Bun.YAML.parse(read(".github/workflows/deploy-batch.yml")) as {
    jobs: { deploy: { steps: { name?: string; run?: string }[] } };
  };
  const steps = workflow.jobs.deploy.steps;
  const index = (name: string) => steps.findIndex((step) => step.name === name);
  const run = (name: string) => steps[index(name)]!.run!;

  test("ptx-batch checks the OS before the drain and moves it after the allowed_envs sync", () => {
    const check = index("Check the CVM OS image");
    const move = index("Require the pinned OS (move the CVM if it runs the previous pin)");
    expect(check).toBeGreaterThan(index("Resolve the CVM"));
    expect(check).toBeLessThan(index("Drain admission and wait for zero active jobs"));
    expect(move).toBeGreaterThan(index("Sync allowed_envs"));
    expect(move).toBeLessThan(index("Wait for running and resolve the gateway URL"));
    expect(run("Guard inputs, secrets and the image pin")).toContain("infra/phala-os.sh prelaunch");
    expect(run("Require the pinned OS (move the CVM if it runs the previous pin)")).toContain('infra/phala-os.sh switch "$CVM_ID"');
  });

  test("ptx-batch sends the start-up script on create and update and creates on the pinned OS", () => {
    const deploy = run("Deploy");
    expect(deploy.match(/--pre-launch-script "\$PHALA_PRELAUNCH"/g)?.length).toBe(2);
    expect(deploy).toContain('--no-dev-os --image "$PHALA_OS_IMAGE"');
    expect(deploy).toContain(". infra/phala-os.env");
  });

  test("ptx-dev sends the start-up script and moves the OS only after the deploy and the sync", () => {
    const text = read("infra/dstack/deploy-ptx-dev.sh");
    expect(text).toContain(". infra/phala-os.env");
    expect(text).not.toContain("0.5.15");
    const prelaunch = text.indexOf("infra/phala-os.sh prelaunch");
    const deploy = text.indexOf('--pre-launch-script "$PHALA_PRELAUNCH"');
    const sync = text.indexOf("phala-sync-allowed-envs.mjs", deploy);
    const move = text.indexOf('infra/phala-os.sh switch "$CVM_ID"');
    expect(prelaunch).toBeGreaterThan(-1);
    expect(deploy).toBeGreaterThan(prelaunch);
    expect(sync).toBeGreaterThan(deploy);
    expect(move).toBeGreaterThan(sync);
  });
});
