// node demos/fabric/placement-capacity.mjs <fabric-group.wasm> [members=17] [learned|shadow] [--restore]
// A local Linux scheduler proof. Every guest CPU runs here. All owner hints
// deliberately name the last NUMA node, so its high member ID is testable.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createKernel } from "unkernel";
import { placementLayout, placementLoop } from "../../federation/fabric/placement.mjs";

const [path, requested = "17", mode = "learned", resume] = process.argv.slice(2);
if (!path) throw new Error("Pass the built fabric group kernel followed by an optional member count");
assert.ok(["learned", "shadow"].includes(mode));
const shadowOnly = mode === "shadow", members = Number(requested);
assert.ok(!resume || (shadowOnly && resume === "--restore"));
assert(Number.isSafeInteger(members) && members >= 2 && members <= 64, "This 64 MiB-per-node trial must fit wasm32");
const memoryMiB = 64 * members, signal = AbortSignal.timeout(90_000);
const image = await readFile(path), kernel = new WebAssembly.Module(image);
const cmdline = "console=hvc0 rdinit=/init kw.numa_split_cpu=1 kw.fabric_members=" +
  Array.from({ length: members - 1 }, (_, i) => i + 1).join(",");
const options = { kernel, cpus: members, memoryMiB, memoryFallbackMiB: [], jit: false, worker: false, cmdline, signal };
let vm = await createKernel(options);
try {
  async function sh(script) {
    const r = await vm.exec("sh", ["-ec", script], { signal });
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout.trim();
  }
  const online = await sh("cat /sys/devices/system/cpu/online");
  assert.equal(online, "0-" + (members - 1));
  const cpuByNode = (await sh("i=0; while [ -r /sys/devices/system/node/node$i/cpulist ]; do cat /sys/devices/system/node/node$i/cpulist; i=$((i+1)); done")).split("\n");
  assert.deepEqual(cpuByNode, Array.from({ length: members }, (_, i) => String(i)));
  const bootId = resume && await sh("cat /proc/sys/kernel/random/boot_id");
  const { memory, exports } = vm.kernel;
  const layout = placementLayout(memory, exports, members, shadowOnly);
  const learner = placementLoop({ memory, ...layout, identities: cpuByNode, shadowOnly, exploreShift: 32 });
  for (let i = 0; i < members; i++) learner.wait(i, { waited: 1, waitNs: 400000 });
  const owners = new Uint16Array(memory.buffer, Number(exports.kw_fabric_residency.value), memoryMiB * 16);
  owners.fill(members);
  const epoch = new Uint32Array(memory.buffer, Number(exports.kw_fabric_epoch.value), 1);
  const publish = () => { learner.tick(); Atomics.add(epoch, 0, 1); };
  publish();
  const work = "for i in 1 2 3 4 5 6 7 8; do (for j in 1 2 3 4 5 6 7 8 9 10; do dd if=/dev/zero of=/dev/null bs=8192 count=60 2>/dev/null; sleep 0.03; done) & done; wait";
  const timer = setInterval(publish, 75);
  try {
    const target = members - 1;
    for (;;) {
      await sh(work);
      publish();
      const counters = Object.fromEntries(Array.from((await sh("cat /proc/kwmove")).matchAll(/(\w+) (\d+)/g), ([, k, v]) => [k, Number(v)]));
      if (shadowOnly) {
        assert.equal(counters.residency_redirects, 0);
        assert.equal(counters.policy_redirects, 0);
        assert.equal(learner.stats().examples, 0);
        const observed = learner.stats().shadow;
        if (!observed.disagreementsRanOnLinuxCpu) continue;
        assert.ok(counters.shadow_proposed_moves >= observed.disagreements);
        console.log(JSON.stringify({ kernelSha256: createHash("sha256").update(image).digest("hex"),
          mode: "shadow, synthetic exclusive owner and 400 us waits", members, online, cpuByNode,
          proposed: counters.shadow_proposed_moves, priced: counters.shadow_decisions,
          redirects: counters.policy_redirects, residencyRedirects: counters.residency_redirects, observed, trained: learner.stats().examples }));
        break;
      }
      const samples = learner.strata().filter(row => row.to === String(target));
      if (!counters["moved_to_" + target] || !samples.length) continue;
      console.log(JSON.stringify({ kernelSha256: createHash("sha256").update(image).digest("hex"),
        mode: "local guest with synthetic exclusive owner and 400 us waits", members, memoryMiB, online, cpuByNode,
        residencySamples: counters.residency_samples, pricedDecisions: counters.policy_decisions,
        redirects: counters.policy_redirects, targetMember: target, movesToTarget: counters["moved_to_" + target],
        learnedExamples: learner.stats().examples, learnedTargetMembers: [...new Set(samples.map(row => row.to))] }));
      break;
    }
  } finally { clearInterval(timer); }
  if (resume) {
    const captured = await vm.snapshot({ stop: true });
    vm = undefined;
    vm = await createKernel({ ...options, restore: captured });
    assert.equal(await sh("cat /proc/sys/kernel/random/boot_id"), bootId);
    assert.equal(await sh("cat /sys/devices/system/cpu/online"), online);
    const { memory, exports } = vm.kernel;
    const epoch = new Uint32Array(memory.buffer, Number(exports.kw_fabric_epoch.value), 1);
    assert.equal(Atomics.load(epoch, 0), 0, "the restored guest must discard the old epoch before any vCPU restarts");
    const layout = placementLayout(memory, exports, members, true);
    const observed = placementLoop({ memory, ...layout, identities: cpuByNode, shadowOnly: true, exploreShift: 32 });
    const publish = () => { observed.tick(); Atomics.add(epoch, 0, 1); };
    publish();
    const timer = setInterval(publish, 75);
    try {
      // No new prices yet. Old ring entries and pre-snapshot pending decisions must stay invisible.
      await sh(work);
      publish();
      assert.equal(observed.stats().shadow.sampled, 0);
      for (let i = 0; i < members; i++) observed.wait(i, { waited: 1, waitNs: 400000 });
      do { await sh(work); publish(); } while (!observed.stats().shadow.disagreementsRanOnLinuxCpu);
      const counters = Object.fromEntries(Array.from((await sh("cat /proc/kwmove")).matchAll(/(\w+) (\d+)/g), ([, key, value]) => [key, Number(value)]));
      assert.equal(counters.residency_redirects, 0);
      assert.equal(counters.policy_redirects, 0);
      assert.equal(observed.stats().examples, 0);
      console.log(JSON.stringify({ mode: "restored shadow, synthetic exclusive owner and 400 us waits",
        sameBoot: true, online, comparisonsBeforeNewPrices: 0, redirects: counters.policy_redirects,
        residencyRedirects: counters.residency_redirects, observed: observed.stats().shadow, trained: observed.stats().examples }));
    } finally { clearInterval(timer); }
  }
} finally { await vm?.stop(); }
