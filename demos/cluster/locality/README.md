# Running parallel commands inside a shared guest

`fabric-map` runs an ordinary command once per input. All children see the guest's original filesystem, processes and memory. Each child and its descendants can run on the CPUs of one NUMA node. The experimental shared kernel maps each node to a physical member. The launcher uses Linux CPU affinity and sysfs, so it also runs in a regular Linux process.

```sh
cc -O2 -Wall -Wextra -static -o fabric-map fabric-map.c
./fabric-map sha256sum ::: file-a file-b 'file with spaces'
```

The command receives each item as one final argument. The parent offers one slot per allowed CPU, distributes the first jobs across nodes and reuses a slot when its child exits. Children share stdout and stderr, so output order depends on completion. After observing an error, the parent stops submitting new items, waits for its outstanding children and returns the first observed failure status. Commands that already occupy an entire node can oversubscribe it. The command line and CPU mask are bounded by Linux argument limits and libc's fixed-size CPU set respectively.

For a program that already takes a lane index and lane count, `run-shards.sh` starts one long-lived invocation per supplied mask. Each worker processes indices `lane, lane + count, ...`. This requires the program to partition its inputs. The ordinary command launcher above handles independent executable invocations.

## Measured on the GX10 pair

Both workloads checked every result against a digest calculated independently outside the guest. Each row gives both measurements in execution order within its arm. [Full runs and counters](../results/shared-guest-locality-2026-12-08.json)

| Work | Primary CPUs only | Guest scheduler, both members | Explicit homes, both members |
|---|---|---|---|
| 16 integer sums in 4 long-lived workers | 30.97, 28.69 s | 13.19, 13.80 s | 13.42, 13.15 s |
| 12 ordinary executables | 9.25, 8.77 s | 4.28, 4.70 s | 4.55, 4.47 s |

For ordinary executables, free scheduling sent 28 and 31 MiB. Explicit homes sent 21 and 24 MiB. Both two-member placements finished in similar time. The primary-only comparison restricts the same four-vCPU guest to two CPUs. It includes cross-member paging and differs from a standalone two-core machine. These short integer workloads leave disk-heavy builds, load imbalance and long-lived services unmeasured.

A third workload compressed eight files of unequal sizes and verified the digest of each decompressed file. Both arms used the same launcher source. The control binary replaced only the affinity system call with a successful no-op. Across four boots with alternating start order (eight observations per arm), median elapsed time was **0.735 s free and 0.680 s with home placement**. Median pager waits fell from 12,650 to 9,069 and median bytes sent, rounded per run, from 27 to 19 MiB. Home placement was faster on average within three of the four boots. The fourth favored free scheduling. A fifth boot verified the documented invocation and also favored free scheduling. Including it gives ten runs per arm, with median times of 0.725 s free and 0.680 s pinned, and median traffic of 26 and 19 MiB respectively. These numbers cover 2.5 MiB of deterministic input in guest tmpfs.

[Hardware setup and reproduction commands](../BENCHMARKS.md#historical-reproducing-the-page-locality-workloads)
