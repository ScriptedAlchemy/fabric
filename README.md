# Unkernel runner lab

Run ARM64 Linux commands in a WebAssembly guest from Node.js or Chromium. Module Federation loads the guest and its optional services. Fabric sends independent jobs to configured providers and gives guests access to directories served over HTTP(S).

## Run one Linux command

From the repository root, install Node.js 24 or newer and start Docker with ARM64 container support and network access. Build the kernel, then build the Fabric packages and remotes.

```sh
npm ci --ignore-scripts
scripts/build-kernel.sh
npm run build
```

In Node, load the local manifest and run `uname -sm`. The command prints `Linux aarch64` and stops the guest.

```sh
node demos/fabric/import-machine.mjs dist/node/mf-manifest.json
```

For Chromium, start the local server. Open `http://127.0.0.1:4173/`, enter `http://127.0.0.1:4173/web/mf-manifest.json` in **HTTP manifest**, and click **Boot HTTP remote**. The page runs the same command and shows `Linux aarch64`.

```sh
npm run serve:federation
```

A Node host can load a manifest from disk or HTTP using [the consumer example](demos/consumer/node.mjs). A browser remote uses ES modules and requires cross-origin isolation for shared Wasm memory. The included server sets the required headers.

## Install from package tarballs

Nothing is published to a registry yet. In a checkout with the kernel built, pack the tarballs. The script builds, writes them to `release/`, installs and runs them in an empty directory and in a `node:24-bookworm` container, and prints the `npm publish` command without running it.

```sh
node scripts/release-pack.mjs
```

A machine with only Node.js 24 or newer can then install them and run a command in the Wasm guest:

```sh
npm install /path/to/release/*.tgz
npx fabric doctor
npx fabric run --preset portable -- uname -sm
```

The tarballs do not contain the native VM helper or its Linux image. `fabric doctor` says how to build them in a checkout. [What each tarball contains and why](RELEASING.md)

## Spread jobs across machines

Start a fabric with `fabric up`. Enroll other providers with `fabric join`, then check their readiness with `fabric ls`. Submit one job with `fabric run --preset fleet -- COMMAND` or a file with `fabric batch FILE --deadline 30s`. Each job runs on one provider, and its receipt names the provider and backend.

The [fleet demo](demos/fleet/README.md) shows the batch file format and a loopback run where a third provider joins while jobs are queued. Use `fabric bench fleet --rounds 3` to compare one enrolled provider with the full fleet. Add `--local-providers 2` to run and record the comparison on loopback.

## Provider jobs and independent batches

Each job boots one guest on the provider that accepts it. Create a private token file, then run the two provider commands in separate terminals. This example starts two providers on loopback for a local check. On separate machines, use an HTTPS endpoint and a token file for each provider.

```sh
(umask 077; openssl rand -hex 32 > provider.token)
npm run fabric:serve -- serve --listen 127.0.0.1:7700 --token-file provider.token --max-cpus 1
npm run fabric:serve -- serve --listen 127.0.0.1:7701 --token-file provider.token --max-cpus 1
```

Run one job, then submit two independent jobs. Each provider has one slot in this example. The batch returns results in submission order and includes each job's provider origin.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadNodeRemote } from "@fabric/client/node";

const manifest = new URL("./dist/node/mf-manifest.json", import.meta.url);
const { connect, runIndependent } = await loadNodeRemote(manifest, "machine");
const token = (await readFile("provider.token", "utf8")).trim();
const providers = [7700, 7701].map(port => connect(`http://127.0.0.1:${port}`, { token }));
const options = { cpus: 1, memoryMiB: 256 };
const single = await providers[0].run("uname", ["-sm"], options);
assert.equal(single.exitCode, 0, single.stderr);
console.log(single.stdout.trim());

