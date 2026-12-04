// node demos/fabric/mf-runtime-build.mjs (guest|native) FIXTURE (KERNEL|LOCAL_ARM64_IMAGE) [separate-first|batch-first]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { createKernel } from "unkernel/node";

const [arm, archive, runtime, order] = process.argv.slice(2);
if (!["guest", "native"].includes(arm) || !archive || !runtime || (order && !["separate-first", "batch-first"].includes(order))) {
  throw new Error("Usage: mf-runtime-build.mjs (guest|native) FIXTURE (KERNEL|LOCAL_ARM64_IMAGE) [separate-first|batch-first]");
}
const fixture = readFileSync(archive);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const bundleHash = "c560e90f83625680acaf3bc5198a2c6713b24f33a1af84008ed8a2b844ea329f";
assert.equal(digest(fixture), "820007da481b57feda1d3cd3a3867033e852fb79a6f5b5bbf3b194f4c4da8f1d");
const measure = order
  ? `export MF_BUILD_ORDER="${order === "batch-first" ? "batch separate" : "separate batch"}"\n`
    + readFileSync(new URL("./mf-runtime-build.entries.sh", import.meta.url), "utf8")
  : `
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
const lines = result.trim().split("\n");
const elapsed = {};
for (let i = 0; i < (order ? 2 : 1); i++) {
  const fields = lines.shift().split(" ");
  const name = order ? fields.shift() : "build";
  if (order) assert.ok(["separate", "batch"].includes(name) && !Object.hasOwn(elapsed, name));
  const [start, end] = fields.map(Number);
  assert.ok(end > start);
  elapsed[name] = Math.round((end - start) * 1000);
}
const bytes = Buffer.from(lines.join(""), "base64");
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
const timings = order ? { order, jobsPerMode: 5, elapsedMs: elapsed } : { builds: 12, batchMs: elapsed.build };
console.log(JSON.stringify({ arm, ...timings, bundleHash, jit }));
