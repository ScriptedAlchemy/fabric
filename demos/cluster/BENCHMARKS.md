# Paging and compression on two Sparks

Run two-Spark guest workloads at **40 vCPUs, 20 per Spark**, using a kernel that can bring all 40 online. Verify the guest reports `0-39` before timing the workload. Smaller layouts in the results below are historical measurements.

Both hosts used NVIDIA GB10, AArch64 Linux with 64 KiB host pages and Node v26.13.1. The initial cold-read tests used a private SSH-forwarded paging stream over the direct link. The later RDMA tests identify their transport in each section. Timings include existing machine activity. Payload counts cover page contents and the compressed length prefix. SSH, control frames and packet headers add overhead.

## Reading the results

These are separate experiments with different kernel images, CPU counts, transports, cache states and host load. Compare the matched arms within a record. A result from two local processes measures that setup, even when it exercises the same coherence protocol as the physical hosts. Ranges below are observed minima and maxima, not confidence intervals; overlapping ranges alone do not establish equivalence.

The more recent workload records help distinguish demonstrated gains from unresolved questions:

| Comparison | Recorded observation | What it establishes |
| --- | --- | --- |
| [Forty independent CPU jobs](results/spark-pair-rdma.json), same locality switches and 200 µs hold in both arms | Six runs per arm: median 4.17 s free across both Sparks, 6.62 s pinned to the primary | About 1.59× throughput for this workload. Both arms boot a two-host guest; this is not a full-build benchmark. |
| [Small cold Cargo build](results/spark-pair-cargo.json) | The thread-locality kernel's four free runs took 12.68, 13.77, 12.93 and 40.01 s; its two pinned controls took 9.63 and 9.25 s | This package remained faster pinned to one host, with a large outlier in the free arm. |
| [Separate build roots](results/spark-pair-builds-own-roots.json), 24 simultaneous builds | Separate mounts made 2.1–2.6 million fetches versus 5.4–5.7 million on one shared mount | Less observed page traffic in that run. Competing disk load invalidates elapsed-time comparisons, and both images were still served by the primary. |

The scenario harness, [`demos/fabric/scenarios.mjs`](../fabric/scenarios.mjs), runs each arm in a fresh guest, reverses the arm order on alternate rounds, checks every worker's exit status and hashes each build's libraries. `SCENARIOS=builds`, `ARMS="one split roots"` and `ROUNDS=2` compare primary-only placement, alternating pinned builds on one mount, and the same placement on two mounts. `BUILD_DISK_B` is required for `roots`; both images must contain the same prepared checkout and toolchain. `WARM=1` first runs and verifies each build arm, removes its target outputs, and checks that the timed rebuild produces the same digest. The file cache remains warm. Without `PAIR_REMOTE` and the corresponding connection settings described in [`local-pair.mjs`](../fabric/local-pair.mjs), both endpoints run on the local host.

Pager wait seconds sum concurrent waits and can exceed elapsed time. Guest busy jiffies also include time when a vCPU waits for a remote page or its host thread is not scheduled; they are not a measurement of physical host CPU consumption. Separating file caches can reduce fetches without proving that disk I/O is local to each host or that a workload finishes sooner.

## Cold reads

Each of 64 trials used two fresh processes and a new 16 MiB Wasm memory. The primary seeded 256 pages. The secondary faulted them in and hashed every byte in sequential or seeded shuffled order. Every SHA-256 digest matched. Four paired repetitions rotated the policies through all four positions. The table gives median useful MiB/s as seen by the reader, including SHA-256. [Per-trial results](results/cold-reads.csv)

| Access and contents | Demand | Read-ahead | LZ4 | Read-ahead + LZ4 |
| --- | ---: | ---: | ---: | ---: |
| Sequential, mostly zero | 43.4 | 85.9 | 31.8 | 80.0 |
| Sequential, pseudorandom bytes | 38.3 | 91.1 | 43.5 | 107.8 |
| Shuffled, mostly zero | 35.9 | 38.6 | 34.5 | 32.5 |
| Shuffled, pseudorandom bytes | 42.1 | 37.5 | 39.4 | 42.4 |

Read-ahead issued 169 predictions per sequential scan and zero during every shuffled scan. LZ4 reduced 16 MiB of mostly zero pages to a median of 70,399 payload bytes. All pseudorandom pages used raw frames. Using the same two SSH-forwarded socket paths as the guest demo, run the following on the respective hosts with the secondary ready first.

```sh
node native/read-ahead-bench.mjs secondary "$PEER_DIR" native/pager.node 256 4
node native/read-ahead-bench.mjs primary "$LOCAL_DIR" native/pager.node 256 4
```

## Guest workloads

Build the optional kernel with `scripts/build-kernel.sh --numa`. Use the resulting `build/unkernel-numa.wasm` as `UNKERNEL_KERNEL_FILE` when building the Federation remote on both hosts. The standard boot instructions apply. `PAGER_NUMA=1` on the primary enables two Linux NUMA nodes and verifies vCPU membership against the host split. Linux assigns the lower and upper halves of guest physical memory to the two nodes. The pager can move ownership after a fault. A guest node ID describes Linux allocation and CPU affinity, and does not guarantee that a physical copy stays on that Spark.

Compile `demos/cluster/locality.c` as a static ARM64 executable with `cc -std=c11 -O2 -static -pthread`. Pass this executable to the primary in place of `threads`. Set `PAGER_BENCH=1` on both hosts. The historical matrix below used four vCPUs (two per host) and 320 MiB of guest RAM. With `PAGER_READ_AHEAD=1` each host can issue up to two speculative read requests after a sequence of forward page misses. With `PAGER_COMPRESSION=1` on both hosts, the pager negotiates raw LZ4 block compression and sends the original page whenever it would be smaller. CPU compression needs `liblz4.so.1`.

The scan reads a word every 64 KiB of guest virtual address space. The counter tests perform 100,000 checked increments. They cover one shared address, two adjacent counters and two counters 64 KiB apart in **guest virtual memory**. `cpu=1` places both writers on the first host, `cpu=3` splits them, and `cpu=-1` lets the guest choose. The program checks pinned affinity and records each writer’s finishing CPU. The guest timer includes scheduling and joining the threads. Host command time also includes starting the program.

The same NUMA-capable kernel image was used for this four-vCPU matrix. Each row covers one boot and all 33 checked application invocations (three per workload/placement combination). Application totals exclude boot, setup and the optional learned-placement trials. Boot timing includes topology verification when two nodes are requested. The runs took place sequentially on live systems. [Per-phase measurements and fault counts](results/guest.csv)

| Linux NUMA nodes | Page policy | Boot seconds | Boot payload GiB | Application seconds | Application payload GiB |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Demand, raw | 31.7 | 2.074 | 162.5 | 12.748 |
| 1 | Demand, LZ4 | 57.6 | 0.377 | 121.3 | 0.859 |
| 1 | Read-ahead, LZ4 | 51.2 | 0.282 | 125.4 | 0.885 |
| 2 | Demand, raw | 52.2 | 3.878 | 147.5 | 10.821 |
| 2 | Demand, LZ4 | 56.0 | 0.197 | 151.7 | 0.803 |

With one node and raw pages, the in-guest shared-counter median was 261 ms for writers pinned together and 1,118 ms for writers split across the Sparks. With LZ4 the corresponding times were 233 ms and 657 ms. The two-round placement learner selected the same host for the shared counter in both fresh trials. For the independent counters its choices varied. Exposing two NUMA nodes did not produce a consistent overall time improvement. Page-request wait is summed across requests that can overlap; it can exceed elapsed time.

### Guest JIT in the two-host benchmark

The two-host `demos/fabric/host.mjs` benchmark uses the machine's negotiated guest JIT when the trial spec omits `jit`. Set `"jit": false` to reproduce interpreter runs. The boot record reports the effective mode.

Four fresh 256 MiB Linux guests ran on an Apple M1 Ultra with Node 26.12.1, using two separate Node processes connected by a Unix socket and one guest CPU per process. With the stock SDK and kernel SHA-256 `b116e5c2b5c266dd511b190126b8c52573b7b1bee2c165d80304254cc4344f89`, BusyBox `sha256sum` hashing its own executable twelve times in one invocation took 1.88 and 1.95 s in the interpreter, versus 0.39 and 0.41 s with the JIT. The `gzip -1 -c /bin/busybox | gzip -dc | sha256sum` pipeline varied from 3.61 to 11.22 s across interpreter runs and 4.83 to 6.43 s with the JIT. All hash outputs matched and pinned threads on CPUs 0 and 1 updated the same heap counter to 2,048 in each guest. The CPU hashing result was repeatable. The gzip timings overlap. [Per-run times and output hashes](results/guest-jit-local.csv)

To repeat the local Mac compatibility test, run both benchmark processes on the same Mac with a shared Unix transport directory, `cpus: 2`, `primaryCpus: 1`, `memoryMiB: 256`, `numa: false`, and compression, ownership and predictor set to `off`. Use the static AArch64 build of `demos/cluster/threads.c` for `threads`, `phases: ["pinned"]`, and the two commands above. Alternate fresh boots in interpreter, negotiated, negotiated, interpreter order. A separate two-Spark 40-vCPU trial also measured the public negotiated mode. [Two-Spark JIT measurements](results/public-jit.csv)

## Reproduce the 40-vCPU comparison

Build the optional NUMA kernel and both Node remotes as above. Use the original statically linked `threads.c` workload. Follow the two-host boot instructions with 40 vCPUs and 2048 MiB. In the environments of both Node processes, set `PAGER_NUMA=1 PAGER_MEASURE_PROOF=1 PAGER_READ_AHEAD=1 PAGER_COMPRESSION=1`. Set `UNKERNEL_BOOT_TIMEOUT_MS=540000` on the primary and give the outer launchers sufficient time for boot, setup and workload completion. For the matched raw control, start fresh processes and sockets using the same kernel, with both read-ahead and compression set to zero.

The kernel SHA-256 for the 40-vCPU trials was `e03cf0e59aec5f322915e49fade112bfa54bf5ab5e05b4d277bcef4244cf5c31`. The guest executable was `d4ffef1b50f7f19cb3c769503eb9b21ee295842374e3b0640c09be99f2bf3505`. Both hosts brought up CPUs 0–39 in one Linux guest, with the host boundary between CPUs 19 and 20. The workload fixes its writers on CPUs 0 and 39 so that every configuration proves cross-host sharing. The timer for the counter command includes starting the guest process, scheduling, and collecting its output.

The original one-node run had a host launch timestamp of 10:02:00.623 UTC on 2026-12-02 and a successful result observed by 10:06:59.641 UTC. That bounds elapsed time at 299.018 seconds. The enhanced run took 342.176 seconds including its extra validation and command boundaries. Its historical comparison therefore shows at least 43 seconds of additional elapsed time. The paired runs below use the same binary, topology, command boundaries and instrumentation for both policies.

## NVIDIA GPU codecs

The CUDA benchmark uses 64 KiB chunks, nvCOMP 5.0.0.6 for CUDA 13, driver 580.178.04 and one CPU thread for the LZ4 reference. Each measurement is the median of 31 complete calls following two warmups. Encode and decode were synchronized separately. The benchmark checked every restored byte after every iteration. Mapped runs use CPU-visible pinned payload buffers. Device runs assume that the input and destination already reside on the GPU and exclude staging for a network transfer. [Measurements on both Sparks](results/cuda-codecs.csv)

For a single patterned page the CPU encoded LZ4 in 2.8 µs on both machines. Device-resident CUDA LZ4 took 412–434 µs. At 256 patterned pages (16 MiB), CUDA device-resident LZ4 **decode** took 183–195 µs versus 645–695 µs on one CPU thread. CPU-visible mapped GPU decode took 758–767 µs. GPU Snappy and Zstandard also round-tripped the pages. Both drivers returned zero for `CU_DEVICE_ATTRIBUTE_MEM_DECOMPRESS_ALGORITHM_MASK`. The measured GPU paths used programmable CUDA cores.

