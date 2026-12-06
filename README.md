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

The [GitHub Actions workflow](.github/workflows/unkernel.yml) runs the same tests on `ubuntu-24.04` (x86-64) and `ubuntu-24.04-arm` (ARM64) with Node.js 24, on pull requests targeting `main`, pushes to `main`, and manual dispatch. A newer run cancels an unfinished run for the same workflow and branch. Both hosts boot the same pinned Alpine ARM64 guest image through Unkernel's ARM64 emulator.

## Move a persistent guest disk

The manual [disk handoff workflow](.github/workflows/disk-handoff.yml) writes a file in Alpine on an x86-64 host, shuts the guest down, and transfers its ext4 data disk to an ARM64 host. A fresh Alpine guest reads the file there. The workflow deletes the temporary transfer artifact after the check.

## Federated remotes

```sh
scripts/build-kernel.sh   # build/unkernel.wasm from third_party/unkernel
npm run build:federation
npm run build:native      # optional: this host's native artifacts, see below
npm run serve:federation
```

Open `http://127.0.0.1:4173`. Enter `http://127.0.0.1:4173/web/mf-manifest.json` to boot the HTTP remote, or select the built `dist/web` directory. In directory mode a service worker serves the selected files until the guest exits, including assets requested after boot. A raw module loaded with `loadBrowserRemote(directory, expose, { signal })` keeps its files available until that signal aborts; without a signal, its mount lasts for the page's lifetime.

A Node host imports the machine with the standard Module Federation runtime. [`nodeRemotes()`](federation/node.mjs) is a runtime plugin that loads `file:` remotes and tells each container its resolved manifest directory, including after HTTP redirects. HTTP remotes need nothing more than an explicit `script` type.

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

A Node consumer can import the same machine remote and call `runLinuxImage` to boot a hardware VM on the importing host. Apple Silicon uses the signed Virtualization.framework helper packaged by `npm run build:native`. ARM64 or x86-64 Linux uses the matching `qemu-system-aarch64` or `qemu-system-x86_64`, util-linux `setpriv`, and a readable/writable `/dev/kvm`. Supply a Linux kernel for the host architecture with virtio console support. The root disk, if supplied, is a read-only raw image. The Wasm `boot` API also supports browser execution and distributed guests.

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

