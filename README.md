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

`boot()` reads `unkernel.wasm` from beside the manifest, so the same build works from a directory, an HTTP origin or the browser's service-worker mount. [`demos/fabric/import-machine.mjs`](demos/fabric/import-machine.mjs) runs this against either kind of manifest. `bootNodeMachine()` and `loadNodeRemote()` remain as shorthands. Rsbuild emits CommonJS for the Node remote and URL-loaded module chunks for the browser remote. Both remotes share the Unkernel SDK at its exact version and fall back to their bundled copy.

### Native artifacts and capabilities

Rsbuild output contains no native code. `npm run build:native` compiles what the current host supports into `dist/node/native/<platform>-<arch>/` and records SHA-256 digests and the Node ABI in `native/manifest.json`. Run it on each platform the remote serves. Linux builds the `userfaultfd` pager and, when `infiniband/verbs.h` exists, the RDMA bridge. macOS builds the Metal page codec. A `file:` remote loads an artifact in place after checking its digest. An HTTP remote downloads it into `~/.cache/unkernel-fabric/<sha256>/`, an owner-only directory, and checks the digest again. A native artifact has the same trust as the remote's JavaScript, which already runs in the host process.

`machine.capabilities()` reports what this host can contribute, with a reason for anything missing:

| Capability | Probe | Gates |
| --- | --- | --- |
| `userfaultfd` | Pager addon opens a user-mode userfaultfd with write-protect faults | Any guest across hosts |
| `lz4` | `liblz4.so.1` block API | `policy.compression: "lz4"`, checked on both hosts |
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

### One guest across two hosts

```js
const machine = await federation.loadRemote("unkernel_remote/machine");
// Secondary host: lend 20 cores and 2 GiB of page frames to a guest booted elsewhere.
await machine.join({ fabric: { transport, policy, maxMemoryMiB: 2048 } });
// Primary host: boot CPUs 0-19 here and 20-39 on the secondary.
const vm = await machine.boot({ cpus: 40, memoryMiB: 2048, kernel, fabric: {
  transport, policy: { predictor: "off", compression: "lz4" }, numa: true, primaryCpus: 20 } });
await vm.exec("nproc");                     // 40
console.log(await vm.fabric.stats());       // both endpoints' pager counters
```

`transport` selects how the two fabric streams, guest control and guest paging, travel:

