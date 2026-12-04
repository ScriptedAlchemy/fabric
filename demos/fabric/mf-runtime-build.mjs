// node demos/fabric/mf-runtime-build.mjs (guest|native) FIXTURE (KERNEL|LOCAL_ARM64_IMAGE)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { createKernel } from "unkernel/node";

const [arm, archive, runtime] = process.argv.slice(2);
if (!["guest", "native"].includes(arm) || !archive || !runtime) {
  throw new Error("Usage: mf-runtime-build.mjs (guest|native) FIXTURE (KERNEL|LOCAL_ARM64_IMAGE)");
}
const fixture = readFileSync(archive);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const bundleHash = "c560e90f83625680acaf3bc5198a2c6713b24f33a1af84008ed8a2b844ea329f";
assert.equal(digest(fixture), "820007da481b57feda1d3cd3a3867033e852fb79a6f5b5bbf3b194f4c4da8f1d");
const measure = `
export LC_ALL=C
check() {
  [ "$(sh ./build.sh)" = "${bundleHash}  runtime.js" ]
}
check
read -r start unused < /proc/uptime
for n in 1 2 3 4 5 6 7 8 9 10 11 12; do check; done
read -r end unused < /proc/uptime
printf '%s %s\\n' "$start" "$end"
base64 runtime.js
`;
let result;
let jit;
if (arm === "guest") {
  const vm = await createKernel({ kernel: runtime, cpus: 1, memoryMiB: 768, worker: false, jit: true });
  try {
    const staged = await vm.exec("sh", ["-ec", "mkdir /tmp/mf; cd /tmp/mf; tar -xz"], { input: fixture, timeout: 90000 });
    assert.equal(staged.exitCode, 0, staged.stderr);
    const built = await vm.exec("sh", ["-ec", "cd /tmp/mf\n" + measure], { timeout: 120000 });
    assert.equal(built.exitCode, 0, built.stderr);
    result = built.stdout;
    const stats = vm.stats().jit;
    assert.ok(stats.compiled > 0);
    assert.equal(stats.failed, 0);
    jit = { compiled: stats.compiled, failed: stats.failed };
  } finally {
    await vm.stop();
  }
} else {
  result = execFileSync("docker", ["run", "--rm", "--pull=never", "--network=none",
    "--platform", "linux/arm64", "--cpus=1", "--cpuset-cpus=0", "--memory=768m",
    "--tmpfs", "/job:rw,exec,size=256m", "-w", "/job", "-i", runtime,
    "sh", "-ec", "tar -xz\n" + measure], { input: fixture, encoding: "utf8", timeout: 120000 });
}
const split = result.indexOf("\n");
const [start, end] = result.slice(0, split).split(" ").map(Number);
assert.ok(end > start);
const bytes = Buffer.from(result.slice(split + 1), "base64");
assert.equal(digest(bytes), bundleHash);
assert.equal(bytes.length, 75385);
const context = createContext({ console, URL, location: new URL("https://example.invalid/"), setTimeout, clearTimeout });
context.window = context;
context.self = context;
runInContext(bytes.toString("utf8"), context, { filename: "runtime.js", timeout: 2000 });
const api = context.ModuleFederationRuntime;
const instance = api.createInstance({ name: "mf-runtime-build", remotes: [],
  shared: { fixture: { version: "1.0.0", scope: "default", lib: () => ({ answer: 42 }) } } });
assert.equal(instance.version, "2.9.4");
assert.equal(api.getInstance(entry => entry.name === instance.name), instance);
const shared = await instance.loadShare("fixture");
assert.equal(shared().answer, 42);
console.log(JSON.stringify({ arm, builds: 12, batchMs: Math.round((end - start) * 1000), bundleHash, jit }));
