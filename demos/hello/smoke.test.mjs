import "../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { jobReceipt } from "../../scripts/job-receipt.mjs";
import { mainModule } from "../../packages/cli/src/build-dir.ts";
import { parseReceipt } from "@fabric/contract";
import { nativeImageDir } from "../../packages/cli/src/build-dir.ts";
import { federationDirectory, needsFederationBuild } from "../../test/built-checkout.mjs";

function call(args, env = {}) {
  const child = spawnSync("fabric", args, {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    timeout: 60_000,
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  return child;
}

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
assert.equal(needsFederationBuild, false);
const dist = join(federationDirectory, "node");
const baseImage = readFileSync(join(dist, "unkernel.wasm"));
const hasSmp = WebAssembly.Module.customSections(new WebAssembly.Module(baseImage), "unkernel.kernel.smp.kwpatch").length;
const wasmImage = availableParallelism() > 1 && hasSmp
  ? gunzipSync(readFileSync(join(dist, "unkernel-smp.wasm.gz"))) : baseImage;
const doctor = call(["doctor"]);
assert.equal(doctor.status, 0, doctor.stdout.toString());
assert.equal(doctor.stderr.length, 0);
const native = doctor.stdout.toString().includes("native-vm (native) ready");
const expectedLocal = native ? "native-vm" : "wasm";

function receipt(records, expectedBackend) {
  const parsed = parseReceipt(jobReceipt(mainModule, process.env, records));
  assert.ok(parsed.ok, JSON.stringify(parsed.error));
  const result = parsed.value;
  assert.equal(result.kind, "guest");
  assert.equal(result.backend.kind, expectedBackend);
  assert.equal(result.timings.queuedMs, 0);
  assert.ok(result.timings.bootMs > 0);
  if (result.backend.kind === "native-vm") {
    const manifest = join(nativeImageDir, "manifest.json");
    assert.equal(result.backend.cost, "native");
    assert.equal(result.backend.nativeLinuxImage, sha256(readFileSync(manifest)));
  } else {
    assert.equal(result.backend.cost, "emulated");
    assert.equal(result.backend.wasmKernel, sha256(wasmImage));
  }
  return result;
}

test("hello runs uname in the native-first local preset", () => {
  const run = call(["run", "--no-project", "--report-fd", "3", "--record-fd", "4", "uname", "-a"]);
  assert.equal(run.status, 0, run.stderr.toString());
  assert.match(run.stdout.toString(), /^Linux .*\n$/);
  receipt(run.output[4], expectedLocal);
  assert.match(run.output[3].toString(), new RegExp(`\\nfabric: exit 0 · \\S+ ${expectedLocal} · \\d+\\.\\d s · fabric explain [0-9a-f]{8}\\n$`));
});

for (const [preset, expectedBackend] of [["local", expectedLocal], ["portable", "wasm"]]) {
  test(`${preset} reports Linux observations and preserves bytes and guest exit status`, () => {
    const run = call(["run", "--no-project", "--preset", preset, "--report-fd", "3", "--record-fd", "4", "--", "sh", "-ec",
      "cat /sys/devices/system/cpu/online; grep '^MemTotal:' /proc/meminfo; printf '%s\\377' \"$1\"; printf '\\000err' >&2; exit 7",
      "smoke", "--preset portable"],
    );
    assert.equal(run.status, 7, run.stderr.toString());
    assert.deepEqual(run.stderr, Buffer.from("\0err"));
    const result = receipt(run.output[4], expectedBackend);
    const [cpuList, memory, arg] = run.stdout.toString("latin1").split("\n");
    assert.equal(arg, "--preset portable\xff");
    assert.equal(result.placement.cpuList, cpuList);
    const cpus = cpuList.split(",").reduce((count, range) => {
      const [first, last = first] = range.split("-").map(Number);
      return count + last - first + 1;
    }, 0);
    assert.equal(result.placement.onlineCpus, cpus);
    assert.equal(result.placement.memoryMiB, Math.round(Number(/^MemTotal:\s+(\d+)/.exec(memory)[1]) / 1024));
  });

  test(`${preset} preserves command lookup and signal exit status`, () => {
    const missing = call(["run", "--no-project", "--preset", preset, "--report-fd", "3", "--record-fd", "4", "--", "fabric-hello-missing-command"]);
    assert.equal(missing.status, 127, missing.stderr.toString());
    assert.equal(missing.stdout.length, 0);
    assert.match(missing.stderr.toString() + missing.output[3].toString(), /fabric-hello-missing-command/);
    receipt(missing.output[4], expectedBackend);

    const killed = call(["run", "--no-project", "--preset", preset, "--", "sh", "-c", "kill -TERM $$"]);
    assert.equal(killed.status, 143, killed.stderr.toString());
    assert.equal(killed.stdout.length, 0);
    assert.match(killed.stderr.toString(), new RegExp(`\\nfabric: exit 143 · \\S+ ${expectedBackend} · `));
  });
}

test("a missing native image produces an explicit Wasm fallback", t => {
  const missing = mkdtempSync(join(tmpdir(), "fabric-hello-empty-"));
  t.after(() => rmSync(missing, { recursive: true }));
  const env = { FABRIC_NATIVE_IMAGE_DIR: missing };
  const doctor = call(["doctor"], env);
  assert.equal(doctor.status, 0, doctor.stdout.toString());
  if (native) assert.match(doctor.stdout.toString(), /native-vm .* unavailable.*manifest\.json.*build-native-vm-image/);

  const run = call(["run", "--no-project", "--report-fd", "3", "--record-fd", "4", "uname", "-a"], env);
  assert.equal(run.status, 0, run.stderr.toString());
  assert.match(run.stdout.toString(), /^Linux .*\n$/);
  assert.match(run.output[3].toString(), /native-vm unavailable.*Falling back to wasm \(emulated\)/);
  receipt(run.output[4], "wasm");
});