- `{ kind: "auto", directory, exchange, address, device, port, gidIndex, peerAddress }` negotiates before any fabric state exists. Each host offers RDMA only when its verbs port is active, it has a GID, and the remote ships an `rdma-link` for it. If both hosts offer RDMA, they open one reliable-connected queue pair per stream and send a check through each. Both hosts must report success to keep RDMA. Otherwise both use TLS 1.2 (`PSK-AES256-GCM-SHA384`) on two TCP connections to the secondary's `address`, keyed by a random 32-byte session key from the primary. Each stream authenticates as `<session>:<channel>`, so a client without the key cannot connect, and no connection can take the other stream's slot.
- With `encryption: "off"` on both hosts, the fallback is authenticated TCP. Each side proves the session key with HMAC-SHA256 over a nonce and the stream name, and the pager reads the TCP socket directly. Use it only on a link you trust: it authenticates both ends but does not encrypt. On this Mac it cut the page round trip from 164–168 µs (TLS with relay) to 62–68 µs ([transport measurements](demos/cluster/BENCHMARKS.md#non-rdma-transports)). QUIC is not offered: no Node build at hand includes `node:quic`.
- `{ kind: "rdma", … }` requires RDMA and fails if either host lacks it. The dedicated two-Spark experiments use it.
- `{ kind: "unix", directory }` and `{ kind: "sockets", control, paging }` serve local tests and callers that bring their own streams.

`vm.fabric.transport` and the result of `join()` report `{ kind, reason, offers }`, for example `"this host: RDMA verbs need Linux; peer: RDMA verbs need Linux; using TLS"` or `"RDMA route failed (peer: …); using TLS"`. Offers never include the session key. Fallback happens only while the transport is being chosen. After it returns, the pager handshake starts, and a stream failure ends the session on any transport. TLS relays the paging stream through a socket in the owner-only run directory, because the native pager reads a kernel socket directly.

`exchange(channel, message)` carries the offers, RDMA queue coordinates and route results: a few hundred bytes per session, none of them guest data. [`scripts/fabric-launch.mjs`](scripts/fabric-launch.mjs) relays them over SSH, which it also uses to start the two host processes and collect their logs. The [host program](demos/fabric/host.mjs) runs boot, setup, an unpinned compiler workload and the pinned shared-counter proof, and prints both endpoints' receipts per phase.

`policy` must be identical on both hosts. The handshake rejects differing policies, different kernel images, compression without LZ4 on both sides, and guests larger than the secondary's `maxMemoryMiB`:

- `predictor`: `"off"`, `"window"` (forward read-ahead of `window` 2–32 pages), `"first-order"` (successor table) or `"contextual"` (per-thread contextual experts).
- `ownership`: `"off"`, `"heuristic"` or `"logistic"` (request exclusive access on a read that the model expects to be followed by a write).
- `compression`: `"off"` or `"lz4"`. A page that does not shrink travels raw.

**Ownership.** Each 64 KiB guest page has one owner: the primary, the secondary, or both read-only. Only the primary grants write access. A secondary write fault requests the page. The primary recalls or invalidates its copy before granting it, and a competing request waits until the recall is acknowledged. Speculative reads use the ordinary read grant, so a misprediction costs bandwidth, never coherence.

**Dirty pages and integrity.** A page travels only with ownership, so the single writer's copy is the only current one. A recall returns the written page before the primary installs it. The peers compare kernel digests, page size, region size and role at the start, and reject malformed, compressed-without-negotiation and out-of-order frames. RDMA reliable connections deliver bytes in order or fail the queue pair.

**Failures.** One guest across two hosts has no redundancy: the loss of either host, either bridge or either stream ends the guest. A pager that loses its peer exits its process with status 75 rather than return, because returning would let a waiting vCPU read demand-zero memory in place of the peer's page. A bridge whose owner process exits closes its queue pair. A failed launch stops both hosts.

**Teardown.** On guest exit the primary asks the secondary to stop, both hosts join their vCPU workers, and each pager sends `QUIESCED` once its requests are drained. Pagers return when both sides have quiesced. Then each RDMA bridge sends end-of-stream, drains its completions and exits with its byte counts, which `vm.fabric.receipts` and `join()` report.

**Visibility.** Until the guest's first shell responds, only pager counters are observable. `vm.fabric.stats()` is available after `boot()` resolves, and the guest's per-CPU accounting starts with that first sample.

**Measured.** A 4-vCPU guest split across two Sparks booted, compiled four TinyCC units on vCPUs of both hosts, matched the native object hashes and passed the pinned counter proof, with both streams on RDMA. A 40-vCPU guest booted in 147.2 s. [Receipts and pending comparisons](demos/cluster/BENCHMARKS.md#federated-fabric-over-rdma)

**Guest RAM.** The published SMP bundle uses a 32-bit Wasm memory, so one guest stops at 4 GiB. `scripts/build-kernel.sh --numa-memory64` builds a wasm64 kernel that booted with 16 GiB. V8 limits any memory64 to 262,144 pages (16 GiB), so a 200 GiB guest is blocked by the engine ([details](demos/cluster/BENCHMARKS.md#guest-ram-beyond-4-gib)).

### Lend a quiesced region

The Node remote exposes `serveQuiescentMemory` and `openMetalCodec` through `./memory`. A lender stops every local read, write and growth of a shared Wasm memory, then lends it to one Linux pager. The borrower faults pages in on demand. At `pager.close()` the lender revokes every grant, stages the dirty pages and copies them back only after the last revocation succeeds. A connection lost midway leaves the lent memory exactly as it was ([test](test/memory-provider.test.mjs)).

On Apple Silicon, `openMetalCodec()` loads the remote's Metal addon and shader and compresses pages with Metal LZ4. Start `node demos/cluster/metal-region.mjs secondary "$PEER_DIR/paging" native/pager.node` on Linux behind an SSH local forward from the Mac's `"$LOCAL_DIR/paging"`, then run `node demos/cluster/metal-region.mjs primary "$LOCAL_DIR/paging" "" dist/node/mf-manifest.json` on the Mac. The M1 Ultra and a Spark verified the full 320 KiB region after Linux read and modified its pages. Four pages traveled from the Mac using 66,349 payload bytes, and three returned using 66,079.

## Boot more than 16 vCPUs

The published SMP kernel is built with `CONFIG_NR_CPUS=16`, and upstream's Kconfig allows at most 32. When asked for more, the guest brings up 16 CPUs, but `vm.stats().cpus` still reports the requested number. [`third_party/unkernel`](third_party/unkernel) is a squashed subtree of upstream `v0.3.0-261130-3ef745b`. One lab commit widens the range to 2-4096 and builds with 256. Each online CPU reserves about 9 MiB of kwemu state in guest RAM, so a CPU costs memory only when the host offers it.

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

## Online page ownership learning

The Linux pager can learn which remotely fetched pages a host later writes. On a demand read, the logistic model can request exclusive ownership immediately through the ordinary coherence protocol. One in four qualifying predictions is held back so the next observed write or revocation can grade the prediction. Model inputs are page faults and ownership history. The [guest benchmarks](demos/cluster/BENCHMARKS.md) report build time and prediction quality separately.

Through the federated machine, both hosts pass `policy: { predictor: "contextual", ownership: "logistic" }`, and the primary adds `fabric.modelPath`, a persistent file in an existing private directory. The fabric atomically updates one SQLite row holding both hosts' models, including during a running guest. Reopening it with the same kernel and machine shape restores both. `vm.fabric.ownership` exposes the learner through the same model that `./ownershipModel` exports:

```js
const vm = await machine.boot({ cpus: 4, memoryMiB: 768, fabric: { transport, modelPath,
  policy: { predictor: "contextual", ownership: "logistic", compression: "lz4" } } });
vm.fabric.ownership.model;                       // { restored, checkpoints }
const weights = vm.fabric.ownership.weights();   // the primary's 91 float32 coefficients
vm.fabric.ownership.weights({ atBoot: true });   // what this boot started from: restored or zero
const model = await vm.fabric.ownership.open();  // WebGPU when available, else CPU
const [p] = await model.predict([{ page: 17, score: 3 }]);
```

The same weights can seed a new browser model with `openBrowserOwnershipModel(name, { weights })`; a name that already has a stored record keeps its own weights. The pager keeps training while the guest runs, so successive `weights()` calls can differ.

`node demos/fabric/ownership-live.mjs` checks this against a live native pager on one Linux host, with both endpoints connected over the unix transport. It boots a 4-vCPU guest whose vCPUs on both hosts write the same pages. It checks that the weights move and that `open()` predicts exactly like `./ownershipModel` given the same weights. It also checks that the SQLite checkpoint holds those weights, plus any examples trained during shutdown. On a second boot it checks that `weights({ atBoot: true })` and the restored training count equal the checkpoint bit for bit. On a DGX Spark it passed 5 of 5 runs, and then 3 of 3 with the exact restore check. Each run took 66k–90k training examples.

The older `demos/cluster/run.mjs` reads `PAGER_CONTEXT`, `PAGER_OWNERSHIP` and `PAGER_MODEL_PATH` instead.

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
