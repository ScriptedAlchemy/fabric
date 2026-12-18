# Add CPUs and restore a snapshot

A Wasm guest can start with some of its CPUs offline, bring them online while it runs, save its state and boot from that state again. Use this when one Node program on one machine needs to grow a running guest or restore a saved one. Pick [Span](../span.md) when the work needs a second machine. Both are calls in the library, and the CLI has no flag for them. A running guest never moves between machines.

The output below came from an Acer GN100 on December 14, 2026, with Fabric's product code at `ab02611f`, while the host was busy with other work.

## Snapshot, restore and bring a CPU online

You need a [built checkout](../reference.md#build-from-source). Build the CPU-online kernel once. It needs Docker that runs ARM64 containers:

```sh
scripts/build-kernel.sh --cpu-online
```

Save this as `cpu-restore.mjs` in the checkout root. It boots two declared CPUs with one online, writes a file, encodes a snapshot, restores it and brings the second CPU online.

```js
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadNodeRemote } from "@fabric/client/node";

const manifest = new URL("./dist/node/mf-manifest.json", import.meta.url);
const machine = await loadNodeRemote(manifest, "machine");
const kernel = await readFile("build/unkernel-cpu-online.wasm");
let vm = await machine.boot({ kernel, cpus: 2, onlineCpus: 1, memoryMiB: 256 });
try {
  const written = await vm.exec("sh", ["-ec", "echo restored >/tmp/proof"]);
  assert.equal(written.exitCode, 0, written.stderr);
  const snapshot = machine.encodeSnapshot(await vm.snapshot({ stop: true }));
  vm = await machine.boot({ kernel, restore: machine.decodeSnapshot(snapshot) });
  const result = await vm.exec("cat", ["/tmp/proof"]);
  assert.equal(result.stdout.trim(), "restored");
  assert.equal((await vm.onlineCpu(1)).onlineCpus, 2);
  console.log(result.stdout.trim(), "with both CPUs online");
} finally {
  await vm.stop();
}
```

```sh
node cpu-restore.mjs
```

```text
restored with both CPUs online
```

Declare every CPU in `cpus`, and set the number that start online with `onlineCpus`. Guest RAM is fixed for the guest's life. Restore with the same kernel and compatible disks, mounts and devices. Stop every guest you boot in a `finally` block, as the program does. [The rules for restore](../reference.md#bring-a-cpu-online-and-restore-a-snapshot)

## Bring CPUs online under load

The demo runs a hash workload and prints a JSON report. `jq` keeps the fields that matter:

```sh
node demos/fabric/cpu-online.mjs build/unkernel-cpu-online.wasm build/unkernel.wasm | jq -c '{before:.run.before, online2:.run.online2, online3:.run.online3, after:.run.after, throughput:.run.throughput, hashMatch:(.run.outputSha256 == .run.referenceSha256), unsupported:.unsupported.error.code}'
```

```text
{"before":{"online":"0-1","present":"0-3","nproc":2,"memTotalKiB":983112},"online2":{"cpu":2,"online":"0-2","onlineCpus":3},"online3":{"cpu":3,"online":"0-3","onlineCpus":4},"after":{"online":"0-3","present":"0-3","nproc":4,"memTotalKiB":983112},"throughput":{"roundsPerSecond2Cpus":4.38,"roundsPerSecond4Cpus":10.448,"rounds":{"before":12,"after":84}},"hashMatch":true,"unsupported":"unsupported"}
```

The guest starts with two CPUs online and ends with four, and `nproc` inside it follows. `hashMatch` says the workload's output matched its reference, and `unsupported` says the plain kernel refused the same call. The two rates are one run on a machine that was busy with other work. A replay measured 6.731 and 11.485 rounds a second, so read them as a direction and not as a speedup. The demo stops its own guests.

## Pause a guest and resume it in another process

This session did not run these scripts.

```sh
MOTION_SMOKE=1 node demos/fabric/checkpoint-motion.mjs
```

The script runs a hashing script to completion in a 256 MiB guest for the reference digest. It then pauses a second guest partway through, writes its snapshot to a file and restores it in a second Node process on this host, which must print the same digest. Without `MOTION_SMOKE=1` it runs five rounds at 256, 2048 and 8192 MiB. To restore on another machine, set `MOTION_MOVER=demos/fabric/checkpoint-motion-ssh.sh` with `MOTION_SSH_HOST`, `MOTION_SSH_NODE` and `MOTION_SSH_CHECKOUT`. Both hosts need identical kernel builds and key-based SSH.

`node demos/fabric/restore-cpu-online.mjs MANIFEST THREADS` checks that a running guest process keeps its state across snapshots taken before and after a CPU comes online. `MANIFEST` is a Node remote built with `UNKERNEL_KERNEL_FILE=build/unkernel-cpu-online.wasm`. `THREADS` is a static Linux ARM64 build of [`demos/workloads/threads.c`](../../demos/workloads/threads.c).

[Large guests](../reference.md#large-guests) · [Snapshots and moving a paused guest](../reference.md#bring-a-cpu-online-and-restore-a-snapshot) · [Checkpoint measurements](../../demos/cluster/BENCHMARKS.md)
