// BUILD_DISK=build.img T3_DISK=t3.ext4 CPUS_PER_MEMBER=20 PAIR_MEMORY_MIB=16384 node lab/demos/fabric/coherent-rspack-t3.mjs kernel.wasm [manifest]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { prepareMixedRepoJob } from "./mixed-repo-work.mjs";
import { checkWork, withPair } from "./local-pair.mjs";
import { loadNodeRemote } from "../../federation/node.mjs";

const suite = "T3_OK 8c8e9dfb3650ed2085f17ab4f80a16c2f97d5c73 60/60 7a6e0d1d597c0983a7da011c3c93e32afb22c2ebbe959c66537780c605688023";
const root = "/t3root";
const scratch = root + "/tmp";
export async function prepareT3(sh, disk) {
  assert.match(disk, /^\/dev\/wd[ab]$/);
  await sh(`mkdir ${root}
mount -t ext4 -o ro,noload ${disk} ${root}
for fs in proc dev sys; do mount -o bind /$fs ${root}/$fs; done
mount -t tmpfs -o mode=1777 tmpfs ${scratch}
mkdir ${scratch}/home
# The measured archive predates the fixture runner's cross-owner Git fix.
chroot ${root} /usr/bin/env HOME=/tmp/home git config --global --add safe.directory /opt/t3/source.git`);
  return `chroot ${root} /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp/home LANG=C.UTF-8 CI=true /opt/t3/run.sh /tmp/checkout cold`;
}

export async function coherentWork(ctx) {
  const { sh, measure } = ctx;
  const rust = await prepareMixedRepoJob(sh, "rust");
  try {
    const t3 = await prepareT3(sh, "/dev/wdb");
    const ids = (await sh("cat /proc/sys/kernel/random/boot_id /buildroot/proc/sys/kernel/random/boot_id /t3root/proc/sys/kernel/random/boot_id")).split("\n");
    assert.match(ids[0], /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.deepEqual(ids, [ids[0], ids[0], ids[0]], "jobs must share the guest boot ID");
    const result = await measure("coherent-rspack-t3", `set -eu
cd ${scratch}
date_guest() { read -r t rest </proc/uptime; echo "$t"; }
(date_guest >t3.start; ${t3}; date_guest >t3.end) >t3.log 2>&1 & tests=$!
(
${rust.command}
) >rust.log 2>&1 & compiler=$!
status=0; wait "$tests" || status=1; wait "$compiler" || status=1
if [ "$status" -ne 0 ]; then tail -40 rust.log t3.log >&2; exit 1; fi
grep -Fx '${suite}' t3.log >artifacts
tail -1 rust.log >>artifacts
sha256sum artifacts | cut -d' ' -f1`);
    const [testResult, rustDigest] = (await sh(`cat ${scratch}/artifacts`)).split("\n");
    assert.equal(testResult, suite);
    const rustResult = await rust.verify(rustDigest);
    assert.equal(result.digest, createHash("sha256").update(suite + "\n" + rustDigest + "\n").digest("hex"));
    const clocks = (await sh(`cat /buildroot/tmp/mixed-repo/rust.start /buildroot/tmp/mixed-repo/rust.end ${scratch}/t3.start ${scratch}/t3.end`)).split(/\s+/).map(Number);
    const [rustStart, rustEnd, t3Start, t3End] = clocks;
    const overlapSeconds = Math.min(rustEnd, t3End) - Math.max(rustStart, t3Start);
    assert.ok(clocks.length === 4 && clocks.every(Number.isFinite) && overlapSeconds > 0, "guest jobs did not overlap");
    return { ...result, bootId: ids[0], rust: rustResult, t3: { outcome: testResult, phases: await sh(`grep '^T3_PHASE ' ${scratch}/t3.log`) },
      overlapSeconds: Math.round(overlapSeconds * 100) / 100 };
  } finally { await rust.cleanup(); }
}

async function singleHost(kernelPath, manifest, disk) {
  const cpus = Number(process.env.CPUS_PER_MEMBER ?? 20), memoryMiB = Number(process.env.PAIR_MEMORY_MIB ?? 16384);
  const kernel = await readFile(kernelPath);
  const machine = await loadNodeRemote(pathToFileURL(resolve(manifest ?? "dist/node/mf-manifest.json")), "machine");
  const vm = await machine.boot({ kernel, cpus, memoryMiB, jit: true,
    disks: disk.map(spec => ({ kind: "file", ...spec })) });
  try {
    const sh = async command => {
      const res = await vm.exec("sh", ["-ec", command], { timeout: Number(process.env.PAIR_TIMEOUT_S ?? 600) * 1000 });
      assert.equal(res.exitCode, 0, res.stderr);
      return res.stdout.trim();
    };
    const online = await sh("cat /sys/devices/system/cpu/online");
    assert.equal(online, cpus === 1 ? "0" : "0-" + (cpus - 1));
    assert.equal(await sh("cat /sys/devices/system/node/online"), "0");
    assert.equal(vm.stats().jit.enabled, true);
    const measure = async (name, command) => {
      const start = performance.now();
      const digest = (await sh(command)).split("\n").at(-1);
      const seconds = Math.round((performance.now() - start) / 10) / 100;
      checkWork(new Map(), name, name, digest);
      return { phase: name, seconds, digest };
    };
    return { guest: { cpus, online, memoryMiB, transport: "one host", jit: true },
      kernel: { sha256: createHash("sha256").update(kernel).digest("hex") }, ...await coherentWork({ sh, measure }) };
  } finally { await vm.stop(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const local = args[0] === "--local";
  if (local) args.shift();
  const [kernelPath, manifest] = args;
  const images = [process.env.BUILD_DISK, process.env.T3_DISK];
  if (!process.env.FABRIC_PAIR_LEAF && images.some(path => !path)) throw new Error("Set BUILD_DISK and T3_DISK to the two read-only images");
  const disk = images.map(path => ({ path, readOnly: true }));
  console.log(JSON.stringify(local ? await singleHost(kernelPath, manifest, disk) : await withPair({ self: import.meta.url, kernelPath, manifest, disk }, async ctx => ({
    ...ctx.report(), ...await coherentWork(ctx),
  })), null, 2));
}
