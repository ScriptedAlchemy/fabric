// Boot one guest over several local endpoints with one memory node per member
// and learned wake-up placement, then report what the scheduler did. Every
// member runs on this host over the unix transport, so the page waits are
// local and the numbers say nothing about speed; the run checks the topology,
// the owner table and the placement plumbing end to end.
//   node demos/fabric/placement-local.mjs <kernel.wasm> [members=3] [seconds=30] [manifest]
// Set PLACEMENT_MODEL to train across successive boots using one SQLite file.
// Two members use a single peer; three or more use a member group.
// PLACEMENT=fixed uses the residency threshold. PLACEMENT=shadow compares decisions while Linux chooses the CPU.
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
const [kernelPath, members = "3", seconds = "30", manifest] = leaf ? [process.env.PLACEMENT_KERNEL] : [first, ...rest];
const source = (leaf ? process.env.PLACEMENT_MANIFEST : manifest) ?? "dist/node/mf-manifest.json";
const entry = URL.canParse(source) ? source : pathToFileURL(resolve(source)).href;
const federation = createInstance({ name: leaf ? "placement_leaf" : "placement_primary", plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry, type: "script" }] });
const machine = await federation.loadRemote("unkernel_remote/machine");
const kernel = new Uint8Array(await readFile(kernelPath));
const log = message => process.stderr.write(`${message}\n`);
const memoryMiB = 768;
const modelPath = process.env.PLACEMENT_MODEL;
const mode = process.env.PLACEMENT ?? "learned";
assert.ok(["fixed", "learned", "shadow"].includes(mode), "Expected fixed, learned or shadow placement");
const policy = { placement: mode === "fixed" ? "residency" : mode,
  ...(modelPath && { ownership: "logistic", speculativeOwnership: false }) };

if (leaf) {
  const result = await machine.join({ kernel, fabric: { transport: { kind: "unix", directory: rest[0] }, maxMemoryMiB: memoryMiB, policy, log } });
  process.stdout.write(`${JSON.stringify({ leaf: rest[0], waited: result.stats?.waited })}\n`);
  process.exit(0);
}

const count = Number(members);
const perMember = Number(process.env.PLACEMENT_CPUS_PER_MEMBER ?? 2);
assert.ok(Number.isSafeInteger(perMember) && perMember >= 1, "Expected a positive vCPU count per member");
assert.ok(Number.isInteger(count) && count >= 2, "Expected at least two members");
const work = await mkdtemp(join(tmpdir(), "uk-placement-"));
const leaves = [];
try {
  const directories = [];
  for (let i = 1; i < count; i++) {
    const directory = join(work, `leaf${i}`);
    await mkdir(directory, { mode: 0o700 });
    directories.push(directory);
    leaves.push(spawn(process.execPath, [new URL(import.meta.url).pathname, "leaf", directory],
      { env: { ...process.env, PLACEMENT_KERNEL: resolve(kernelPath), PLACEMENT_MANIFEST: entry }, stdio: ["ignore", "inherit", "inherit"] }));
  }
  const transports = directories.map(directory => ({ kind: "unix", directory }));
  const vm = await machine.boot({ kernel, cpus: count * perMember, memoryMiB, fabric: {
    ...(count === 2 ? { transport: transports[0] } : { members: transports.map(transport => ({ cpus: perMember, transport })) }),
    primaryCpus: perMember, policy, modelPath, jit: false, bootTimeoutMs: 600_000, log } });
  try {
    const sh = async command => {
      const result = await vm.exec("sh", ["-ec", command], { timeout: 600_000 });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.stdout.trim();
    };
    const nodes = await sh('for n in /sys/devices/system/node/node[0-9]*; do echo "${n##*/} $(cat $n/cpulist) $(sed -n "s/^Node [0-9]* MemTotal: *//p" $n/meminfo)"; done');
    const online = await sh("cat /sys/devices/system/cpu/online");
    assert.equal(online, "0-" + (count * perMember - 1));
    const byId = nodes.split("\n").map(line => line.split(" ")).sort((a,b) => Number(a[0].slice(4)) - Number(b[0].slice(4)));
    assert.equal(byId.length, count);
    byId.forEach(([node, cpus], i) => {
      assert.equal(node, "node" + i);
      assert.equal(cpus, perMember === 1 ? String(i) : (i * perMember) + "-" + ((i + 1) * perMember - 1));
    });
    const cmdline = (await sh("cat /proc/cmdline")).match(/kw\.\S+/g);
    console.log("TOPOLOGY", JSON.stringify({ members: vm.fabric.members ?? vm.fabric.hosts, nodes: nodes.split("\n"), online, cmdline }));
    // Each worker writes its own tmpfs file, so its pages gather on the member
    // that runs it; sleeps make it wake up again and again.
    const workers = count * 3;
    await sh(`end=$(( $(date +%s) + ${Number(seconds)} ))
for i in $(seq ${workers}); do (while [ $(date +%s) -lt $end ]; do dd if=/dev/zero of=/tmp/w$i bs=64k count=32 conv=notrunc 2>/dev/null; sleep 0.05; done) & done; wait`);
    const kwmove = Object.fromEntries([...(await sh("cat /proc/kwmove")).matchAll(/(\w+) (\d+)/g)].map(([, key, value]) => [key, Number(value)]));
    if (mode === "shadow") {
      assert.equal(kwmove.policy_redirects, 0);
      assert.equal(kwmove.residency_redirects, 0);
    }
    console.log("RESULT", JSON.stringify({ kwmove, ...(vm.fabric.placement && { placement: vm.fabric.placement.stats(), strata: vm.fabric.placement.strata().length }) }));
  } finally { await vm.stop(); }
  await Promise.all(leaves.map(child => new Promise(done => child.exitCode !== null ? done() : child.once("exit", done))));
} finally {
  for (const child of leaves) child.kill();
  await rm(work, { recursive: true, force: true });
}