const results = await runIndependent(providers, ["first", "second"].map(label => ({
  command: "echo", args: [label], options,
})));
const used = new Set();
for (const result of results) {
  if (result.status === "rejected") throw result.reason;
  const { stdout, stderr, exitCode, placement } = result.value;
  assert.equal(exitCode, 0, stderr);
  const [{ provider }] = placement.decision.providers;
  used.add(provider);
  console.log(provider, stdout.trim());
}
assert.equal(used.size, providers.length);
JS
```

Stop both servers and remove the example token when finished. To advertise a provider through Module Federation, see [provider discovery](demos/services/README.md#discover-a-provider).

## Workspace shell

Run `fabric shell` from an enrolled provider. Use `workspaces` to list claimed directories, then `cd /workspace/NAME`. Each command runs as a native process on the sole owner of that workspace after its operator approves the caller.

```sh
node demos/workspace/smoke.mjs
npm exec -- fabric bench workspace --local-providers 2 --rounds 3
```

The [two-worktree demo](demos/workspace/README.md) verifies builds through one shell. The [provider setup](demos/fabric/workspace-shell.md) shows how to grant workspace commands and run the benchmark against enrolled machines.

## Fabric-served filesystem

The filesystem provider serves one host directory over HTTP(S). A Node or Chromium guest can mount it using the `./filesystem` expose. The [filesystem setup](demos/fabric/workspace-shell.md#share-files-with-browser-and-node-guests) shows how to select the root, supply a token and mount it.

```sh
node scripts/filesystem-smoke.mjs
```

The smoke test uses a temporary local directory, writes through both guest types and verifies the results from a native shell. It checks file operations and shared visibility on one machine.

## Boot a native Linux image on one host

Use a Linux kernel for the host architecture with virtio console and block drivers. On Apple Silicon, build the signed Virtualization.framework helper with the native build below. On Linux ARM64 or x86-64, install the matching QEMU system emulator and util-linux `setpriv` and make `/dev/kvm` accessible.

Set `LINUX_KERNEL` and `LINUX_ROOT` to absolute paths. The example uses a read-only raw ext4 disk with an `/init` that prints `FABRIC_READY` to the console.

```sh
node --input-type=module <<'JS'
import { loadNodeRemote } from "@fabric/client/node";

const manifest = new URL("./dist/node/mf-manifest.json", import.meta.url);
const { runLinuxImage } = await loadNodeRemote(manifest, "machine");
const guest = await runLinuxImage({
  kernel: process.env.LINUX_KERNEL, root: process.env.LINUX_ROOT,
  append: "console=hvc0 root=/dev/vda rootfstype=ext4 ro init=/init", memoryMiB: 512,
  readyText: "FABRIC_READY", signal: AbortSignal.timeout(60_000),
});
try {
  await guest.ready;
  console.log(`Linux ready on ${guest.backend}`);
} finally {
  await guest.stop();
}
JS
```

The API can also boot with an initramfs supplied as `initrd`. Console readiness reports that the supplied marker appeared.

## Run a command in a native Linux VM

`runNativeJob()` boots a fresh native VM for one command and returns its exit status, its standard output and standard error as separate byte streams, and a receipt. Build the reference image once (Docker) and the native helper:

```sh
scripts/build-native-vm-image.sh arm64
npm run build:native
```

```js
import { loadNodeRemote } from "@fabric/client/node";

const machine = await loadNodeRemote(new URL("./dist/node/mf-manifest.json", import.meta.url), "machine");
const availability = await machine.probeNativeJob();
if (!availability.available) throw new Error(availability.reason);

