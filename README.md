# Unkernel runner lab

This lab tests whether [Unkernel](https://github.com/pithings/unkernel/tree/v0.3.0-261130-3ef745b) can run Linux commands from Node.js on a developer machine and on x86-64 and ARM64 GitHub-hosted Ubuntu runners.

Unkernel compiles the Linux kernel to WebAssembly. An emulator linked into that kernel runs ARM64 Linux programs. The guest kernel handles system calls, scheduling, and filesystems. GitHub Actions launches Node as a regular job step, and Node boots the guest. Running the GitHub Actions runner application inside the guest is a separate experiment.

## Run locally

With Node.js 24 or later:

```sh
npm ci --ignore-scripts
npm test
```

The tests boot both the bundled base system and a pinned Alpine image, inline and in a Node worker thread. They verify the guest OS and architecture, a guest filesystem write, stdout, stderr, and a nonzero exit status. The first Alpine run downloads a release image on the host and verifies its checksum. The guests run with networking disabled and no host directory mounts.

The [GitHub Actions workflow](.github/workflows/unkernel.yml) runs the same tests on `ubuntu-24.04` (x86-64) and `ubuntu-24.04-arm` (ARM64) with Node.js 24, on pushes to `main` and on manual dispatch. Both hosts boot the same pinned Alpine ARM64 guest image through Unkernel's ARM64 emulator.

## Move a persistent guest disk

The manual [disk handoff workflow](.github/workflows/disk-handoff.yml) writes a file in Alpine on an x86-64 host, shuts the guest down, and transfers its ext4 data disk to an ARM64 host. A fresh Alpine guest reads the file there. The workflow deletes the temporary transfer artifact after the check.

## Federated remotes

```sh
scripts/build-kernel.sh   # build/unkernel.wasm from third_party/unkernel
npm run build:federation
npm run build:native      # optional: this host's native artifacts, see below
npm run serve:federation
```

Open `http://127.0.0.1:4173`. Enter `http://127.0.0.1:4173/web/mf-manifest.json` to boot the HTTP remote, or select the built `dist/web` directory. In directory mode a service worker serves the selected files to the page for that boot.

A Node host imports the machine with the standard Module Federation runtime. [`nodeRemotes()`](federation/node.mjs) is a runtime plugin that loads `file:` remotes and tells each container where its host registered it. HTTP remotes need nothing more than an explicit `script` type.

```js
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "./federation/node.mjs";

const federation = createInstance({
  name: "host",
  remotes: [{ name: "unkernel_remote", entry: "http://127.0.0.1:4173/node/mf-manifest.json", type: "script" }],
  plugins: [nodeRemotes()],
});
const machine = await federation.loadRemote("unkernel_remote/machine");
console.log(await machine.capabilities());
const vm = await machine.boot({ cpus: 4, memoryMiB: 512 });
```

The remote ships only a kernel built from the [`third_party/unkernel`](third_party/unkernel) subtree: `build/unkernel.wasm`, or a variant `build-kernel.sh` built, named by `UNKERNEL_KERNEL_FILE`. The build refuses the npm package's stock kernel, and any bundle without the `unkernel.smp-cpus` CPU limit `build-kernel.sh` records. `boot()` loads its kernel from beside the manifest. For the bundled multicore guest, Rsbuild prepares and compresses the SMP variant once, so the same build works from a directory, an HTTP origin or the browser's service-worker mount. [`demos/fabric/import-machine.mjs`](demos/fabric/import-machine.mjs) runs this against either kind of manifest. `bootNodeMachine()` and `loadNodeRemote()` remain as shorthands. Rsbuild emits CommonJS for the Node remote. The browser remote is an ES module container, so a standard consumer `import()`s it and preloads its module chunks with `modulepreload`, each resolved from the entry's URL. Both remotes share the Unkernel SDK at its exact version and fall back to their bundled copy.

A publisher can also expose a startup module, a saved machine, or a compute provider. The independent Python and Node remotes demonstrate all three service lifecycles on Node and in a browser. The layout example registers each physical machine separately and runs independent jobs across the available providers. [Build and run the examples](demos/services/README.md).

The Omarchy remote runs the 4.5.0 ARM64 installer shell in Node or Chromium and the installed Hyprland desktop in Chromium. [Run Omarchy and view the captured display](demos/omarchy/README.md).


### Boot a native Linux image on one host

A Node consumer can import the same machine remote and call `runLinuxImage` to boot a hardware VM on the importing host. Apple Silicon uses the signed Virtualization.framework helper packaged by `npm run build:native`. ARM64 or x86-64 Linux uses the matching `qemu-system-aarch64` or `qemu-system-x86_64`, util-linux `setpriv`, and a readable/writable `/dev/kvm`. Supply a Linux kernel for the host architecture with virtio console support. The root disk, if supplied, is a read-only raw image. The Wasm `boot` API supports local guests in Node and browsers.

```js
const guest = await machine.runLinuxImage({
  kernel: "images/Image",
  root: "images/root.ext4",
  append: "console=hvc0 root=/dev/vda ro init=/init",
  cpus: 1, memoryMiB: 768,
  readyText: "FABRIC_READY", // printed by this image's /init
  onConsole: bytes => process.stdout.write(bytes),
  signal: AbortSignal.timeout(60_000),
});
try {
  await guest.ready;
  await guest.write("hello\n");
  console.log(await guest.exited);
} finally {
  await guest.stop();
}
```

`kernel`, `initrd` and `root` accept an absolute local path, a file or HTTP(S) URL, a manifest-relative path, or bytes. Downloaded images use private temporary files for the life of the VM. Readiness matches literal console bytes across chunks. Omit `readyText` to wait only for the launcher process. The exit receipt reports the hypervisor process status; guest applications can report their own outcomes on the console.

The same ARM64 LinuxKit 6.12.76 kernel booted through this API on an M1 Ultra (Virtualization.framework) and a GX10 (QEMU 8.2.2 with KVM). Both guests reported one CPU, echoed a freshly generated value over the console, powered down cleanly and preserved their root disk digest. A separate HTTP-registered remote on the Mac booted Alpine from a manifest-relative kernel and initrd with no disk.

A live guest has one kernel execution model. Unkernel's portable kernel is compiled to Wasm and executes ARM64 user programs through its instruction translator. A hardware VM boots an architecture-specific Linux kernel and lets its vCPUs execute guest instructions directly. The two backends can share application binaries and read-only filesystems when the guest ABI and drivers match. Their CPU registers, page tables and snapshot formats differ.

### Run a command in a native Linux VM

Build the reference image from the repository root with Docker:

```sh
scripts/build-native-vm-image.sh arm64
# On Apple Silicon with macOS 13 or later, after building the Node remote:
npm run build:native
```

`machine.probeNativeJob()` reports whether the importing host has a usable hypervisor and verified image. The Node API also works directly from a checkout via `federation/fabric/native-job.mjs`.

```js
const availability = await machine.probeNativeJob();
if (!availability.available) throw new Error(availability.reason);

const result = await machine.runNativeJob("sh", ["-c", "printf out; printf err >&2; exit 7"]);
console.log(result.exitCode, result.stdout.toString(), result.stderr.toString());
```

Each job boots a fresh VM with BusyBox, with networking disabled. Use `input` for stdin bytes, `onStdout` and `onStderr` for live buffers, and `onConsole` for kernel diagnostics. The result keeps up to 8 MiB per stream by default, configurable with `maxOutputBytes`, and reports truncation per stream. The receipt gives the hypervisor, image digest, boot and command times, and Linux process accounting. Mount host directories with `mounts: [{ host: "/host/work", guest: "/work", readOnly: true }]`. Apple Virtualization uses virtiofs and QEMU uses 9p. Linux/KVM and the parameterized x86_64 image await runtime validation. Remote placement and automatic backend selection are outside this API.

### Import and compute

Three decisions stay separate:
- **Loading** the program is Module Federation's job. Importing the machine gives a value in the importing runtime and runs nothing anywhere.
- **Placement** is explicit. `run()` places a guest in this process (or this tab). `connect()` names an execution provider that accepts work. Every job runs on one machine.
- **Shared storage** is a same-process named region (`memory/*` shares). A JavaScript value is never a cross-host pointer.

A [consumer app](demos/consumer/) builds with Rsbuild and imports the remote at compile time:

```js
// demos/consumer/rsbuild.config.mjs: remotes: { unkernel_remote: "unkernel_remote@http://127.0.0.1:4173/web/mf-manifest.json" }
import { connect, run } from "unkernel_remote/machine";

const here = await run("sh", ["-c", "uname -m; nproc"], { cpus: 2 });
here.placement;   // { mode: "local", hosts: [{ name: "browser", role: "local", cpus: [0, 1] }], transport: { kind: "none" } }

const provider = connect("https://compute-a.example:7700", { token });
const there = await provider.run("sh", ["-c", "uname -m; nproc"], { signal });
```

**Guest size.** A guest gets the available cores unless you ask for fewer. The kernel's CPU limit caps the total. `run()` asks Linux which CPUs came online and reports them in `placement.guest`.
- **CPUs.** The online list from `/sys/devices/system/cpu/online` and the kernel's built CPU limit, with `limitedBy` when Linux brought up fewer than asked. A stock 16-CPU kernel offered 20 cores reports `0-15`; the lab kernel reports `0-19`.
- **Memory.** Guest RAM and Linux's `MemTotal`. The difference includes about 9 MiB of emulator state per online CPU: 410 MiB of 2,048 MiB with 40 CPUs.

Guest memory defaults to the SDK's: 2,048 MiB on Node, sized to the device in a browser. Asking for `cpus` or `memoryMiB` explicitly always gives a guest of that size.

Registration is ordinary Module Federation configuration:
- **Browser.** Point the alias at `web/mf-manifest.json`; no runtime plugin is needed. The browser remote is an ES module container, so the runtime `import()`s it and resolves its chunks from its own URL on any origin.
- **Node.** Use `node/mf-manifest.json` with `remoteType: "script"`, plus [`federation/node-remotes.mjs`](federation/node-remotes.mjs) as a build-time runtime plugin. That plugin loads `file:` remotes and gives the container the directory it was registered from:

```js
// rsbuild.config.mjs, Node environment
pluginModuleFederation({
  name: "app",
  remotes: { unkernel_remote: "unkernel_remote@http://127.0.0.1:4173/node/mf-manifest.json" },
  remoteType: "script",
  runtimePlugins: [require.resolve("./federation/node-remotes.mjs")],
}, { environment: "node", target: "node" });
```

[`demos/consumer/rsbuild.config.mjs`](demos/consumer/rsbuild.config.mjs) builds both environments. `npm run test:consumer` serves the remote on one origin and the consumer on another. It runs the Node bundle from an unrelated directory and the page in Chromium. Then it checks that both fetched `remoteEntry.js` and `unkernel.wasm` from the remote's origin.

`run(command, args, options)` boots a local guest, runs one command and stops the guest on success, failure or `signal` abort. It resolves to `{ stdout, stderr, exitCode, signal, placement, timing: { bootMs, execMs, stopMs, totalMs } }`. `onEvent` reports `boot`, `booted` (with placement), `exec` and `stop`. `boot()` remains for persistent local guests, shells, disks and anything that outlives one command. In Node the same code runs through the runtime API: [`demos/consumer/node.mjs`](demos/consumer/node.mjs).

The Node remote exports `serve()` through `unkernel_remote/provider`. An execution provider runs each job on its own machine for Node and browser clients. Save this example as a Node entry script. It handles `session` when the provider starts a child process for a job.

```js
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "./federation/node-remotes.mjs";

const argv = process.argv.slice(2);
const remote = argv[0] === "session"
  ? process.env.UNKERNEL_PROVIDER_REMOTE
  : new URL("./dist/node/mf-manifest.json", import.meta.url).href;
const federation = createInstance({
  name: "compute_host",
  plugins: [nodeRemotes()],
  remotes: [{ name: "unkernel_remote", entry: remote, type: "script" }],
});
const { main, serve } = await federation.loadRemote("unkernel_remote/provider");

if (argv[0] === "session") await main(argv, { remote, entry: process.argv[1] });
else await serve({ remote, listen: { host: "127.0.0.1", port: 7700 }, token: process.env.FABRIC_TOKEN });
```

The provider accepts work over HTTP(S). For the CLI, use [`scripts/fabric-serve.mjs`](scripts/fabric-serve.mjs).

- **Requests.** `GET /v1/advert` reports the provider's kernel digest, CPU and memory limits, free cores, and active jobs. `GET /v1/capabilities` reports runtime capabilities. Both use bearer authentication. `POST /v1/runs` streams NDJSON events ending in `result` or `error`.
- **Authorization.** Use an owner-only token file. For browser requests, allow the application's origin with `--allow-origin`.
- **Placement.** Each job runs on one provider. Omit `hosts` or set it to `1`. The accepted `"auto"` value also selects one provider. A request for more than one provider is rejected before execution.
- **Release.** A busy provider returns 429 to new job requests. Completion, cancellation, timeout, and shutdown release the job's CPU and concurrency capacity. Each job runs in its own process inside a guest without network access.
- **Receipt.** The `plan` event names the provider origin, host, and vCPU count. `result.placement.decision` repeats the plan.

Run `serve` once on each host. Pass `--origin` when clients use an origin that differs from the listen address.

```sh
# Host A
node scripts/fabric-serve.mjs serve --remote dist/node/mf-manifest.json --listen 192.168.231.63:7700 \
  --origin https://compute-a.example:7700 --token-file token --tls-key key.pem --tls-cert cert.pem \
  --allow-origin http://localhost:3300
# Host B
node scripts/fabric-serve.mjs serve --remote dist/node/mf-manifest.json --listen 192.168.231.248:7700 \
  --origin https://compute-b.example:7700 --token-file token --tls-key key.pem --tls-cert cert.pem \
  --allow-origin http://localhost:3300
```

Publish each host's Module Federation remote with its own `UNKERNEL_REMOTE_NAME` and set `UNKERNEL_PROVIDER_URL` to the provider origin when you build it. The `./compute` expose then carries the endpoint for that host. Send each job to the origin of the provider that will run it.

```js
const response = await fetch("https://compute-a.example:7700/v1/runs", {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify({
    command: "sh",
    args: ["-c", "uname -m; nproc"],
    cpus: 2,
  }),
  signal,
});
```

A provider without enough free CPU or job capacity returns 429 `Busy`. The client does not replay a job after acceptance or an ambiguous disconnect.

With `FABRIC_PROVIDER` and `FABRIC_TOKEN` set, `npm run test:consumer` also runs a job on that provider from both consumers and cancels a second job in the browser.

### Native artifacts and capabilities

Rsbuild output contains no native code. `npm run build:native` compiles what the current host supports into `dist/node/native/<platform>-<arch>/` and records SHA-256 digests and the Node ABI in `native/manifest.json`. Run it on each platform the remote serves. Linux builds the `userfaultfd` pager and, when `infiniband/verbs.h` exists, the RDMA bridge. macOS builds the Mach VM pager and the Metal page codec. A `file:` remote loads an artifact in place after checking its digest. An HTTP remote downloads it into `~/.cache/unkernel-fabric/<sha256>/`, an owner-only directory, and checks the digest again. A native artifact has the same trust as the remote's JavaScript, which already runs in the host process.

`machine.capabilities()` reports the host identifier, hardware model, available cores, host memory, SharedArrayBuffer support, and `sharedMemory64LimitMiB`. The last probe compiles a shared memory64 declaration without allocating it. A browser reports its host and SharedArrayBuffer support. Neither backend advertises guest membership or page trading.

The CUDA codec probe and benchmark were removed because single-fault GPU coding was slower than CPU LZ4 ([measurements](demos/cluster/BENCHMARKS.md#nvidia-gpu-codecs)).

A browser remote cannot launch a native hardware hypervisor. `runLinuxImage()` rejects with `FabricUnavailableError`.

The Node-only [memory plugin](federation/shared-memory.mjs) makes named shares such as `memory/testingtesting` available through `loadShare()`. The result contains a shared buffer, byte offset and byte length. In the smoke test, two Node workers load `./sharedMemory` over separate transports and update the same backing memory with atomics.

Run all boot paths, both remotes' capability probes, native resolution and the shared-memory check with `npm exec -- playwright install chromium` followed by `npm run test:federation`.

## Share memory between Python and Node

Run `npm run demo:shared-memory` on 64-bit macOS or Linux with Python 3.8+ and Node 26.1+ with its experimental FFI module.

Python creates one POSIX shared-memory region. A separate Node process opens it by name and maps it with `MAP_SHARED`. Once both processes have mapped the region, Python writes four integers. Node reads them through a zero-copy Buffer and doubles the first two in place. Python reads the result from its original mapping. The pipes carry only the two readiness signals, and Python unlinks the region on exit.

## Share a page between two Unkernel guests

After `npm ci`, run the following from the repository root with Docker. The ARM64 Bookworm image supplies Python 3.11 and Node 26 for the two guests through read-only mounts. Networking is disabled during the test.

```sh
docker run --rm --network none --platform linux/arm64 -v "$PWD:/lab:ro" -w /lab \
  node:26.13.1-bookworm timeout 120 node --experimental-wasm-memory-control \
  demos/shared-memory/separate-guests.mjs
```

Each guest boots its own kernel and creates a 4 KiB tmpfs file. In the control, Python writes `[10, 20, 30, 40]` and the Node guest sees zeros in its own file. The experiment maps one experimental V8 `WebAssembly.MemoryMapDescriptor` at the page offset exported by each guest. Node maps its file before Python writes, doubles the first two integers in place, and exits. Python reads `[20, 40, 30, 40]` from its still-open mapping. The host signals readiness and completion and reads the result for verification. All payload writes come from the guest processes.

This uses one Linux host process, 4 KiB host pages, and two single-vCPU guests with independent 32-bit Wasm memories. Both tmpfs exports stay allocated at a fixed size for the life of the guests. V8's experimental mapping API rejects shared Wasm memories of the kind used for SMP. The experiment covers CPU RAM on one machine. GPU memory, multiple hosts, and general-purpose mapping teardown require separate implementations.

## Save and restore a local guest

Call `vm.snapshot({ stop: true })`, then transfer the result of `machine.encodeSnapshot(snapshot)`. Restore it on one host with `machine.boot({ restore: machine.decodeSnapshot(bytes) })`. Supply the saved guest's kernel and compatible disks. [Cross-layout checkpoint records](demos/cluster/results/checkpoint-layouts.csv) are historical evidence, not a live-migration API.

A single host can resume a sparse online CPU set. Bringing up a previously offline CPU after a local restore requires a kernel with version 2 of the `unkernel.cpu-online` marker.

### Guest RAM above 4 GiB

Set `memoryMiB` to the total size the VM should see. The default kernel build also produces a memory64 image. The remote selects it above 4096 MiB and, above 16384 MiB, creates additional Wasm memories automatically. For example, `machine.boot({ cpus: 2, memoryMiB: 49152 })` boots Linux with three 16 GiB banks. The kernel, generated JIT blocks and vCPUs address them as one guest physical address space. A supplied kernel or a deployment pinned with `UNKERNEL_KERNEL_FILE` must itself support memory64. Supply its bytes or URL for automatic rewriting. To reuse a compiled module, prepare it with `loadKernelModule(bytes, { smp: true, memoryMiB })` from the bank-aware SDK at the same size. Rebuild older default images with `scripts/build-kernel.sh` to generate the companion. The optional guest `kwshm` device requires its 32-bit address ABI and rejects banked guests. [Guest RAM measurements](demos/cluster/BENCHMARKS.md#guest-ram-beyond-4-gib)

### Removed multi-host experiments

The public API no longer boots, joins, or grows a guest across machines, and it no longer lends regions between hosts. [Mixed workloads](demos/cluster/results/two-spark-mixed-repo.json), [Rspack and T3 comparisons](demos/cluster/results/rspack-t3-one-vs-two-sparks.json), and the [native split hash](demos/cluster/results/native-kvm-unpinned-hash.json) drove the removal. The internals remain in [`lab/`](lab/README.md) while one experiment decides whether moving a running guest needs page trading.

## Boot more than 16 vCPUs

The published SMP kernel is built with `CONFIG_NR_CPUS=16`, and upstream's Kconfig allows at most 32. When asked for more, the guest brings up 16 CPUs, but `vm.stats().cpus` still reports the requested number. [`third_party/unkernel`](third_party/unkernel) is a squashed subtree of upstream Unkernel. Its build fetches pinned Linux sources and applies the kernel patch series. One lab commit widens the range to 2-4096 and builds with 256. Each present CPU reserves about 9 MiB of kwemu state in guest RAM, online or not, so a CPU costs memory only when the host offers it.

Build the bundle with Docker, then compare the CPUs Linux brings online with the number requested:

```sh
scripts/build-kernel.sh   # writes build/unkernel.wasm
node demos/smp/vcpus.mjs --kernel build/unkernel.wasm --memory 3072 1 16 32 64 100 128
```

`build-kernel.sh` builds the UP and SMP kernels from the subtree in an ARM64 Debian container with LLVM 22 and Zig 0.16. It copies the initramfs and data disk template from the npm bundle. The first run also builds upstream's patched `wasm-ld`. The probe exits 1 if Linux brings up fewer CPUs than requested. It runs one CPU-bound `awk` job per vCPU and reports throughput relative to one job on one CPU.

On a 20-thread M1 Ultra with Node 26.12.1:

| vCPUs | Online | Guest MemTotal | Host RSS | Throughput |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | 3013 MiB | 225 MiB | 1.0x |
| 16 | 16 | 2863 MiB | 739 MiB | 8.7x |
| 32 | 32 | 2717 MiB | 1076 MiB | 9.0x |
| 64 | 64 | 2426 MiB | 1656 MiB | 7.0x |
| 100 | 100 | 2097 MiB | 2396 MiB | 6.4x |
| 128 | 128 | 1846 MiB | 3171 MiB | 6.3x |

Linux schedules all 128 CPUs in one address space. Beyond the host's 20 threads, the vCPUs take turns on the same cores and throughput falls. More vCPUs can't add parallelism unless the host has more cores.

## Add vCPUs to a running guest

A local guest can boot with CPUs present but offline and bring them online later. Build the kernel with the trigger, boot with `onlineCpus`, then call `vm.onlineCpu(n)`:

```sh
scripts/build-kernel.sh --cpu-online   # writes build/unkernel-cpu-online.wasm
node demos/fabric/cpu-online.mjs build/unkernel-cpu-online.wasm build/unkernel.wasm
```

```js
const vm = await machine.boot(kernel, { cpus: 4, onlineCpus: 2 }); // present 0-3, online 0-1 (maxcpus=2)
await vm.onlineCpu(2); // { cpu: 2, online: "0-2", onlineCpus: 3 }
```

`vm.onlineCpu(n)` writes `n` to the root-only `/proc/kw_cpu_online` (`kernel/experiments/fabric-cpu-online.patch`), which runs Linux's own bring-up (`cpu_device_up()`) on CPU 0. It resolves once `/sys/devices/system/cpu/online` lists the CPU. It rejects with `CpuOnlineError` and a `code`: `not-present`, `already-online`, `host-refused`, or `unsupported` on a kernel without the trigger. Without `onlineCpus`, boot is unchanged. `run()` receipts report `presentCpus`, `onlineCpus` and `reservedCpus`.

- **Add only.** CPUs must be declared at boot as `cpus`. A CPU cannot be removed: a task's kernel stack lives on its CPU's host thread (`ARCH_TASKS_STAY_ON_CPU`), so taking the CPU away would take the stacks with it.
- **Reserved CPUs cost RAM.** Each present CPU holds about 9 MiB of kwemu state in guest RAM whether online or not. Measured MemTotal on a 1024 MiB guest: 1001732 KiB with 2 present, 983172 KiB with 4 present and 2 online, 983172 KiB with 4 online, so 9280 KiB per reserved CPU.
- **RAM stays fixed.** The guest's shared Wasm memory has a fixed size for its lifetime.
- **Local boots.** Use `onlineCpus` for a local Node guest.

## Automatic placement across federated providers

To run ordinary commands from one shell across independent Linux kernels, see the [workspace shell prototype](demos/fabric/workspace-shell.md). Its [filesystem provider](demos/fabric/workspace-shell.md#share-files-with-browser-and-node-guests) exposes a directory on a Mac or Linux host to browser and Node guests.

A running Federation host can register new compute remotes as capacity comes online. Obtain the pool from a machine remote and attach it to the host's existing runtime. The first placement reads registered manifests and checks current offers. Later placements see newly registered providers, released cores and withdrawn offers.

```js
const { createComputePool } = await federation.loadRemote("os/machine");
const pool = createComputePool({ runtime: federation,
  credentialFor(origin, name) {
    if (origin !== trustedProviders[name]?.origin) throw new Error("Unexpected provider origin");
    return trustedProviders[name].token;
  } });

federation.registerRemotes([{ name: "spark_b", entry: sparkManifest, type: "script" }]);
const job = await pool.run("uname", ["-m"], { cpus: 32 });
const [offer] = await pool.plan({ cpus: 32 });
```

Supply a credential resolver that checks the provider origin against the trusted origin for that remote. The pool selects one provider with enough free cores, guest memory, and kernel CPU capacity for the whole job. Omit `cpus` to use the cores the selected provider offers within its kernel limit. Use `pool.remove(name)` to withdraw a provider from future placements and `pool.add(name)` to rejoin its existing registration. The client checks registration immediately before submitting a job. Providers recheck capacity before accepting it. If a provider refuses capacity before accepting a command, the pool tries another provider. After acceptance or an ambiguous disconnect, the caller receives the outcome or error without automatic replay. The guest keeps its declared memory and CPU ceiling for its lifetime.

`node demos/fabric/discover.mjs registry.json --auto` selects one available provider. `node scripts/compute-pool-smoke.mjs` exercises live registration and independent jobs from Node and Chromium using two local HTTP providers.

## Page ownership observation and persistence

Actuating learned ownership and its cost-aware variant were removed because matched workloads lost to demand ownership. The browser GPU backend was also removed because the CPU model was faster at every measured batch size ([measurements](demos/cluster/BENCHMARKS.md#browser-ownership-model)).

The ownership model and its persistence wrappers remain independent of the quarantined pager. Node and browser consumers can train, save, restore, and query CPU-only weights without changing paging decisions.

The Node and browser Federation remotes expose the CPU-only `./ownershipModel`. The browser also exposes `./persistentOwnershipModel` for training across reloads.

```js
const { openBrowserOwnershipModel } =
  await loadBrowserRemote(manifestUrl, "persistentOwnershipModel");
const model = await openBrowserOwnershipModel("build-fabric");
try {
  await model.train([{ page: 17, score: 3, wrote: true }]);
  const [probability] = await model.predict([{ page: 17, score: 3 }]);
  console.log(model.backend, probability);
} finally {
  await model.dispose();
}
```

A successful browser training batch replaces the weights in one IndexedDB record. Tabs sharing an origin and model name take turns training it through a Web Lock.
