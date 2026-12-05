# T3 clone, install and unit-test workload

Prepare the fixture once on Linux ARM64 with Node 26.13.1, Git, GNU coreutils, tar, curl and registry access. Point the first argument at a T3 repository containing the pinned commit. The destination must be new.

```sh
./prepare.sh /src/t3code /opt/t3
/opt/t3/run.sh /work/checkout-1 cold
/opt/t3/run.sh /work/checkout-1 warm
```

The cold job clones the complete pinned Git tree and installs the filtered `@t3tools/pstack` workspace from its frozen pnpm lockfile. Preparation verifies the lock's supply-chain policy online. The fixture keeps pnpm's verification record for that lock and policy, the Linux dependencies and the pinned pnpm executable. Each cold run copies the writable SQLite index into its own worktree. The seed can be mounted read-only and the timed jobs can run offline.

The two upstream Vite+ suites exercise the shipped pstack package and its role manifests. Every run verifies all 60 case names, statuses and counts before printing `T3_OK`. The warm job runs those tests again in the existing worktree. `T3_PHASE` reports milliseconds for cloning, installing, testing and total elapsed time. Give each concurrent job a distinct checkout. These results cover the two named suites only.

To run the 60 tests alongside a cold Rspack build inside one Linux guest, create a separate T3 data disk. The builder takes the measured fixture archive by default. For a newly prepared fixture, package its directory as `t3/` and pass the independently recorded archive SHA-256 as the third argument.

```sh
./guest-disk.sh t3.tar.zst t3.ext4
cd ../../..
BUILD_DISK=/path/to/build.img T3_DISK=/path/to/t3.ext4 \
  CPUS_PER_MEMBER=20 PAIR_MEMORY_MIB=16384 \
  node lab/demos/fabric/coherent-rspack-t3.mjs /path/to/memory64-kernel.wasm
```

Pass `--local` before the kernel path to run the same commands, disks and checks on one host with `CPUS_PER_MEMBER` guest CPUs. The existing pair launcher selects the physical peer and direct RDMA through `PAIR_REMOTE` and `PAIR_RDMA`. The primary opens both disks read-only. The guest mounts them with `ro,noload` and writes both build outputs to tmpfs. The receipt checks the shared guest boot ID, overlapping job intervals, five expected cold `css-module-lexer` and dependency library hashes, and all 60 named T3 tests.

With the committed kernel, this mixed job took 55.52 seconds on one Spark and 56.06 seconds across two. Both produced identical artifacts. The two-Spark guest recorded all its busy CPU time on its primary member. These are single runs of two overlapping jobs. [Timing and pager counters](../../cluster/results/rspack-t3-one-vs-two-sparks.json)