const result = await machine.runNativeJob("sh", ["-c", "printf out; printf err >&2; exit 7"]);
console.log(result.exitCode, result.stdout.toString(), result.stderr.toString());   // 7 out err
```

- `probeNativeJob()` says whether this machine has a usable hypervisor, helper and verified image, and what is missing if not.
- Options: `input` (stdin bytes), `env`, `cwd`, `cpus`, `memoryMiB`, `signal`, `timeoutMs`, `maxOutputBytes` (8 MiB per stream by default, with a truncation flag per stream), `onStdout` and `onStderr` for live output, and `mounts: [{ host, guest, readOnly }]` to share host directories.
- The result names the hypervisor, the image digest, and boot and command times separately.
- The image is Linux 6.12 built from a pinned kernel.org tarball with BusyBox; two builds on this Mac produced identical bytes. Each job has no network.

Measured on one Apple Silicon Mac with one CPU: about 190 ms to boot and under 2 ms to run `true`. This does not show build or storage performance. Linux/KVM (which uses 9p for mounts) and the x86_64 image have not been run yet.

## Bring a local CPU online and restore a snapshot

Use the CPU-online kernel from the build section. This check starts with one of two declared CPUs online, saves the guest after writing a file, restores it, and brings the second CPU online.

```sh
node --input-type=module <<'JS'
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
JS
```

Declare all CPUs when booting. Guest RAM stays fixed for the life of the guest. Restore with the same kernel and compatible disks, mounts and devices.

## Use a large guest

With the default kernel build, the Node remote selects the memory64 image above 4 GiB and switches to banked Wasm memory above 16 GiB. Booting a large guest requires a host and runtime with enough memory and address space. This example boots a sparse 18 GiB guest and reads Linux's memory count. It does not fill the requested RAM or measure memory throughput.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { loadNodeRemote } from "@fabric/client/node";

const manifest = new URL("./dist/node/mf-manifest.json", import.meta.url);
const { run } = await loadNodeRemote(manifest, "machine");
const result = await run("grep", ["MemTotal", "/proc/meminfo"], { cpus: 2, memoryMiB: 18432 });
assert.equal(result.exitCode, 0, result.stderr);
assert.ok(Number(result.stdout.match(/MemTotal:\s+(\d+)/)[1]) > 16 * 1024 ** 2);
console.log(result.stdout.trim());
JS
```

