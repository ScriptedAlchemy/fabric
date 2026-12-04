// Can two members finish independent work faster than one? One guest over
// two local endpoints (unix transport, 8+8 vCPUs). One independent job per guest CPU,
// each an awk process that fills and sums its own small array, run after a fresh
// boot either on all eight CPUs or held to the primary's eight.
//   one   pinned to the primary's CPUs: what one member alone can do
//   two   unpinned over both members' CPUs
// Seconds are real CPU scaling on this Mac but the link is a local socket;
// the page counts show how much the jobs still share.
//   node demos/fabric/independent-jobs.mjs <numa or residency kernel> <static AArch64 pin> [manifest]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node.mjs";

const [first, ...rest] = process.argv.slice(2);
const leaf = first === "leaf";
const [kernelPath, pinPath, manifest] = leaf ? [process.env.INDEPENDENT_KERNEL] : [first, ...rest];
const source = (leaf ? process.env.INDEPENDENT_MANIFEST : manifest) ?? "dist/node/mf-manifest.json";
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const federation = createInstance({ name: leaf ? "independent_leaf" : "independent_primary", plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
const machine = await federation.loadRemote("unkernel_remote/machine");
const kernel = new Uint8Array(await readFile(kernelPath));
const log = message => process.stderr.write(`${message}\n`);
const memoryMiB = 1536, perMember = Number(process.env.CPUS_PER_MEMBER ?? 8), cpus = 2 * perMember;
const policy = { placement: process.env.PLACEMENT ?? "numa" };

if (leaf) {
  await machine.join({ kernel, fabric: { transport: { kind: "unix", directory: rest[0] }, maxMemoryMiB: memoryMiB, policy, log } });
  process.exit(0);
}
if (!kernelPath || !pinPath) throw new TypeError("usage: independent-jobs.mjs <kernel> <pin> [manifest]");
const pin = new Uint8Array(await readFile(pinPath));

// One small job per CPU of the guest: each sums its own 20000-element array a few times.
const job = `for j in $(seq ${cpus}); do
  awk -v j=$j 'BEGIN { for (i = 0; i < 20000; i++) a[i] = i * j; for (r = 0; r < 40; r++) for (i = 0; i < 20000; i++) s += a[i] % 7; print j, s }' > /tmp/out$j &
done; wait; cat /tmp/out* | sha256sum | cut -d" " -f1`;
// user + nice + system jiffies per member, from the per-CPU lines of /proc/stat.
const busy = text => text.split("\n").reduce((sum, line) => {
  const [name, user, nice, system] = line.split(/\s+/), cpu = Number(name.slice(3));
  sum[cpu < perMember ? 0 : 1] += Number(user) + Number(nice) + Number(system);
  return sum;
}, [0, 0]);

async function arm(name, mask) {
  const work = await mkdtemp(join(tmpdir(), "uk-independent-"));
  const directory = join(work, "leaf");
  await mkdir(directory, { mode: 0o700 });
  const child = spawn(process.execPath, [new URL(import.meta.url).pathname, "leaf", directory],
    { env: { ...process.env, INDEPENDENT_KERNEL: resolve(kernelPath), INDEPENDENT_MANIFEST: entry }, stdio: ["ignore", "inherit", "inherit"] });
  try {
    const vm = await machine.boot({ kernel, cpus, memoryMiB, fabric: {
      transport: { kind: "unix", directory }, primaryCpus: perMember, policy, bootArgs: (process.env.KERNEL_ARGS ?? "").split(" ").filter(Boolean), jit: true, bootTimeoutMs: 600_000, log } });
    try {
      const sh = async (command, input) => {
        const result = await vm.exec("sh", ["-ec", command], { timeout: 600_000, input });
        assert.equal(result.exitCode, 0, result.stderr);
        return result.stdout.trim();
      };
      assert.equal(await sh("cat /sys/devices/system/node/node0/cpulist /sys/devices/system/node/node1/cpulist"), `0-${perMember - 1}\n${perMember}-${cpus - 1}`);
      await sh("cat > /tmp/pin && chmod +x /tmp/pin", pin);
      await sh("cat > /tmp/job.sh", job);
      const stat = () => sh("grep '^cpu[0-9]' /proc/stat");
      const [before, busyBefore, started] = [await vm.fabric.stats(), busy(await stat()), performance.now()];
      const digest = await sh(mask ? `/tmp/pin ${mask} sh /tmp/job.sh` : "sh /tmp/job.sh");
      const seconds = (performance.now() - started) / 1000;
      const [after, busyAfter] = [await vm.fabric.stats(), busy(await stat())];
      // Both endpoints' pagers: every wait is one page a CPU had to fetch from the other member.
      const delta = key => ["primary", "secondary"].reduce((sum, side) => sum + Number(after[side]?.[key] ?? 0) - Number(before[side]?.[key] ?? 0), 0);
      return { arm: name, digest, seconds: Math.round(seconds * 100) / 100, waits: delta("waited"),
        waitSeconds: Math.round(delta("waitNs") / 1e7) / 100, sentMiB: Math.round(delta("wireBytesSent") / 1048576),
        busyJiffies: busyAfter.map((n, i) => n - busyBefore[i]) };
    } finally { await vm.stop(); }
  } finally {
    await new Promise(done => child.exitCode !== null || child.signalCode !== null ? done() : (child.once("exit", done), setTimeout(() => child.kill("SIGKILL"), 5000)));
    await rm(work, { recursive: true, force: true });
  }
}

const low = ((1n << BigInt(perMember)) - 1n).toString(16);
const results = [];
for (const [name, mask] of [["one", low], ["two", undefined], ["two", undefined], ["one", low]]) {
  results.push(await arm(name, mask));
  log(JSON.stringify(results.at(-1)));
}
assert.equal(new Set(results.map(r => r.digest)).size, 1, "the arms produced different output");
console.log(JSON.stringify({ policy, guest: { cpus, perMember, memoryMiB, transport: "unix" }, results }, null, 2));
