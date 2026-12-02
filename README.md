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
npm run serve:federation
```

Open `http://127.0.0.1:4173`. Enter `http://127.0.0.1:4173/web/mf-manifest.json` to boot the HTTP remote, or select the built `dist/web` directory. In directory mode a service worker serves the selected files to the page for that boot. Node callers use `bootNodeMachine()` from `federation/node.mjs` with an HTTP manifest URL or a `file:` URL to `dist/node/mf-manifest.json`.

Rsbuild emits CommonJS for the Node remote and a script entry with URL-loaded module chunks for the browser remote. Both use an explicit `script` registration and load the Wasm binary alongside the manifest. The disk and HTTP remotes contain no Node native add-ons. The optional two-host runtime uses a separate Linux pager installed on each host.

The Node-only [memory plugin](federation/shared-memory.mjs) makes named shares such as `memory/testingtesting` available through `loadShare()`. The result contains a shared buffer, byte offset and byte length. In the smoke test, two Node workers load the federated memory module over separate transports and update the same backing memory with atomics. Sharing between workers on one host uses the same RAM. The guest experiment below maps one page across two separate guest address spaces.

Run the four boot paths and the shared-memory check with `npm exec -- playwright install chromium` followed by `npm run test:federation`.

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

The experimental Node remote exposes `./cluster`. CPU 0 boots the guest. The hosts split the vCPU IDs into two contiguous ranges and run the same guest kernel. The standard kernel exposes one NUMA node. The optional fabric NUMA kernel exposes the CPU and guest memory split between hosts. A program can pin threads to vCPUs on either host using ordinary Linux affinity. A Linux `userfaultfd` pager coordinates access to guest physical pages across a dedicated stream. Threads on both hosts can use pointers into the same guest heap. Use two dedicated Node processes, one per host. Loss of page ownership or a peer connection can terminate the process.

Use the same checkout on both ARM64 Linux hosts, with a C++ compiler, Node 26.13.1 and matching Node and V8 headers. Run `scripts/build-kernel.sh` once on a machine with Docker and place the resulting `build/unkernel.wasm` at that path on both hosts. Build the Node remote and pager on each host.

```sh
npm ci --ignore-scripts
UNKERNEL_KERNEL_FILE="$PWD/build/unkernel.wasm" npm run build:federation
c++ -std=c++20 -O2 -shared -fPIC -pthread -I"$NODE_INCLUDE" native/pager.cc -o native/pager.node
```

Set `NODE_INCLUDE` to the directory containing `node.h`. The peers compare kernel hashes at startup.

On each host, create a per-run socket directory with `mktemp -d` and save its absolute path. On the primary, set `LOCAL_DIR` and `PEER_DIR` to those paths. With key-authenticated SSH over the link, run this in one primary terminal. Replace `spark-peer` and `/path/to/lab` with your SSH alias and the peer checkout. Use fresh directories for each launch.

```sh
ssh -T -o ExitOnForwardFailure=yes \
  -L "$LOCAL_DIR/control:$PEER_DIR/control" -L "$LOCAL_DIR/paging:$PEER_DIR/paging" \
  spark-peer "cd /path/to/lab && timeout -k 5 360 node demos/cluster/run.mjs secondary '$PEER_DIR' dist/node/mf-manifest.json native/pager.node 2048"
```

After the peer reports ready, run this from the primary checkout in a second terminal with the same `LOCAL_DIR`. The test executable is a static ARM64 Linux binary.

```sh
cc -std=c11 -O2 -static -pthread demos/cluster/threads.c -o "$LOCAL_DIR/threads"
timeout -k 5 340 node demos/cluster/run.mjs primary "$LOCAL_DIR" \
  dist/node/mf-manifest.json native/pager.node "$LOCAL_DIR/threads" 40 2048
```

On two Sparks, a single Linux guest configured with 2 GiB reported CPUs `0-39` online. The primary ran vCPUs 0–19 and the peer ran 20–39. Two threads in one guest process pinned themselves to CPUs 0 and 39 and each performed 1,024 atomic increments on the same heap counter. The process read back 2,048. From boot through that check, the primary sent 256,159 pages and received 224,858 pages of 64 KiB each (29.36 GiB in total). This measures traffic for that run. [Paging, placement and codec experiments](demos/cluster/BENCHMARKS.md) compare useful bandwidth, guest execution time and page payload bytes.

The stock SMP kernel supports 16 CPUs. The vendored kernel source raises its configuration ceiling to 256. Node 26.13.1 on both Sparks rejects even a declaration for 200 GiB of shared Wasm memory, before allocation. Run `node kernel/check-memory64.mjs 204800` to check a runtime without allocating that memory. A 200 GB guest still requires a larger addressable memory implementation and kernel support.

## Lend Mac memory to a Linux peer

The Node Federation remote exposes `serveQuiescentMemory` through `./memory`. It lends a shared Wasm memory to one Linux pager and returns the modified pages when the Linux peer closes. Pause local access and memory growth until the promise settles. Build the Metal addon with the installed Node headers on Apple Silicon.

```sh
xcrun clang++ -O3 -std=c++17 -fobjc-arc -DMETAL_CODEC_ADDON -I"$NODE_INCLUDE" \
  -framework Foundation -framework Metal -lcompression -bundle -undefined dynamic_lookup \
  native/metal-codec.mm -o native/metal-codec.node
npm run build:federation
```

Use an owner-only socket directory on each machine. Start `node demos/cluster/metal-region.mjs secondary "$PEER_DIR/paging" native/pager.node` on Linux with an SSH local forward from the Mac’s `"$LOCAL_DIR/paging"` to that socket. On the Mac, run the command below. The final argument also accepts an HTTP Node federation manifest. The loader retrieves the Metal shader from the remote and uses the local addon to compile it once.

```sh
node demos/cluster/metal-region.mjs primary "$LOCAL_DIR/paging" native/metal-codec.node dist/node/mf-manifest.json
```

The M1 Ultra and a Spark verified the full 320 KiB region after Linux read and modified its pages. Four pages traveled from the Mac using 66,349 payload bytes, and three returned using 66,079. Both directions exercised compressed and raw frames. This mode transfers an explicitly lent memory region. The two-Spark guest above additionally shares executing vCPUs.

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

For the distributed demo, set `PAGER_CONTEXT=1 PAGER_OWNERSHIP=logistic` on both endpoints. Set `PAGER_MODEL_PATH` on the primary to a persistent file in an existing private directory. The fabric atomically updates one SQLite row for both endpoints, including during a running guest. Reopening it with the same kernel and machine shape restores both models. `vm.cluster.model` reports restoration and saves. `vm.cluster.pager.ownershipWeights()` returns the 91 portable float32 coefficients for the primary.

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
