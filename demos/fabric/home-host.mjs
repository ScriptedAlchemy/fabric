// Does it matter which member a job runs on? One guest over two local
// endpoints (unix transport, so the times are not link times; the page counts
// are real). The same serial, build-like job - read 300 files, compress each
// into tmpfs, hash the results - runs after a fresh boot in three ways:
//   home    pinned to the primary's CPUs, where the files and the kernel live
//   away    pinned to the secondary's CPUs
//   free    unpinned: Linux, with or without residency placement, chooses
// It reports the pages each run pulled across and where the CPU time went.
//   node demos/fabric/home-host.mjs <numa or residency kernel> <static AArch64 pin> [manifest]
// PLACEMENT=numa (default) leaves wake-ups to Linux; PLACEMENT=residency adds the fixed rule.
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
const [kernelPath, pinPath, manifest] = leaf ? [process.env.HOME_HOST_KERNEL] : [first, ...rest];
const source = (leaf ? process.env.HOME_HOST_MANIFEST : manifest) ?? "dist/node/mf-manifest.json";
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const federation = createInstance({ name: leaf ? "home_host_leaf" : "home_host_primary", plugins: [nodeRemotes()],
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
if (!kernelPath || !pinPath) throw new TypeError("usage: home-host.mjs <kernel> <pin> [manifest]");
const pin = new Uint8Array(await readFile(pinPath));

const job = `rm -rf /tmp/o; mkdir /tmp/o; i=0
for f in $(find /bin /usr /lib /etc -type f 2>/dev/null | sort | head -300); do i=$((i + 1)); gzip -c "$f" > /tmp/o/$i.gz; done
cat /tmp/o/*.gz | sha256sum | cut -d" " -f1`;
// user + nice + system jiffies per member, from the per-CPU lines of /proc/stat.
const busy = text => text.split("\n").reduce((sum, line) => {
  const [name, user, nice, system] = line.split(/\s+/), cpu = Number(name.slice(3));
  sum[cpu < perMember ? 0 : 1] += Number(user) + Number(nice) + Number(system);
  return sum;
}, [0, 0]);

async function arm(name, mask) {
  const work = await mkdtemp(join(tmpdir(), "uk-home-"));
  const directory = join(work, "leaf");
  await mkdir(directory, { mode: 0o700 });
  const child = spawn(process.execPath, [new URL(import.meta.url).pathname, "leaf", directory],
    { env: { ...process.env, HOME_HOST_KERNEL: resolve(kernelPath), HOME_HOST_MANIFEST: entry }, stdio: ["ignore", "inherit", "inherit"] });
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

const low = ((1n << BigInt(perMember)) - 1n).toString(16), high = (((1n << BigInt(cpus)) - 1n) ^ ((1n << BigInt(perMember)) - 1n)).toString(16);
const results = [];
for (const [name, mask] of [["home", low], ["away", high], ["free", undefined], ["free", undefined], ["away", high], ["home", low]]) {
  results.push(await arm(name, mask));
  log(JSON.stringify(results.at(-1)));
}
assert.equal(new Set(results.map(r => r.digest)).size, 1, "the arms produced different output");
console.log(JSON.stringify({ policy, guest: { cpus, perMember, memoryMiB, transport: "unix" }, results }, null, 2));
