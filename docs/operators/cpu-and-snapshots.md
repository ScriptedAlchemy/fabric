# Add CPUs to a running guest and restore snapshots

The Wasm guest can start with some of its declared CPUs offline and bring them online while it runs. It can also save its whole state as a snapshot and boot again from it, in the same process or another one. These are library features for your Node program. No preset moves a running guest between machines.

## What you need

- A [built checkout](README.md#before-you-start).
- The CPU-online kernel. Build it from the checkout root with Docker:

```sh
scripts/build-kernel.sh --cpu-online
```

It writes `build/unkernel-cpu-online.wasm` beside the default `build/unkernel.wasm`.

## Snapshot, restore and bring a CPU online

Save this as `cpu-restore.mjs` in the checkout root. It boots two declared CPUs with one online, writes a file, saves and restores the guest, then brings the second CPU online:

```js
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadNodeRemote } from "@fabric/client/node";

const manifest = new URL("./dist/node/mf-manifest.json", import.meta.url);
const machine = await loadNodeRemote(manifest, "machine");
const kernel = await readFile("build/unkernel-cpu-online.wasm");
let vm = await machine.boot(kernel, { cpus: 2, onlineCpus: 1, memoryMiB: 256 });
try {
	const written = await vm.exec("sh", ["-ec", "echo restored >/tmp/proof"]);
	assert.equal(written.exitCode, 0, written.stderr);
	const snapshot = machine.encodeSnapshot(await vm.snapshot({ stop: true }));
	vm = await machine.boot(kernel, { restore: machine.decodeSnapshot(snapshot) });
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

It prints `restored with both CPUs online`. An assertion fails if the restored guest lost the file or the CPU did not come online.

Rules for both features:

- Declare every CPU at boot with `cpus`. `onlineCpus` sets how many start online.
- Guest RAM is fixed for the guest's life.
- Restore with the same kernel and compatible disks, mounts and devices.
- `encodeSnapshot` stores only nonzero memory, so a mostly idle guest gives a small snapshot.

## Bring CPUs online under load

```sh
node demos/fabric/cpu-online.mjs build/unkernel-cpu-online.wasm build/unkernel.wasm
```

The script boots four declared CPUs with two online and starts four hashing workers. It brings CPUs 2 and 3 online while they run, then checks every hash against one the host computes. It also checks that the default kernel refuses the request with `unsupported`. It prints a JSON report with the CPU lists before and after and the rounds per second in each phase. Those rates come from one run on one host.

## Pause a guest and resume it in another process

```sh
MOTION_SMOKE=1 node demos/fabric/checkpoint-motion.mjs
```

The script first runs a hashing script to completion in a 256 MiB guest to get the reference digest. It then pauses a second guest partway through, writes the snapshot to a file and restores it in a second Node process on this host. The restored guest must print the same digest. Without `MOTION_SMOKE=1`, it runs five rounds at 256 MiB, 2048 MiB and 8192 MiB, which takes much longer.

To restore on another machine, set `MOTION_MOVER=demos/fabric/checkpoint-motion-ssh.sh` with `MOTION_SSH_HOST`, `MOTION_SSH_NODE` and `MOTION_SSH_CHECKOUT`. Both hosts need identical kernel builds and key-based SSH.

## Boot a large guest

The Node remote selects the memory64 kernel above 4 GiB and banked Wasm memory above 16 GiB. In a Node program:

```js
const result = await run("grep", ["MemTotal", "/proc/meminfo"], { cpus: 2, memoryMiB: 18432 });
```

The guest reports more than 16 GiB. The host needs that much address space. Guest memory is sparse, so this call does not fill or measure the RAM.

## Stop and clean up

Stop every guest you boot in a `finally` block, as the example does. Delete `cpu-restore.mjs` when you finish. The demo scripts stop their own guests.

## Go further

- `node demos/fabric/restore-cpu-online.mjs MANIFEST THREADS` checks that a running guest process keeps its state across snapshots taken before and after a CPU comes online. `MANIFEST` is a Node remote built with `UNKERNEL_KERNEL_FILE=build/unkernel-cpu-online.wasm`. `THREADS` is a static Linux ARM64 build of [`demos/workloads/threads.c`](../../demos/workloads/threads.c).
- [Checkpoint measurements and limits](../../demos/cluster/BENCHMARKS.md).
