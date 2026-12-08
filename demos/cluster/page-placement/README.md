# Page-placement experiments

## HotBox-inspired pager ablation

Eight completed runs used two physical ARM64 hosts over direct RDMA, with four guest vCPUs, 768 MiB of guest memory and the CPU scenario. Every run produced the same output digest. The [receipt](../results/hotbox-pager-ablation.json) holds the ordered measurements, fault and transport counters, both pagers' feedback counters, and image, source and binary hashes.

| Series | Treatment | Timed workload in run order |
| --- | --- | --- |
| Original pager | Window, off, off, window | 2.50, 2.41, 2.45, 2.47 s |
| Instrumented pager | Control, throttle, throttle, control | 2.37, 2.50, 2.62, 2.53 s |

HotBox detects steady state from a stable local-to-remote access ratio over three time windows and uses it to suspend migration. This trial used a pager-specific proxy. Each member counted faults requiring its peer in groups of 256, paused after three groups within eight faults of the anchor, and resumed when the count moved outside that band. The switch suppresses eligible read-ahead in the default two-page path. Demand faults still run and the larger-window issuing path is outside the gate. The enabled runs suppressed 21 and 2 predictor calls respectively and emitted zero prefetched pages. The two controls emitted 9 and 6 prefetched pages. These are two samples per treatment, on one workload with little prefetch activity. They establish that the switch engaged and supply no evidence of a speedup. Keep the predictor and feedback comparisons within their own series because the latter uses an instrumented binary. [Bergman et al., HotBox, ISMM 2022](https://doi.org/10.1145/3520263.3534650)

Use the [pinned historical scenario and pair driver](https://github.com/ScriptedAlchemy/unkernel-runner-lab/tree/6d13258a041dfc93d2d3ce872bd1d0948a5e3b95/demos/fabric) and [pager source](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/eca4bba0838d3bc6f147ee1d23f755c8419c069c/native/pager.cc). Stage the historical Node build, matching native modules, static AArch64 `pin` and kernel image on both peers at the same relative paths. The receipt identifies the original binary and image to verify before running. For feedback, [setup.sh](hotbox/setup.sh) builds a separate manifest and pager using the staged Node headers, C++20 compiler and libibverbs. Make that generated tree available at the same relative path on both hosts. Remove that generated staging tree after the final run.

Execute the [historical run-feedback.sh recipe](../BENCHMARKS.md#historical-replaying-the-pager-feedback-trial) from the historical stage root. Set `HOTBOX_RDMA` to a JSON object with `device`, `port`, `gidIndex` and the primary `address`. Supply `HOTBOX_PEER_STAGE`, `HOTBOX_PEER_ADDRESS` and `HOTBOX_SSH_TARGET` for the peer. Pass the original relative manifest and call the driver with `window`, `off`, `off`, `window` in order. For the instrumented manifest use `0`, `1`, `1`, `0`. The first instrumented attempt failed in remote shell startup and supplied no completed result.

## TPP-style Linux tiering

The [receipt](../results/tpp-numa-tiering.json) records six fresh QEMU/KVM boots of one x86-64 Linux image. HMAT declared 512 MiB on CPU node 0 and 1 GiB on memory-only node 1. The latency and bandwidth values describe the virtual topology. Both tiers were backed by host RAM, so the results cannot quantify a physical CXL latency, bandwidth or application-throughput benefit.

| Probe | Tiering off | Tiering on |
| --- | --- | --- |
| Promotion | No promotion or demotion | 8,192 pages promoted, zero demotions |
| Pressure with cold advice and reclaim tuning | No promotion or demotion | 8,192 pages promoted, zero demotions |
| Pressure plus 96 MiB cgroup reclaim | Reclaim returned EAGAIN, zero migrations | 24,609 pages proactively demoted and 8,193 pages promoted |

In the reclaim-on boot, 385 of 1,200 original cold samples moved to node 1. All 128 samples from the rewarmed span moved to node 0 in each on boot and stayed on node 1 in each off boot. All probes completed their per-page byte checks. The vmstat counters are guest-wide, the placement samples are spaced 256 KiB apart, and the power-down timestamps in the receipt are boot-relative rather than workload timings. Proactive demotion required the explicit reclaim step in this setup. The initial and reproduction series each ran every probe once per setting. Both switch NUMA balancing and demotion together. The six reproduction boots used the consolidated probe in this checkout; their complete counters and samples are in the receipt.

Run [tpp/run.sh](tpp/run.sh) with `promotion`, `pressure` or `reclaim` and the kernel image path. Use an x86-64 Linux host with KVM, HMAT-capable QEMU, GCC with static libc, static BusyBox, cpio and gzip. The guest kernel must support NUMA tiering and have the cgroup v2 memory controller for the reclaim variant. The launcher builds the supplied initramfs in temporary staging, prints the kernel SHA-256, runs off then on, and checks the guest's byte check and exit marker. Reproduce all six boots by running the variants in the table order.

TPP uses a local fast tier and a CPU-less slow tier, reclaim-driven demotion, and promotion of hot slow-tier pages. The mechanism probe calls the existing Linux controls and uses explicit cgroup reclaim for the completed demotion run. TMO manages offload under memory pressure using Senpai and PSI with backing such as compressed memory or SSD. This experiment does not exercise that feedback loop or swap. [Al Maruf et al., TPP, ASPLOS 2023](https://arxiv.org/abs/2206.02878) · [Weiner et al., TMO, ASPLOS 2022](https://doi.org/10.1145/3503222.3507731)

Popcorn Linux is a separate comparison for coherent pages across kernels. A migrating thread can retain its process address space while each machine runs its own kernel. Its page server lets the home node invalidate remote copies and collect acknowledgments. Fabric currently shares guest kernel state as well as application pages. Keeping a process tree on one member can reduce migration traffic without changing page ownership or invalidation rules. The TPP guest migrates pages within one kernel and the HotBox-inspired trial changes speculative reads in Fabric's historical pager. [Thread Migration in a Replicated-Kernel OS, ICDCS 2015](https://doi.org/10.1109/ICDCS.2015.36) · [Pinned Popcorn page server source](https://github.com/ssrg-vt/popcorn-kernel/blob/fa78739980898b048338c0db5d762b2e67035f8b/kernel/popcorn/page_server.c)