The default browser remote also supports large guests where Chromium supports the required Wasm features. [Memory measurements and limits](demos/cluster/BENCHMARKS.md#guest-ram-beyond-4-gib)

## Other local exposes

Node remotes expose `./sharedMemory` to share named buffers within one host. The [Python and Node example](demos/shared-memory/python_owner.py) uses a shared page on one machine.

```sh
npm run demo:shared-memory
```

Node and browser remotes expose the CPU-only `./ownershipModel`. Train and query it with observed page outcomes. These weights do not change guest scheduling or paging. The browser's `./persistentOwnershipModel` stores weights in IndexedDB. [Model API](packages/guest/src/ownership-model.ts)

```sh
node --input-type=module <<'JS'
import { loadNodeRemote } from "@fabric/client/node";

const manifest = new URL("./dist/node/mf-manifest.json", import.meta.url);
const { createOwnershipModel } = await loadNodeRemote(manifest, "ownershipModel");
const model = await createOwnershipModel();
try {
  await model.train([{ page: 17, score: 3, wrote: true }]);
  console.log(model.backend, await model.predict([{ page: 17, score: 3 }]));
} finally {
  await model.dispose();
}
JS
```

Publishers can supply a startup module or snapshot as separate exposes. [Python and Node services](demos/services/README.md) and the [Omarchy guest](demos/omarchy/README.md) show these uses.

## Packages and build

| Workspace | Owns |
| --- | --- |
| `@fabric/guest` | One local Wasm guest or native VM, CPU bring-up, snapshots and guest assets |
| `@fabric/provider` | HTTP job admission, workspace and filesystem servers, and release hosting |
| `@fabric/client` | Provider connections, pools, batches, workspace and filesystem clients, and remote loading |

The provider can import the guest. The client reaches providers over HTTP or
through Module Federation, and the guest has no dependency on either package.
The Federation exposes, scripts, demos and tests are composition entry points.

`npm run build` checks all three workspace projects and emits JavaScript and
declarations, bundles their TypeScript source into `dist/`, then builds native
helpers for the current platform. The bundle step clears `dist/`, so the native
step runs last.

- `npm run typecheck` runs the TypeScript project build independently.
- `npm run build:federation` builds the remotes and browser app.
- `npm run build:native` builds native helpers using the platform compilers and Node ABI headers.

The default subtree kernel build produces `build/unkernel.wasm` and
`build/unkernel-memory64.wasm`. Set `UNKERNEL_KERNEL_FILE` to bundle a compatible
local variant. The optional `scripts/build-kernel.sh --cpu-online` and
`scripts/build-kernel.sh --user-page-grants` builds add local CPU bring-up and
single-vCPU page grant checks, respectively. [Page grant example](demos/fabric/user-page-grants.md)

## Test

Install the Playwright Chromium version for this checkout if it is missing. Run the suite and the federation, consumer and compute pool smoke checks. The networking checks use loopback providers.

```sh
npm test
npm run test:federation
npm run test:consumer
node scripts/compute-pool-smoke.mjs
```

## What was removed and why

- **One Wasm guest spanning machines.** The same-kernel five-library build took 9.569 s on one host and a median 27.752 s across two. These are fixed workload timings. [Matched build and hash records](demos/cluster/results/native-wire-40-core-general.json)
- **Live admission and multi-host provider negotiation.** Late admission demonstrated that a reserved CPU could come online. The experiment measured functional admission on fixed guest RAM. [Late admission](demos/cluster/results/physical-pool-late-join.json) · [Nine-member local socket boot](demos/cluster/results/flat-nine-local.json)
- **One native Linux guest across two hosts.** Unpinned hashing took 20.39 s across two machines and 0.07 s on one, on a coarse clock for this guest command. [Native hash record](demos/cluster/results/native-kvm-unpinned-hash.json)
- **Region lending.** The codec and transfer checks proved byte integrity for borrowed pages. They did not run an application that needed lending. [Metal codec and transfer evidence](demos/cluster/results/metal-codec.csv)
- **Learned wake-up placement and speculative page ownership.** Active placement slowed the matched cold build and some other workloads. Speculative ownership helped some Cargo arms but hurt readers and sort. [Placement comparison](demos/cluster/results/placement-shadow-40-core-general.json) · [Ownership audit](demos/cluster/results/ownership-cost-audit-40-core-balanced.json)
- **GPU page codecs and GPU ownership training.** CPU LZ4 encoded individual pages faster than either GPU path. CPU training and prediction also won at every tested size on the measured browser adapter. [GPU codec trials](demos/cluster/results/cuda-codecs.csv) · [Metal trials](demos/cluster/results/metal-codec.csv) · [Browser model timings](demos/cluster/BENCHMARKS.md#historical-browser-ownership-model)
- **Adaptive page holds and learned successor prediction.** The measured adaptive holds lacked a repeatable win over fixed holds. The learned predictor lost throughput when successors changed. [Hold trials](demos/cluster/results/page-hold.csv) · [Successor trials](demos/cluster/results/context-summary.csv)
- **Distributed scheduler, wire and layout variants.** Some helped a specific path, but faster transfer did not make split work comparably fast. The tested in-place receive and alignment changes slowed key controls. [Wire trials](demos/cluster/results/native-wire-40-core-general.json) · [Alignment trials](demos/cluster/results/kernel-alignment-40-core-general.json)
- **Nested KVM pilot and obsolete measurement runners.** Neither inner guest reached readiness in the pilot. The old harnesses and orphan scripts were retired while their records stayed available. [Nested KVM trial](demos/cluster/results/giantvm-nested-kvm.json) · [Old harness results](demos/cluster/results/guest.csv)

**Decision.** Delete the quarantined lab and the pager. No preset moves a running guest: local, fleet, workspace, and portable each start a job where it runs, and a lost fleet job is not replayed. On this Mac, two Node processes paused a one-vCPU guest after 12 of 24 hashes, copied the snapshot, and restored it in a second process. All fifteen runs, five each at 256 MiB, 2048 MiB, and 8192 MiB, printed `0c217a40e0e665631783b7aea71dd179ac7e6ac70508e7abc71ec0add9444012`, the same digest as an uninterrupted run. Median time from the snapshot call to that digest was 655 ms, 743 ms, and 1122 ms. Encoded snapshots were about 18 MiB, 45 MiB, and 154 MiB because zero pages are left out. This is a local-process result on one Mac13,2, not a move between machines and not the cost of a guest whose RAM is full. The lab pair is split across hosts at boot and cannot pause a running guest onto another machine without new work. [Checkpoint motion](demos/cluster/results/local-2026-12-06T05-11-44.139Z-e2f4c873-7ea9-4e52-b50c-aac1e058bba0.json)

The [benchmark notes](demos/cluster/BENCHMARKS.md) keep historical measurements and their limits.
