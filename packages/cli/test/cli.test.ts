import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const missing = mkdtempSync(join(tmpdir(), "fabric-cli-empty-"));
test.after(() => rmSync(missing, { recursive: true }));

function call(...args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    env: { ...process.env, UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("help works without build artifacts", () => {
  for (const args of [[], ["--help"], ["run", "--help"], ["doctor", "-h"]]) {
    const result = call(...args);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /fabric run .* -- COMMAND/);
    assert.match(result.stdout, /fabric doctor/);
  }
});

test("unsupported invocations fail before running a workload", () => {
  for (const [args, diagnostic] of [
    [["run", "uname", "-a"], /positionals|argument/i],
    [["run", "--"], /Pass a Linux command after --/],
    [["run", "--preset", "fleet", "--", "uname"], /Unknown preset/],
    [["run", "--report-fd", "1", "--", "uname"], /descriptor of 3 or higher/],
    [["batch"], /Unknown command/],
  ] as const) {
    const result = call(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, diagnostic);
  }
});

test("a read-only report descriptor is rejected before a workload", () => {
  const directory = mkdtempSync(join(tmpdir(), "fabric-cli-report-"));
  const report = join(directory, "report");
  writeFileSync(report, "keep\n");
  const fd = openSync(report, "r");
  try {
    const result = spawnSync(process.execPath, [bin, "run", "--report-fd", "3", "--", "true"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe", fd],
      env: { ...process.env, UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /not writable/);
    assert.doesNotMatch(result.stderr, /mf-manifest|npm run build|native-vm/);
    assert.equal(readFileSync(report, "utf8"), "keep\n");

    const closed = spawnSync(process.execPath, [bin, "run", "--report-fd", "200", "--", "true"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, UNKERNEL_BUILD_DIR: missing, FABRIC_NATIVE_IMAGE_DIR: missing },
    });
    assert.ifError(closed.error);
    assert.equal(closed.status, 2);
    assert.equal(closed.stdout, "");
    assert.match(closed.stderr, /not open/);
    assert.doesNotMatch(closed.stderr, /mf-manifest|npm run build/);
  } finally {
    closeSync(fd);
    rmSync(directory, { recursive: true });
  }
});

test("doctor names missing build inputs and portable refuses to run without them", () => {
  const doctor = call("doctor");
  assert.equal(doctor.status, 1);
  assert.equal(doctor.stderr, "");
  assert.match(doctor.stdout, /wasm \(emulated\) unavailable.*mf-manifest\.json.*npm run build/);
  assert.match(doctor.stdout, /native-vm \(native\) unavailable\./);

  const run = call("run", "--preset", "portable", "--", "uname", "-a");
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /mf-manifest\.json.*npm run build/);
});