A synchronized repeat found one other compute process on each GPU and 0% device utilization in all ten preceding 200 ms samples. Empty launch plus synchronization took about 5 µs on both machines. The repeated single-page timing was within 2% of the first measurement. Sampling cannot establish what either host would do when exclusively reserved. [NVIDIA nvCOMP documentation](https://docs.nvidia.com/cuda/nvcomp/)

```sh
c++ -std=c++20 -O2 -I"$CUDA_HOME/include" -I"$NVCOMP/include" native/codec-bench.cc \
  -L"$NVCOMP/lib" -L"$CUDA_HOME/lib64" -lnvcomp -lcudart -lcuda -l:liblz4.so.1 -o codec-bench
LD_LIBRARY_PATH="$NVCOMP/lib:$CUDA_HOME/lib64" ./codec-bench
```

## Apple Silicon Metal pages

The M1 Ultra test compared a Metal raw LZ4 block codec against Apple’s CPU Compression framework, using nine repetitions per case. Each codec decoded its own output for the timing, then the other codec decoded it for a byte-for-byte interoperability check. The GPU time includes command submission and synchronization. The reusable GPU buffers exclude Node buffer copies and network transfer. The live system had median GPU utilization of 0% before the run and 11% during it. [All 162 samples](results/metal-codec.csv)

For one mostly zero page, CPU encoding took 3.8 µs and Metal encoding took 767 µs. For a 256-page batch with roughly one nonzero word in 16, Metal encoded in 4.07 ms and the CPU in 7.20 ms. Metal produced roughly 36,007 framed bytes per page in that case, compared with 8,819 for the CPU. The current GPU encoder finds a limited set of repeated patterns. The decoder accepts general raw LZ4 blocks. The cross-host check used actual Linux liblz4 on the other host. The [cross-host demo](metal-region.mjs) exercises the public Federation API.

To run the standalone codec benchmark, compile `native/metal-codec.mm` using the command at the top of that file. To exercise the persistent Node addon, run `node native/metal-codec.test.mjs /absolute/path/to/metal-codec.node`.

## Direct RDMA between two Sparks

The baseline 64 KiB verbs RDMA WRITE test measured 109.03 Gbit/s on one 200 Gbit/s RoCE port. The pager bridge uses connected SEND/RECV and measures useful guest bytes through page faults, ownership handling and SHA-256 validation. The earlier 34.5–77.5 MiB/s sparse successor comparison used SSH. [NIC counters](results/rdma-nic.csv)

Across four paired cold 16 MiB scans, increasing the forward window from 2 to 32 raised median useful throughput for raw incompressible data from 58.68 to 288.22 MiB/s. Compressible inputs with CPU LZ4 went from 69.94 to 346.40 MiB/s. All 32 scans passed digest verification. Generate the inputs with `node native/read-ahead-bench.mjs --cases rdma-window`. [Per-run measurements](results/transport-summary.csv)

A separate 24-run comparison measured the first-order successor and contextual predictors on held-out access sequences. With an ambiguous recurring page, contextual prediction reduced median unnecessary transfers from 168.5 to 54.5 pages per 864 useful pages. Median useful throughput moved from 48.49 to 49.23 MiB/s. When successors changed halfway through, throughput fell from 43.77 to 30.83 MiB/s across four matched seeds. All 768 epochs passed digest verification. Both learned page-successor policies have since been retired. [Per-run measurements](results/context-summary.csv)

The 40-vCPU intermediate trial used RDMA for paging and SSH for guest control. Boot took 232.80 s, setup 57.95 s and the shared-counter command 6.56 s, with a final counter of 2048. A whole-guest predictor comparison needs both control and paging over RDMA, the same kernel and workload in each arm, and measurements from guest startup onward.

## Federated fabric over RDMA

These runs use the public API end to end. Each host imported `unkernel_remote/machine` with `createInstance`, `nodeRemotes()` and `loadRemote`. The remote supplied its own SHA-256-checked pager and RDMA bridge. Guest control and guest paging each used one verbs reliable-connected queue pair between `10.203.0.1` and `10.203.0.2` (`rocep1s0f1` port 1, GID index 5). SSH started both host processes and relayed one queue-coordinate line per channel. The kernel was the NUMA image `e03cf0e59aec5f322915e49fade112bfa54bf5ab5e05b4d277bcef4244cf5c31`, with LZ4 page compression and both hosts on Node 26.13.1. Another agent's Rspack learning build was running on both Sparks with its own RDMA bridges throughout these runs. Receipts recorded after these runs also carry each host's load average and competing processes. [Per-phase receipts from both endpoints](results/fabric-trials.csv)

A 4-vCPU guest with 512 MiB of RAM placed CPUs 0–1 on `node-beta` and 2–3 on `node-alpha`. Setup mounted TinyCC, its libraries and four translation units. The unpinned phase compiled the four units concurrently, and every guest object matched the native AArch64 build. The pinned proof read back 2,048 from CPUs 0 and 3. Guest busy time comes from `/proc/stat` per vCPU at 100 Hz, grouped by the host that runs each vCPU.

| Phase | Wall (s) | Guest busy, primary / secondary host (jiffies) | Pages primary→secondary / secondary→primary | Page wait, primary / secondary (s) | Payload both ways (GiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Boot | 50.1 | 178 / 119 | 37,382 / 28,814 | 48.8 / 49.2 | 0.290 |
| Setup | 92.9 | 157 / 53 | 55,306 / 52,800 | 75.9 / 79.2 | 0.483 |
| Unpinned compile | 11.8 | 119 / 93 | 12,304 / 9,860 | 18.2 / 19.2 | 0.131 |
| Pinned proof | 2.0 | 22 / 14 | 2,840 / 2,328 | 3.4 / 3.6 | 0.026 |

Each endpoint's bridge counted the same bytes the other received. Control carried 600 bytes from the primary and 4,369 from the secondary, including CPU events, console output and four counter snapshots. Paging carried 635,620,530 and 375,974,278 bytes. Page wait sums overlapping requests, so it can exceed the phase's wall time.

The 40-vCPU guest (CPUs 0–19 and 20–39, 2,048 MiB) booted in 147.2 s with both streams on RDMA. The earlier 40-vCPU run with RDMA paging and SSH control booted in 232.80 s. The two runs differ in control transport, competing load and pager build, so the difference is not attributable to the transport alone. During boot the primary served 181,529 pages and received 163,695. The secondary host's Node process used 322 CPU-seconds against the primary's 69. Its 20 vCPUs raised 947,684 read faults to the primary's 148,710. This run was stopped during setup to yield the link to the other agent's experiment, so it has no bridge receipts.

### Running a two-host comparison

Use one JSON spec per trial to compare ownership disabled with logistic ownership. Keep the kernel, placement, deterministic read-ahead window, command and both RDMA streams the same.

```sh
node scripts/fabric-launch.mjs --primary ./ssh-primary --secondary ./ssh-secondary \
  --primary-stage "$PRIMARY_STAGE" --secondary-stage "$SECONDARY_STAGE" \
  --spec p40-logistic.json --out fabric.jsonl --logs fabric-logs
node demos/fabric/report.mjs fabric.jsonl > results/fabric-trials.csv
```

The two-Spark guest spec uses `cpus: 40` and `primaryCpus: 20`. It also names `manifest`, `kernel`, `memoryMiB`, `numa`, `units`, `policy` (`predictor`, `window`, `compression`), `compiler`, `threads`, and `transport` with per-role `peerAddress`. The RDMA lend test runs with `--program demos/fabric/lend.mjs`.

## Direct RDMA paging

The link itself answers quickly. `ib_send_lat` between the two Sparks measured 1.5 µs for a 64-byte message and 8.6 µs for 64 KiB one way when polling, and 6.3 µs and 14.0 µs with a 100–140 µs tail when waiting for interrupts. A page through the pager and the `rdma-link` bridge took hundreds of microseconds: each page crossed six thread wake-ups, a UNIX socket and a second process on each host.

`native/wire.h` puts the paging queue pair inside the pager thread, which polls it after activity. [`demos/fabric/wire-latency.mjs`](../fabric/wire-latency.mjs) times each access from a worker thread on the secondary: 2,048 distinct 64 KiB pages of random data read cold, then written (an ownership upgrade with no payload), then read back on the primary (a recall). Every path ran on one build, three runs each in rotation, while another agent's 40-vCPU compile loaded both Sparks. Values are the median run. [All runs](results/direct-rdma-page-latency.csv)

| Paging path | Read p50 (µs) | Read p99 (µs) | Read mean (µs) | Upgrade p50 (µs) | Recall p50 (µs) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Direct RDMA, pager polls 200 µs | 37.3 | 108 | 41.4 | 14.3 | 30.4 |
| Bridge RDMA (bridge polls 40 µs, pager 50 µs) | 144.8 | 1,371 | 332.4 | 21.2 | 363.9 |
| Bridge RDMA, pager not polling | 378.0 | 1,373 | 461.1 | 35.2 | 246.4 |
| Authenticated TCP on the same link, pager polls 50 µs | 213.9 | 1,030 | 331.6 | 35.0 | 135.0 |
| TLS with relay, pager polls 50 µs | 705.6 | 1,631 | 729.2 | 348.2 | 873.9 |

Run-to-run spread was 36.6–46.9 µs for direct reads and 83–146 µs for bridge reads. The TCP read median ranged from 50 to 343 µs.

Whole guests, through `connect().run()` on providers built from each commit, with the same 256-CPU kernel and default page policy. Four-vCPU guests placed two vCPUs on each Spark; rows rotated, three runs each, identical output hashes throughout. The bridge arm is commit `27bd942`, before the bridge was tuned. [All rows](results/direct-rdma-guest.csv)

| Workload | Bridge RDMA (`27bd942`) | Direct RDMA | One Spark |
| --- | ---: | ---: | ---: |
| Shared writes, 4 vCPUs (s) | 19.9 (16.3–25.6) | 3.3 (2.9–4.6) | 0.15 |
| Independent pipelines, 4 vCPUs (s) | 244.8 (240.7–280.4) | 91.2 (72.6–114.6) | 5.1–5.8 |
| Boot, 4 vCPUs (s) | 12.4 (7.8–14.0) | 1.9 (1.6–2.1) | 0.17 |
| Boot, 40 vCPUs, `0-39` online (s) | 30.0, 33.4 | 5.1, 5.1, 6.6 | |
| Mean page wait, 4 vCPUs (µs) | 275–313 | 31–41 | |

Faster transfers also mean more of them. The independent pipelines made a median 3.83 million page waits on the direct path against 2.29 million on the bridge, because a contended page changes hands more often when each change is cheap. Shared writes made fewer (180 thousand against 250 thousand). Direct RDMA removes most of the cost of each round trip; it does not reduce how many a workload needs, and two hosts remain 16–22 times slower than one for these workloads.

The same 4-vCPU guest booted across both Sparks on every transport the provider can negotiate, each named by the job's receipt: direct RDMA in 2.9 s, authenticated TCP in 12.0 s (RDMA off on one host, both hosts declaring the link private), and TLS in 41.2 s (RDMA off on one host). The fallback receipts record the RDMA attempt as skipped with its reason, then the transport that carried the guest.

Peer loss: with the primary killed by `SIGKILL`, the secondary's pager ended its process with `page peer lost: RDMA transport retry counter exceeded` 5.1 s later when idle and 5.4 s later mid-request. On TCP it ended within 0.2 s.

## LZ4 encoding under guest page churn

On two DGX Sparks, reusing already compressed pages made a two-vCPU Linux guest slower even though the encoder hit its cache on 96% of command-phase page grants. The trial gave each host one guest CPU, with 256 MiB of coherent RAM and direct RDMA for paging. Eight unpinned guest pipelines each compressed and decompressed the first 65,536 bytes of BusyBox. Every pipeline reproduced SHA-256 `7e5a09d62794bf035ec4b3d03bd1d39c563e984b3f249e330a0b528cf914a221`. Kernel SHA-256 was `fab85faf9d6d49ea619fba6b5a35b609763fdb1ca2079a7507ce6b1d1036c54c`. [Guest workload](../fabric/gzip-page-traffic.mjs) · [All guest timings and paging receipts](results/page-encoding-guest.csv)

| Spark trial, in order | Boot (s) | Gzip (s) | Launch through exit (s) | Command page sends | Command page payload (GB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Stock | 4.70 | 9.94 | 15.00 | 301,813 | 1.51 |
| Cache | 7.11 | 12.02 | 19.51 | 490,309 | 3.18 |
| Cache | 6.09 | 13.18 | 19.61 | 555,940 | 3.82 |
| Stock | 5.56 | 12.02 | 17.94 | 333,922 | 2.25 |

The prototype kept the most recent raw page and LZ4 block in each of 32 direct-mapped slots, admitting pages on a repeat visit. A hit required an exact 64 KiB comparison after write protection. Every hit still sent a compressed grant. The same workload on two processes connected by Unix sockets on an M1 Ultra showed the opposite result. Boot plus command took 27.80/22.46 s on stock and 12.91/12.82 s with the cache. The guest scheduler and number of page transfers varied across fresh boots. Both platforms keep the stock encoder. A separate Apple scratch-buffer and frame-sizing experiment also showed overlapping guest times.

The cold control runs used a fixed shuffled page order, whole-memory SHA-256 before and after the writes, and matching control and paging receipts in both directions. A second prototype used `LZ4_compress_fast` at acceleration 8 and a reusable output buffer on direct RDMA. On Node executable text, median read/recall mean fault time across four trials per build dropped from 216.2 to 101.7 µs, while encoded traffic rose from 34,928 to 42,850 bytes per page. On 512 sampled pages from the running gzip guest, the same change raised mean fault time from 52.0 to 68.2 µs and median launcher wall from 455 to 487 ms. The two mixed-version runs also passed both digests. [Cold controls and per-trial hashes](results/page-encoding-controls.csv)

To repeat the guest measurement, pass `--program demos/fabric/gzip-page-traffic.mjs` to `scripts/fabric-launch.mjs` with two staged distributions and a direct RDMA transport spec. For cold reads and write recalls, use `--program demos/fabric/wire-latency.mjs` with `pages`, `compression`, and `payload` set to `random`, `compressible`, `code` (the running Node binary), or `file`. File mode reads from `payloadFile` on the primary, starting at optional byte offset `fileOffset`. The bench overwrites the first word in each page with a checked marker. The recorded baseline uses pager source from `546b8ab`. The captured guest memory was discarded after verification.

## Holding a page after winning it

Cheaper round trips let a contended page change hands more often, so neither host gets work done with it. With `policy.holdUs`, a host that has just won a page exclusively keeps it for that long before surrendering it. Both series ran 4-vCPU guests, two vCPUs per Spark, on direct RDMA through `connect().run()`, with arms rotated and other builds loading both hosts. Output hashes matched in every run. Medians with ranges; three runs per arm for the pipelines, five for shared writes. [All rows](results/page-hold.csv)

| Hold | Independent pipelines (s) | Page waits | Shared writes (s) | Page waits |
| --- | ---: | ---: | ---: | ---: |
| none | 113.4 (86.0–182.6) | 6.00 M | 8.64 (6.99–9.27) | 615 k |
| 50 µs | 48.2 (38.4–73.6) | 1.52 M | 2.34 (1.66–2.46) | 127 k |
| 200 µs | 42.3 (39.1–51.1) | 0.99 M | 1.38 (1.20–1.94) | 76 k |
| 500 µs | 67.2 (66.5–76.9) | 0.90 M | 1.73 (1.39–2.28) | 65 k |

Past 200 µs the waits stop falling while each one lengthens: the mean wait was 63 µs at 200 µs and 140 µs at 500 µs.

`policy.hold: "adaptive"` gives each page its own hold, up to `holdUs`: it doubles from 25 µs when the page comes back within 2 ms of being surrendered and halves when it stays away. A second series compared it with the fixed hold:

| Arm | Independent pipelines (s) | Page waits | Shared writes (s) | Page waits |
| --- | ---: | ---: | ---: | ---: |
| none | 266.4 (202.8–699.5) | 15.0 M | 8.17 (6.86–8.48) | 582 k |
| fixed 200 µs | 42.0 (41.4–53.6) | 983 k | 1.27 (1.07–1.37) | 57 k |
| adaptive, 400 µs ceiling | 58.0 (50.3–61.7) | 797 k | 1.11 (0.90–1.40) | 47 k |
| adaptive, 1,000 µs ceiling | 48.5 (41.0–59.2) | 406 k | 1.25 (1.11–1.43) | 40 k |

The adaptive rule made fewer page waits, but these trials did not establish a speed advantage over a fixed 200 µs: the shared-write times varied across runs, and its pipeline medians were higher. Without a hold the pipelines varied from 86 s to 700 s between runs. The low-level hold default is off; the current compute pool can automatically select a 200 µs hold for compatible direct-RDMA pairs when no policy is supplied ([pool defaults](../../README.md#automatic-placement-across-federated-providers)). The cold Cargo build below benefited from a hold, while XZ showed overlapping times.

An unmodified XZ Utils 5.4.5 binary from the Spark, sent into the guest with its libraries through `run()`'s input, compressed 122 MB of text with its automatic thread count (five threads under its default memory limit) in an 8-vCPU, 4 GiB guest. Peers were named per job. Three runs per arm, rotated, with both hosts at a load of 9–25 from other work; all twelve outputs were identical. [All rows](results/xz-hold.csv)

| Placement and hold | XZ time (s) | Page waits | Mean wait (µs) |
| --- | ---: | ---: | ---: |
| One Spark | 86.6 (80.2–87.1) | | |
| Two Sparks, no hold | 220.9 (217.4–256.6) | 5.1–9.9 M | 29–39 |
| Two Sparks, fixed 200 µs | 222.0 (206.4–230.0) | 1.5–3.8 M | 88–131 |
| Two Sparks, adaptive, 400 µs ceiling | 223.4 (175.7–256.8) | 0.65–2.0 M | 156–185 |

These XZ trials did not show a repeatable speedup from the hold. It cut the number of waits three to five times, and each wait grew by about as much, so the time threads spent blocked stayed near 330 s summed across threads with and without it. One Spark ran XZ 2.6 times faster than two by the recorded medians. The older cluster harness takes it as `PAGER_HOLD_US=200` (and `PAGER_HOLD=adaptive`, `PAGER_POLL_US`) on both hosts; that harness pages through bridge sockets, so it measures the hold without direct RDMA.

## Placement through run()

These runs use the public compute path end to end, from a Mac client. The client imported `unkernel_remote/machine` through Module Federation and called `run()` for the Mac rows. For the Spark rows it called `connect(...).run()` against `scripts/fabric-serve.mjs` on `node-beta` over HTTPS. Two-host rows paired the provider with the peer daemon on `node-alpha`, and every one negotiated RDMA (`rocep1s0f1`, GID 5) with its route check passed. Each job booted a fresh 4-vCPU, 512 MiB guest with the stock 16-CPU kernel and the default page policy (window 2, no compression, no ownership prediction). The two-host guests placed vCPUs 0–1 on `node-beta` and 2–3 on `node-alpha`. Linux scheduled freely, with no pinning. Another agent's four-vCPU distributed Rspack build ran on both Sparks throughout, and its 40-vCPU boot overlapped the third two-host independent row. [All rows](results/run-placement.csv)

- **independent:** `for i in 1 2 3 4; do (seq 1 2000000 | sha256sum) & done; wait`. Each pipeline has its own application data; the processes still share kernel state.
- **shared-write:** four shells each rewrite the same 4 MiB file 40 times with `dd`, then `md5sum` it.

| Workload | Mac M1 Ultra, local guest | Spark, one host | Spark, 2+2 over RDMA | Two hosts vs one |
| --- | ---: | ---: | ---: | ---: |
| independent, exec median (s) | 6.26 | 5.56 | 269.0 (243–356) | 48x |
| shared-write, exec median (s) | 0.44 | 0.43 | 16.7 (5.4–19.6) | 39x |
| boot median (s) | 0.20 | 0.15 | 11.0–11.8 | |

Every run in a workload produced the same output hash in all three places. On two hosts, the independent workload moved a median of 675,158 pages from the primary and 85 GB of page traffic, and accumulated 691 s of summed page wait. Shared writes moved 54,297 pages and 6.7 GB. Unpinned, Linux puts a pipeline's producer and consumer on different hosts, so pipe buffers, page cache and kernel data bounce between Sparks with every write. One host keeps all of that local. This is why the provider places a job on one host whenever it fits, and explains the cost before a two-host guest boots.

With the lab kernel (CPU limit 256) and no CPU count, the same provider gave a one-host job all 20 cores of `node-beta`; Linux reported `0-19`. With `hosts: 2`, it gave 40, split 0–19 and 20–39 over RDMA, and Linux reported `0-39`. Boot took 0.18 s and 25.4 s. The 2,048 MiB guests showed 1,821 and 1,638 MiB of `MemTotal`. The difference from configured RAM includes kernel reservations and about 9–10 MiB of emulator state per present CPU; those reservations are excluded from `MemTotal`.

## Non-RDMA transports

When RDMA is unavailable, `transport.kind: "auto"` falls back to a conventional stream. These loopback measurements on the M1 Ultra (Node 26.12.1) isolate each stack's CPU cost; they do not include a network. A requester sent 2,000 eight-byte page requests, each answered by one 64 KiB page, then streamed 512 MiB in 64 KiB writes. The responder ran in a worker thread. Ranges cover three runs. [All runs](results/transport-loopback.csv) · [Benchmark](../fabric/transport-bench.mjs)

| Transport | Page round trip median (µs) | p99 (µs) | Request-response (MiB/s) | Bulk (MiB/s) |
| --- | ---: | ---: | ---: | ---: |
| TCP, kernel socket | 62–68 | 130–139 | 869–940 | 4,229–4,525 |
| WebSocket (`ws`, unencrypted) | 87–96 | 232–250 | 590–659 | 645–656 |
| TLS 1.2 PSK, socket in Node | 108–113 | 176–183 | 540–562 | 1,038–1,060 |
| TLS 1.2 PSK + pager relay (fallback default) | 164–168 | 262–273 | 365–372 | 443–451 |
| UNIX socket | 77–97 | 217–234 | 591–688 | 695–738 |

The native pager reads a kernel socket, so the TLS fallback relays paging through a UNIX socket. Adding that relay increased the measured page round trip by about 55 µs and reduced bulk throughput to roughly 42% of the TLS socket-only path. These are comparisons of complete stacks, including their copying and scheduling costs; they do not isolate cipher overhead. When both hosts set `encryption: "off"` for a link they trust, negotiation selects authenticated TCP instead. Each host proves the session key with HMAC-SHA256 over a nonce, then the pager reads the TCP socket directly. That path matches the TCP row after one handshake per stream, without confidentiality. TLS remains the fallback unless encryption is explicitly disabled. The later [physical-link page measurements](#direct-rdma-paging) compare both fallbacks on the Sparks.

QUIC was not measured. Neither Homebrew's Node 26.12.1 nor the official Node 26.13.1 build on the Sparks includes `node:quic` or ngtcp2, even with `--experimental-quic`. Using QUIC would require a Node built with QUIC or a native QUIC library. A raw UDP protocol would need its own retransmission, ordering and congestion control to carry the pager's reliable byte stream. On the dedicated link, RDMA already moves those into the NIC. QUIC's distinguishing features, multiplexed streams without head-of-line blocking and connection migration, add little here. The fabric already uses one connection per stream between two fixed addresses.

**Ordering across streams.** Every transport keeps each stream reliable and in order, but none orders one stream against the other: neither two RDMA queue pairs, nor two TCP connections, nor QUIC streams. The fabric does not need that. The primary attaches its pager before it sends the first remote CPU `start`. The secondary attaches its pager before it starts that CPU's worker, so the first page fault follows both attachments. Shutdown sends `stop` on control, then each pager drains and sends `QUIESCED` on paging, and pagers return only after both have quiesced. Counter snapshots from `vm.fabric.stats()` cross control while pages cross paging, so a phase boundary on the secondary can trail the guest by the time the snapshot takes. The receipts record each snapshot's time.

## Guest RAM beyond 4 GiB

The published SMP bundle lowers the kernel to a 32-bit Wasm memory, so one guest stops at 4 GiB. `scripts/build-kernel.sh --numa-memory64` bundles the wasm64 NUMA kernel instead. On the M1 Ultra it booted two vCPUs with 8,192 MiB (MemTotal 8,216,300 kB) and 16,384 MiB (MemTotal 16,461,528 kB).

V8 in Node 26.13.1 on both Sparks rejects any memory64 maximum above 262,144 pages (16 GiB): "maximum memory size (3276800 pages) is larger than implementation limit (262144 pages)" for 200 GiB. `--wasm-max-mem-pages` does not raise it. A shared memory64 of exactly 16 GiB was allocated and touched on a Spark. `machine.capabilities().sharedMemory64LimitMiB` reports this limit for any host. A 200 GiB single guest therefore needs an engine with a larger memory64 limit, or guest physical memory spread over several Wasm memories, which kwemu's TLB cannot address today.

One 16 GiB Linux guest spanned two ASUS GX10 Spark-class systems over RoCE v2, with one vCPU on each host. Linux reported 16,486,100 kB of usable RAM. CPU 1 wrote a 64-bit value on each of sixteen 4 KiB pages. CPU 0 checked and inverted the values, and CPU 1 read them back. On all three passes, guest `/proc/self/pagemap` identified the same physical frames between `0x3f74a7000` and `0x3f74b6000` (about 15.86 GiB). The test touched 128 distinct application bytes in a 64 KiB mapping. A sweep of all usable RAM remains unmeasured. [Probe](../fabric/high-physical.c) · [Spark and Mac results](results/memory64-high-physical.json)

The probe requires guest root to read page frame numbers. Compile it with `cc -std=c11 -O2 -static high-physical.c -o high-physical` on Linux/AArch64. It alternates between CPU 0 and the highest CPU in its affinity mask. A new two-Spark run requires a memory64 kernel supporting 40 online CPUs and 16 GiB, with CPUs 0–19 on the primary and 20–39 on the peer. The archived measurement used the smaller layout above. For a larger working set, `demos/fabric/touch.c` writes and cross-checks one word on each 4 KiB page in a requested number of MiB.

### Multiple shared Wasm memories in Node

With WABT installed, run `node demos/fabric/memory-banks.mjs 256 16`. On Node 26.12.1, two threads instantiated the same module with sixteen shared 16 GiB memories. Wasm selected the memory and offset from a logical byte address. All 16,384 atomic increments on the first and last 64-bit words of every bank matched. The highest tested address was 274,877,906,936. A 200 GiB run used twelve full banks and one 8 GiB bank. These sparse tests exercise address translation and shared atomics. Booting Linux on this layout would also require bank-aware kernel and JIT memory operations, pager ownership, and host buffer access.

### Sparse 200 GiB engine test

Wasmtime 51.0.0 on arm64 macOS reserved one 200 GiB shared memory64. Two Wasm instances used 64-bit atomic loads, stores and additions at byte offsets 0 and 214,748,364,792. The stock wasm64 kernel validated, but its imported `env.memory` declares a maximum of 262,144 pages (16 GiB). The probe raises just that maximum to 3,276,800 pages and successfully instantiates the kernel against the larger memory. All 87 host functions are trap stubs and the probe does not start Linux. Run `uv run --no-project --with wasmtime==51.0.0 demos/fabric/wasmtime-memory64.py build/unkernel-numa-memory64.wasm`; add `--output PATH` to write the verified engine-specific artifact to a new file. [Probe](../fabric/wasmtime-memory64.py) · [Results](results/wasmtime-memory64.json)

On the tested Node build, ordinary typed arrays and worker atomics can address a 200 GiB `SharedArrayBuffer`. The WebAssembly import requires an actual `WebAssembly.Memory`, whose JS API and V8 allocation limits stop at 16 GiB even with `--wasm-max-mem-pages`. Keeping the current JavaScript SDK would require a nonstandard engine build with compatible large memory imports, allocation and bounds checks. Using Wasmtime instead requires a host implementation for Unkernel's suspended task switches and device calls, worker vCPU startup, and a native pager adapter for the shared Wasmtime backing memory. The Linux guest proof above remains at 16 GiB. [Pinned V8 declaration limits](https://github.com/nodejs/node/blob/v26.13.1/deps/v8/src/wasm/wasm-limits.h) · [Pinned V8 allocation limits](https://github.com/nodejs/node/blob/v26.13.1/deps/v8/src/wasm/wasm-engine.cc) · [Unkernel CPU host](../../third_party/unkernel/js/core/cpu.ts) · [Fabric pager](../../native/pager.cc)

## TinyCC inside the distributed guest

Seven fresh boots ran the same AArch64 TinyCC 0.9.27 executable in a 768 MiB guest, with two vCPUs on each Spark. Its SHA-256 was `febe3accc82fdb3ba19100e923bea4159d13d2c30b5cede669aafcecf37079f1`. Both the control stream and the LZ4-compressed paging stream used RDMA. Each build launched four unpinned compiler processes concurrently, each compiling a different 256-function C translation unit. The guest verified the four object hashes against separate native AArch64 compilations with the same executable and sources. All 168 objects matched over six builds per boot. Build time includes the guest shell, compilation, waiting for the four jobs and hashing their outputs. [Workload](compiler-learning.mjs) · [Per-phase timings, hashes and counters](results/compiler-learning.csv)

| Run, in execution order | Boot (s) | Setup (s) | Six builds (s) | Build-phase payload, both ways (GiB) | Audited next-page correct / evaluated | Audited ownership correct / evaluated |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Initial contextual model | 74.523 | 54.791 | 60.923 | 0.432 | Unreported | — |
| Revised contextual model | 69.191 | 66.647 | 59.937 | 0.445 | 0 / 0 | — |
| Ownership enabled A | 63.031 | 81.146 | 38.917 | 0.248 | 1,934 / 6,679 (29.0%) | 3,315 / 5,056 (65.6%) |
| Ownership control A | 66.324 | 25.760 | 52.355 | 0.330 | 1,342 / 5,289 (25.4%) | 0 / 0 |
| Ownership enabled, 50 µs polling | 41.174 | 51.167 | 42.492 | 0.328 | 1,441 / 5,224 (27.6%) | 2,815 / 4,387 (64.2%) |
| Ownership control B | 80.621 | 93.052 | 47.013 | 0.385 | 2,466 / 8,058 (30.6%) | 0 / 0 |
| Ownership enabled B | 76.262 | 102.100 | 86.306 | 0.637 | 2,625 / 9,313 (28.2%) | 4,367 / 6,684 (65.3%) |

The first two runs issued zero speculative page reads. The revised model recorded 188,618 observations and made zero next-page evaluations. The last five runs used the same pager build. The ownership model can request exclusive access when a read is likely to be followed by a write. It periodically withholds that request to check whether a write actually follows. The audit columns combine the two role snapshots over the whole session. In pair A, enabling ownership reduced six-build time by 25.7%. In the reverse-order pair B, enabling ownership increased it by 83.6%. The 50 µs paging-bridge poll ran once. Build placement was unpinned, setup times ranged from 25.8 to 102.1 seconds, and the six builds in a session shared one boot. These runs establish correctness and audit precision under the observed load. They leave the causal effect on compiler speed unresolved.

The CSV records exact primary counter deltas at boot, setup and each build boundary. Secondary phase deltas use the latest telemetry timestamp at or before each primary checkpoint, with observed offsets of 25–1,988 ms. The primary role snapshot precedes shutdown. The secondary snapshot follows shutdown and supplies the reciprocal final primary transfer totals. Both endpoints reported matching send/receive byte counts on all 14 RDMA bridges. The paging stream includes protocol framing in addition to the page payload. The control bridge logged byte counts without endpoint labels, so its two rows are ordered by bytes sent.

## Preparing the Rspack guest build disk

Run the disk preparer on AArch64 Ubuntu. It creates a 20 GiB sparse ext4 image containing a one-commit bare Rspack mirror at `07c8868736de8abeb1706f99b1ad2f2ce4d893e7`, the GNU compiler and linker, the matching system libraries, the installed AArch64 Rust nightly and the locked Cargo crate cache. Provisioning needs network access to GitHub and the Cargo registry. The guest clones the mirror into `/work/rspack` and runs Cargo offline. No Rspack compilation takes place on the preparation host. [Disk preparer](prepare-rspack-disk.py) · [Guest build workload](rspack-learning.mjs)

Install the host prerequisites once, then run the preparer as an ordinary user in the lab checkout.

```sh
sudo apt-get install build-essential git make cmake pkg-config libssl-dev perl bash coreutils dash tar e2fsprogs ca-certificates
rustup toolchain install nightly-2026-11-13 --profile minimal
python3 demos/cluster/prepare-rspack-disk.py ./rspack-build.img
```

The script checks the installed `rustc` build and target. Use `--toolchain /path/to/nightly-2026-11-13-aarch64-unknown-linux-gnu` for a custom installation. The host stages dependencies with a temporary home, and only the pinned mirror, public dependency data and build tools enter the image. A read-only filesystem check precedes publication to a new output path. Use `--size-gib` to change logical capacity. Temporary staging uses the output directory’s filesystem.

Pass the image path as `PAGER_RSPACK_DISK` to the primary cluster workload. Its chroot uses `PATH=/toolchain/bin:/usr/bin:/bin`, `HOME=/home`, `CARGO_HOME=/cargo` and `CARGO_NET_OFFLINE=true`. An interactive login shell inside the mounted image gets the same settings from `/etc/profile`.

### Rspack CSS lexer on two Sparks

A single 2.5 GiB Linux guest ran two vCPUs on each Spark with direct RDMA for paging and control. The first in-guest Git clone and checkout took 573.0 seconds. The logistic run reused that checkout, started with empty model weights, booted in 68.28 seconds, and ran the AArch64 Rust compiler with two Cargo jobs. Guest scheduler samples placed `rustc` threads on all four vCPUs.

Cargo compiled all five targets for `css-module-lexer` in 27m 17s. The guest hashed the Cargo-reported library to `f2acb9ca257ef0a20d26d62bfb7fc5b414b13c08755b67b2baa32a49e7008174`. The earlier run reported 21m 38s but its verifier looked in the wrong directory. The logistic run took 26.1% longer by Cargo's clock. JIT, instrumentation, scheduling and cache state differed, so these timings do not isolate the cost of the predictor.

At the transition to the full `rspack` crate, the two pagers had observed 3,810,978 page events and trained on 1,650,422 ownership outcomes. Predictions were scored before updating. Their combined mean Brier score was 0.1376, and 27,080 of 35,702 held-back high-confidence ownership requests correctly predicted a write (75.85%). These counts come from samples within 1.7 seconds of the phase boundary. The primary had persisted the current model 116 times in one database. The CSV ends at the CSS artifact verification. [Per-minute and phase counters](results/rspack-learning.csv)

After retiring the competing models, two fresh two-vCPU guests booted across the Sparks on RDMA with logistic ownership enabled, sequential prefetch disabled and a single SQLite file on the primary. The first boot saved 7,872 primary and 11,758 secondary training outcomes. The next guest restored those counts, verified all 91 primary weights bit for bit at attach, and advanced the counts to 22,511 and 27,558. Each new snapshot contained zero successor entries. A separate upgrade test on each Spark loaded an actual combined-format snapshot from the previous pager, verified both roles' weights exactly, and continued training through two process restarts.

### Building the same library in three placements

All three placements compiled Rspack's CSS lexer and its four dependencies from an empty Cargo target, offline with two Cargo jobs. They produced the same library SHA-256, `f2acb9ca257ef0a20d26d62bfb7fc5b414b13c08755b67b2baa32a49e7008174`. The timers below are Cargo's and exclude boot, clone, and hash verification.

| Placement | Cargo time |
| --- | ---: |
| Native AArch64 on the primary Spark, three clean builds | 0.92, 0.95, 0.94 s |
| Unkernel guest on the primary Spark | 37.69 s |
| Unkernel guest split across the Sparks | 1,637 s |

The native control ran as the ordinary host user inside a private mount and network namespace with the guest's toolchain, filesystem paths and build flags. Native and single-host guest processes were restricted to host cores 0–3. The single-host guest used the same kernel digest (`195e72844159df1d4db550bf89bcc584bd6d0f38ce2c175089388c71e731757b`), JIT, four vCPUs and 2,560 MiB as the distributed guest, with its own ext4 build disk. The two-Spark guest used two vCPUs on each host, NUMA and coherent RDMA paging. The single-host guest finished this build 43.4 times faster than the distributed guest. The runs had different disk and paging paths, physical core placement and background load. This comparison measures the whole placement choice. It does not isolate RDMA latency or establish the ratio for a full Rspack build.

With all 20 host cores available, no host affinity override, and Cargo selecting its own parallelism, single-host guest Cargo times were 8.83, 8.76 and 8.91 seconds. Each run booted a fresh guest and built five targets from an empty target directory. All three hashes matched the table. A separate run through the public federated `machine.boot()` API reported CPUs 0–19 online and completed in 8.76 seconds with the same hash. The 4.27× difference relative to the 37.69-second control combines core selection, vCPU count and Cargo job scheduling.

Three interleaved rounds tested the updated AArch64 emulator on the same Spark and workload. Each trial booted a new 20-vCPU NUMA/locality guest, removed the previous Cargo target inside its dedicated test disk and hashed the resulting library. All nine hashes matched. Cargo reported 8.80, 8.90 and 8.93 s with the released SDK and original kernel. With the SDK and kernel built from upstream `c17c6b7`, with the Fabric CPU limit from the kernel configuration, it reported 8.81, 8.69 and 8.50 s. With JIT chaining disabled on that build it reported 8.66, 8.73 and 8.79 s. The median moved from 8.90 to 8.69 seconds. The small sample and overlapping times leave the independent effect of JIT chaining unresolved. Three fresh boots of the final NUMA/locality bundle produced the same library in 9.03, 8.64 and 8.67 seconds. Linux reported CPUs 0–19 in each boot.

To use single-host placement, build a Node remote with a kernel supporting the host's vCPU count, then run the following with a prepared disk that is idle. The command runs the full Rust workload by default. Set `PAGER_RSPACK_PREFLIGHT=1` for the lexer alone. Cargo chooses its job count unless the caller explicitly supplies `CARGO_BUILD_JOBS`.

```sh
node demos/cluster/rspack-local.mjs dist/node/mf-manifest.json /path/to/rspack-build.img
```

To build across two providers, use the [two-host launcher](#running-a-two-host-comparison) with a working wired link spec and add the following fields. The build disk belongs to the primary and must be idle. An existing checkout of the pinned revision can be reused when its host UID differs from guest root.

```json
{
  "phases": ["rspack"],
  "cpus": 40,
  "primaryCpus": 20,
  "memoryMiB": 3840,
  "policy": { "predictor": "off", "compression": "off", "holdUs": 200 },
  "primary": { "rspackDisk": "/path/to/rspack-build.img" }
}
```

The preflight builds the CSS lexer and its dependencies and hashes the library named by Cargo. The example builds the full `rspack` crate. Set the launcher's `--timeout` to cover the build. Set `rspackPreflight: true` for a lexer-only run at the same CPU count. Cargo chooses its own parallelism. The boot receipt records the negotiated paging transport and JIT state. In a separate four-vCPU trial, direct RDMA compiled one Rspack source file 1.60× and 1.66× faster than bridged RDMA in alternating pairs. [Identical artifacts, timings and page waits](results/two-spark-direct-comparison.json)

The 40-vCPU guest booted in 4.92 s with 3,840 MiB of configured RAM. It resumed the full Rspack build on its existing disk using direct RDMA and automatic Cargo parallelism. After 69 s of the full build, Cargo had reused 274 artifacts and built 20 more. Linux had scheduled compiler tasks on both Sparks. This measures a warm build resumption. [Boot, model transfer and Cargo measurements](results/rspack-40-core-resume.json)

The resumed 16 GiB guest completed the full Rspack library in 30 min 18 s, reusing 539 Cargo artifacts and building 26. The two pagers sent 3.41 TB and recorded 84.85 million waits averaging 71.5 µs. The online ownership model requested 10.48 million early grants. Of 3,441,977 audited high-confidence reads, 85.23% subsequently wrote. Its pre-update Brier score was 0.1686 over 33.36 million resolved outcomes. This full build had no matched demand-only timing. [Verified library and per-host measurements](results/rspack-40-core-full-build.json)

Seven fresh boots on the same 40-vCPU, 16 GiB kernel compared the persisted ownership model on a smaller cold build. All five library hashes matched in every run. The final disabled/enabled/disabled sequence took 49.76/46.47/49.19 s. Acting on predictions in that middle run cut time by 6.1% and demand waits by 12.8% against the average of its two controls. Across the entire sequence, median times were 49.47 s fully disabled (two runs), 64.30 s learning without early grants (two), and 63.03 s with early grants (three). The model correctly anticipated writes on 83.70% of audited high-confidence decisions in the three enabled runs. Online training and variable host load limit comparisons across run order. [Ownership policy trials](results/rspack-memory64-ownership.json)

A follow-up used eight fresh guests in four randomized pairs, with each policy running first twice. The continuously trained ownership model cut median paired session time by 11.5% and cold Cargo time by 20.5%. All four Cargo pairs improved. Boot time changed by less than 1%. Forty parallel SHA readers took 19.5% longer by the same paired measure. Their audited write precision was 90.01% (40,416/44,904), higher than Cargo’s 83.08% (218,709/263,247). The reader runs still sent more page data and waited longer on the grants they needed. Prediction accuracy alone cannot choose the fastest action. These comparisons used the original 16 GiB NUMA kernel with residency and read-ahead disabled and the same unmodified software in both arms. [Randomized pairs, workload timings, model hashes and counters](results/ownership-40-core-balanced.json)

The revised cost-aware ownership policy ran in a second preregistered comparison of eight fresh guests. The model kept learning across enabled runs. Every disabled run left its checksum and training counts unchanged. The primary outcome was whole-session elapsed time from starting the launcher to both hosts exiting. A ratio below one means enabling the model saved time. All build artifacts and command outputs matched. [Preregistered order, individual timings, host load, checksums and learning counters](results/ownership-cost-audit-40-core-balanced.json)

| Outcome | Median paired time with model / without | Result across four pairs |
| --- | ---: | --- |
| Whole session | 0.873 | Faster in all four |
| Cold Cargo, five libraries | 0.752 | Faster in all four |
| Boot | 0.983 | Faster in three |
| 40 SHA readers | 1.146 | Two within 2%, two slower by over 30% |
| GNU sort | 1.267 | Slower in all four |

Across the four trained runs the latency estimate vetoed 75,998 early requests. The pager sampled 376,116 of the remaining 1,504,464 qualifying reads. Of 374,304 resolved audits, 85.65% wrote. The 316,832 timed upgrades averaged 28.55 µs. Cargo’s median wait count fell from 3.19 million to 2.01 million even as its mean wait rose from 50.38 to 63.64 µs. The model helped Cargo by avoiding waits. This trial compared the complete revised policy with fully disabled ownership. It does not isolate the effect of changing the audit sampler or enabling the latency veto.

A separate off/on/on/off trial measured residency-aware Linux scheduling with the ownership model disabled and one memory64 kernel held constant. Median cold build time fell from 56.88 to 34.32 s and payload from 83.20 to 26.49 GB. Median time for 40 concurrent hash readers fell from 3.14 to 2.46 s. Both workloads improved in both paired comparisons. [Residency placement trials](results/rspack-memory64-residency.json)

The same 16 GiB kernel also ran on one Spark using all 20 physical cores. Each row compares the elapsed time from one local run with the median of three split runs using the stock pager. Guest outputs matched. The five-library build and the readers were faster on one machine even though the split guest had twice as many cores. [Single-host control and three counterbalanced RDMA trials](results/native-wire-40-core-general.json)

| Workload | One Spark, 20 cores | Two Sparks, 20 + 20 cores |
| --- | ---: | ---: |
| Boot | 0.734 s | 3.125 s |
| Cold Cargo | 9.569 s | 27.752 s |
| 40 parallel SHA readers | 0.920 s | 2.120 s |
| GNU sort | 0.605 s | 1.179 s |

Receiving page data in place and sending directly from a protected page both slowed the readers in every block. Isolating frequently written kernel globals on another page also slowed Cargo and the readers in both matched pairs. The stock pager and kernel layout remain the defaults. [Native transfer trials](results/native-wire-40-core-general.json) · [Kernel layout trials](results/kernel-alignment-40-core-general.json)



On two Sparks with two vCPUs each, a fixed 200 µs hold reduced the median cold Cargo phase from 366.4 s to 157.2 s. Both guest builds with the hold finished faster than either control. Median compressed page payload fell from 71.66 GB to 23.52 GB, and observed page waits fell from 11.47 million to 2.94 million. All five libraries matched byte for byte in four fresh guests. Each arm used direct RDMA, flat guest memory, JIT, LZ4 and automatic Cargo parallelism. [Four-run ownership-hold comparison](results/rspack-direct-hold.json)

Keeping that hold, raw pages gave the fastest build on this RDMA link. Fabric's managed providers accept `policy.compression: "off"` to request raw paging explicitly. Median Cargo times across two cold runs per encoder were 57.8 s for raw, 117.0 s for Linux LZ4 at acceleration 8, and 157.2 s for stock LZ4. Median payloads were 60.03, 19.80 and 23.52 GB respectively. These totals include changes in how many pages the workload handed off. Stock LZ4 ran first, followed by raw, acceleration 8, acceleration 8 and raw. All five libraries matched in every run. The acceleration-8 trial changed the encoder only and used the stock decoder and frame format. [Codec trials](results/rspack-direct-compression.json) · [Trial encoder](https://github.com/ScriptedAlchemy/unkernel-runner-lab/commit/f5f94dc019041a0577bd8533c4fd8fe579b99999)

#### Ten vCPUs from each Spark

One Linux guest ran on both Sparks with CPUs 0–9 supplied by the primary and 10–19 by its peer. Two pairs of fresh guests ran in opposite orders, using the same kernel, 2,560 MiB of flat memory, direct RDMA, raw pages and a 200 µs hold. Linux scheduled all work freely. [Guest CPU samples, all checksums and transport receipts](results/rspack-two-spark-cpu-scaling.json)

| Median across both boots | 2+2 vCPUs | 10+10 vCPUs | 20 vCPUs on one Spark |
| --- | ---: | ---: | ---: |
| Cold Cargo build, five libraries | 57.24 s | 60.08 s | 8.70 s |
| Cargo page payload across hosts | 65.45 GB | 111.37 GB | 0 GB |
| 20 concurrent SHA-256 readers of one 16 MiB file | 5.79 s | 2.56 s | 0.47 s |

The wider distributed guest finished the parallel hash workload 2.26× faster. The compiler appeared on 19 distinct vCPUs in each 10+10 run, but this small dependency graph took about 5% longer and transferred 70% more data. Two additional fresh runs of the same 20-vCPU guest on the primary Spark eliminated remote page traffic. They completed Cargo 6.90× faster and the hash workload 5.48× faster than the 10+10 layout. All six builds and 120 reader outputs matched their references. [Single-Spark comparison](results/rspack-one-versus-two-sparks.json)

On a kernel that publishes page residency, both Sparks can keep their vCPUs online while Linux favors idle CPUs near a waking task's memory. Four fresh 10+10 boots exposed two NUMA nodes on that same kernel. Enabling residency placement cut the cold Cargo phase from 54.10 to 23.11 s and from 67.32 to 40.38 s in reverse order. The two enabled runs redirected 350 and 404 wakeups during compilation and sent 32.38 and 71.46 GB of page payload. The controls recorded zero redirects and sent 101.17 and 136.25 GB. All five library digests agreed. The read-only hash control took 1.15–1.26 s with NUMA alone and 1.18–1.27 s with residency placement. The two-host launcher uses `numa: true, residencyAffinity: true`; through the managed provider request `policy.placement: "residency"`. [10+10 placement trials](results/rspack-two-spark-residency.json)

In a sample 4 h 20 min into the separate distributed full-crate compilation, the two roles together sent 19,638,652 pages, or 1.287 TB at 64 KiB per page. CPU LZ4 and the raw-page fallback reduced that to 213.818 GB of page payload, a ratio of 6.02 to one. This counts sent bytes in each direction once and excludes framing. The native pagers recorded 34,679,253 completed demand-to-grant intervals averaging 1.146 ms. Waits on different pages and hosts overlap. A page can move repeatedly, so logical volume is distinct from the application's working-set size.

The public two-host `machine.run` also booted the rebuilt NUMA/locality kernel with both `cpus` and `primaryCpus` omitted. Each Spark offered 20 cores. Linux reported `0-39` online and `nproc` returned 40. Fabric reported 0–19 on the primary and 20–39 on the secondary, with distinct RDMA control and paging receipts. On this single 2,048 MiB run with guest JIT and CPU LZ4, boot took 43.645 s and the topology command took 2.037 s. The separate four-vCPU Rspack build was still running during this measurement. [Guest output, placement and RDMA receipts](results/automatic-core-placement.jsonl)

### Scheduling from page residency

Build the experimental kernel with `scripts/build-kernel.sh --numa-residency`, then set `UNKERNEL_KERNEL_FILE=build/unkernel-numa-residency.wasm` when building the Federation remote. Build the native pager on each Spark. Pass `numa: true, residencyAffinity: true` in the primary's `fabric` options. Set `cpus: 40` and `primaryCpus: 20` to request the full two-Spark layout. Read `/proc/kwmove` inside the guest for the number of nonzero residency samples and scheduler redirections.

The primary pager samples exclusive page ownership every two seconds. It filters out untouched primary pages and gives shared regions no vote. At a slice boundary, the emulator looks up distinct 64 KiB regions referenced by the task's stack, thread-local storage and callee-saved registers using its existing data translations. The Linux scheduler uses the resulting decaying score to prefer an eligible idle CPU on the indicated NUMA node. The score leaves the task's affinity mask intact. The wasm32 table covers up to 4 GiB. For two-host memory64 guests, build with `--numa-residency-memory64` and use `build/unkernel-numa-residency-memory64.wasm` on both hosts. With fixed residency enabled, Linux allocates two bytes per 64 KiB of configured RAM. The pager can therefore identify the owner of a page anywhere in the guest. The current Node engine and the linked kernel still constrain the size of an individual Wasm memory.

One distributed Linux guest compiled Rspack's `css-module-lexer` and four dependencies from a fresh Cargo target. Linux exposed CPUs 0–19 on the primary and 20–39 on the secondary. Cargo chose its job count and Linux chose each task's CPU. Samples of `rustc` showed execution on both Sparks. All runs used JIT, wired RDMA and LZ4 with raw fallback. Page prediction and ownership learning were disabled throughout. Every run produced the same SHA-256. [Run records and per-host receipts](results/rspack-residency-affinity.json)

| Kernel / placement policy | Boot (s) | Cargo | Page payload both ways (GB) | Grant waits (millions) | Mean demand to grant (µs) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Previous NUMA kernel | 43.8 | 18m27s | 33.48 | 7.77 | 490 |
| Residency kernel, affinity on | 48.7 | 4m44s | 5.97 | 1.62 | 398 |
| Same kernel, affinity off | 44.2 | 27m17s | 56.98 | 12.09 | 538 |
| Same kernel, affinity on again | 55.8 | 4m33s | 5.67 | 1.59 | 406 |
| Same kernel and affinity, optimized RDMA path | 19.6 | 7m33s | 17.74 | 4.48 | 394 |

The enabled runs made 121 and 270 residency-based scheduling choices during compilation. The disabled run made zero. The first three residency-kernel comparisons used the same pager and bridge build. The optimized RDMA build booted 60–65% faster than the two earlier affinity runs but took 59–66% longer in Cargo. Mean grant time improved slightly while the number of waits increased about 2.8-fold. The hosts ran concurrent work, so one run cannot establish which change caused the different access pattern. The 20-vCPU single-Spark guest took 8.83 seconds on the same package. This small build still benefits most from staying within one host's memory.

### Cost-based wake-up placement

A pool or named provider can compare scheduler decisions with `policy: { placement: "shadow" }`. Build the guest with `scripts/build-kernel.sh --fabric-group` and use it on every member. Each eligible wake returns Linux's original CPU. `result.fabric.placement.kwmove` counts all priced comparisons (`shadow_decisions`) and how often Fabric proposed another CPU (`shadow_proposed_moves`). The `shadow` field reports the subset with a later unambiguous residency sample, including the Linux, recommended and subsequently observed CPU for the last disagreement. Linux can migrate a task between the wake and the sample. This mode reads the calibration for the matching guest shape and leaves its saved outcomes intact. Guest counters in `/proc/kwmove` cover the Linux boot lifetime. The host starts a fresh comparison window on snapshot resume. The policy uses the wasm32 learned-placement layout, up to 4 GiB.

For a local differential with identical synthetic page owners and waits, run `node demos/fabric/placement-capacity.mjs <kernel.wasm> 3 shadow`, then repeat with `learned`. Append `--restore` to the shadow command to check that a running guest resumes with fresh comparisons. To run over local federated peers with real page ownership and waits, set `PLACEMENT=shadow` when invoking `demos/fabric/placement-local.mjs`. A four-vCPU public provider run priced 93 wakes and proposed 10 moves. The guest recorded zero policy and residency redirects. [Local, restored and public-provider trials](results/placement-shadow-local.json)

The residency kernel moves a waking task toward the member that holds most of its memory. A member is one host of the guest: the primary or one leaf of a member group. `placement: "learned"` replaces the fixed threshold with prices. This option is experimental; the sections below describe its mechanism, and the [physical-host comparisons](#linux-shadow-and-active-placement-on-the-same-two-sparks) report its measured effects. It needs `numa: true`, `residencyAffinity: true`, and a kernel that exports `kw_fabric_policy`, `kw_fabric_decisions` and `kw_fabric_members` (`scripts/build-kernel.sh --fabric-group` or `--numa-residency`). With residency affinity enabled but learned placement omitted, the same kernel applies the fixed threshold.

#### Topology

The guest gives each member a NUMA node, starting with the primary at node 0. Each member needs an admitted vCPU and at least one free 16 MiB Linux memory section. The kernel divides the contiguous usable sections after reserving its image, SMP initialization flag and initrd. Each node receives enough sections for its assigned secondary CPU emulator states before the remaining sections are shared. The bundle records the reservation sizes so admission can check the proposed grants. The primary passes `kw.numa_split_cpu=<first leaf CPU>` and, for a group, `kw.fabric_members=<first CPU of each leaf>`. Older kernels with eight compiled nodes retain that limit. The runtime layout sizes policy tables and outcome rings for the members actually present.

A kernel without `kw_fabric_members` ignores the member map and puts every leaf on node 1. Such a kernel still runs the fixed threshold for two members. It cannot run learned placement, and it cannot run residency affinity for a group.

Guest RAM, present vCPUs and their possible NUMA nodes are declared at boot. A marked CPU-online kernel can leave named CPU slots offline until another provider registers. Linux then brings up the reserved CPUs in the running guest. The three-provider admission trial verified the guest PID, boot ID, resident process state and a shared counter across the change. [Trial receipt](results/provider-hot-add.json)

Three successive local Unix-domain guest boots shared one SQLite model file. Boot one had three members and recorded six placement outcomes. Boot two used two members, restored the pair calibration, discarded the old native page histories, and recorded a seventh outcome. Boot three kept the two-member layout and restored both models. To repeat, set `PLACEMENT_MODEL` to the same file for three invocations of `demos/fabric/placement-local.mjs` with member counts 3, 2 and 2. [Guest counters and checkpoint restores](results/placement-layout-restart.json)

#### Owner table

Every two seconds the primary writes one 16-bit owner per 64 KiB guest region. 0 means no exclusive owner, 1 means the primary, and `2 + i` means leaf `i`. The guest must be 4 GiB or less. The primary's pager says whether the primary or its peer owns a region exclusively. With two members the peer is owner 2. With a group the primary asks the group directory which leaf owns each region (`peer.regionOwners()`). A region that the pager gives to the peer and that the directory gives to no single leaf is written as 0.

One directory scan runs at a time, and a tick that finds a scan pending skips. A directory table is used for at most 3 ticks after its scan began. After that the primary writes an all-zero table, so Linux places alone, until a fresh valid table arrives. The primary rejects a table of the wrong length or with a leaf id that does not exist. A leaf that owns nothing may be absent. A scan that completes after the guest stops, or under another membership layout, is discarded. `vm.fabric.placement.stats().owners` counts `tables`, `stale`, `discarded`, `skipped`, `rejected` and `failed`.

#### Prices

Each task keeps a decaying count per member of sampled regions that the member owns. A writable region counts twice. The kernel prices a wake-up when Linux chose a CPU on member H and some other member T has an allowed, active, idle CPU. Affinity masks and pinned tasks are obeyed as before. Each price is an integer number of microseconds.

```text
stay    = sum over m ≠ H of score[m] × fault_weight / 256 × wait_us[m][H] + rq_weight × runnable tasks on the chosen CPU
move(T) = migrate_cost + sum over m ≠ T of score[m] × fault_weight / 256 × wait_us[m][T] + hysteresis
```

The kernel prices the T with the lowest `move(T)`. The task moves there when `stay > move(T) + margin`. Unlike the two-member model of the previous round, `move(T)` counts the memory that a move leaves behind on H. With all of a task's memory on one other member the two models give the same decision. The tests check this on 20,000 random two-member wake-ups.

| Input | Source | Default |
| --- | --- | --- |
| `score[m]` | The task's decaying count of sampled regions that member `m` owns exclusively. | |
| `wait_us[m][f]` | Mean demand-to-grant time of member `f`'s pager since the previous two-second tick. It prices data on member `m` when member `f` faults. | 0 until measured |
| `fault_weight` | Page waits expected per unit of score, in 1/256. | 256 |
| `migrate_cost` | Cost of starting the task on another member: three page waits at 400 µs for the kernel state that follows it. | 1,200 µs |
| `margin` | How much more staying must cost. | 300 µs |
| `rq_weight` | Delay behind each task that is runnable on the chosen CPU: Linux's 0.7 ms base slice. | 700 µs |
| `dwell_jiffies` | Time after a move during which `hysteresis` applies. The default is one residency sampling period at the guest's 100 Hz tick. | 200 |

The defaults are uncalibrated. At a 400 µs page wait they move a task at a score of 4 when all of its memory is on one other member, as the fixed rule does.

A missing input keeps Linux's choice. The kernel does not price a wake-up whose `stay` has no term with both a score and a measured wait. Page latency alone never moves a task. A member that holds some of the task's memory but has no measured wait adds nothing to `stay` and rules out every T it would price. `hysteresis` is larger than any `stay` price, so a task that moved within the dwell is held. A move is a preference among the allowed CPUs, and the next wake-up prices the task again.

The fixed threshold moves a task to the member with the highest count once that count exceeds the count of H by 4.

#### Measured waits

Each member's pager reports its own fault waits. The primary reads its pager every tick and asks the other members for their counters over the control stream. A group returns one set of counters per leaf. A member's mean wait prices data on every other member, because a pager does not record which member held the page. `wait_us[m][f]` is therefore measured per faulting member `f`, not per pair. A member that has not waited yet leaves its column 0, and the primary never copies another member's value into it.

| Layout | Measured directions |
| --- | --- |
| Two members | Primary faults on leaf data (primary's pager). Leaf faults on primary data (the leaf's pager). |
| Group | Each member's faults on data held by any other member, from that member's pager. In a group the primary's pager sees the directory as one peer, so its waits cover all leaves together. |

#### Calibration by pair and stratum

The kernel assigns each priced wake-up to one of 48 strata. A stratum combines three things: the sign and size of `stay − move(T) − margin` without the dwell penalty (below 64 µs, then from 64, 256, 1,024, 4,096 and 16,384 µs), whether the chosen CPU has runnable tasks, and whether the task moved within the dwell. One decision in 32 takes the opposite action, so each stratum collects outcomes of both actions.

At the task's next residency sample the kernel logs H, T, the stratum, the action, whether the action was explored, and an outcome bit. Each member's CPUs write only that member's log. The bit says whether the member the task then ran on held the largest share of its sampled memory. This label is a proxy for locality. It does not measure the time the task waited for pages, and a task that stayed and pulled its memory over also scores as good. A sample with no exclusive owner, or with a tie for the largest share, is not logged. The primary skips a record whose task has since left the member that the decision chose.

Every two seconds the primary reads the logs and updates decayed counts of good and total outcomes per (H, T) pair, stratum and action. Counts decay by 0.1% per tick. The primary overrides the prices for a pair and stratum only when both actions have at least 20 outcomes there and the 95% Wilson intervals of the two rates do not overlap. The action with the higher rate then applies, including inside the dwell. The override lapses when the evidence fades.

Accept or reject the policy by wall time and page wait on hardware. The outcome label cannot show a speedup.

#### Reports and state

`vm.fabric.placement.stats()` reports the logged outcomes, the member identities, the mean wait of each member's faults (`waitUs[f]`, 0 when unknown), the coefficients and the owner-table counters. `vm.fabric.placement.strata()` lists each pair and stratum that has outcomes, with greedy and explored counts per action and the override. `/proc/kwmove` reports `policy_decisions`, `policy_redirects`, `policy_explored`, `policy_hysteresis` and `moved_to_<member>` for each member. `moved_to` counts moves by the fixed threshold and by the prices. `policy_hysteresis` counts decisions that the prices favoured and the dwell held.

Each member's identity is its host name from the members data that the hosts exchange at boot. The hosts negotiate no better stable id. When two members share a host name, the later ones get `#2`, `#3` in member order.

With `fabric.modelPath` the counts and coefficients are saved in the page model's row as state version 3. Version 3 keys each pair by its two member identities, not by index. On the next boot, pairs whose members are both present move to the members' current indices. Pairs with an absent member are kept, unused, and come back when that member does. A new member starts with empty counts. A version 2 row held one table for both directions of two hosts. With two members it seeds both directions, and with more members only its coefficients are restored. A version 1 row opens with empty counts. The page model file requires `ownership: "logistic"` on every host. The page waits are measured again on every boot.

`node demos/fabric/placement-local.mjs <kernel.wasm> [members] [seconds]` boots a guest over local unix endpoints with learned placement and prints the nodes, the command line, `/proc/kwmove` and the placement statistics. All members run on one machine, so its page waits are local and say nothing about speed.

#### Run the four arms

Run `scripts/fabric-launch.mjs` once per arm with the same kernel, transport and commands. Each arm adds these fields to the trial spec:

| Arm | Trial spec fields |
| --- | --- |
| Linux only | `"numa": true, "residencyAffinity": false` |
| Fixed locality | `"numa": true, "residencyAffinity": true` |
| Cost-based, cold | `"numa": true, "residencyAffinity": true, "placement": "learned"`, and a new `modelPath` |
| Cost-based, restored | The same fields as the cold arm, with the `modelPath` file that the cold arm wrote |

The cost-based arms use this form:

```json
{ "numa": true, "residencyAffinity": true, "placement": "learned",
  "policy": { "predictor": "off", "compression": "lz4", "ownership": "logistic" },
  "primary": { "modelPath": "/private/directory/placement.model" },
  "phases": [], "commands": ["nproc", "cd /tmp/build && ./threads"] }
```

Keep `policy` identical across the four arms, because `ownership: "logistic"` changes paging by itself. Each string in `commands` runs in the guest as one timed phase. The result line of a phase carries the command's wall time, a SHA-256 of its output, both hosts' pager counters and the `/proc/kwmove` counters. In the cost-based arms the line also carries the placement statistics, the waits per member and the strata table. Compare `commandMs`, `waited` and `waitNs` across arms.

### Interrupt and profiler page placement

The residency kernel aligns the profiler header and separates the two hosts' interrupt words at 64 KiB page boundaries. The Node wake relay checks for pending interrupts before waking local vCPUs. In the first control the secondary recorded 1,108,340 compiler-phase faults on the page containing the disabled profiler header, Linux tick counter and locks. In both retained runs the profiler header dropped out of the five hottest pages. The guest exported all 40 IRQ word addresses, confirming that the two hosts polled disjoint pages.

Each row is a fresh boot and clean build of the same Rspack package and four dependencies described above, in trial order. The two controls used the same kernel digest and original relay from `f116b91`. All runs used the same RDMA bridge, a 2,560 MiB guest, automatic Cargo parallelism, and the same Rust toolchain. Each produced the same library hash and matching control and paging byte counts at both endpoints. Compiler wall time runs from the host's Cargo launch through process completion. Payload and grant counters cover the compile phase on both hosts. [Per-run measurements and transport receipts](results/rspack-irq-locality.json)

| Kernel and relay | Boot (s) | Compiler wall (s) | Page payload (GB) | Grant waits | Mean grant (µs) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original control | 27.0 | 214.4 | 5.20 | 1,409,612 | 301 |
| Isolated IRQ and profiler pages | 11.9 | 193.1 | 8.59 | 2,023,950 | 476 |
| Same change, repeat | 15.1 | 176.9 | 6.07 | 1,393,311 | 356 |
| Experimental per-CPU offset move | 17.0 | 334.9 | 11.78 | 2,690,246 | 402 |
| Original control, repeat | 22.8 | 199.0 | 5.22 | 1,381,868 | 345 |
| Isolated pages with the original wake relay | 24.4 | 202.4 | 6.62 | 1,713,766 | 450 |

Across the two runs of each configuration, the retained changes reduced mean boot time by 46% and mean compiler wall time by 10.5%. Mean page payload increased from 5.21 to 7.33 GB. Across all grant waits, the mean rose from 322 to 427 µs. With the original wake relay the isolated pages alone took 202.4 seconds to compile and still transferred 6.62 GB. The hosts carried other workloads, and Linux placed compiler threads differently across runs. Moving the per-CPU offset table out of another hot page took 334.9 seconds and transferred 11.78 GB, so the residency kernel keeps the original offset table placement.

### Page-fault round trips on the two Sparks

Each trial faults once on each of 2,048 permuted 64 KiB pages from the other Spark, then faults once per page to acquire write ownership. The secondary verifies a SHA-256 of the entire mapping. The primary reads back every modified word. Each phase has exactly one outstanding demand, with readahead disabled. Both builds negotiate CPU LZ4. Random payloads exercise the uncompressed fallback. Both control and paging receipts must match in each direction.

Each cell is the median of eight trials per build and payload. The builds alternated in balanced order on the same two loaded hosts. The baseline is `27bd942`. Fault-to-resume time covers the faulting atomic operation, including the kernel waking the application. The grant timer starts in the native pager. [Per-trial measurements](results/pager-rdma-roundtrip.csv)

| Page and operation | Fault to resume p50, µs (old → new) | p95, µs | p99, µs | Mean demand to grant, µs |
| --- | ---: | ---: | ---: | ---: |
| Compressible read | 315 → 80 | 988 → 877 | 3,045 → 2,079 | 327 → 216 |
| Compressible write upgrade | 125 → 31 | 889 → 773 | 3,125 → 1,038 | 254 → 150 |
| Random read | 318 → 224 | 944 → 985 | 1,374 → 1,358 | 338 → 290 |
| Random write upgrade | 194 → 34 | 879 → 723 | 1,482 → 1,212 | 267 → 144 |

Total user and system CPU time across both Node processes and their bridges, including setup, hashing and readback, rose from 1.04 to 1.34 CPU-seconds per compressible trial and from 1.14 to 1.60 per random trial. The RDMA paging bridge polls for up to 40 µs after activity and sleeps when idle. `fabric.transport.pollUs: 0` selects interrupt-only operation. The primary avoids installing an already resident page, and both pagers send ready frames immediately. The verbs bridge uses inline sends when supported and requests a completion event after one completion. The microbenchmark measures these changes together.

Run `scripts/fabric-launch.mjs` with two Linux stages and `--program demos/fabric/page-latency.mjs`. Select `transport.kind: "rdma"` and the interface and peer addresses in the spec. Set `payload` to `"compressible"` or `"random"`. [Benchmark program](../fabric/page-latency.mjs)

### Two Sparks: placement gains were not established

An 8-vCPU guest (four vCPUs on each Spark, 2 GiB) ran three unpinned shell workloads on direct RDMA under four policies, three runs each in rotated order. Every arm used one residency kernel (`feed29df3467dc89…`, built without the group waiter buckets) and the same page policy, including a 200 µs page hold: without the hold one smoke run spent 530 s in 15 million page waits on eight processes that share no data, which would have hidden any placement effect. Another project's Ray worker and Rust build held Spark A at a load near 21 throughout. Output hashes matched in all twelve runs. Medians with ranges. [All rows](results/placement-arms.csv)

| Workload | Linux alone | Fixed locality | Cost-based, cold | Cost-based, restored |
| --- | ---: | ---: | ---: | ---: |
| Independent pipelines (s) | 27.8 (24.3–28.6) | 28.7 (27.5–30.2) | 27.6 (24.9–28.9) | 24.6 (24.5–29.0) |
| Shared writes (s) | 5.0 (4.7–5.1) | 3.6 (2.8–6.3) | 4.7 (4.6–4.9) | 4.9 (4.6–5.1) |
| Independent CPU jobs (s) | 26.0 (22.2–30.3) | 18.7 (14.0–32.9) | 20.5 (19.2–22.2) | 28.7 (27.3–30.7) |
| Placements changed per run | 0 | 115–210 | 13–14, all exploration | 15–17, 0–3 not exploration |

These three runs per arm do not establish a consistent speed advantage over Linux alone. The cold and restored cost-based arms differ by 8 s in median CPU-job time; they also differ in saved calibration, so that gap cannot serve as a bound on measurement noise. The cost-based policy made 187–376 priced decisions per run and almost never moved a task by price: page waits were 45–133 µs, far below the default 1,200 µs migration price. The restored runs loaded the saved calibration and continued it (16, 30, then 39 logged outcomes). Each run logged only 9–16 outcomes, too few for any stratum to override the prices.

Both residency policies were explicitly selected for these trials. Learned placement remains opt-in; the current pool can select fixed residency for a compatible direct-RDMA pair when the caller omits its policy. The next series tests the same workloads over the slower link.

### Two Sparks over TLS: the cost-based policy acts, the comparison is inconclusive

The same guest, kernel, workloads and page policy ran with RDMA switched off, so pages crossed the TLS fallback on the same cable. Nine runs, three per arm, in the order recorded in the results file. Output hashes matched in all nine. [All rows](results/placement-arms-tls.csv)

| Workload | Linux alone | Fixed locality | Cost-based, cold |
| --- | ---: | ---: | ---: |
| Independent pipelines (s) | 167.8 (76.4–185.1) | 100.7 (87.5–163.5) | 161.0 (96.0–185.9) |
| Shared writes (s) | 77.4 (36.1–117.5) | 50.6 (48.4–73.2) | 58.1 (53.7–86.1) |
| Independent CPU jobs (s) | 87.3 (30.3–92.6) | 43.2 (33.6–68.2) | 39.3 (22.9–98.0) |
| Placements changed per run | 0 | 174–285 | 140–207, 125–192 by price |

The small sample and drifting conditions leave the policy effect unresolved. The cost-based arm's measured mean page wait was 294 µs in its first run, 633 µs in its second and 973 µs in its third, and each arm's first run was its fastest. That drift confounds the policy comparison. The medians of both moving policies are lower than Linux alone on shared writes and CPU jobs, but three runs per arm under changing load do not establish a repeatable advantage.

What the series does show is that the prices act where a page is slow: the cost-based policy moved 125–192 tasks per run by price and held 34–55 recent movers with the dwell, against 0–3 priced moves on direct RDMA. A conclusive comparison needs runs paired in time (one of each arm back to back, repeated) on hosts without other work.

## Browser ownership model

Chrome 159.0.8154.33 on the Apple Metal 3 hardware adapter ran the portable 91-weight predictor with both backends. Each cell is median wall time per batch over 13 samples of eight awaited calls after five warm-up samples. The order of the backends alternated. Both received the same synthetic page observations and returned probabilities to JavaScript. Timings include input packing and GPU readback. These calls used the in-memory model. The timing excludes IndexedDB persistence.

| Pages per batch | JS predict (ms) | WebGPU predict (ms) | JS train (ms) | WebGPU train (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 0.0013 | 0.5025 | 0.0013 | 0.4456 |
| 256 | 0.0069 | 0.5119 | 0.0181 | 0.6119 |
| 4,096 | 0.0656 | 0.6444 | 0.2619 | 2.1700 |

JavaScript was faster at every tested batch size on this adapter. Native Spark page faults use the CPU. WebGPU is available to clients that already use a GPU device. [Model](../../federation/ownership-model.mjs)

### One Linux guest across two Sparks and a Mac

Spark A ran CPU 0, Spark B ran CPU 1 over a reliable-connected RDMA bridge, and the Mac ran CPU 2 over authenticated TCP on its 2.5 Gb/s Ethernet interface. The kernel's online CPU list was `0-2`. Each thread checked its assigned CPU before adding 1,024 to one shared C atomic. All five runs returned 3,072. Each run used 128 MiB of guest memory and LZ4. The payload column adds the three native pagers' transmitted payload bytes through the counter test. It includes compressed and raw pages, and measures a different quantity from NIC bytes.

Allowing read-only replicas reduced observed boot time from 290.2 s to 116.2 s. Those trials overlapped other work on the hosts. The opt-in `--fabric-group` kernel isolates each vCPU's interrupt and WASI clock slots on 64 KiB pages. Its cold and restored trials booted in 135.1 s and 114.7 s. The restored run continued training every member. Workload and host scheduling variability preclude attributing the timing difference to the learner or to per-vCPU isolation alone. [Per-run counters and boot IDs](results/mixed-guest.csv)

## Gzip across physical hosts

Eight unpinned guest pipelines compressed and decompressed the 1,116,408-byte BusyBox executable and verified all eight SHA-256 digests. One 2,048 MiB guest used 20 vCPUs per selected host. The mixed setup connected the two Sparks through an RDMA paging bridge and the Mac over wired 2.5 GbE. On the two-Spark setup the pager used direct RDMA. The hosts shared load with other jobs. All providers reported zero active leases after each recorded run. [Workload](../fabric/gzip-trial.sh) · [Measurements, kernel hashes and transport receipts](results/fabric-critical-path.json)

| Placement and ownership policy | Boot (s) | Gzip (s) | Gzip pager payload (MiB) |
| --- | ---: | ---: | ---: |
| One Spark | 0.07 | 0.60 | — |
| Two Sparks, observe only | 4.40 | 2.97 | 539.6 |
| Two Sparks and Mac, observe only | 99.52 | 37.50 | 763.2 |

The pager payload sums transmitted page data at the native endpoints between the pre-command and post-command samples. It excludes headers and intermediate forwards inside the group directory. The execution timer covers the guest shell command, including reading the online CPU list and checking all hashes. Boot has a separate timer. Cumulative page waits can overlap across vCPUs.

On three hosts, in forward then reverse policy order, gzip took 49.67/134.05 s with the fixed ownership threshold, 38.51/35.52 s with the latency veto, and 39.93/57.60 s with ownership learning disabled. The reverse veto changed zero decisions during gzip. The later observe-only run trained on 196,440 command outcomes and issued zero speculative ownership requests. It included the per-link backpressure change in `efe1994`. Load, run order and runtime differences limit causal comparisons across this series. A separate replay held one reader for 100 ms. Isolating each link’s send queue reduced the median time for another reader’s 64 verified responses from 108.25 to 1.33 ms over eight trials per build.

### Guest kernel comparison

The two guest kernels came from `1a1fadc` with `--fabric-group`. The experimental kernel spread a shared spin-waiter count across sixteen separately aligned 64 KiB buckets chosen by lock address. Four runs used the same immutable fabric runtime (`efe1994`), fresh observation-only models and the same three physical hosts. The original stock trial picked up concurrent worktree edits during packaging and was replaced before the four-run comparison.

| Order | Kernel | Boot (s) | Gzip (s) | Gzip pager payload (MiB) |
| ---: | --- | ---: | ---: | ---: |
| 1 | Stock | 97.03 | 56.98 | 892.6 |
| 2 | Buckets | 99.26 | 35.33 | 665.9 |
| 3 | Buckets | 78.75 | 26.12 | 798.1 |
| 4 | Stock | 72.70 | 59.16 | 1131.9 |

Against the adjacent stock run, command time fell 38.0% and 55.9% across the two pairs. Command payload fell 25.4% and 29.5%, respectively. Boot took longer with buckets in both pairs. The timekeeping alignment experiment placed the guest’s timekeeping structures on 64 KiB boundaries. Its measurements in the receipt are from three processes on one Mac using Unix sockets.

### Automatic provider selection on the wired fleet

With three hosts requested and CPU count omitted, the Federation pool selected Spark B as primary, Spark A over RDMA and the Mac over its 2.5 GbE connection. The guest booted in 72.25 seconds, reported CPUs 0–59 and released all three providers. Rebuilding the group kernel from the committed subtree reproduced the exact binary used. In a separate local coherence test, five independent provider-side processes on one Mac exposed one vCPU each. Five guest threads pinned to their respective CPUs incremented a shared heap counter to exactly 5,120. [Selected providers, transport receipts and kernel digest](results/automatic-provider-placement.json)

### Wake-up placement across two Sparks and a Mac

An initial pair of sequential jobs and a later NUMA-only control used the same kernel, three HTTP compute providers, 60 online vCPUs and 2 GiB of guest memory. Spark A ran CPUs 0–19, Spark B ran 20–39 over RDMA, and the Mac ran 40–59 over TCP. Nine unpinned writers replaced their tmpfs files eight times. Each run returned nine SHA-256 digests that matched the host's independently generated reference bytes, then released all three leases. [Initial pair](./results/physical-numa-placement.json) · [NUMA-only control](./results/physical-numa-control.json)

| Run order | Public placement policy | Linux NUMA nodes | Boot (s) | Command (s) | Command pager payload (MiB) |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 | Learned | 3 | 324.94 | 302.53 | 2815.7 |
| 2 | Stock Linux | 1 | 93.59 | 34.20 | 952.8 |
| 3 | Linux, per-member NUMA | 3 | 391.84 | 293.33 | 3185.0 |

The learned configuration took 8.85 times as long to run the command and sent 2.96 times as much page payload. It priced 62 wake-ups during the workload and redirected 19 to each Spark. The Mac received zero redirects. The final published table attributed 4,837 exclusive regions to Spark A, 3,167 to Spark B and 3,154 to the Mac. Two later locality observations reached the calibration ring, both on Spark A. The workload produced too few labeled outcomes to establish per-member accuracy. The two arms also differed in guest NUMA topology and background residency work. This single pair on shared machines measures the public configurations together.

A third run used the same three-node map and allowed Linux to place every wake-up without residency sampling. Its node memory totals matched the learned run exactly, all nine hashes matched, and all three leases released. The guest recorded zero residency samples and zero priced wake-ups. The command took 8.58 times as long as stock with 3.34 times its payload. At matched topology, learned placement took 3.1% longer and sent 11.6% fewer page bytes than Linux alone. The three-node layout reproduced most of the elapsed-time gap. The third run used fresh providers, and unrelated system load was uncontrolled. [NUMA-only receipt](./results/physical-numa-control.json)

### Linux, shadow and active placement on the same two Sparks

Six fresh 3,840 MiB guests used the same kernel, two NUMA nodes and 20 cores per Spark. Each mode ran twice in reverse order. The placement learner started cold each time. All workload hashes matched. [Per-run timings, kernel decisions and later CPU samples](results/placement-shadow-40-core-general.json)

| Median seconds | Linux | Shadow | Active placement |
| --- | ---: | ---: | ---: |
| Cold Cargo, five libraries | 50.34 | 64.76 | 59.29 |
| 40 SHA readers | 2.82 | 2.54 | 2.37 |
| GNU sort | 1.93 | 1.85 | 2.26 |
| 12 periodically waking writers | 2.07 | 2.64 | 2.38 |

Active placement redirected 16 and 24 wake-ups and learned from 154 and 101 sampled outcomes. Readers finished faster in both orders. Cargo, sort and the periodically waking writers took longer in both orders. Shadow proposed 47 moves and applied zero. Of eight disagreements with a later CPU sample, six tasks ran on Linux’s choice and two ran elsewhere. Timing the alternative requires an active trial. Shadow still collects residency and prices decisions. Host load varied, so the timing difference alone cannot isolate its instrumentation cost.

On the 16 GiB memory64 guest, a separate fork-only rule preferred an allowed idle CPU on the parent’s NUMA node. Both arms booted the same kernel. In two opposite-order pairs the rule kept 453 and 427 forks local, yet Cargo ran 10.4% and 2.0% longer and sent 14.2% and 5.5% more page data. Sort improved in both pairs, and the readers reversed direction. The rule failed its predeclared build and traffic targets. [Fork-placement controls, counters and matched outputs](results/fork-placement-40-core-general.json)

## Adding vCPUs to a running guest

`node demos/fabric/cpu-online.mjs build/unkernel-cpu-online.wasm build/unkernel.wasm` on an M1 Ultra Mac Studio with Node 26.12.1, one run. This is a functional check, not a benchmark. A 1024 MiB guest booted with 4 CPUs present and 2 online. Four workers each hashed 24 rounds of 4 MiB with `sha256sum`. CPUs 2 and 3 came online while they ran, in 60 ms and 46 ms. Linux then reported `0-3` online and `nproc` 4. In the 3 s after onlining, each of the 4 CPUs accumulated 284 to 298 busy jiffies in `/proc/stat`. The workload finished in 11.8 s, and its hashes matched a reference computed on the host. Measured in guest seconds, throughput was 4.45 rounds/s on 2 CPUs and 9.37 rounds/s on 4 CPUs. Each present CPU reduced MemTotal by 9280 KiB, whether it was online or not.

### A Mac joined a running Spark guest through Federation

The pool booted one Linux guest on two Sparks with CPU 2 reserved and 256 MiB of flat guest RAM. While the guest command was running, the consumer registered the Mac’s compute remote. The pool brought CPU 2 online 15.98 seconds after registration. The Sparks used an RDMA paging bridge, and the Mac used TCP on 2.5 GbE. All three pagers negotiated LZ4. [Physical receipt](./results/physical-pool-late-join.json)

The same shell observed CPUs 0–1 before and 0–2 after the join. Its PID, boot UUID and random shell variable survived. Both readings showed a single Linux memory node. Three guest pthreads then pinned themselves to CPUs 0, 1 and 2, verified which CPU ran them, and incremented one shared heap counter to 3,072. All three providers reported zero active leases when the job finished. This run added a host to a reserved CPU slot. Guest RAM capacity remained 256 MiB.