The native ARM64 pair uses a common virtual board, one owner per vCPU, cross-host interrupt and timer delivery, and host-enforced page revocation before transferring write access. A browser contributing a vCPU to that guest would need to emulate the board's privileged ARM64 state. The remote also supports hardware boot on one host and coherent multi-member boot through Wasm. For a working example of those responsibilities on x86 see [GiantVM's vCPU threads](https://github.com/GiantVM/GVM-qemu/blob/da3f3b05d23b/accel/kvm/kvm-accel-ops.c) and [distributed page ownership](https://github.com/GiantVM/GVM-kernel/blob/46e1874790e0/arch/x86/kvm/ivy.c).

### Boot one native guest on two ARM64 hosts

A Linux shell or agent in this experimental guest sees one process tree, one initramfs filesystem and 40 CPUs. Two ARM64 Linux KVM providers each execute 20 vCPUs. The guest scheduler places ordinary child processes. At 256 MiB and above, Fabric defaults to one NUMA node per provider, matching initial page ownership to the guest’s local memory. Set `kvmPair.numa: false` for a single memory node. Each provider needs the native monitor and a working RDMA link. Prepare the hosts and patched guest kernel using the [native KVM guide](third_party/unkernel/tools/kvm-fabric/README.md).

From a Node consumer that has already imported the machine remote:

```js
const member = alias => ({
  controller: `ssh -T ${alias}`, directory: "/opt/fabric",
  device: "rocep1s0f1", port: 1, gidIndex: 5,
});
const guest = await machine.runLinuxImage({
  kvmPair: { primary: member("spark-a"), peer: member("spark-b") },
  kernel: "Image", initrd: "shell.cpio.gz", memoryMiB: 256,
  readyText: "FABRIC_SHELL_READY", onConsole: bytes => process.stdout.write(bytes),
});
await guest.ready;
await guest.write("cat /sys/devices/system/cpu/online; uname -sm\n");
// Other commands use the same shell until the guest shuts down.
await guest.write("poweroff -f\n");
await guest.exited;
```

The controller and device settings come from the operator. The two authenticated management commands establish the links, and the direct RDMA connections carry pages, interrupts and VM control. Image paths resolve on the primary. The current native board supports an initramfs root and serial console. General-purpose disk-backed builds, native Mac membership, and restoring a live native pair still require additional work. CPU 0 stays online to receive console interrupts. In the [earlier physical trial with one memory node](demos/cluster/results/native-kvm-unpinned-hash.json), 160 short hash invocations took a median 20.39 s on the pair and 0.07 s on a single Spark. The [NUMA comparison](demos/cluster/results/native-kvm-numa-local-control.json) used two KVM fragments on one Spark over Unix sockets. Optional page compression is off by default. The [compression trial](demos/cluster/results/native-kvm-page-compression.json) ended before it could establish a speed or bandwidth improvement.

### Import and compute

Three decisions stay separate:
- **Loading** the program is Module Federation's job. Importing the machine gives a value in the importing runtime and runs nothing anywhere.
- **Placement** is explicit. `run()` places a guest in this process (or this tab). `connect()` names an execution provider that accepts work. `fabric` spans a guest across the selected hosts.
- **Shared storage** is a named region (`memory/*` shares, or lent regions). A JavaScript value is never a cross-host pointer.

A [consumer app](demos/consumer/) builds with Rsbuild and imports the remote at compile time:

```js
// demos/consumer/rsbuild.config.mjs: remotes: { unkernel_remote: "unkernel_remote@http://127.0.0.1:4173/web/mf-manifest.json" }
import { connect, run } from "unkernel_remote/machine";

const here = await run("sh", ["-c", "uname -m; nproc"], { cpus: 2 });
here.placement;   // { mode: "local", hosts: [{ name: "browser", role: "local", cpus: [0, 1] }], transport: { kind: "none" } }

const provider = connect("https://compute-a.example:7700", { token });
const there = await provider.run("sh", ["-c", "uname -m; nproc"], { hosts: 1, signal });
```

With two hosts, one guest Linux kernel exposes vCPUs on both machines. Programs use normal Linux memory, locks and process APIs without a Fabric client inside the guest. The current NUMA fabric kernels keep a process's threads on one host by default to reduce shared-page traffic; independent child processes can use both hosts. `fabric.bootArgs: ["kw.fabric_threads=0"]` disables that thread-locality rule, while CPU affinity and the other placement policies still apply. A single runnable thread uses one vCPU at a time. The executable and its dependencies must run on the guest's Linux/AArch64 userland. [Current placement defaults](#how-the-guest-keeps-work-on-one-host)

**Guest size.** A guest gets the available cores unless you ask for fewer. A two-host guest also gets the secondary's grant. The kernel's CPU limit caps the total. `run()` asks Linux which CPUs came online and reports them in `placement.guest`.
- **CPUs.** The online list from `/sys/devices/system/cpu/online` and the kernel's built CPU limit, with `limitedBy` when Linux brought up fewer than asked. A stock 16-CPU kernel offered 20 cores reports `0-15`; the lab kernel reports `0-19`, or `0-39` across both Sparks.
- **Memory.** Guest RAM and Linux's `MemTotal`. The difference includes about 9 MiB of emulator state per online CPU: 410 MiB of 2,048 MiB with 40 CPUs.

Guest memory defaults to the SDK's: 2,048 MiB on Node, sized to the device in a browser. Asking for `cpus` or `memoryMiB` explicitly always gives a guest of that size.

Registration is ordinary Module Federation configuration:
- **Browser.** Point the alias at `web/mf-manifest.json`; no runtime plugin is needed. The browser remote is an ES module container, so the runtime `import()`s it and resolves its chunks from its own URL on any origin.
- **Node.** Use `node/mf-manifest.json` with `remoteType: "script"`, plus [`federation/node-remotes.mjs`](federation/node-remotes.mjs) as a build-time runtime plugin. That plugin loads `file:` remotes and gives the container its resolved manifest directory:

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

`run(command, args, options)` boots a guest, runs one command and stops the guest on success, failure or `signal` abort. It resolves to `{ stdout, stderr, exitCode, signal, placement, timing: { bootMs, execMs, stopMs, totalMs } }`, plus `fabric: { policy, stats, receipts }` for a two-host guest. `onEvent` reports `boot`, `booted` (with placement), `exec` and `stop`. `boot()`/`join()` remain for persistent guests, shells, disks and anything that outlives one command. In Node the same code runs through the runtime API: [`demos/consumer/node.mjs`](demos/consumer/node.mjs).

A browser needs an execution provider to run a two-host guest. The Node remote exports `serve()` through `unkernel_remote/provider`. Save this example as a Node entry script. It handles `session` when the provider starts a child process for a job.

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

- **Requests.** `GET /v1/advert` reports the provider's kernel digest, CPU and memory limits, free cores, links, roles, trusted peer origins, and active jobs. `GET /v1/capabilities` reports runtime capabilities. Both use bearer authentication. `POST /v1/runs` streams NDJSON events ending in `result` or `error`.
- **Authorization.** Use an owner-only token file. For browser requests, allow the application's origin with `--allow-origin`. Each provider lists the other provider's origin with `--trust-peer` and loads the same owner-only key file with `--peer-key-file`. Use at least 32 random bytes encoded as base64.
- **Placement.** `hosts` defaults to `"auto"` and uses one host when the job fits there. `hosts: 2` requires one `peers` entry. For three hosts, pass two peers. The primary reserves resources on each selected provider before boot and releases earlier grants if a later admission fails. The secondary checks the kernel digest, capacity, and fabric capabilities. The providers sign lease requests with the shared peer key. The bearer token stays with the primary.
- **Release.** A lease uses a job slot. It expires if the primary never joins, and the providers release it when the guest ends or the primary cancels. A busy secondary returns 409 during admission. A busy provider returns 429 to new job requests. Each job runs in its own process inside a guest without network access.
- **Receipt.** The `plan` event names each provider origin, host, role, and vCPU count. It includes the lease ID of each secondary. `result.placement.decision` repeats the plan and records the selected transport, paging path, and which streams passed each transport attempt.

Run `serve` once on each host. Pass `--origin` when clients use an origin that differs from the listen address. The coordination listener uses TLS with the shared peer key and defaults to the HTTP port plus 10. Each provider discovers its RDMA and IPv4 links. To select a particular interface, use `--link-address` and the `--rdma-device`, `--rdma-port`, and `--rdma-gid` overrides.

```sh
# Host A
node scripts/fabric-serve.mjs serve --remote dist/node/mf-manifest.json --listen 192.168.231.63:7700 \
  --origin https://compute-a.example:7700 --token-file token --tls-key key.pem --tls-cert cert.pem \
  --allow-origin http://localhost:3300 --trust-peer https://compute-b.example:7700 --peer-key-file peer.key
# Host B
node scripts/fabric-serve.mjs serve --remote dist/node/mf-manifest.json --listen 192.168.231.248:7700 \
  --origin https://compute-b.example:7700 --token-file token --tls-key key.pem --tls-cert cert.pem \
  --allow-origin http://localhost:3300 --trust-peer https://compute-a.example:7700 --peer-key-file peer.key
```

Publish each host's Module Federation remote with its own `UNKERNEL_REMOTE_NAME` and set `UNKERNEL_PROVIDER_URL` to the provider origin when you build it. The `./compute` expose then carries the endpoint for that host. Send a two-host job to the primary's origin and name the secondary in `peers`.

```js
const response = await fetch("https://compute-a.example:7700/v1/runs", {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify({
    command: "sh",
    args: ["-c", "uname -m; nproc"],
    hosts: 2,
    cpus: 40,
    peers: [{ provider: "https://compute-b.example:7700", cpus: 20 }],
  }),
  signal,
});
```

If the peer is missing, the primary returns 400 `PeerRequired`. An origin outside the trusted list returns 403 `PeerNotTrusted`. A missing fabric capability, such as `userfaultfd`, returns 503 `FabricUnavailableError` with the capability and reason. During a running guest, losing the peer stops the job with `PeerLost`.

With `FABRIC_PROVIDER` and `FABRIC_TOKEN` set, `npm run test:consumer` also runs a job on that provider from both consumers and cancels a second job in the browser. [Placement costs](demos/cluster/BENCHMARKS.md#placement-through-run) reports measured overhead for a guest across two hosts.

### Native artifacts and capabilities

Rsbuild output contains no native code. `npm run build:native` compiles what the current host supports into `dist/node/native/<platform>-<arch>/` and records SHA-256 digests and the Node ABI in `native/manifest.json`. Run it on each platform the remote serves. Linux builds the `userfaultfd` pager and, when `infiniband/verbs.h` exists, the RDMA bridge. macOS builds the Mach VM pager and the Metal page codec. A `file:` remote loads an artifact in place after checking its digest. An HTTP remote downloads it into `~/.cache/unkernel-fabric/<sha256>/`, an owner-only directory, and checks the digest again. A native artifact has the same trust as the remote's JavaScript, which already runs in the host process.

`machine.capabilities()` reports what this host can contribute, with a reason for anything missing:

| Capability | Probe | Gates |
| --- | --- | --- |
| `coherentPaging` | Linux userfaultfd with write-protect faults, or macOS Mach VM with a protected guest mapping | One guest spanning hosts |
| `userfaultfd` | Linux-specific fault and thread-ID support | Linux diagnostics |
| `lz4` | Linux liblz4 or Apple Compression raw LZ4 blocks | `policy.compression: "lz4"`, checked on both hosts |
| `rdma` | Active verbs port and GID in sysfs, plus the remote's `rdma-link` | `transport.kind: "rdma"` |
| `cuda` | `libcuda.so.1` | Reported only. Per-page GPU LZ4 was 150x slower than CPU LZ4 ([CUDA codecs](demos/cluster/BENCHMARKS.md#nvidia-gpu-codecs)) |
| `metal` | macOS and the remote's Metal addon | `openMetalCodec()` for lent regions |
| `sharedMemory64LimitMiB` | Compiles a shared memory64 declaration, without allocating | Largest guest RAM this engine accepts |

A browser remote reports every native capability as unavailable. Its `boot({ fabric })` throws `FabricUnavailableError`, like a Node host that lacks a required capability.

The Node-only [memory plugin](federation/shared-memory.mjs) makes named shares such as `memory/testingtesting` available through `loadShare()`. The result contains a shared buffer, byte offset and byte length. In the smoke test, two Node workers load the federated memory module over separate transports and update the same backing memory with atomics.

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

## Boot one Linux guest on two hosts

The fabric has two distinct memory relationships. Pick by what must stay live:

| | One guest across two hosts | Quiesced region exchange |
| --- | --- | --- |
| API | `machine.boot({ fabric })` on the primary, `machine.join({ fabric })` on the secondary | `serveQuiescentMemory(memory, …)` from `./memory` |
| What is shared | One Linux kernel, one guest physical address space, vCPUs on both hosts | One explicitly lent Wasm memory, page by page |
| Who runs | Linux schedules threads on any vCPU. Affinity works across hosts | The lender pauses all access until the lease ends |
| Coherence | Single writer per 64 KiB page, many readers, primary arbitrates | Pages move to the borrower. Dirty pages come back at close |
| Ends | Guest exit or failure of either host | `pager.close()` on the borrower |

### One guest across several providers

Each physical machine can expose its own `./compute` module. The primary must trust each selected provider. A Node or browser consumer can run the same call after opening the three remotes.

```js
const result = await sparkA.run("cat", ["/sys/devices/system/cpu/online"], {
  peers: [sparkB, mac],
});
console.log(result.stdout, result.placement.hosts);
```

Each link negotiates independently. A directory process on the primary routes vCPU control messages and arbitrates page ownership. Readers may hold copies on multiple hosts. A writer must wait for every other copy to be revoked. The Spark link can use a verbs bridge while the Mac uses wired TCP or TLS. The provider selects LZ4 automatically when every participant advertises support. An explicit compression policy takes precedence.

For a guest you manage directly, pass `fabric.members` to `machine.boot`. Each member supplies a core count and a transport, and calls the usual `machine.join`. With `ownership: "logistic"` and `fabric.modelPath`, one SQLite row retains the current weights for the whole layout. The member ordering and kernel digest are checked on restore. A hosted primary accepts `--model-path /private/directory/layout.model` to enable this learner for its fabric jobs and resume the same layout on its next run.

### One guest across two hosts

The two-Spark workload runs with 40 online guest vCPUs. Each provider must have 20 available cores and serve a kernel that supports at least 40 vCPUs. Linux reports CPUs 0–39.

```js
const machine = await federation.loadRemote("unkernel_remote/machine");
// Secondary host: lend 20 cores and 2 GiB of page frames to a guest booted elsewhere.
await machine.join({ kernel, fabric: { transport, policy, maxMemoryMiB: 2048 } });
// Primary host: boot CPUs 0-19 here and 20-39 on the secondary.
const vm = await machine.boot({ cpus: 40, memoryMiB: 2048, kernel, fabric: {
  transport, policy: { predictor: "off", compression: "lz4" }, numa: true, primaryCpus: 20 } });
await vm.exec("nproc");                     // 40
console.log(await vm.fabric.stats());       // both endpoints' pager counters
```

With the residency kernel, `residencyAffinity: true` lets Linux wake a task on the host that owns its memory. Adding the experimental `placement: "learned"` prices staying against moving from the measured page wait and calibrates that decision from its outcomes while the guest runs. `vm.fabric.placement` reports the statistics and the strata table ([details](demos/cluster/BENCHMARKS.md#cost-based-wake-up-placement)).

Set `policy.placement` to `"residency"` to use the fixed wake-up rule through the pool or a named provider. Linux considers eligible idle CPUs near the task's sampled memory and respects its affinity mask. Each Spark supplies 20 vCPUs to the same guest.

```js
const result = await sparkA.run("nproc", [], {
  cpus: 40, peers: [{ url: sparkB.url, cpus: 20 }], policy: { placement: "residency" },
});
console.log(result.stdout, result.fabric.placement.kwmove.residency_redirects);
```

Use matching residency kernels. For a two-host guest above 4 GiB, build both remotes with the same `--numa-residency-memory64` image. Each provider advertises `kernel.maxResidencyMembers`. The original two-node kernel supports a direct pair. Groups and reserved slots require a group kernel wide enough for all members, and reserved slots also require CPU hot-add support.

On two RDMA-connected Sparks, this policy reduced a 10+10-vCPU cold Cargo build from 54.1 to 23.1 seconds and from 67.3 to 40.4 seconds in reverse order. Those trials used raw pages and a fixed 200 µs ownership hold. [20-vCPU measurements and settings](demos/cluster/BENCHMARKS.md#ten-vcpus-from-each-spark)

To see what Linux would choose, use `policy: { placement: "shadow" }` with a shadow-capable wasm32 group kernel on all providers. Linux selects the CPU. Fabric prices alternatives and reports the last sampled disagreement in `result.fabric.placement.shadow.lastDisagreement`, including the Linux CPU, the recommended CPU, and where the task was later sampled. The host can resume a saved calibration without treating hypothetical moves as training outcomes. Short jobs may finish before a disagreement is sampled. [Verified guest and restore examples](demos/cluster/results/placement-shadow-local.json)

For learned placement through Federation, request the wake-up policy when selecting the guest. The primary and peers must serve the same wasm32 N-way residency kernel (build with `scripts/build-kernel.sh --fabric-group` and set `UNKERNEL_KERNEL_FILE=build/unkernel-fabric-group.wasm` when bundling each Node remote).

```js
const options = { hosts: 3, cpus: 6, memoryMiB: 768, policy: { placement: "learned" } };
const result = await pool.run("sh", ["-ec", "cat /sys/devices/system/node/node*/cpulist"], options);
// With explicitly selected providers, pass { ...options, peers: [peerB, peerC] } to primary.run().
console.log(result.fabric.placement.kwmove, result.fabric.placement.members);
```

This policy requests one NUMA node per member and requires at least two members. The provider advertises the supported ABI width in `kernel.maxPlacementMembers`. New bundles also advertise their kernel, initrd and per-vCPU memory reservations. Admission checks that each member will have usable RAM after those allocations. Eight-member kernels retain their original limit. The expanded ABI supports up to 256 members within the kernel CPU limit, with at least one 16 MiB NUMA section per member and at most 4096 MiB of wasm32 guest RAM. The guest also needs RAM for Linux, emulator state and the workload. With `hosts: "auto"` the pool chooses an eligible group. `result.fabric.placement` includes the kernel's wake-up decision and redirect counts, sampled page waits by member, calibration outcomes by member pair in `strata`, and owner-table sampling counts for groups. Short commands can finish before a sample. Set `placement: "numa"` to expose the same memory nodes and let Linux schedule wake-ups without fabric residency sampling. Omit the policy to use the default guest topology.


`transport` selects how the two fabric streams, guest control and guest paging, travel:

- `{ kind: "auto", directory, exchange, address, device, port, gidIndex, peerAddress }` negotiates before any fabric state exists. Each host offers RDMA only when its verbs port is active, it has a GID, and the remote ships an `rdma-link` for it. If both hosts offer RDMA, they open one reliable-connected queue pair per stream and send a check through each. Both hosts must report success to keep RDMA. Otherwise both use TLS 1.2 (`PSK-AES256-GCM-SHA384`) on two TCP connections to the secondary's `address`, keyed by a random 32-byte session key from the primary. Each stream authenticates as `<session>:<channel>`, so a client without the key cannot connect, and no connection can take the other stream's slot.
- With `encryption: "off"` on both hosts, the fallback is authenticated TCP. Each side proves the session key with HMAC-SHA256 over a nonce and the stream name, and the pager reads the TCP socket directly. Use it only on a link you trust: it authenticates both ends but does not encrypt. On this Mac it cut the page round trip from 164–168 µs (TLS with relay) to 62–68 µs ([transport measurements](demos/cluster/BENCHMARKS.md#non-rdma-transports)). QUIC is not offered: no Node build at hand includes `node:quic`.
- **Pages on RDMA take the pager's own queue pair.** When both hosts' pagers were built with libibverbs, the paging stream is a verbs queue pair inside the pager thread: no bridge process, socket or interrupt sits between a page fault and the NIC. The pager polls it for 200 µs after activity and sleeps when idle. Guest control stays on an `rdma-link` bridge. If either pager lacks the direct transport, or a host sets `paging: "bridge"`, both hosts carry pages over the bridge instead. `vm.fabric.transport.paging` reports `"direct"` or `"bridge"`, and the reason says why.
- **Every path keeps fail-stop.** A lost peer ends the pager on any transport: at once on sockets, and within about 5 s on the direct queue pair, where an idle pager probes its peer once a second and the NIC retries before reporting the loss.
- `{ kind: "rdma", … }` requires RDMA and fails if either host lacks it. The dedicated two-Spark experiments use it.
- `{ kind: "unix", directory }` and `{ kind: "sockets", control, paging }` serve local tests and callers that bring their own streams.

`vm.fabric.transport` and the result of `join()` report `{ kind, reason, offers }`, for example `"this host: RDMA verbs need Linux; peer: RDMA verbs need Linux; using TLS"` or `"RDMA route failed (peer: …); using TLS"`. Offers never include the session key. Fallback happens only while the transport is being chosen. After it returns, the pager handshake starts, and a stream failure ends the session on any transport. TLS relays the paging stream through a socket in the owner-only run directory, because the native pager reads a kernel socket directly. Each endpoint runs its TLS paging relay in a separate Node process. This lets the relay deliver a faulted page even when the guest holds a V8 process-wide lock. The secondary advertises its relay port with the transport offer.

`exchange(channel, message)` carries the offers, RDMA queue coordinates and route results: a few hundred bytes per session, none of them guest data. [`scripts/fabric-launch.mjs`](scripts/fabric-launch.mjs) relays them over SSH, which it also uses to start the two host processes and collect their logs. The [host program](demos/fabric/host.mjs) runs boot, setup, an unpinned compiler workload and the pinned shared-counter proof, and prints both endpoints' receipts per phase.

The paths in the order negotiation prefers them, with the median time for one 64 KiB page read between the two Sparks ([page latency](demos/cluster/BENCHMARKS.md#direct-rdma-paging)): direct RDMA 37 µs, bridge RDMA 145 µs, authenticated TCP 214 µs, TLS 706 µs.

`policy` must be identical on both hosts. The handshake rejects differing policies, different kernel images, compression without LZ4 on both sides, and guests larger than the secondary's `maxMemoryMiB`:

- `holdUs` makes a host keep a page it has just won exclusively for that many microseconds (0–5000) before giving it up, so a contended page stops changing hands on every write. `hold: "adaptive"` treats `holdUs` as a per-page ceiling that grows when a page bounces straight back and shrinks when it stays away. The default is 0. On two Sparks a fixed 200 µs cut two contended workloads to about a sixth of their run time ([measurements](demos/cluster/BENCHMARKS.md#holding-a-page-after-winning-it)).
- `pollUs` is how long the pager polls its transport after activity before sleeping, 0–5000 µs. Left unset, the transport chooses: 200 on direct RDMA, 50 on sockets. `0` sleeps at once, as before.
- `predictor` defaults to `"window"`. It reads ahead on a sequential scan, using a two-page window by default. A larger `window` lets the pager grow the window up to the specified cap of 32 pages. Choose `"off"` for demand paging.
- `ownership` defaults to `"off"`, which acquires write ownership on demand. Choose `"logistic"` to let the pager learn which reads lead to writes.
- `compression`: `"off"` or `"lz4"`. A page that does not shrink travels raw.

**Ownership.** Each 64 KiB guest page has one owner: the primary, the secondary, or both read-only. Only the primary grants write access. A secondary write fault requests the page. The primary recalls or invalidates its copy before granting it, and a competing request waits until the recall is acknowledged. Speculative reads use the ordinary read grant, so a misprediction costs bandwidth, never coherence.

**Dirty pages and integrity.** A page travels only with ownership, so the single writer's copy is the only current one. A recall returns the written page before the primary installs it. The peers compare kernel digests, page size, region size and role at the start, and reject malformed, compressed-without-negotiation and out-of-order frames. RDMA reliable connections deliver bytes in order or fail the queue pair.

**Failures.** One guest across two hosts has no redundancy: the loss of either host, either bridge or either stream ends the guest. A pager that loses its peer exits its process with status 75 rather than return, because returning would let a waiting vCPU read demand-zero memory in place of the peer's page. A bridge whose owner process exits closes its queue pair. A failed launch stops both hosts.

**Teardown.** On guest exit the primary asks the secondary to stop, both hosts join their vCPU workers, and each pager sends `QUIESCED` once its requests are drained. Pagers return when both sides have quiesced. Then each RDMA bridge sends end-of-stream, drains its completions and exits with its byte counts, which `vm.fabric.receipts` and `join()` report.

**Visibility.** Until the guest's first shell responds, only pager counters are observable. `vm.fabric.stats()` is available after `boot()` resolves, and the guest's per-CPU accounting starts with that first sample.

**Measured.** A 4-vCPU guest split across two Sparks booted, compiled four TinyCC units on vCPUs of both hosts, matched the native object hashes and passed the pinned counter proof, with both streams on RDMA. A 40-vCPU guest booted in 147.2 s. [Receipts and pending comparisons](demos/cluster/BENCHMARKS.md#federated-fabric-over-rdma)

**Move a running service.** Call `vm.snapshot({ stop: true })` on the source. Send the result of `machine.encodeSnapshot(snapshot)` to the destination and call `machine.boot({ restore: machine.decodeSnapshot(bytes), fabric })` there. Supply the saved guest's kernel and compatible disks. Omit `fabric` to resume all vCPUs on one host. New members may take over the original vCPU numbers at restore. Distributed checkpoints currently support ordinary snapshots and stop-after-save. [Hardware results](demos/cluster/results/checkpoint-layouts.csv)

When the saved guest still has offline CPUs, supply a destination worker for each online CPU and reserve the remaining suffix. A NUMA guest needs its saved node boundaries. A single host can resume a sparse online CPU set. Bringing up a previously offline CPU after a single-host restore requires a kernel with version 2 of the `unkernel.cpu-online` marker.

**Guest RAM.** The published SMP bundle uses a 32-bit Wasm memory, so one guest stops at 4 GiB. `scripts/build-kernel.sh --numa-memory64` builds a wasm64 kernel that booted with 16 GiB. The tested Node versions accept up to 16 GiB per shared memory64. Unkernel currently boots a guest on one Wasm memory. Node can reserve multiple banks in one module: `node demos/fabric/memory-banks.mjs 200 16` tests shared Wasm atomics at the boundaries of a 200 GiB address space. It requires WABT’s `wat2wasm`. [Guest RAM measurements](demos/cluster/BENCHMARKS.md#guest-ram-beyond-4-gib)

### How the guest keeps work on one host

Hosts trade guest memory in 64 KiB units, and a unit can be written on one host at a time. A unit that tasks on two hosts both write moves back and forth on every write, so the NUMA fabric kernels (`--numa`, `--numa-residency`, `--numa-residency-memory64`, `--fabric-group`) arrange for that to be rare. All of it is on by default:

- A task's kernel stack and its `task_struct` each fill a unit of their own, and so do each CPU's emulator state and each host's allocator bookkeeping.
- A process takes its anonymous memory in whole units, so two processes never share one. `kw.fabric_units=0` turns this off.
- Linux treats the hosts as far apart (distance 40) and no longer places new processes or wake-ups across them. A fork child goes to another host only when its own has no idle CPU, which is the one moment a move costs no memory. `kw.numa_distance=20` and `kw.fabric_spill=0` restore Linux's own spreading.
- A process with threads keeps them all on the host where it made its first: threads share one address space. `kw.fabric_threads=0` turns this off. A multi-threaded program therefore uses one host's CPUs.
- Work stays on its host until that host is full, on the residency kernels (`--numa-residency`, `--numa-residency-memory64`, `--fabric-group`). Full means more runnable tasks than the host has CPUs for 200 ms (`kw.fabric_full=<percent>`, `kw.fabric_full_ms=<ms>`); only then may the balancer, a wake-up, an `exec` or a fork place work on another host. Each host publishes one full flag, so an idle host never reads a busy host's run queues.
- The same kernels measure whether spreading pays. A CPU waiting for memory from another host counts as busy, so spreading pays only while the CPU time used away from the busiest host exceeds the time all hosts spent waiting. The primary writes each host's waiting time into the guest once a second and each host checks every four seconds. After two checks that cost more than they bought, a host stops sending work away for 10 s and the less busy hosts send what they run back; the hold doubles up to 320 s each time a retry loses again. `kw.fabric_adapt=0` turns this off.

Pass a kernel argument through the fabric option `bootArgs: ["kw.fabric_units=0"]`. `/proc/kw_what` names what a page frame holds, `demos/fabric/hot-pages.mjs` and `demos/fabric/what-is-hot.mjs` list the units two hosts fetch from each other most, and `/proc/kwmove` counts `fork_spills`, `thread_kept`, `balance_kept`, `wake_kept`, `member_left`, `spill_holds`, `drained`, `unit_refills` and `unit_fallbacks`. To watch any job run through `demos/fabric/local-pair.mjs`, set `PAIR_LIVE=<file>`: every `PAIR_LIVE_SECONDS` (default 5) it appends one JSON line with the interval's fetches, waits, wire traffic, CPU per member, the measured phase, `/proc/kwmove` changes and what the ten hottest units hold. `node demos/fabric/watch-pair.mjs <file>` follows it.

On two DGX Sparks at 20+20 vCPUs over direct RDMA, forty independent CPU-bound jobs finished in a median 4.17 s across both hosts versus 6.62 s pinned to one host, about 1.59× faster. Those medians use the six runs of each arm with the same locality switches and 200 µs hold enabled; they exclude the experiments with those settings disabled ([record](demos/cluster/results/spark-pair-rdma.json)). The pinned arm still boots the two-host guest. A cold Cargo build of one Rspack crate, which is mostly serial, took 12 to 16 s left free in most runs against 9.3 to 9.6 s pinned to one Spark, and 38 to 40 s before these changes ([record](demos/cluster/results/spark-pair-cargo.json), [defaults](demos/cluster/results/spark-pair-defaults.json)). These results favor one host for this small build and demonstrate a benefit from two hosts for the independent CPU workload; they do not establish a general speedup for builds. [Measurement guide and limits](demos/cluster/BENCHMARKS.md#reading-the-results)

### Lend a quiesced region

The Node remote exposes `serveQuiescentMemory` and `openMetalCodec` through `./memory`. A lender stops every local read, write and growth of a shared Wasm memory, then lends it to one Linux pager. The borrower faults pages in on demand. At `pager.close()` the lender revokes every grant, stages the dirty pages and copies them back only after the last revocation succeeds. A connection lost midway leaves the lent memory exactly as it was ([test](test/memory-provider.test.mjs)).

On Apple Silicon, `openMetalCodec()` loads the remote's Metal addon and shader and compresses pages with Metal LZ4. Start `node demos/cluster/metal-region.mjs secondary "$PEER_DIR/paging" native/pager.node` on Linux behind an SSH local forward from the Mac's `"$LOCAL_DIR/paging"`, then run `node demos/cluster/metal-region.mjs primary "$LOCAL_DIR/paging" "" dist/node/mf-manifest.json` on the Mac. The M1 Ultra and a Spark verified the full 320 KiB region after Linux read and modified its pages. Four pages traveled from the Mac using 66,349 payload bytes, and three returned using 66,079.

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
scripts/build-kernel.sh --cpu-online   # writes build/unkernel-cpu-online.wasm; combine with --numa and the other SMP flavors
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
- **Local and distributed boots.** Use `onlineCpus` for a local Node guest. To add a remote worker to a running fabric job, declare a named CPU reserve as shown below. A browser can submit and observe that job through its compute pool.

## Automatic placement across federated providers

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
const group = await pool.plan({ hosts: 3 });
```

Supply a credential resolver that checks the provider origin against the trusted origin for that remote. The pool prefers a single host when it fits. When the guest needs several hosts, the planner checks available cores, guest memory limits, kernel compatibility, mutual peer admission and link offers. It favors RDMA among otherwise comparable layouts. Omit `cpus` to use the cores the selected layout offers within the kernel limit. Use `pool.remove(name)` to withdraw a provider from future placements and `pool.add(name)` to rejoin its existing registration. The current compute client checks membership again immediately before submitting a group job. Providers recheck capacity when reserving it. If a provider refuses capacity before accepting a command, the pool can try another layout. After acceptance or an ambiguous disconnect, the caller receives the outcome or error without automatic replay. The guest keeps its declared memory and CPU ceiling for its lifetime. For a partial CPU request spanning RDMA and TCP peers, the planner fills the RDMA side first while assigning at least one vCPU to every requested host.

When `pool.run()` selects two hosts and you omit `policy`, compatible providers negotiate raw pages and a 200 µs ownership hold over direct RDMA. The pool enables fixed residency when both kernels support it at the requested RAM size and the CPU grants fit the guest’s NUMA layout. A persistent ownership learner keeps the topology associated with its saved weights. Older peers negotiate the settings they support. Bridged RDMA, TCP, TLS, reserved slots and larger groups keep their ordinary policy. [Verified automatic 40-vCPU, 16 GiB pool run](demos/cluster/results/pool-auto-direct-memory64.json)

Pass `policy: {}` to retain the previous pool behavior. Any explicit policy, including `{ holdUs: 0 }` or `{ compression: "off" }`, opts out of these automatic settings. Calling a provider directly with `connect().run()` leaves placement and page hold under your control.

To let a new provider contribute to a running job, build and serve the same `scripts/build-kernel.sh --fabric-group --cpu-online` image on each host. The following job starts with two providers and two online CPUs. Its third CPU is present and offline until a suitable compute remote is available. Register each machine as its own Module Federation remote.

```js
const job = pool.run("sh", ["-c", "./my-workload"], {
  hosts: 2,
  cpus: 3,
  memoryMiB: 256,
  reserve: [{ slot: "extra", cpus: 1 }],
  onEvent(event) {
    if (event.type === "member-online") console.log(event.provider, event.member.online);
    if (event.type === "member-error") console.error(event.slot, event.error);
  },
});
federation.registerRemotes([{ name: "spark_b", entry: manifestURL, type: "script" }]);
const result = await job;
```

The pool checks available members after boot and when another remote registers. The primary admits a mutually trusted provider with a matching kernel, available cores, guest memory capacity and a usable link. The new worker joins the running Linux guest and faults in its existing pages on demand. The default guest presents one memory node. Select `policy.placement: "numa"` or `"learned"` when you want Linux to see separate NUMA nodes. A direct client can name the provider with `client.addMember(runId, { slot: "extra", provider: origin })` after the `booted` event. On a partially completed admission, retry the same slot and provider. An online worker stays with its guest until shutdown.

`node demos/fabric/discover.mjs registry.json --auto 3` selects three providers for one coherent guest. `node scripts/compute-pool-smoke.mjs` exercises live registration from Node and Chromium using two local HTTP providers.

## Online page ownership learning

During boot and application execution, the pager trains one ownership model from observed reads, writes and page-grant times. Its 1,307 parameters include 128 running estimates of fetch and upgrade latency. Predictions use page history, recent latency, outstanding demands, ownership contention, endpoint role and transport. The default threshold for requesting exclusive ownership on a read is 80%. With `latencyAware: true`, the pager can decline an exclusive request when the predicted saving on a later upgrade is smaller than the estimated cost of a peer fetching an unnecessarily revoked page. It uses observed grant times from the same context and keeps the 80% minimum. The cost of a future peer fetch is an estimate. Each pager randomly holds back one prediction in every four consecutive qualifying reads, including first visits to new pages, to observe whether a write follows. The pager records how long completed upgrades waited on audited reads and attributes those samples to the original decision context. It also counts early exclusive grants later returned to a peer reader or writer. Local writes to an already writable page are invisible to the pager, so a return alone cannot identify a mistaken prediction. The native pager, JavaScript CPU and WebGPU implementations use the same feature order and weights. [Guest benchmarks](demos/cluster/BENCHMARKS.md)

For per-command measurements, set `policy.measurePhases` to capture `result.fabric.beforeExec` after Linux is ready. Subtract cumulative counters there from `result.fabric.stats` for command-phase traffic, waits and training. With those two samples, the final per-page fault counts and hottest-page list cover the command interval.

For a demand-only measurement with online training, set `speculativeOwnership: false` alongside `ownership: "logistic"`. The pager trains and saves the same weights while requesting writes only on actual write faults.

To enable learning, both hosts pass `policy: { ownership: "logistic" }`. To resume training between boots, the primary supplies `fabric.modelPath` in an existing private directory. The fabric atomically updates one SQLite row holding all participating hosts’ model states as the guest runs. Reopening it with the same kernel and machine shape restores their training state. With learned wake-up placement, a changed member layout can reuse placement outcomes keyed by host pair under the same kernel. The native page models start fresh for that layout because their page addresses and member slots have changed. For a two-host kernel or geometry change, set `fabric.modelTransferFrom` to the exact previous `{ kernel, cpus, primaryCpus, memoryMiB, numa }`, using the kernel SHA-256. Each host carries over its observation count and address-independent ownership coefficients. Page scores, address-dependent weights, link costs and placement history start fresh. The existing row stays intact until the new guest verifies its topology and saves its first checkpoint. Existing 91-coefficient checkpoints seed the larger model on the first boot. Use `vm.fabric.ownership` to read the primary's weights or run predictions with them.

```js
const vm = await machine.boot({ kernel, cpus: 40, memoryMiB: 3840, fabric: { transport, primaryCpus: 20, modelPath,
  policy: { ownership: "logistic", latencyAware: true, compression: "lz4" } } });
vm.fabric.ownership.model;                       // { restored, checkpoints }
const weights = vm.fabric.ownership.weights();   // the primary's current parameters
vm.fabric.ownership.weights({ atBoot: true });   // what this boot started from: restored or zero
const model = await vm.fabric.ownership.open();  // WebGPU when available, else CPU
const [p] = await model.predict([{ page: 17, score: 3 }]);
```

The same weights can seed a new browser model with `openBrowserOwnershipModel(name, { weights })`; a name that already has a stored record keeps its own weights. The pager keeps training while the guest runs, so successive `weights()` calls can differ.

`node demos/fabric/ownership-live.mjs` checks this against a live native pager on one Linux host, with both endpoints connected over the Unix transport. A four-vCPU guest writes shared pages on both endpoints. The demo compares predictions from the fabric and portable model, then boots a second guest to check that its starting weights and training count match the last checkpoint.

The Node and browser Federation remotes expose `./ownershipModel`. It accepts a WebGPU device or uses an available browser adapter. Passing `device: null` selects CPU execution. The browser also exposes `./persistentOwnershipModel` for training across reloads.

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
