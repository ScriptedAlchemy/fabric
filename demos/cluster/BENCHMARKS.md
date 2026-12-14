# Guest and paging benchmarks

Sections marked **Historical** record removed modes. The two-host trials used two physical machines unless the section identifies a local socket or loopback test. Public guest commands now run on one host. The [README](../../README.md) has the current commands.

In the two-Spark trials both hosts used NVIDIA GB10, AArch64 Linux with 64 KiB host pages and Node v26.13.1. The initial cold-read tests used a private SSH-forwarded paging stream over the direct link. The later RDMA tests identify their transport in each section. Timings include existing machine activity. Payload counts cover page contents and the compressed length prefix. SSH, control frames and packet headers add overhead.

## Interpret the developer workload

The [developer workload](../../scripts/developer-mix/README.md) runs three independent
native guests. Check placement and capacity before comparing one host with two.

| Guest | vCPUs | Guest RAM | Work |
| --- | ---: | ---: | --- |
| Rspack | 9 | 32 GiB | Build the compiler and run its basic example. |
| T3 Code | 8 | 24 GiB | Clone the pinned repository, restore dependencies, and run `pnpm test`. |
| Chromium | 3 | 4 GiB | Render documentation, take screenshots, and check the printed text. |

With `--peer`, only T3 Code moves to the second provider. Warm the same image on
both providers. In `result.json`, check the provider names for placement.
Distinct boot IDs confirm that each job ran in a separate VM.

1. Check `ok` and each entry in `runs`. A guest can publish diagnostics after its workload fails.
   Read `outputs/t3code/log` for the upstream test summary. A failed dependency can prevent
   later packages from starting. Keep separate package runs out of the root result.
2. Check `testOverlapMs`. This is the common time after T3 starts its tests and before
   the first job finishes. The broader `overlapMs` includes checkout and dependency restoration.
   Both use file timestamps on the output owner. Neither proves that all three guests used
   CPU at the same instant.
3. Use `pageP95Ms` for document processing. For input response, run
   [the solo interaction check](../../scripts/developer-mix/README.md#solo-chromium-interactions).
   It records whether a trusted input produced the expected page state over three frames.
   A missed input has no confirmed duration. Keep it in the failure count.

If a web test fails in a guest with only loopback access, check for requests to
external services. The pinned T3 Code browser suite can request a speech rules file
from a CDN and a public favicon from Google. To isolate the effect of network access,
run the same checkout and image in fresh Docker containers with `--network none`
and `--network bridge`. Keep the test user, loopback aliases, npm settings and
resource limits identical. Fabric's native guests have only loopback access.
Check the final HTTP status after redirects. The favicon test checks the image
element before the request necessarily finishes. It can pass even if the server
later returns HTTP 404.

## Reading the results

These are separate experiments with different kernel images, CPU counts, transports, cache states and host load. Compare the matched arms within a record. A result from two local processes measures that setup, even when it exercises the same coherence protocol as the physical hosts. Ranges below are observed minima and maxima, not confidence intervals; overlapping ranges alone do not establish equivalence.

The more recent workload records help distinguish demonstrated gains from unresolved questions:

| Comparison | Recorded observation | What it establishes |
| --- | --- | --- |
| [Forty independent CPU jobs](results/spark-pair-rdma.json), same locality switches and 200 µs hold in both arms | Six runs per arm: median 4.17 s free across both Sparks, 6.62 s pinned to the primary | About 1.59× throughput for this workload. Both arms boot a two-host guest; this is not a full-build benchmark. |
| [Small cold Cargo build](results/spark-pair-cargo.json) | The thread-locality kernel's four free runs took 12.68, 13.77, 12.93 and 40.01 s; its two pinned controls took 9.63 and 9.25 s | This package remained faster pinned to one host, with a large outlier in the free arm. |
| [Separate build roots](results/spark-pair-builds-own-roots.json), 24 simultaneous builds | Separate mounts made 2.1–2.6 million fetches versus 5.4–5.7 million on one shared mount | Less observed page traffic in that run. Competing disk load invalidates elapsed-time comparisons, and both images were still served by the primary. |

Pager wait seconds sum concurrent waits and can exceed elapsed time. Guest busy jiffies also include time when a vCPU waits for a remote page or its host thread is not scheduled; they are not a measurement of physical host CPU consumption. Separating file caches can reduce fetches without proving that disk I/O is local to each host or that a workload finishes sooner.

## Fleet on two GB10 machines

On December 13, 2026, we ran Fabric at `0a8bc725` on an Acer Veriton GN100
and a GX10. Each round ran the same 24 jobs on the Acer alone and across
both machines. The Acer ran alone first in rounds one and three. Each job hashed
its own header and 1, 8 or 24 MiB of zeros generated in the guest.
The timer covered queue submission through the last verified result,
including placement, admission, boot, execution and teardown.

| Backend | Acer median | Acer and GX10 median | Acer jobs in each distributed round | GX10 jobs in each distributed round |
| --- | ---: | ---: | --- | --- |
| [Native KVM](results/fleet-2026-12-13T08-42-14.357Z-50be4ebf-d774-410d-9cda-e57f312c06e8.json) | 1.171 s | 0.685 s | 13, 12, 12 | 11, 12, 12 |
| [Wasm](results/fleet-2026-12-13T08-42-20.420Z-a67c1a16-1b6c-437a-b042-89188386a6fd.json) | 2.177 s | 1.330 s | 12, 10, 11 | 12, 14, 13 |

Native runs took 1.129 to 1.191 s on one machine and 0.610 to 0.725 s on two.
Wasm runs took 2.173 to 2.255 s on one and 1.276 to 1.454 s on two.
Other workloads shared both hosts. During Fleet, the Acer's one-minute load
average rose from 7.07 to 7.65 and the GX10's from 0.19 to 0.38.
Both hosts had 20 CPU threads. Adding the GX10 doubled the guest admission
capacity. These ratios apply to this queue and these host conditions.

To repeat the comparison, use the [Fleet commands](../fleet/README.md#compare-one-machine-with-two)
with only these two providers ready. Start each provider with
`--max-jobs 8 --memory-budget-mib 4096 --memory-floor-mib 20480`. Each guest requested
256 MiB and either one or two vCPUs. The providers used pinned TLS over a
dedicated cable. The native kernel SHA-256 was
`756c26eb8c9bb3844aa109ce4b9fd759691871bdc92b08cc4e00505394cb28d3`.
Native receipts identify the image manifest. Wasm receipts identify the
decoded kernel.

Independent host probes matched each provider to a distinct physical machine.
All 288 jobs exited successfully. Each queue produced the same SHA-256 over
its 24 digests in submission order,
`51154ccfbe489a811288982bc8437fbfad37ce7bed4dc108bec22c2e590cc85d`.

A separate native Span comparison stopped during warm-up. The Acer had
26.82 GiB available, below the 28 GiB stop threshold. The distributed
warm-up verified all 80 outputs, with 79 workers on the GX10 and one on
the Acer. No measured round finished, so this run has no Span ratio.

## Paired Groups workload on two GB10 hosts

Moving the project build and Node tests to the GN100 made little difference
to the elapsed time for eight guest jobs. The GX10 still ran the three
successive pigz compression passes. Its pigz guest finished last in all ten
measured runs, even when compression overlapped the build.

| Placement | Median | Range over five pairs |
| --- | ---: | ---: |
| All eight guests on GX10 | 27.16 s | 27.10–27.62 s |
| Six on GX10, two on GN100 | 27.34 s | 26.37–27.71 s |

The [December 13 Groups record](results/groups-paired-gb10-2026-12-13.json)
includes CLI startup through output verification. After one warm-up pair,
the benchmark alternated which configuration ran first. The GN100’s one-minute
load ranged from 19.71 to 45.91 at the start of measured runs. The two-host
configuration took less time in one of five pairs.

## Automatic Span placement on one to three machines

With the new setup estimate, Span split 80 hash workers evenly across the two
GB10s. Adding the M1 Ultra Mac Studio gave it 26 workers in every round.
The two GB10s together had the shortest median command time. These rounds ran
at `eeec94b5`, when Span judged load by the processes its supervisor tracked.
Span now reads each guest's runnable tasks, and the rounds have not been repeated.

| Guests in placement order | Workers | Median | Range over six rounds |
| --- | --- | ---: | ---: |
| GX10 | 80 | 92.43 s | 91.24–98.21 s |
| GX10, GN100 | 40, 40 | 46.71 s | 45.70–54.27 s |
| GX10, GN100, Studio | 27, 27, 26 | 54.57 s | 48.06–107.20 s |

Each guest added five vCPUs and 1 GiB of RAM. The Studio exported the
workspace throughout. Each worker hashed 1 GiB. The timer ran from guest
readiness to command completion. The [December 13 record](results/span-automatic-scaling-2026-12-13.json)
includes all rounds and the load on each host. The Studio’s one-minute load
was 50.57 before the slowest round and 50.28 before a 52.22 s round.
Those samples alone cannot explain the difference.

## A developer script in a span on two GX10 hosts

On December 13, 2026, one script built Rspack and ran 1,576 T3 Code tests at the same time
in a span. With two machines, the script sent the build to the second machine and kept the
tests beside the checkout.

| | One GX10 | Two GX10s |
| --- | ---: | ---: |
| Whole script | 285.8 s, 297.6 s | 242.9 s, 278.7 s |
| Rspack build | 258 s, 273 s | 209 s, 219 s |
| T3 Code tests | 278 s, 289 s | 237 s, 270 s |

Each arrangement ran twice, in alternating order, with warm roots. The timer ran from the
start of `fabric span` to its exit. All four runs exited 0 and passed every test. The test
job finished last in every run, so it bounded the gain. With a loaded Acer GN100 as the
second machine, at a one-minute load of 20.72 before the run, the script took 344.4 s.

The script at `62d8fbe2` named the machine for the build with `FABRIC_SPAN=remote`. It kept
cargo's output and the tests' temporary files in guest memory. These times say nothing about
automatic placement or about builds that write to the shared directory. Other tenants
ran on every host. The [record](results/span-developer-day-2026-12-13.json) includes the
load samples and the attempts that failed, and [a day with Fabric](../../docs/day-to-day.md)
has the commands.

## What a shared directory costs each file

Counters at the 9P server, the guest agent bridge and the export owner recorded message types, bytes and outstanding requests for [issue 154](https://github.com/ScriptedAlchemy/unkernel-runner-lab/issues/154). Each count comes from one guest running the whole job, with its export served locally or over RoCEv2. The [record](results/shared-file-cost-2026-12-14.json) holds every count, the method and a list of what is missing.

The job is the mix benchmark's package job: extract a tar of 2,048 files of about 90 bytes onto the shared directory, then verify them with `sha256sum`. The guest has 4 vCPUs and 4096 MiB. Each count is what one run sent.

| For each file | Extract | Verify |
| --- | ---: | ---: |
| 9P messages from the guest | 23.0 | 9.0 |
| Operations the directory's owner ran | 19.0 | 7.0 |
| Most requests in flight | 1 | 1 |

- Extract sent 7 walks, 5 clunks, 4 `getattr`, 3 `setattr`, 2 reads, 1 create and 1 write for each file. Verify sent 3 reads, 2 clunks, 2 walks, 1 `getattr` and 1 open.
- One extractor had one request in flight at a time, so each message waited for the one before it.
- A guest on another machine sent the same 47,131 extract messages over RoCEv2. The count belongs to the guest and the tool, not to the link.
- The 3 `setattr` requests a file are `tar` restoring owner, mode and time. Nothing counted what else that restore sends.

A real build asks for different work. One Rspack development build with cargo's target directory on the shared directory, in a guest of 20 vCPUs on one host, was counted under two guest cache modes. The first is how a span mounts a directory. The second, `cache=loose`, caches pages, attributes and names and never revalidates, so no span can ship with it. The two builds also differ in guest image, fixture copy and time of day.

| 9P messages on the directory | As spans mount it | `cache=loose` |
| --- | ---: | ---: |
| All | 5,070,451 | 875,871 |
| read | 1,117,323 | 4,522 |
| `getattr` | 1,014,290 | 69,993 |
| walk | 933,556 | 261,618 |
| write | 814,580 | 21,886 |
| `readdir` | 141,516 | 141,516 |
| open | 137,208 | 136,521 |
| Bytes read | 28.08 GB | 0.12 GB |
| Bytes written | 5.06 GB | 5.06 GB |
| Arrivals that found 16 requests in flight | 432,841 | 76,480 |

- As spans mount it, the build read 28.08 GB to write 5.06 GB. Ordinary reads and writes used `cache=mmap,directio` and reached the owner directly. Mapped pages could still be cached.
- The same 5.06 GB went out in 814,580 writes in one mode and 21,886 in the other.
- With the cache on, the walks, `readdir`, opens and `getattr` are what remained.

What this does not show: the speed of either workload on one machine or two, the host load of any run, a second run of any profile except the extract, or the requests a cache that revalidates would send.

## Span limits found on real projects

The [record](results/span-limits-2026-12-13.json) holds the runs behind four fixes and one open issue. The open and build runs through the one-machine `check.sh` row each used one member on one GX10. The final row contains two functional runs on two hosts.

| Limit | Before | After |
| --- | --- | --- |
| A span from an image with 1.9 GB in its home directory | Did not open in 360 s at `62d8fbe2` | Opened in 32.4, 32.8 and 35.6 s at `19c2ea72` |
| An Rspack build with cargo's target directory on a shared directory | Exit 1 at 3 m 18 s with "Too many open files" at `62d8fbe2` | Exit 0 after 999.8 s at `1a6aac79` |
| The same build on a share with the default 10-minute grant | Exit 1 at 600.4 s with "Permission denied" at `1a6aac79` | Exit 0 after 1,420.5 s at `f7dd107f` |
| `check.sh` with separate build and test output directories on disk, on one machine | | Exit 0 after 1,749.2 s at `f7dd107f`, in a 16,384 MiB guest |
| The same script on two machines, each job declared with `FABRIC_SPAN_COST=cpu:10m` | | Exit 0 after 1,311.9 s at `14c4c20d` and 916.2 s at `69e09202`, in two 16,384 MiB guests |

The builds ran hours apart under different load. Their times show what a shared target directory costs on that host and do not compare commits.

The last row is two runs across GX10 `9cebe9226ac5` and GX10 `22fff1fabc70`. Each placed one declared job on each machine, and every process a placed job started ran on its own machine. All 1,576 tests passed in both, and cargo finished in 15 m 56 s and 10 m 57 s. The command logs and process durations indicate that the first kept the build on the origin and the second kept the tests there. The records identify the placed processes as `sh` and omit their arguments. Both runs predate disk-backed root transfer. The runs show that the script works on two machines, and which job each run placed where. They differ from the row above in commit, load and placement, so they do not compare one machine with two, and they differ from each other in commit, load and placement, so the pair is not a measurement of placement either.

The historical WAL result at `4288c231` used two machines before mapping claims. With a SQLite database in WAL mode, a writer on one GX10 and a connection on the other that held a read transaction, the writer committed 3,000 to 4,355 rows and one row was left when the reader closed, in 6 of 6 runs on a span's `/tmp` and on a mounted directory. No query failed and the integrity check passed. A polling reader, a reader on the writer's own member and a rollback journal lost nothing. [Issue 180](https://github.com/ScriptedAlchemy/unkernel-runner-lab/issues/180) tracks it.

## Direct Span output on two machines

At `fe2c4f11` the caller shared the origin machine. One KVM guest on
each GX10 had 20 vCPUs and 4,096 MiB. A command on the origin read
128 MiB of output plus a line per producer from the other guest.
The origin hashed each stream and a separate local input. The table
shows the median and range of five runs. Caller CPU includes all threads
of the submitting process. It excludes both provider processes.

| Remote producers | Output, MiB/s | Caller CPU, ms |
| ---: | ---: | ---: |
| 1 | 87.1, 75.9 to 118.2 | 28.2, 20.3 to 32.8 |
| 8 | 91.7, 89.4 to 101.1 | 33.7, 24.2 to 121.3 |
| 32 | 94.3, 83.8 to 102.0 | 45.7, 32.7 to 54.4 |

Each round also ran a control that hashed at the producer and sent
only the digest. The order alternated. Both guests then compressed
different source archives with gzip in each configuration. The peer's
archive sent 701,040 bytes. Sending the archive took between 47 ms less
and 71 ms more than sending its digest, so the effect was inconclusive.

The [record](results/span-direct-two-host-2026-12-14.json) includes all
40 measured commands and 420 successful remote producers. TLS carried
stdout from `10.203.11.1` to `10.203.11.2` and credit back. The read-only
input mount used RoCEv2. The one-minute load ranged from 3.61 to 4.73
on the origin and 3.29 to 4.52 on the peer.

A separate profile found the caller's main thread idle in 13,104 of
14,079 samples, including setup. The run does not establish what limited
throughput. Moving the hash changes the work on each guest. For the
[three-machine experiment](../../scripts/measure-span/relay/README.md),
the separate caller's load was 53.58, above the limit of 10.

## Matched Span commands on two GB10 hosts

On December 13, 2026 UTC, the GX10 ran 79 of 80 hash workers on each first
command and the GN100 ran one. On the next command in the same guests, each
host ran 40. This [three-round comparison](results/span-matched-gb10-2026-12-13.json)
used the scheduler before it began estimating setup time for new CPU jobs.

| Median command time | GX10, 3 vCPUs | GX10, 6 vCPUs | GX10 and GN100, 3 vCPUs each |
| --- | ---: | ---: | ---: |
| Fresh session, one command | 4.553 s | 2.297 s | 4.689 s |
| First of two commands | 4.509 s | 2.270 s | 4.571 s |
| Second of two commands | 4.566 s | 2.322 s | 2.356 s |

Each worker hashed 32 MiB. Timing excludes guest startup, shutdown and output
verification. The six-vCPU guest matched the two guests’ combined CPU and RAM.
Its second-command times overlapped the distributed times. Competing workloads
changed during the series, so the small median difference is inconclusive.

## Resuming a matched Span benchmark

On December 14, 2026 UTC, two KVM guests each used 4 vCPUs and 2,048 MiB
on separate GX10 hosts. The first and steady commands each verified 80
outputs with the same combined SHA-256. Running the benchmark again with
the same output directory kept the saved pair and started no new run.
The origin recorded 160 local and two remote execs. The peer ran one
shell per command. This checks placement and reuse but says little about
how well the hosts shared the work.

The [issue 74 record](results/span-issue-74-resume-evidence-2026-12-14.json)
includes the boot IDs, reservations, CPU receipts and host load at
`3819fb01`. A separate guest with 4 vCPUs and 4,096 MiB verified 4,242
files across both commands of the seven-job base mix. In the distributed
mix the peer missed the initial hello. That sample failed.

The hardware run predates the stricter resume checks. Each selected provider
must report a distinct boot ID. Its saved ID, reservation and online CPU
count must agree with the diagnostics and plan. A persistent sample also
needs complete lifecycle timings and a successful steady command.
The benchmark remeasures an affected step, including a warm-up, when a saved
success lacks that evidence. Failed attempts retain their diagnostics.

Host contention and periods with only 9 to 16 GiB available on the peer
prevented the comparison with 20 vCPUs per guest on two idle hosts.
The five alternating rounds needed for a speedup claim remain unmeasured.

## Physical Span placement

On December 13, 2026 UTC, native Fabric guests verified all 80 synthetic 1 GiB hashes in each of three runs. In the two-host run, automatic placement put 40 workers on the GX10 and 40 on the GN100. A newer build added Mac Studio as a third member. There, automatic placement put 79 workers on the GX10, 1 on the GN100 and none on Mac Studio, and explicit placement put 27, 27 and 26 on the same three. Each configuration ran once. The runs establish placement and output correctness. They do not measure speedup or repeatability. [Physical Span placement record](results/span-physical-placement-2026-12-13.json)

## Historical: Last shared-guest trials

These trials closed the question of one Linux guest spanning hosts. The guest was the emulated Wasm guest with software page coherence between hosts, run from a historical stage because its runtime and pager are no longer in this tree. The harnesses were deleted after these records.

| Trial | Recorded times | What it shows |
| --- | --- | --- |
| [Two GX10s over direct RDMA, four guest vCPUs](results/shared-guest-locality-2026-12-08.json) | 16 integer sums: 30.97 and 28.69 s on the primary's two CPUs, 13.19 and 13.80 s on both members, 13.42 and 13.15 s with each process tree pinned to one member. 12 ordinary executables: 9.25 and 8.77 s, 4.28 and 4.70 s, 4.55 and 4.47 s | Independent processes used both members. Pinning a process tree to a member cut page traffic by about a quarter without a consistent time gain. The one-member arm still paged across hosts, so it is not a standalone two-core machine |
| [Acer and two GX10s over TCP, six guest vCPUs](results/acer-shared-guest-capacity-2026-12-08.json) | 12 integer jobs: 5.34 and 5.30 s on the Acer's two CPUs, 4.26 and 3.92 s with the first GX10, 6.19 and 5.06 s on all three, 4.84 and 6.89 s on all three with pinned process trees | The third host gave no consistent gain. Other host load was uncontrolled |
| [The same three hosts, functional checks](results/three-host-coherent.json) | One boot ID on all six CPUs, a NUMA node per host, six pinned threads adding one heap word to 6,144, arms between 5.3 and 8.1 s | One kernel ran correctly across three machines. No arm was faster than another, and the RDMA bridge did not come up on three hosts |
| [Foreground latency on the Acer while both GX10s work](results/acer-guest-responsiveness-2026-12-08.json) | Wake lateness p95 and p99 under load: 110 and 195 ms in the shared guest, 0.63 and 1.14 ms with one Wasm guest per host, 0.26 and 0.45 ms with one native VM per host. Slowest worker: 22.5 s, 6.9 s and 3.5 s | In a shared guest the foreground waits on the other hosts. With a guest per host it does not, and the work finishes sooner. The native workers overlapped only about half of each timed window |
| [Popcorn Linux thread migration, one ARM64 KVM guest per host](results/popcorn-arm64-kvm-2026-12-08.json) | Three workers: 221 ms on one kernel, 269 ms on three with private memory, 1,661 ms on three sharing one counter. Migration round trip 6.7 ms and remote first touch 0.6 ms over QEMU UDP, 170 ms and 43 ms over QEMU TCP | Threads of one process ran on three machines and returned correct results, and were slower than on one. Programs must call the migration library. Guest RoCE was not available, so the links carried ordinary IP |
| [Read-ahead switch in the pager](results/hotbox-pager-ablation.json) | 2.41 to 2.62 s in every arm | The switch engaged and changed nothing measurable |
| [Linux memory tiering in one x86-64 KVM guest](results/tpp-numa-tiering.json) | 8,192 pages promoted with tiering on, none with it off | Upstream tiering moves pages inside one kernel. Both tiers were host RAM, so this is not a remote-memory timing |

Two transport checks ran on the same hardware and their scripts were also deleted. NCCL completed one all-reduce on the three GPUs over RoCE, and a UCX program moved a 462,376-byte file between CPU processes over `rc_mlx5` on each of the three direct links with matching digests. Both show that the direct links carry RDMA. Neither runs a guest.

## Native VM on the ARM fleet

Hardware, 2026-12-06, 09:57–10:08 UTC. Every guest in this section that says native-VM ran under KVM on the arm64 image whose manifest SHA-256 is `771478db…a830`. Its receipts name `native-vm`, `kvm` and that image, and no receipt carries a fallback. The Wasm control ran kernel `3ab309e0…c324`. Hosts: spark-a (node-beta) and spark-b (node-alpha), both GX10 with 20 cores, and spark-gn100 (node-gamma), an Acer Veriton GN100 with 20 cores. Each ran `~/fabric-hw/repo4`, the `95ec4e6` tree plus `dist/` and kernels, on Node v24.23.0. Before any timing, `fabric doctor` printed `native-vm (native) ready via kvm. Image SHA-256 771478db…` on all three. The GX10 load averages were 1–2. The Acer ran its own work at load 3–5, with about 9 GiB of its 121 GiB free.

The fabric formed with no address, port or host name typed. The Mac's default route goes through a VPN `utun` interface, and the Mac still advertised its LAN address:

```
(mac)   $ fabric up --fabric-name j2n --name mac
        Fabric j2n provider mac SHA256:f2f43fd3… at https://192.168.231.92:60093
(spark-a) $ fabric join --name spark-a --invite-file a.invite   → https://192.168.231.63:38787
(spark-b) $ fabric join --name spark-b --invite-file b.invite   → https://192.168.231.248:34787
(acer)  $ fabric join --name spark-gn100 --invite-file c.invite → https://192.168.231.167:36489
(mac)   $ fabric ls
PROVIDER  STATE  ID  BACKENDS
mac  ready  SHA256:f2f43fd3…  wasm,native-vm
spark-a  ready  SHA256:76443207…  wasm,native-vm
spark-b  ready  SHA256:8a12ba1c…  wasm,native-vm
spark-gn100  ready  SHA256:38970622…  wasm,native-vm
(mac)   $ fabric batch pinned.jsonl     # one job pinned to each provider
#1 exit 0 · mac · native-vm (vz)   #2 spark-a, #3 spark-b, #4 spark-gn100 · native-vm (kvm)
4 done, 0 failed, 0 queued · 0.42 s
```

The benchmarks used two fabrics without the Mac, because `fabric bench fleet` places the all arm on every enrolled provider. Fabric n2 held spark-a and spark-b. Fabric n3 held all three Linux hosts. Every run below was launched from spark-a.

### `fabric bench fleet`, 24 small jobs

These are the 24 digest-checked jobs of `fabric bench fleet`: 1, 8 or 24 MiB each, with one or two vCPUs and 256 MiB of RAM. The one arm pins every job to spark-a. Records ran in this order. Inside each record, the arm order is one, all, all, one, one, all.

| Order | Record | Backend, fabric | one (3 rounds) | all (3 rounds) | Median one / all |
| --- | --- | --- | --- | --- | --- |
| 1 | [09-57-07](results/fleet-2026-12-06T09-57-07.224Z-ef59bb91-95e9-4ee4-9046-9dad07d9a4fe.json) | native-VM, 2 GX10 | 4.82, 5.01, 4.85 s | 2.98, 2.71, 2.82 s | 4.85 / 2.82 s |
| 2 | [09-57-31](results/fleet-2026-12-06T09-57-31.455Z-8568396d-2fed-40ea-bc5d-f6eff76012de.json) | Wasm, 2 GX10 | 8.59, 8.83, 8.43 s | 4.53, 4.48, 4.52 s | 8.59 / 4.52 s |
| 3 | [09-58-12](results/fleet-2026-12-06T09-58-12.324Z-d9a88c62-3ccc-495d-9603-0539c493931c.json) | native-VM, 3 hosts | 4.97, 4.94, 4.92 s | 2.13, 2.02, 2.10 s | 4.94 / 2.10 s |
| 4 | [09-58-34](results/fleet-2026-12-06T09-58-34.478Z-aaf31675-016e-4981-a29c-31c376a9d8d4.json) | native-VM, 3 hosts | 5.14, 5.00, 4.96 s | 2.15, 2.01, 2.12 s | 5.00 / 2.12 s |
| 5 | [09-58-56](results/fleet-2026-12-06T09-58-56.894Z-b013c533-9d9d-4519-af2c-2d90fd1a87f3.json) | Wasm, 2 GX10 | 8.87, 8.57, 8.69 s | 4.53, 4.58, 4.52 s | 8.69 / 4.53 s |
| 6 | [09-59-38](results/fleet-2026-12-06T09-59-38.062Z-7faa1de9-35e0-4494-a0ac-ef1b046fd389.json) | native-VM, 2 GX10 | 5.06, 4.84, 4.96 s | 2.80, 2.83, 3.01 s | 4.96 / 2.83 s |
| 60d7f0f | [08-48-29](results/fleet-2026-12-06T08-48-29.971Z-2985fcff-5178-44d4-b5f9-05e63db916d3.json) | Wasm, 2 GX10 at load 10–13 | 8.71, 8.65, 8.49 s | 4.51, 4.52, 4.50 s | 8.65 / 4.51 s |

All seven records, native and Wasm, combine their job digests to the same value, `51154ccf…`. In the all arm, the three-host runs split the jobs 8–10 / 7–8 / 7–8. On native VMs, the median guest boot was about 105 ms and the median in-guest exec about 30 ms. On Wasm, boot was about 42 ms and exec about 121 ms.

### `fabric batch`, 24 heavier jobs

These are the audit's J3 jobs: each hashes a job header plus 64, 128 or 256 MiB of zeros. The one arm is a JSON file that pins every job to spark-a and names no backend. The two and three arms are plain command lines, so the provider chose the native VM by itself. The Wasm control files set `"backend":"wasm"`. Wall time is measured around the `fabric batch` process. [Record of the runs](results/batch-native-vm-arm-2026-12-06.json)

| Order | Arm | Backend | Wall | Jobs per provider | Digest |
| --- | --- | --- | --- | --- | --- |
| 1 | one | native-VM | 15.79 s | 24 spark-a | `fc6bc536…` |
| 2 | two | native-VM | 8.66 s | 15 spark-a, 9 spark-b | `fc6bc536…` |
| 3 | three | native-VM | 6.15 s | 9 spark-a, 8 spark-b, 7 spark-gn100 | `fc6bc536…` |
| 4 | one | Wasm | 48.63 s | 24 spark-a | `fc6bc536…` |
| 5 | two | Wasm | 25.66 s | 15 spark-a, 9 spark-b | `fc6bc536…` |
| 6 | two | Wasm | 25.50 s | 14 spark-a, 10 spark-b | `fc6bc536…` |
| 7 | one | Wasm | 48.55 s | 24 spark-a | `fc6bc536…` |
| 8 | three | native-VM | 6.31 s | 9 spark-a, 8 spark-b, 7 spark-gn100 | `fc6bc536…` |
| 9 | two | native-VM | 8.55 s | 16 spark-a, 8 spark-b | `fc6bc536…` |
| 10 | one | native-VM | 15.83 s | 24 spark-a | `fc6bc536…` |

The 60d7f0f audit measured Wasm at 48.67 and 48.88 s on one GX10, and at 25.54 and 25.50 s on two. Its digest was the same `fc6bc536…`. In-guest exec medians for 64, 128 and 256 MiB were 209, 415 and 826 ms on native VMs, on every host including the Acer. On Wasm they were 841, 1607 and 3038 ms.

### Native VM against Wasm

| Workload | One GX10 | Two GX10 |
| --- | --- | --- |
| 24 small jobs, same session | 4.85–4.96 s against 8.59–8.69 s: 1.73–1.79× | 2.82–2.83 s against 4.52–4.53 s: 1.60–1.61× |
| 24 small jobs, against the 60d7f0f record | 4.85–4.96 s against 8.65 s: 1.74–1.78× | 2.82–2.83 s against 4.51 s: 1.59–1.60× |
| 24 heavier jobs, same session | 15.79–15.83 s against 48.55–48.63 s: 3.07–3.08× | 8.55–8.66 s against 25.50–25.66 s: 2.94–3.00× |
| 24 heavier jobs, against the 60d7f0f audit | 15.79–15.83 s against 48.67–48.88 s: 3.07–3.10× | 8.55–8.66 s against 25.50–25.54 s: 2.94–2.99× |

The gain grows with the work done inside the guest. For the small jobs, the native VM's longer boot takes back much of its 4× faster exec. The 60d7f0f records ran while both GX10s carried other work at load 10–13, and this session ran at load 1–2. Today's Wasm times are within 1% of those records. For these jobs, one single-vCPU guest at a time on a 20-core host, the background load made no visible difference. That says nothing about busier hosts or larger guests.

Adding a third host helped native guests: 4.94 s to 2.10 s on the small jobs, and 15.8 s to 6.2 s on the heavier ones, against 2.82 s and 8.6 s on two. The Acer matched the GX10 per job. Wasm did not run on three hosts.

`fabric bench local` runs one cold single-vCPU guest per job on one host, three rounds per arm. Median wall time:

| Workload | node-beta, 06:33 UTC, image `771478db…` | node-alpha, 22:31 UTC, image `f6215b84…` |
| --- | --- | --- |
| hash-256-mib, Wasm | 2.83 s | 2.85 s |
| hash-256-mib, native VM | 1.00 s: 2.8× | 1.08 s: 2.6× |
| small-file-build, Wasm | 0.79 s | 0.77 s |
| small-file-build, native VM | 0.30 s: 2.7× | 0.34 s: 2.3× |

The second run used `main` at `6ecd168`, whose image adds `/dev/console` and `/dev/null` to the initramfs, on the other GX10 at load 3.5 while `tensorfold` held its GPU. The first ran with the 1-minute load at 7.5. Native execution matches within 1% on the hash (825 against 830 ms) and differs by 6% on the small build (149 against 141 ms). Most of the difference sits in boot, whose three samples spread from 103 to 210 ms in the second run. Three rounds on two different hosts cannot separate the image change from boot noise. [First record](results/local-2026-12-06T06-33-29.387Z-ab86866e-9dd3-4334-bff8-e0c75dbf856e.json), [second record](results/local-2026-12-06T22-31-41.214Z-c33bb51e-fbfa-43a0-959b-0e45c763d4b8.json).

### Workspace builds

Workspace commands run as host processes, so the native VM does not change them. These runs only check that three owners work together and measure the Acer. spark-gn100 and spark-b approved spark-a with `fabric approve … --workspace-commands`. One `fabric shell` built `packages/contract` in `/workspace/alpha`, `/workspace/beta` and `/workspace/gamma` at the same time. Each build ran on its owner, node-beta, node-alpha and node-gamma, and each wrote 26 JS files only on its own host. The shell exited 0.

| Order | Record | Owners, first is the one arm | one cold / warm (median) | all cold / warm (median) |
| --- | --- | --- | --- | --- |
| 1 | [10-05-31](results/workspace-2026-12-06T10-05-31.606Z-97f7c295-f869-443d-ac6f-6def6c66accd.json) | spark-a, spark-b | 4.03 / 3.43 s | 2.52 / 2.22 s |
| 2 | [10-06-09](results/workspace-2026-12-06T10-06-09.902Z-1413d0da-67b0-4ef6-9e83-7eed1c5179c8.json) | spark-a, spark-b, spark-gn100 | 3.99 / 3.41 s | 1.72 / 1.48 s |
| 3 | [10-06-57](results/workspace-2026-12-06T10-06-57.167Z-d6c905ba-d7be-4e20-be6e-dadb7586c1ca.json) | spark-gn100, spark-a, spark-b | 5.02 / 4.35 s | 1.68 / 1.48 s |
| 60d7f0f | [08-52-28](results/workspace-2026-12-06T08-52-28.804Z-265a61a9-1e0d-4d17-9204-c122da2c2684.json) | spark-a, spark-b at load 10–13 | 4.02 / 3.43 s | 2.60 / 2.21 s |

Each record holds one cold and one warm digest across all of its runs, and they match the 60d7f0f record: `9493d933…` and `90fd56e5…`. On its own, the Acer took 26–28% longer than a GX10, while it ran other work under memory pressure.

What this section does not show: idle hosts (the Acer was busy throughout), cold page caches (every arm ran after earlier runs), more than one guest per provider at a time (each provider runs one guest), native-VM guests on mounts, guests spanning two hosts, and a Wasm three-host arm. Each `fabric bench` record has three rounds, and the batch arms ran twice each.

### Concurrent admission

Hardware, 2026-12-06, 10:31–10:42 UTC, about 25 minutes after the runs above, on the same hosts and the same arm64 image (`771478db…a830`). Each host ran `~/fabric-hw/repo5`: `main` at `3d96699`, where a provider admits guests while their requested cores and declared RAM fit, plus `dist/`. Before any timing, `fabric doctor` printed `native-vm (native) ready via kvm` on all three. Every receipt names `native-vm`, `kvm` and that image, and none carries a fallback. Serial arms restarted every provider in the fabric with `--max-jobs 1`, which restores the earlier one-guest behaviour. Concurrent arms restarted them with no cap. Every host was running a root-owned GPU job, `tensorfold`, that held about 99 GiB of its unified memory, which left 9–11 GiB available. The GX10 load averages were 1–3 before the session and reached 8 between back-to-back runs. The Acer's were 3–7 from its own work. [Every run, with its host samples and guest overlap](results/batch-concurrent-admission-arm-2026-12-06.json)

**Admission compared.** Fabric n2 held spark-a and spark-b, and the sessions alternated serial and concurrent admission. Each session ran `fabric bench fleet --backend native-vm --rounds 3`. Its one arm pins every job to spark-a, and its all arm uses both GX10s. The session then ran the 24 heavier `fabric batch` jobs, first pinned to spark-a and then unpinned. Bench cells give three rounds in record order. Batch cells give one run.

| Order | Admission | Record | 24 small, one GX10 | 24 small, two GX10 | 24 heavier, one | 24 heavier, two |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | serial | [10-32-23](results/fleet-2026-12-06T10-32-23.263Z-69d4a719-c2d9-40fa-87d7-0b4b26864804.json) | 5.01, 4.89, 4.93 s | 2.72, 2.73, 2.81 s | 15.79 s | 8.60 s |
| 2 | concurrent | [10-33-45](results/fleet-2026-12-06T10-33-45.174Z-acefcd5d-3277-4100-bb1d-aea71b01ccdf.json) | 0.98, 0.93, 0.93 s | 0.73, 0.82, 0.89 s | 2.50 s | 2.14 s |
| 3 | concurrent | [10-34-29](results/fleet-2026-12-06T10-34-29.410Z-4911eb62-1c9f-4e31-b93b-2ed5f24a8400.json) | 0.93, 0.83, 0.87 s | 0.73, 0.82, 0.73 s | 2.38 s | 2.01 s |
| 4 | serial | [10-35-13](results/fleet-2026-12-06T10-35-13.132Z-35959764-68eb-4962-a4b3-f3950bce9d54.json) | 5.00, 4.93, 5.10 s | 2.75, 2.85, 2.78 s | 15.92 s | 8.58 s |
| 5 | serial | [10-36-35](results/fleet-2026-12-06T10-36-35.477Z-290adbca-17da-4517-b387-bc29341d31a6.json) | 4.86, 4.93, 4.85 s | 2.91, 3.14, 2.99 s | 15.94 s | 8.65 s |
| 6 | concurrent | [10-37-58](results/fleet-2026-12-06T10-37-58.269Z-89ba5091-4e41-44f5-87bc-dededa5f4973.json) | 1.12, 0.97, 0.96 s | 0.70, 0.86, 0.80 s | 2.43 s | 2.29 s |

The serial arms reproduce the `95ec4e6` run: 4.86–5.00 s against 4.85–4.96 s for the small jobs, and 15.79–15.94 s against 15.79–15.83 s for the heavier jobs on one GX10. With concurrent admission, one GX10 finished the small jobs 5.0–5.7× faster (bench medians 0.87–0.97 s against 4.86–5.00 s) and the heavier jobs 6.3–6.7× faster. On two GX10s the gain was 3.3–4.1× and 3.7–4.3×. Every bench record combines its job digests to `51154ccf…`, and every heavier batch run combines to `fc6bc536…`, as in the `95ec4e6` records.

Guests overlapped. The bench records time each guest's `booted` and `stopped` events at the client. In the serial records no two guests on one provider overlapped. In the concurrent records, 8–13 guests overlapped on spark-a in the one arm. In the all arm, 7–10 overlapped on spark-a and 5–7 on spark-b. These jobs ask for one or two vCPUs, so 20 cores hold about 13. The host sampler counted QEMU processes every 0.2 s. It saw 20 at once on spark-a in each pinned heavier run, whose guests take one vCPU each, and 12 on each GX10 in the unpinned runs. Overlap costs some per-guest time. Median boot rose from about 100 ms to 130–490 ms. The median exec of the heavier jobs rose from 415 ms to 429–510 ms with 20 guests on a host. It stayed at 415–421 ms with 8–12 per host.

**Scaling with concurrency on.** Fabric n3 added spark-gn100. Medians of three rounds, except as noted.

| Workload | One GX10 | Two GX10 (n2) | Two GX10 and the Acer |
| --- | --- | --- | --- |
| 24 small, `fabric bench fleet` | 0.87–0.97 s on n2, [0.89 s](results/fleet-2026-12-06T10-39-27.351Z-67814c0a-66b1-46db-976b-ed9401a98f33.json) and [0.90 s](results/fleet-2026-12-06T10-39-43.810Z-8116b6fa-e254-4431-a144-05465fde399b.json) on n3 | 0.73–0.82 s | 0.69 s (0.66, 0.69, 0.70 s), then 0.58, 0.58 s and a lost guest |
| 24 heavier, `fabric batch` | 2.38–2.50 s on n2, 2.40 and 2.37 s on n3 | 2.01–2.29 s | 1.77, 1.87 s, 8 jobs per host |

Spreading the 24 jobs over more hosts now saves little. Most of the gain from three hosts came from running guests at the same time, which one GX10 now does by itself.

**Bigger batches.** These runs used 60 heavier jobs and 120 small ones. The small ones are shaped like the bench jobs: 1, 8 or 24 MiB, one or two vCPUs and 256 MiB each. Each job's digest was compared with a host-computed SHA-256. The 60 heavier jobs combine to `e5086d20…` and the 120 small ones to `49c71827…` in every run.

| Order | Jobs | Hosts | Admission | Wall | Jobs per host (a / b / Acer) | Peak QEMU per host |
| --- | --- | --- | --- | --- | --- | --- |
| 107 | 60 heavier | one GX10 | concurrent | 3.89 s | 60 | 20 |
| 108 | 60 heavier | three | concurrent | 2.75 s | 20 / 20 / 20 | 20 / 20 / 13 |
| 109 | 120 small | three | concurrent | 2.49 s | 44 / 37 / 39 | 13 / 11 / 9 |
| 110 | 120 small | one GX10 | concurrent | 3.84 s | 120 | 14 |
| 111 | 60 heavier | three | concurrent | 2.91 s | 20 / 20 / 20 | 20 / 20 / 15 |
| 112 | 60 heavier | one GX10 | concurrent | 3.89 s | 60 | 20 |
| 113 | 120 small | one GX10 | concurrent | 3.81 s | 120 | 13 |
| 114 | 120 small | three | concurrent | 2.34 s | 44 / 39 / 37 | 11 / 10 / 10 |
| 115 | 60 heavier | one GX10 | serial | 39.27 s | 60 | 1 |
| 116 | 60 heavier | three | serial | 14.29 s | 20 / 20 / 20 | 1 / 1 / 1 |
| 117 | 120 small | three | serial | 10.08 s | 43 / 38 / 39 | 1 / 1 / 1 |
| 118 | 120 small | one GX10 | serial | 25.18 s | 120 | 1 |

On one GX10, concurrency cut the 60 heavier jobs from 39.3 s to 3.9 s (10×) and the 120 small ones from 25.2 s to 3.8 s (6.6×). Three hosts with concurrency were 1.3–1.4× faster than one concurrent GX10 for the heavier jobs and 1.5–1.6× for the small ones. One concurrent GX10 beat three serial hosts by 3.7× and 2.6×. On these hosts, admitting guests concurrently now matters more than spreading them across machines. The serial arms ran once each, after the concurrent arms.

**The host during concurrent runs.** At 20 heavier guests, spark-a's QEMU processes summed to 3.0 GiB of RSS, about 150 MiB each, although each guest declared 1990 MiB. MemAvailable fell to 7.2 GiB at the lowest. The 1-minute load average peaked at 7.9, but it lags these 2–4 s bursts. A watchdog that would have killed the guests below 3 GiB available never fired. More than 1.5 s from any run, 2,372 samples on the three hosts found no `setpriv` helper and at most one QEMU process. That happened in two samples, each under 32 MiB, when a provider restarted and probed its native VM. After the last run, every host had no provider, guest or helper process.

Admission counts declared RAM against a budget derived from physical RAM (see [guest memory admission](../fabric/MEMBERSHIP.md#guest-memory-admission)). Each provider therefore admitted 20 × 1990 MiB, 39 GiB of declarations, while about 10 GiB was available. It fit because these guests touch about 150 MiB each. These runs do not show what happens when guests touch their declared RAM at this concurrency on a host whose memory is held by other work.

**A guest whose init exited.** In round 3 of the three-host all arm of [10-39-43](results/fleet-2026-12-06T10-39-43.810Z-8116b6fa-e254-4431-a144-05465fde399b.json), one guest was lost. The console tail reads `Kernel panic - not syncing: Attempted to kill init! exitcode=0x00000200` at 0.095 s uptime. The guest agent, which runs as init, exited with status 2 before it reported a result, and it printed nothing to the console. The scheduler reported the job lost and did not replay it, as it should. That bench arm was not run again. The failure reproduces without the scheduler. `runNativeJob` started 3,000 bench-shaped guests on each host with 20 cores in use. It lost 0 guests on spark-a, 2 on spark-b and 49 on the Acer, every one of them a one-vCPU guest, at 0.05–0.17 s of guest uptime. The Acer then ran 1,500 guests of the same mix one at a time and lost none of its 750 one-vCPU guests. At the concurrent rate, about 25 losses would be expected. The initramfs has no `/dev/console` node, so these runs do not show whether the agent's error message could reach the console. The cause is unknown. [Reproduction record](results/native-vm-init-exit-2026-12-06.json)

What this section does not show: idle hosts or free memory (the GPU job held about 99 GiB on each host), cold caches (one session, after earlier runs), more than one session, guests that touch their declared RAM, jobs that share files or memory, long jobs, provider loss and Wasm. The bench records label a run's admission only through this section and the batch record, since `fabric bench` does not record provider flags.

#### Live-memory guard

Hardware, 2026-12-06, 11:42–12:18 UTC, on the same three hosts, about an hour after the runs above. Each host ran `~/fabric-hw/repo6`: `main` at `f529dd4` plus `dist/`. At that revision admission also checks live available memory against a floor, and it reserves a 256 MiB working-set estimate for each guest until it boots. The image was `f6215b84…`, whose init has `/dev/console` and `/dev/null` ([init fix](results/native-vm-init-console-fix-2026-12-06.json)), so these runs differ from the ones above in both code and image. Before any timing, `fabric doctor` printed `native-vm (native) ready via kvm` with that image on all three hosts. Every receipt names `native-vm`, `kvm` and `f6215b84`, and none carries a fallback. The default floor is the larger of 1 GiB and 5% of physical RAM: 6335 MiB on spark-a and 6228 MiB on spark-b and the Acer. The GPU job still held about 99 GiB on each host, which left 7.1–12.1 GiB available during runs. The Acer's load average was 4–13 from its own work. [Every run, refusal, host sample and offer sample](results/batch-memory-guard-arm-2026-12-06.json)

**Losses.** None. Seven bench records ran 1,008 guests and 52 `fabric batch` runs ran 7,880, including the 5,000 stress guests pinned to the Acer. Every run exited 0 with every job done. The 60 heavier jobs combine to `e5086d20…`, the 120 small ones to `49c71827…` and each bench run to `51154ccf…`, as in the earlier records.

**Against the previous record, and with the floor changed.** Phase A ran three bench records and phase B the eight batch runs of the previous record's orders 107–114, all at the default floor. Phase C then restarted the providers for each arm, alternating the default floor with `--memory-floor-mib 0` and `2048`, three arms of each. Phase E alternated floor 0 with the default for the bench. The table gives wall seconds for batches and bench medians in run order.

| Workload | Previous record | Default floor, phases A and B | Default floor, alternating | Floor 0 | Floor 2048 |
| --- | --- | --- | --- | --- | --- |
| 60 heavier, one GX10 | 3.89, 3.89 s | 4.65, 5.03 s | 3.81, 3.89, 3.97 s | 3.97, 3.76, 4.05 s | 3.88, 4.00, 3.99 s |
| 60 heavier, three hosts | 2.75, 2.91 s | 2.93, 2.61 s | 2.88, 2.86, 2.73 s | 2.79, 2.47, 2.26 s | 2.32, 2.73, 2.84 s |
| 120 small, one GX10 | 3.84, 3.81 s | 3.86, 4.07 s | 3.93, 3.95, 3.83 s | 3.78, 3.86, 3.92 s | 3.82, 3.89, 3.90 s |
| 120 small, three hosts | 2.49, 2.34 s | 2.72, 2.30 s | | | |
| 24 small bench, one GX10 | 0.93, 0.87, 0.97 s | 0.92, 1.01, 0.96 s | 0.88, 0.94 s | 0.96, 0.90 s | |
| 24 small bench, two GX10 | 0.82, 0.73, 0.80 s | 0.94, 0.97, 0.91 s | 0.69, 0.67 s | 0.71, 0.79 s | |

Phases A and B include the slowest runs: 60 heavier jobs on one GX10 in 4.65 and 5.03 s, and bench medians on two GX10s of 0.91–0.97 s. In the alternating arms, the default floor returned to the previous record's range, and floor 0 and floor 2048 overlap it. So those slow runs came from the session rather than the guard. Peak QEMU per host matched the previous record: 19–20 heavier guests on spark-a and 13–14 small ones. A possible small effect remains in the three-host heavier arm. There, the scheduler's view of spark-b and the Acer showed less than one working set of headroom with free cores in 2–4 of 10–11 samples per run at the default floor, and in none at 0 or 2048. Those arms took 2.73–2.88 s against 2.26–2.79 s and 2.32–2.84 s. The ranges overlap, and three runs per arm cannot separate a 0.1–0.4 s effect from noise.

**Refusals.** Providers refused 1,596 guest starts across the session: 1,473 for free cores, 123 for live headroom and none for the declared budget. One headroom refusal came in phase B: spark-a had 10,212 MiB available, a 6,335 MiB floor and 4,864 MiB reserved for 19 starting guests. The other 122 came on the Acer in the two default-floor four-client arms, with 9,248–10,060 MiB available and 2,816–3,584 MiB reserved for 11–14 starting guests. Every refused guest was retried and finished. A single `fabric batch` client produces few refusals, because its scheduler places jobs only within the offer the provider publishes. When the offer lacks headroom, the job waits on the client and nothing is printed. An offer poller on spark-a recorded those waits as samples with less than 256 MiB of headroom while cores were free. Bench runs had none in 308 provider samples. In batch runs the share per provider ranged from none to 10 of 20 samples, in run 106, the slowest. At its lowest, spark-a had 891 MiB above its floor.

**1,000 guests on the Acer.** Every job was pinned to spark-gn100 and shaped like the bench jobs.

| Order | Clients | Floor | Wall | Lost | Refusals: cores / live headroom | Jobs refused at least once | Peak QEMU |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 201 | 1 | default | 46.8 s | 0 | 0 / 0 | 0 | 9 |
| 211–214 | 4 × 250 | default | 75.5 s | 0 | 310 / 105 | 333 | 10 |
| 221–224 | 4 × 250 | 0 | 87.1 s | 0 | 403 / 0 | 382 | 11 |
| 231–234 | 4 × 250 | default | 69.8 s | 0 | 395 / 17 | 361 | 10 |
| 241–244 | 4 × 250 | 0 | 57.0 s | 0 | 365 / 0 | 337 | 11 |

Four independent clients took 1.2–1.9× as long as one client for the same 1,000 guests, at either floor. Each client reserves only its own jobs, so all four send jobs the provider has no cores for. A refused job waits 500 ms before its next try. The spread between arms with the same floor (57.0 against 87.1 s) is larger than the difference between floors. The Acer's MemAvailable stayed at or above 9,113 MiB during every stress arm.

**The floor.** These runs give no reason to change the default. The floor took 6.1–6.2 GiB of the 7.1–12.1 GiB available. The 0.9–6.0 GiB left above it covered the 256 MiB estimates of more guests than 20 cores admit at once for these job shapes. The guard was not far from blocking on these hosts. At about 6.4 GiB available, a GX10 or the Acer would admit no new guest at all, and a 20-guest burst of these jobs used about 3 GiB of RSS. These runs never went below 7,226 MiB, so they do not show that case.

What this subsection does not show: free memory, guests that touch their declared RAM, a host held near its floor by other work, cold caches, more than one session, long jobs and provider loss. It also omits refusals inside `fabric bench`, which does not record them. The offer poller took one sample every 250–800 ms, so it can miss short waits. The runs were alternated, but each floor had only two to three per workload. The image also differs from the previous record's.

## Historical: Cold reads

Each of 64 trials used two fresh processes and a new 16 MiB Wasm memory. The primary seeded 256 pages. The secondary faulted them in and hashed every byte in sequential or seeded shuffled order. Every SHA-256 digest matched. Four paired repetitions rotated the policies through all four positions. The table gives median useful MiB/s as seen by the reader, including SHA-256. [Per-trial results](results/cold-reads.csv)

| Access and contents | Demand | Read-ahead | LZ4 | Read-ahead + LZ4 |
| --- | ---: | ---: | ---: | ---: |
| Sequential, mostly zero | 43.4 | 85.9 | 31.8 | 80.0 |
| Sequential, pseudorandom bytes | 38.3 | 91.1 | 43.5 | 107.8 |
| Shuffled, mostly zero | 35.9 | 38.6 | 34.5 | 32.5 |
| Shuffled, pseudorandom bytes | 42.1 | 37.5 | 39.4 | 42.4 |

Read-ahead issued 169 predictions per sequential scan and zero during every shuffled scan. LZ4 reduced 16 MiB of mostly zero pages to a median of 70,399 payload bytes. All pseudorandom pages used raw frames. The two processes ran on different physical hosts. These scans measure one read pattern and exclude guest boot.

## Historical: Guest workloads

The cluster harness was removed. The trial record preserves the measurements from that harness. [Per-phase measurements and fault counts](results/guest.csv)

The historical matrix used four vCPUs (two per host) and 320 MiB of guest RAM. With two NUMA nodes, Linux assigned the lower and upper halves of guest physical memory to the nodes. The harness verified vCPU membership against the host split. The pager could move ownership after a fault. The read-ahead arm allowed up to two speculative requests per host after forward page misses. With compression enabled, the pager used CPU LZ4 blocks and sent raw pages when smaller.

The scan reads a word every 64 KiB of guest virtual address space. The counter tests perform 100,000 checked increments. They cover one shared address, two adjacent counters and two counters 64 KiB apart in **guest virtual memory**. `cpu=1` places both writers on the first host, `cpu=3` splits them, and `cpu=-1` lets the guest choose. The program checks pinned affinity and records each writer’s finishing CPU. The guest timer includes scheduling and joining the threads. Host command time also includes starting the program.

The same NUMA-capable kernel image was used for this four-vCPU matrix. Each row covers one boot and all 33 checked application invocations (three per workload/placement combination). Application totals exclude boot, setup and the optional learned-placement trials. Boot timing includes topology verification when two nodes are requested. The runs took place sequentially on live systems. [Locality workload](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/86029fbf1c0e42989cf67fddafb49ea1bde99ca3/lab/demos/workloads/locality.mjs)

| Linux NUMA nodes | Page policy | Boot seconds | Boot payload GiB | Application seconds | Application payload GiB |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Demand, raw | 31.7 | 2.074 | 162.5 | 12.748 |
| 1 | Demand, LZ4 | 57.6 | 0.377 | 121.3 | 0.859 |
| 1 | Read-ahead, LZ4 | 51.2 | 0.282 | 125.4 | 0.885 |
| 2 | Demand, raw | 52.2 | 3.878 | 147.5 | 10.821 |
| 2 | Demand, LZ4 | 56.0 | 0.197 | 151.7 | 0.803 |

With one node and raw pages, the in-guest shared-counter median was 261 ms for writers pinned together and 1,118 ms for writers split across the Sparks. With LZ4 the corresponding times were 233 ms and 657 ms. The two-round placement learner selected the same host for the shared counter in both fresh trials. For the independent counters its choices varied. Exposing two NUMA nodes did not produce a consistent overall time improvement. Page-request wait is summed across requests that can overlap; it can exceed elapsed time.

### Guest JIT in the two-host benchmark

The former two-host runner recorded the effective JIT or interpreter mode at boot.

Four fresh 256 MiB Linux guests ran on an Apple M1 Ultra with Node 26.12.1, using two separate Node processes connected by a Unix socket and one guest CPU per process. With the stock SDK and kernel SHA-256 `b116e5c2b5c266dd511b190126b8c52573b7b1bee2c165d80304254cc4344f89`, BusyBox `sha256sum` hashing its own executable twelve times in one invocation took 1.88 and 1.95 s in the interpreter, versus 0.39 and 0.41 s with the JIT. The `gzip -1 -c /bin/busybox | gzip -dc | sha256sum` pipeline varied from 3.61 to 11.22 s across interpreter runs and 4.83 to 6.43 s with the JIT. All hash outputs matched and pinned threads on CPUs 0 and 1 updated the same heap counter to 2,048 in each guest. The CPU hashing result was repeatable. The gzip timings overlap. [Per-run times and output hashes](results/guest-jit-local.csv)

The runs alternated interpreter, negotiated JIT, negotiated JIT, interpreter. The local socket series checks guest correctness and timing without a physical network. A separate 40-vCPU trial used two physical Sparks. [Two-Spark JIT measurements](results/public-jit.csv)

## Historical: 40-vCPU comparison

The cluster harness was removed. The trial record covers the 2,048 MiB guest with read-ahead and LZ4 enabled and the matched raw control with both disabled. [Per-phase proof and transfer counts](results/forty-vcpu.csv)

The kernel SHA-256 for the 40-vCPU trials was `e03cf0e59aec5f322915e49fade112bfa54bf5ab5e05b4d277bcef4244cf5c31`. The guest executable was `d4ffef1b50f7f19cb3c769503eb9b21ee295842374e3b0640c09be99f2bf3505`. Both hosts brought up CPUs 0–39 in one Linux guest, with the host boundary between CPUs 19 and 20. The workload fixes its writers on CPUs 0 and 39 so that every configuration proves cross-host sharing. The timer for the counter command includes starting the guest process, scheduling, and collecting its output.

The original one-node run had a host launch timestamp of 10:02:00.623 UTC on 2026-12-02 and a successful result observed by 10:06:59.641 UTC. That bounds elapsed time at 299.018 seconds. The enhanced run took 342.176 seconds including its extra validation and command boundaries. Its historical comparison therefore shows at least 43 seconds of additional elapsed time. The paired runs below use the same binary, topology, command boundaries and instrumentation for both policies.

## Historical: NVIDIA GPU codecs

The CUDA benchmark used 64 KiB chunks, nvCOMP 5.0.0.6 for CUDA 13, driver 580.178.04 and one CPU thread for the LZ4 reference. Each measurement is the median of 31 complete calls following two warmups. Encode and decode were synchronized separately. The benchmark checked every restored byte after every iteration. Mapped runs use CPU-visible pinned payload buffers. Device runs assume that the input and destination already reside on the GPU and exclude staging for a network transfer. [Measurements on both Sparks](results/cuda-codecs.csv)

For a single patterned page the CPU encoded LZ4 in 2.8 µs on both machines. Device-resident CUDA LZ4 took 412–434 µs. At 256 patterned pages (16 MiB), CUDA device-resident LZ4 **decode** took 183–195 µs versus 645–695 µs on one CPU thread. CPU-visible mapped GPU decode took 758–767 µs. GPU Snappy and Zstandard also round-tripped the pages. Both drivers returned zero for `CU_DEVICE_ATTRIBUTE_MEM_DECOMPRESS_ALGORITHM_MASK`. The measured GPU paths used programmable CUDA cores.

A synchronized repeat found one other compute process on each GPU and 0% device utilization in all ten preceding 200 ms samples. Empty launch plus synchronization took about 5 µs on both machines. The repeated single-page timing was within 2% of the first measurement. Sampling cannot establish what either host would do when exclusively reserved. [NVIDIA nvCOMP documentation](https://docs.nvidia.com/cuda/nvcomp/)

The CUDA codec benchmark and capability probe were removed because single-fault GPU coding was slower than CPU LZ4.

## Historical: Apple Silicon Metal pages

The M1 Ultra test compared a Metal raw LZ4 block codec against Apple’s CPU Compression framework, using nine repetitions per case. Each codec decoded its own output for the timing, then the other codec decoded it for a byte-for-byte interoperability check. The GPU time includes command submission and synchronization. The reusable GPU buffers exclude Node buffer copies and network transfer. The live system had median GPU utilization of 0% before the run and 11% during it. [All 162 samples](results/metal-codec.csv)

For one mostly zero page, CPU encoding took 3.8 µs and Metal encoding took 767 µs. For a 256-page batch with roughly one nonzero word in 16, Metal encoded in 4.07 ms and the CPU in 7.20 ms. Metal produced roughly 36,007 framed bytes per page in that case, compared with 8,819 for the CPU. The measured GPU encoder found a limited set of repeated patterns. The decoder accepted general raw LZ4 blocks. The cross-host check used Linux liblz4 on the other host. This was a codec and byte-integrity check. The cross-host region demo now lives in the lab.

## Historical: Direct RDMA between two Sparks

The baseline 64 KiB verbs RDMA WRITE test measured 109.03 Gbit/s on one 200 Gbit/s RoCE port. The pager bridge uses connected SEND/RECV and measures useful guest bytes through page faults, ownership handling and SHA-256 validation. The earlier 34.5–77.5 MiB/s sparse successor comparison used SSH. [NIC counters](results/rdma-nic.csv)

Across four paired cold 16 MiB scans, increasing the forward window from 2 to 32 raised median useful throughput for raw incompressible data from 58.68 to 288.22 MiB/s. Compressible inputs with CPU LZ4 went from 69.94 to 346.40 MiB/s. All 32 scans passed digest verification. The result covers cold scans with these two byte patterns. [Per-run measurements](results/transport-summary.csv)

A separate 24-run comparison measured the first-order successor and contextual predictors on held-out access sequences. With an ambiguous recurring page, contextual prediction reduced median unnecessary transfers from 168.5 to 54.5 pages per 864 useful pages. Median useful throughput moved from 48.49 to 49.23 MiB/s. When successors changed halfway through, throughput fell from 43.77 to 30.83 MiB/s across four matched seeds. All 768 epochs passed digest verification. Both learned page-successor policies were removed because demand and window prediction superseded them. [Per-run measurements](results/context-summary.csv)

The 40-vCPU intermediate trial used RDMA for paging and SSH for guest control. Boot took 232.80 s, setup 57.95 s and the shared-counter command 6.56 s, with a final counter of 2048. A whole-guest predictor comparison needs both control and paging over RDMA, the same kernel and workload in each arm, and measurements from guest startup onward.

## Historical: Federated fabric over RDMA

These runs used the former shared-guest API end to end. Each host imported `unkernel_remote/machine` with `createInstance`, `nodeRemotes()` and `loadRemote`. The remote supplied its own SHA-256-checked pager and RDMA bridge. Guest control and guest paging each used one verbs reliable-connected queue pair between `10.203.0.1` and `10.203.0.2` (`rocep1s0f1` port 1, GID index 5). SSH started both host processes and relayed one queue-coordinate line per channel. The kernel was the NUMA image `e03cf0e59aec5f322915e49fade112bfa54bf5ab5e05b4d277bcef4244cf5c31`, with LZ4 page compression and both hosts on Node 26.13.1. Another agent's Rspack learning build was running on both Sparks with its own RDMA bridges throughout these runs. Receipts recorded after these runs also carry each host's load average and competing processes. [Per-phase receipts from both endpoints](results/fabric-trials.csv)

A 4-vCPU guest with 512 MiB of RAM placed CPUs 0–1 on `node-beta` and 2–3 on `node-alpha`. Setup mounted TinyCC, its libraries and four translation units. The unpinned phase compiled the four units concurrently, and every guest object matched the native AArch64 build. The pinned proof read back 2,048 from CPUs 0 and 3. Guest busy time comes from `/proc/stat` per vCPU at 100 Hz, grouped by the host that runs each vCPU.

| Phase | Wall (s) | Guest busy, primary / secondary host (jiffies) | Pages primary→secondary / secondary→primary | Page wait, primary / secondary (s) | Payload both ways (GiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Boot | 50.1 | 178 / 119 | 37,382 / 28,814 | 48.8 / 49.2 | 0.290 |
| Setup | 92.9 | 157 / 53 | 55,306 / 52,800 | 75.9 / 79.2 | 0.483 |
| Unpinned compile | 11.8 | 119 / 93 | 12,304 / 9,860 | 18.2 / 19.2 | 0.131 |
| Pinned proof | 2.0 | 22 / 14 | 2,840 / 2,328 | 3.4 / 3.6 | 0.026 |

Each endpoint's bridge counted the same bytes the other received. Control carried 600 bytes from the primary and 4,369 from the secondary, including CPU events, console output and four counter snapshots. Paging carried 635,620,530 and 375,974,278 bytes. Page wait sums overlapping requests, so it can exceed the phase's wall time.

The 40-vCPU guest (CPUs 0–19 and 20–39, 2,048 MiB) booted in 147.2 s with both streams on RDMA. The earlier 40-vCPU run with RDMA paging and SSH control booted in 232.80 s. The two runs differ in control transport, competing load and pager build, so the difference is not attributable to the transport alone. During boot the primary served 181,529 pages and received 163,695. The secondary host's Node process used 322 CPU-seconds against the primary's 69. Its 20 vCPUs raised 947,684 read faults to the primary's 148,710. This run was stopped during setup to yield the link to the other agent's experiment, so it has no bridge receipts.

### Two-host comparison setup

Earlier trials used one JSON spec per run to compare demand ownership with the removed ownership accelerator. Each pair kept the kernel, placement, deterministic read-ahead window, command and both RDMA streams the same. Later matched audits found that the action helped some workloads and slowed others.

The two-Spark guest specs used `cpus: 40` and `primaryCpus: 20`. They also named `manifest`, `kernel`, `memoryMiB`, `numa`, `units`, `policy` (`predictor`, `window`, `compression`), `compiler`, `threads`, and `transport` with per-role `peerAddress`. `lab/demos/fabric/report.mjs` generated `results/fabric-trials.csv` from those runs.

## Historical: Direct RDMA paging

The link itself answers quickly. `ib_send_lat` between the two Sparks measured 1.5 µs for a 64-byte message and 8.6 µs for 64 KiB one way when polling, and 6.3 µs and 14.0 µs with a 100–140 µs tail when waiting for interrupts. A page through the pager and the `rdma-link` bridge took hundreds of microseconds: each page crossed six thread wake-ups, a UNIX socket and a second process on each host.

`native/wire.h` puts the paging queue pair inside the pager thread, which polls it after activity. [`lab/demos/fabric/wire-latency.mjs`](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/86029fbf1c0e42989cf67fddafb49ea1bde99ca3/lab/demos/fabric/wire-latency.mjs) times each access from a worker thread on the secondary: 2,048 distinct 64 KiB pages of random data read cold, then written (an ownership upgrade with no payload), then read back on the primary (a recall). Every path ran on one build, three runs each in rotation, while another agent's 40-vCPU compile loaded both Sparks. Values are the median run. [All runs](results/direct-rdma-page-latency.csv)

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

## Historical: LZ4 encoding under guest page churn

On two DGX Sparks, reusing already compressed pages made a two-vCPU Linux guest slower even though the encoder hit its cache on 96% of command-phase page grants. The trial gave each host one guest CPU, with 256 MiB of coherent RAM and direct RDMA for paging. Eight unpinned guest pipelines each compressed and decompressed the first 65,536 bytes of BusyBox. Every pipeline reproduced SHA-256 `7e5a09d62794bf035ec4b3d03bd1d39c563e984b3f249e330a0b528cf914a221`. Kernel SHA-256 was `fab85faf9d6d49ea619fba6b5a35b609763fdb1ca2079a7507ce6b1d1036c54c`. [Guest workload](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/86029fbf1c0e42989cf67fddafb49ea1bde99ca3/lab/demos/fabric/gzip-page-traffic.mjs) · [All guest timings and paging receipts](results/page-encoding-guest.csv)

| Spark trial, in order | Boot (s) | Gzip (s) | Launch through exit (s) | Command page sends | Command page payload (GB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Stock | 4.70 | 9.94 | 15.00 | 301,813 | 1.51 |
| Cache | 7.11 | 12.02 | 19.51 | 490,309 | 3.18 |
| Cache | 6.09 | 13.18 | 19.61 | 555,940 | 3.82 |
| Stock | 5.56 | 12.02 | 17.94 | 333,922 | 2.25 |

The prototype kept the most recent raw page and LZ4 block in each of 32 direct-mapped slots, admitting pages on a repeat visit. A hit required an exact 64 KiB comparison after write protection. Every hit still sent a compressed grant. The same workload on two processes connected by Unix sockets on an M1 Ultra showed the opposite result. Boot plus command took 27.80/22.46 s on stock and 12.91/12.82 s with the cache. The guest scheduler and number of page transfers varied across fresh boots. Both platforms keep the stock encoder. A separate Apple scratch-buffer and frame-sizing experiment also showed overlapping guest times.

The cold control runs used a fixed shuffled page order, whole-memory SHA-256 before and after the writes, and matching control and paging receipts in both directions. A second prototype used `LZ4_compress_fast` at acceleration 8 and a reusable output buffer on direct RDMA. On Node executable text, median read/recall mean fault time across four trials per build dropped from 216.2 to 101.7 µs, while encoded traffic rose from 34,928 to 42,850 bytes per page. On 512 sampled pages from the running gzip guest, the same change raised mean fault time from 52.0 to 68.2 µs and median launcher wall from 455 to 487 ms. The two mixed-version runs also passed both digests. [Cold controls and per-trial hashes](results/page-encoding-controls.csv)

The cold access trials tested random bytes, compressible bytes, Node executable text and captured guest pages. Each write stored a checked marker. The baseline used pager source from `546b8ab`. The captured memory was discarded after verification.

## Historical: Holding a page after winning it

Cheaper round trips let a contended page change hands more often, so neither host gets work done with it. A fixed hold kept a newly won page for a set time before surrendering it. Both series ran 4-vCPU guests, two vCPUs per Spark, on direct RDMA through `connect().run()`, with arms rotated and other builds loading both hosts. Output hashes matched in every run. Medians with ranges; three runs per arm for the pipelines, five for shared writes. [All rows](results/page-hold.csv)

| Hold | Independent pipelines (s) | Page waits | Shared writes (s) | Page waits |
| --- | ---: | ---: | ---: | ---: |
| none | 113.4 (86.0–182.6) | 6.00 M | 8.64 (6.99–9.27) | 615 k |
| 50 µs | 48.2 (38.4–73.6) | 1.52 M | 2.34 (1.66–2.46) | 127 k |
| 200 µs | 42.3 (39.1–51.1) | 0.99 M | 1.38 (1.20–1.94) | 76 k |
| 500 µs | 67.2 (66.5–76.9) | 0.90 M | 1.73 (1.39–2.28) | 65 k |

Past 200 µs the waits stop falling while each one lengthens: the mean wait was 63 µs at 200 µs and 140 µs at 500 µs.

Adaptive page hold was removed because the fixed hold was faster in the following comparisons:

| Arm | Independent pipelines (s) | Page waits | Shared writes (s) | Page waits |
| --- | ---: | ---: | ---: | ---: |
| none | 266.4 (202.8–699.5) | 15.0 M | 8.17 (6.86–8.48) | 582 k |
| fixed 200 µs | 42.0 (41.4–53.6) | 983 k | 1.27 (1.07–1.37) | 57 k |
| adaptive, 400 µs ceiling | 58.0 (50.3–61.7) | 797 k | 1.11 (0.90–1.40) | 47 k |
| adaptive, 1,000 µs ceiling | 48.5 (41.0–59.2) | 406 k | 1.25 (1.11–1.43) | 40 k |

The adaptive rule made fewer page waits, but these trials did not establish a speed advantage over a fixed 200 µs: the shared-write times varied across runs, and its pipeline medians were higher. Without a hold the pipelines varied from 86 s to 700 s between runs. The original default was no hold. The cold Cargo build below benefited from a hold, while XZ showed overlapping times.

An unmodified XZ Utils 5.4.5 binary from the Spark, sent into the guest with its libraries through `run()`'s input, compressed 122 MB of text with its automatic thread count (five threads under its default memory limit) in an 8-vCPU, 4 GiB guest. Peers were named per job. Three runs per arm, rotated, with both hosts at a load of 9–25 from other work; all twelve outputs were identical. [All rows](results/xz-hold.csv)

| Placement and hold | XZ time (s) | Page waits | Mean wait (µs) |
| --- | ---: | ---: | ---: |
| One Spark | 86.6 (80.2–87.1) | | |
| Two Sparks, no hold | 220.9 (217.4–256.6) | 5.1–9.9 M | 29–39 |
| Two Sparks, fixed 200 µs | 222.0 (206.4–230.0) | 1.5–3.8 M | 88–131 |
| Two Sparks, adaptive, 400 µs ceiling | 223.4 (175.7–256.8) | 0.65–2.0 M | 156–185 |

These XZ trials did not show a repeatable speedup from the hold. It cut the number of waits three to five times, and each wait grew by about as much, so the time threads spent blocked stayed near 330 s summed across threads with and without it. One Spark ran XZ 2.6 times faster than two by the recorded medians.

## Historical: Placement through run()

These runs used the former compute path from a Mac client. The client imported `unkernel_remote/machine` through Module Federation and called `run()` for the Mac rows. For the Spark rows it called `connect(...).run()` against `scripts/fabric-serve.mjs` on `node-beta` over HTTPS. Two-host rows paired the provider with the peer daemon on `node-alpha`, and every one negotiated RDMA (`rocep1s0f1`, GID 5) with its route check passed. Each job booted a fresh 4-vCPU, 512 MiB guest with the stock 16-CPU kernel and the default page policy (window 2, no compression, no ownership prediction). The two-host guests placed vCPUs 0–1 on `node-beta` and 2–3 on `node-alpha`. Linux scheduled freely, with no pinning. Another agent's four-vCPU distributed Rspack build ran on both Sparks throughout, and its 40-vCPU boot overlapped the third two-host independent row. [All rows](results/run-placement.csv)

- **independent:** `for i in 1 2 3 4; do (seq 1 2000000 | sha256sum) & done; wait`. Each pipeline has its own application data; the processes still share kernel state.
- **shared-write:** four shells each rewrite the same 4 MiB file 40 times with `dd`, then `md5sum` it.

| Workload | Mac M1 Ultra, local guest | Spark, one host | Spark, 2+2 over RDMA | Two hosts vs one |
| --- | ---: | ---: | ---: | ---: |
| independent, exec median (s) | 6.26 | 5.56 | 269.0 (243–356) | 48x |
| shared-write, exec median (s) | 0.44 | 0.43 | 16.7 (5.4–19.6) | 39x |
| boot median (s) | 0.20 | 0.15 | 11.0–11.8 | |

Every run in a workload produced the same output hash in all three places. On two hosts, the independent workload moved a median of 675,158 pages from the primary and 85 GB of page traffic, and accumulated 691 s of summed page wait. Shared writes moved 54,297 pages and 6.7 GB. Unpinned, Linux puts a pipeline's producer and consumer on different hosts, so pipe buffers, page cache and kernel data bounce between Sparks with every write. One host keeps all of that local. These timings include contention on the two hosts and apply to the two shell workloads.

With the lab kernel (CPU limit 256) and no CPU count, the same provider gave a one-host job all 20 cores of `node-beta`; Linux reported `0-19`. With `hosts: 2`, it gave 40, split 0–19 and 20–39 over RDMA, and Linux reported `0-39`. Boot took 0.18 s and 25.4 s. The 2,048 MiB guests showed 1,821 and 1,638 MiB of `MemTotal`. The difference from configured RAM includes kernel reservations and about 9–10 MiB of emulator state per present CPU; those reservations are excluded from `MemTotal`.

## Historical: Non-RDMA transports

The former pager tried conventional streams when RDMA was unavailable. These loopback measurements on the M1 Ultra (Node 26.12.1) isolate each stack's CPU cost; they exclude the physical network. A requester sent 2,000 eight-byte page requests, each answered by one 64 KiB page, then streamed 512 MiB in 64 KiB writes. The responder ran in a worker thread. Ranges cover three runs. [All runs](results/transport-loopback.csv) · [Benchmark](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/86029fbf1c0e42989cf67fddafb49ea1bde99ca3/lab/demos/fabric/transport-bench.mjs)

| Transport | Page round trip median (µs) | p99 (µs) | Request-response (MiB/s) | Bulk (MiB/s) |
| --- | ---: | ---: | ---: | ---: |
| TCP, kernel socket | 62–68 | 130–139 | 869–940 | 4,229–4,525 |
| WebSocket (`ws`, unencrypted) | 87–96 | 232–250 | 590–659 | 645–656 |
| TLS 1.2 PSK, socket in Node | 108–113 | 176–183 | 540–562 | 1,038–1,060 |
| TLS 1.2 PSK + pager relay (fallback default) | 164–168 | 262–273 | 365–372 | 443–451 |
| UNIX socket | 77–97 | 217–234 | 591–688 | 695–738 |

The native pager reads a kernel socket, so the TLS fallback relays paging through a UNIX socket. Adding that relay increased the measured page round trip by about 55 µs and reduced bulk throughput to roughly 42% of the TLS socket-only path. These are comparisons of complete stacks, including their copying and scheduling costs; they do not isolate cipher overhead. The authenticated TCP experiment verified a session key with HMAC-SHA256 before reading the TCP socket directly. It did not encrypt page contents. The table measures the stacks on loopback.

QUIC was not measured. Neither Homebrew's Node 26.12.1 nor the official Node 26.13.1 build on the Sparks includes `node:quic` or ngtcp2, even with `--experimental-quic`. Using QUIC would require a Node built with QUIC or a native QUIC library. A raw UDP protocol would need its own retransmission, ordering and congestion control to carry the pager's reliable byte stream. On the dedicated link, RDMA already moves those into the NIC. QUIC's distinguishing features, multiplexed streams without head-of-line blocking and connection migration, add little here. The fabric already uses one connection per stream between two fixed addresses.

**Ordering across streams.** Every transport keeps each stream reliable and in order, but none orders one stream against the other: neither two RDMA queue pairs, nor two TCP connections, nor QUIC streams. The fabric does not need that. The primary attaches its pager before it sends the first remote CPU `start`. The secondary attaches its pager before it starts that CPU's worker, so the first page fault follows both attachments. Shutdown sends `stop` on control, then each pager drains and sends `QUIESCED` on paging, and pagers return only after both have quiesced. Counter snapshots from `vm.fabric.stats()` cross control while pages cross paging, so a phase boundary on the secondary can trail the guest by the time the snapshot takes. The receipts record each snapshot's time.

## Guest RAM beyond 4 GiB

The default public build supplies a wasm32 kernel and a memory64 companion. The remote selects the companion above 4 GiB and uses multiple Wasm memories above 16 GiB.

V8 in Node 26.13.1 on both Sparks rejects any memory64 maximum above 262,144 pages (16 GiB): "maximum memory size (3276800 pages) is larger than implementation limit (262144 pages)" for 200 GiB. `--wasm-max-mem-pages` does not raise it. A shared memory64 of exactly 16 GiB was allocated and touched on a Spark. `machine.capabilities().sharedMemory64LimitMiB` reports this limit for any host. The current machine runtime banks guest RAM across multiple memories above that per-memory limit.

### Historical: Physical memory64 guest

On an M1 Ultra, the former NUMA image booted two vCPUs with 8,192 MiB (MemTotal 8,216,300 kB) and 16,384 MiB (MemTotal 16,461,528 kB). These were boot checks.

One 16 GiB Linux guest spanned two ASUS GX10 Spark-class systems over RoCE v2, with one vCPU on each host. Linux reported 16,486,100 kB of usable RAM. CPU 1 wrote a 64-bit value on each of sixteen 4 KiB pages. CPU 0 checked and inverted the values, and CPU 1 read them back. On all three passes, guest `/proc/self/pagemap` identified the same physical frames between `0x3f74a7000` and `0x3f74b6000` (about 15.86 GiB). The test touched 128 distinct application bytes in a 64 KiB mapping. A sweep of all usable RAM remains unmeasured. [Probe](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/86029fbf1c0e42989cf67fddafb49ea1bde99ca3/lab/demos/fabric/high-physical.c) · [Spark and Mac results](results/memory64-high-physical.json)

Guest root read the frame numbers. The probe alternated between CPU 0 and the highest CPU in its affinity mask.

### Multiple shared Wasm memories in Node

On a Mac, the federated machine booted the default large-memory image at 48 GiB and Linux reported 49,417,980 kB usable. In a separate 48 GiB NUMA guest, two vCPUs wrote, inverted and re-read words on sixteen 4 KiB frames in the third bank. These were sparse functional checks. A historical 20 GiB pair repeated the upper-bank check over Unix sockets between two processes on the same Mac. That check excludes a physical network. [Boot and guest pagemap measurements](results/banked-linux-local.json)

With WABT installed, run `node demos/fabric/memory-banks.mjs 256 16`. On Node 26.12.1, two threads instantiated the same module with sixteen shared 16 GiB memories. Wasm selected the memory and offset from a logical byte address. All 16,384 atomic increments on the first and last 64-bit words of every bank matched. The highest tested address was 274,877,906,936. A 200 GiB run used twelve full banks and one 8 GiB bank. These sparse tests exercise address translation and shared atomics. Booting Linux on this layout would also require bank-aware kernel and JIT memory operations, pager ownership, and host buffer access.

### Sparse 200 GiB engine test

Wasmtime 51.0.0 on arm64 macOS reserved one 200 GiB shared memory64. Two Wasm instances used 64-bit atomic loads, stores and additions at byte offsets 0 and 214,748,364,792. The stock wasm64 kernel validated, but its imported `env.memory` declares a maximum of 262,144 pages (16 GiB). The probe raises just that maximum to 3,276,800 pages and successfully instantiates the kernel against the larger memory. All 87 host functions are trap stubs and the probe does not start Linux. [Probe](../fabric/wasmtime-memory64.py) · [Results](results/wasmtime-memory64.json)

On the tested Node build, ordinary typed arrays and worker atomics can address a 200 GiB `SharedArrayBuffer`. The WebAssembly import requires an actual `WebAssembly.Memory`, whose JS API and V8 allocation limits stop at 16 GiB even with `--wasm-max-mem-pages`. Keeping the current JavaScript SDK would require a nonstandard engine build with compatible large memory imports, allocation and bounds checks. Using Wasmtime instead requires a host implementation for Unkernel's suspended task switches and device calls, worker vCPU startup, and a native pager adapter for the shared Wasmtime backing memory. The larger Wasmtime allocation did not boot Linux. [Pinned V8 declaration limits](https://github.com/nodejs/node/blob/v26.13.1/deps/v8/src/wasm/wasm-limits.h) · [Pinned V8 allocation limits](https://github.com/nodejs/node/blob/v26.13.1/deps/v8/src/wasm/wasm-engine.cc) · [Unkernel CPU host](../../third_party/unkernel/js/core/cpu.ts) · [Fabric pager, before its removal](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/98a753b2b0d8dc52bfc8c1d2c0dcafc03766df82/native/pager.cc)

## Historical: TinyCC inside the distributed guest

Seven fresh boots ran the same AArch64 TinyCC 0.9.27 executable in a 768 MiB guest, with two vCPUs on each Spark. Its SHA-256 was `febe3accc82fdb3ba19100e923bea4159d13d2c30b5cede669aafcecf37079f1`. Both the control stream and the LZ4-compressed paging stream used RDMA. Each build launched four unpinned compiler processes concurrently, each compiling a different 256-function C translation unit. The guest verified the four object hashes against separate native AArch64 compilations with the same executable and sources. All 168 objects matched over six builds per boot. Build time includes the guest shell, compilation, waiting for the four jobs and hashing their outputs. The cluster harness was removed. The trial record preserves its timings, hashes and counters. [TinyCC workload](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/86029fbf1c0e42989cf67fddafb49ea1bde99ca3/lab/demos/workloads/tinycc.mjs) · [Trial record](results/compiler-learning.csv)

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

## Historical: Rspack builds in the shared guest

These builds ran from a prepared 20 GiB ext4 image holding a one-commit Rspack mirror at `07c8868736de8abeb1706f99b1ad2f2ce4d893e7` and a pinned Rust toolchain. The image preparer and the measurement driver that trained the page-ownership model were deleted with the model.

### Historical: Rspack CSS lexer on two Sparks

A single 2.5 GiB Linux guest ran two vCPUs on each Spark with direct RDMA for paging and control. The first in-guest Git clone and checkout took 573.0 seconds. The logistic run reused that checkout, started with empty model weights, booted in 68.28 seconds, and ran the AArch64 Rust compiler with two Cargo jobs. Guest scheduler samples placed `rustc` threads on all four vCPUs.

Cargo compiled all five targets for `css-module-lexer` in 27m 17s. The guest hashed the Cargo-reported library to `f2acb9ca257ef0a20d26d62bfb7fc5b414b13c08755b67b2baa32a49e7008174`. The earlier run reported 21m 38s but its verifier looked in the wrong directory. The logistic run took 26.1% longer by Cargo's clock. JIT, instrumentation, scheduling and cache state differed, so these timings do not isolate the cost of the predictor.

At the transition to the full `rspack` crate, the two pagers had observed 3,810,978 page events and trained on 1,650,422 ownership outcomes. Predictions were scored before updating. Their combined mean Brier score was 0.1376, and 27,080 of 35,702 held-back high-confidence ownership requests correctly predicted a write (75.85%). These counts come from samples within 1.7 seconds of the phase boundary. The primary had persisted the current model 116 times in one database. The CSV ends at the CSS artifact verification. [Per-minute and phase counters](results/rspack-learning.csv)

After retiring the competing models, two fresh two-vCPU guests booted across the Sparks on RDMA with logistic ownership enabled, sequential prefetch disabled and a single SQLite file on the primary. The first boot saved 7,872 primary and 11,758 secondary training outcomes. The next guest restored those counts, verified all 91 primary weights bit for bit at attach, and advanced the counts to 22,511 and 27,558. Each new snapshot contained zero successor entries. A separate upgrade test on each Spark loaded an actual combined-format snapshot from the previous pager, verified both roles' weights exactly, and continued training through two process restarts.

### Historical: Building the same library in three placements

All three placements compiled Rspack's CSS lexer and its four dependencies from an empty Cargo target, offline with two Cargo jobs. They produced the same library SHA-256, `f2acb9ca257ef0a20d26d62bfb7fc5b414b13c08755b67b2baa32a49e7008174`. The timers below are Cargo's and exclude boot, clone, and hash verification.

| Placement | Cargo time |
| --- | ---: |
| Native AArch64 on the primary Spark, three clean builds | 0.92, 0.95, 0.94 s |
| Unkernel guest on the primary Spark | 37.69 s |
| Unkernel guest split across the Sparks | 1,637 s |

The native control ran as the ordinary host user inside a private mount and network namespace with the guest's toolchain, filesystem paths and build flags. Native and single-host guest processes were restricted to host cores 0–3. The single-host guest used the same kernel digest (`195e72844159df1d4db550bf89bcc584bd6d0f38ce2c175089388c71e731757b`), JIT, four vCPUs and 2,560 MiB as the distributed guest, with its own ext4 build disk. The two-Spark guest used two vCPUs on each host, NUMA and coherent RDMA paging. The single-host guest finished this build 43.4 times faster than the distributed guest. The runs had different disk and paging paths, physical core placement and background load. This comparison measures the whole placement choice. It does not isolate RDMA latency or establish the ratio for a full Rspack build.

With all 20 host cores available, no host affinity override, and Cargo selecting its own parallelism, single-host guest Cargo times were 8.83, 8.76 and 8.91 seconds. Each run booted a fresh guest and built five targets from an empty target directory. All three hashes matched the table. A separate run through the public federated `machine.boot()` API reported CPUs 0–19 online and completed in 8.76 seconds with the same hash. The 4.27× difference relative to the 37.69-second control combines core selection, vCPU count and Cargo job scheduling.

Three interleaved rounds tested the updated AArch64 emulator on the same Spark and workload. Each trial booted a new 20-vCPU NUMA/locality guest, removed the previous Cargo target inside its dedicated test disk and hashed the resulting library. All nine hashes matched. Cargo reported 8.80, 8.90 and 8.93 s with the released SDK and original kernel. With the SDK and kernel built from upstream `c17c6b7`, with the Fabric CPU limit from the kernel configuration, it reported 8.81, 8.69 and 8.50 s. With JIT chaining disabled on that build it reported 8.66, 8.73 and 8.79 s. The median moved from 8.90 to 8.69 seconds. The small sample and overlapping times leave the independent effect of JIT chaining unresolved. Three fresh boots of the final NUMA/locality bundle produced the same library in 9.03, 8.64 and 8.67 seconds. Linux reported CPUs 0–19 in each boot.

The old single-host Rspack runner was removed. The paragraphs above record those timings and the verified library hash. A later comparison also recorded two fresh single-Spark guest builds. [Later single-Spark comparison](results/rspack-one-versus-two-sparks.json)

The subsequent two-host build trials used a dedicated build disk on the primary. A 40-vCPU layout gave 20 vCPUs to each host and used 3,840 MiB with raw pages and a 200 µs hold.

The preflight built the CSS lexer and its dependencies and hashed the library named by Cargo. The longer trial built the full `rspack` crate. Cargo chose its own parallelism. The boot receipt recorded the paging transport and JIT state. In a separate four-vCPU trial, direct RDMA compiled one Rspack source file 1.60× and 1.66× faster than bridged RDMA in alternating pairs. [Identical artifacts, timings and page waits](results/two-spark-direct-comparison.json)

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

Receiving page data in place and sending directly from a protected page both slowed the readers in every block. Isolating frequently written kernel globals on another page also slowed Cargo and the readers in both matched pairs. The experiments kept the original pager and kernel layout after these trials. [Native transfer trials](results/native-wire-40-core-general.json) · [Kernel layout trials](results/kernel-alignment-40-core-general.json)

On two Sparks with two vCPUs each, a fixed 200 µs hold reduced the median cold Cargo phase from 366.4 s to 157.2 s. Both guest builds with the hold finished faster than either control. Median compressed page payload fell from 71.66 GB to 23.52 GB, and observed page waits fell from 11.47 million to 2.94 million. All five libraries matched byte for byte in four fresh guests. Each arm used direct RDMA, flat guest memory, JIT, LZ4 and automatic Cargo parallelism. [Four-run ownership-hold comparison](results/rspack-direct-hold.json)

Keeping that hold, raw pages gave the fastest build on this RDMA link. Median Cargo times across two cold runs per encoder were 57.8 s for raw, 117.0 s for Linux LZ4 at acceleration 8, and 157.2 s for stock LZ4. Median payloads were 60.03, 19.80 and 23.52 GB respectively. These totals include changes in how many pages the workload handed off. Stock LZ4 ran first, followed by raw, acceleration 8, acceleration 8 and raw. All five libraries matched in every run. The acceleration-8 trial changed the encoder only and used the stock decoder and frame format. [Codec trials](results/rspack-direct-compression.json) · [Trial encoder](https://github.com/ScriptedAlchemy/unkernel-runner-lab/commit/f5f94dc019041a0577bd8533c4fd8fe579b99999)

#### Ten vCPUs from each Spark

One Linux guest ran on both Sparks with CPUs 0–9 supplied by the primary and 10–19 by its peer. Two pairs of fresh guests ran in opposite orders, using the same kernel, 2,560 MiB of flat memory, direct RDMA, raw pages and a 200 µs hold. Linux scheduled all work freely. [Guest CPU samples, all checksums and transport receipts](results/rspack-two-spark-cpu-scaling.json)

| Median across both boots | 2+2 vCPUs | 10+10 vCPUs | 20 vCPUs on one Spark |
| --- | ---: | ---: | ---: |
| Cold Cargo build, five libraries | 57.24 s | 60.08 s | 8.70 s |
| Cargo page payload across hosts | 65.45 GB | 111.37 GB | 0 GB |
| 20 concurrent SHA-256 readers of one 16 MiB file | 5.79 s | 2.56 s | 0.47 s |

The wider distributed guest finished the parallel hash workload 2.26× faster. The compiler appeared on 19 distinct vCPUs in each 10+10 run, but this small dependency graph took about 5% longer and transferred 70% more data. Two additional fresh runs of the same 20-vCPU guest on the primary Spark eliminated remote page traffic. They completed Cargo 6.90× faster and the hash workload 5.48× faster than the 10+10 layout. All six builds and 120 reader outputs matched their references. [Single-Spark comparison](results/rspack-one-versus-two-sparks.json)

On a kernel that publishes page residency, both Sparks can keep their vCPUs online while Linux favors idle CPUs near a waking task's memory. Four fresh 10+10 boots exposed two NUMA nodes on that same kernel. Enabling residency placement cut the cold Cargo phase from 54.10 to 23.11 s and from 67.32 to 40.38 s in reverse order. The two enabled runs redirected 350 and 404 wakeups during compilation and sent 32.38 and 71.46 GB of page payload. The controls recorded zero redirects and sent 101.17 and 136.25 GB. All five library digests agreed. The read-only hash control took 1.15–1.26 s with NUMA alone and 1.18–1.27 s with residency placement. These comparisons cover the small Cargo build and the hash control. [10+10 placement trials](results/rspack-two-spark-residency.json)

In a sample 4 h 20 min into the separate distributed full-crate compilation, the two roles together sent 19,638,652 pages, or 1.287 TB at 64 KiB per page. CPU LZ4 and the raw-page fallback reduced that to 213.818 GB of page payload, a ratio of 6.02 to one. This counts sent bytes in each direction once and excludes framing. The native pagers recorded 34,679,253 completed demand-to-grant intervals averaging 1.146 ms. Waits on different pages and hosts overlap. A page can move repeatedly, so logical volume is distinct from the application's working-set size.

The former two-host `machine.run` also booted the rebuilt NUMA/locality kernel with both `cpus` and `primaryCpus` omitted. Each Spark offered 20 cores. Linux reported `0-39` online and `nproc` returned 40. Fabric reported 0–19 on the primary and 20–39 on the secondary, with distinct RDMA control and paging receipts. On this single 2,048 MiB run with guest JIT and CPU LZ4, boot took 43.645 s and the topology command took 2.037 s. The separate four-vCPU Rspack build was still running during this measurement. [Guest output, placement and RDMA receipts](results/automatic-core-placement.jsonl)

### Historical: Scheduling from page residency

The experiment used a rebuilt residency kernel and a native pager on each host. A 40-vCPU run gave each Spark 20 guest CPUs. The guest reported residency samples and scheduler redirects through `/proc/kwmove`.

The primary pager samples exclusive page ownership every two seconds. It filters out untouched primary pages and gives shared regions no vote. At a slice boundary, the emulator looks up distinct 64 KiB regions referenced by the task's stack, thread-local storage and callee-saved registers using its existing data translations. The Linux scheduler uses the resulting decaying score to prefer an eligible idle CPU on the indicated NUMA node. The score leaves the task's affinity mask intact. The wasm32 table covers up to 4 GiB. A separate memory64 residency build ran on both hosts. With fixed residency enabled, Linux allocates two bytes per 64 KiB of configured RAM. The pager can therefore identify the owner of a page anywhere in the guest. The current Node engine and the linked kernel still constrain the size of an individual Wasm memory.

One distributed Linux guest compiled Rspack's `css-module-lexer` and four dependencies from a fresh Cargo target. Linux exposed CPUs 0–19 on the primary and 20–39 on the secondary. Cargo chose its job count and Linux chose each task's CPU. Samples of `rustc` showed execution on both Sparks. All runs used JIT, wired RDMA and LZ4 with raw fallback. Page prediction and ownership learning were disabled throughout. Every run produced the same SHA-256. [Run records and per-host receipts](results/rspack-residency-affinity.json)

| Kernel / placement policy | Boot (s) | Cargo | Page payload both ways (GB) | Grant waits (millions) | Mean demand to grant (µs) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Previous NUMA kernel | 43.8 | 18m27s | 33.48 | 7.77 | 490 |
| Residency kernel, affinity on | 48.7 | 4m44s | 5.97 | 1.62 | 398 |
| Same kernel, affinity off | 44.2 | 27m17s | 56.98 | 12.09 | 538 |
| Same kernel, affinity on again | 55.8 | 4m33s | 5.67 | 1.59 | 406 |
| Same kernel and affinity, optimized RDMA path | 19.6 | 7m33s | 17.74 | 4.48 | 394 |

The enabled runs made 121 and 270 residency-based scheduling choices during compilation. The disabled run made zero. The first three residency-kernel comparisons used the same pager and bridge build. The optimized RDMA build booted 60–65% faster than the two earlier affinity runs but took 59–66% longer in Cargo. Mean grant time improved slightly while the number of waits increased about 2.8-fold. The hosts ran concurrent work, so one run cannot establish which change caused the different access pattern. The 20-vCPU single-Spark guest took 8.83 seconds on the same package. This small build still benefits most from staying within one host's memory.

### Historical: Cost-based wake-up placement

Actuating cost-based wake placement and its diagnostic-only comparison mode were removed because matched physical workloads did not beat the fixed rule. The following records preserve those experiments.

The diagnostic mode returned Linux's original CPU while recording the proposed CPU and a later residency sample. A four-vCPU public provider run priced 93 wakes and proposed 10 moves. The guest recorded zero policy and residency redirects. [Local, restored and public-provider trials](results/placement-shadow-local.json)

The actuating experiment replaced the fixed threshold with measured page-wait prices. A member was one host of the guest, either the primary or one leaf of a member group. The same kernel applied the fixed threshold when the experiment was disabled.

#### Topology

The guest gives each member a NUMA node, starting with the primary at node 0. Each member needs an admitted vCPU and at least one free 16 MiB Linux memory section. The kernel divides the contiguous usable sections after reserving its image, SMP initialization flag and initrd. Each node receives enough sections for its assigned secondary CPU emulator states before the remaining sections are shared. The bundle records the reservation sizes so admission can check the proposed grants. The primary passes `kw.numa_split_cpu=<first leaf CPU>` and, for a group, `kw.fabric_members=<first CPU of each leaf>`. Older kernels with eight compiled nodes retain that limit.

A kernel without `kw_fabric_members` ignores the member map and puts every leaf on node 1. Such a kernel still runs the fixed threshold for two members. Residency affinity for a group requires `kw_fabric_members`.

Guest RAM, present vCPUs and their possible NUMA nodes are declared at boot. A marked CPU-online kernel can leave named CPU slots offline until another provider registers. Linux then brings up the reserved CPUs in the running guest. The three-provider admission trial verified the guest PID, boot ID, resident process state and a shared counter across the change. [Trial receipt](results/provider-hot-add.json)

Three successive local Unix-domain guest boots shared one SQLite model file. Boot one had three members and recorded six placement outcomes. Boot two used two members, restored the pair calibration, discarded the old native page histories, and recorded a seventh outcome. Boot three kept the two-member layout and restored both models. [Guest counters and checkpoint restores](results/placement-layout-restart.json)

#### Owner table

Every two seconds the primary writes one 16-bit owner per 64 KiB guest region. 0 means no exclusive owner, 1 means the primary, and `2 + i` means leaf `i`. The guest must be 4 GiB or less. The primary's pager says whether the primary or its peer owns a region exclusively. With two members the peer is owner 2. With a group the primary asks the group directory which leaf owns each region (`peer.regionOwners()`). A region that the pager gives to the peer and that the directory gives to no single leaf is written as 0.

One directory scan runs at a time, and a tick that finds a scan pending skips. A directory table is used for at most 3 ticks after its scan began. After that the primary writes an all-zero table, so Linux places alone, until a fresh valid table arrives. The primary rejects a table of the wrong length or with a leaf id that does not exist. A leaf that owns nothing may be absent. A scan that completes after the guest stops, or under another membership layout, is discarded. The experiment counted `tables`, `stale`, `discarded`, `skipped`, `rejected` and `failed`.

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

The trial used hardware wall time and page waits to evaluate the policy. The outcome label only measured sampled locality.

#### Reports and state

The experiment reported logged outcomes, member identities, each member's mean fault wait, coefficients and owner-table counters. Its report listed greedy and explored outcomes per pair and stratum. `/proc/kwmove` reported `policy_decisions`, `policy_redirects`, `policy_explored`, `policy_hysteresis` and `moved_to_<member>` for each member. `moved_to` counted moves by the fixed threshold and by the prices. `policy_hysteresis` counted decisions that the prices favoured and the dwell held.

Each member's identity was its host name from the members data that the hosts exchanged at boot. The hosts negotiated no better stable id. When two members shared a host name, the later ones got `#2`, `#3` in member order.

The experiment saved counts and coefficients in the page model's row as state version 3, keyed by member identity pairs rather than indices. On the next boot, pairs whose members were both present moved to the members' current indices. Pairs with an absent member were kept, unused, and returned when that member did. A new member started with empty counts. Version 2 held one table for both directions of two hosts. Version 1 opened with empty counts. Page waits were measured again on every boot.

#### The four historical arms

Each trial used the same kernel, transport and commands for Linux alone, fixed locality, a cold cost-based model and a restored cost-based model. Each command ran in the guest as one timed phase. The result line carried wall time, a SHA-256 of its output, both hosts' pager counters and the `/proc/kwmove` counters. Cost-based lines also carried placement statistics, waits per member and the strata table. The comparison used `commandMs`, `waited` and `waitNs` across arms.

### Historical: Interrupt and profiler page placement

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

### Historical: Page-fault round trips on the two Sparks

Each trial faults once on each of 2,048 permuted 64 KiB pages from the other Spark, then faults once per page to acquire write ownership. The secondary verifies a SHA-256 of the entire mapping. The primary reads back every modified word. Each phase has exactly one outstanding demand, with readahead disabled. Both builds negotiate CPU LZ4. Random payloads exercise the uncompressed fallback. Both control and paging receipts must match in each direction.

Each cell is the median of eight trials per build and payload. The builds alternated in balanced order on the same two loaded hosts. The baseline is `27bd942`. Fault-to-resume time covers the faulting atomic operation, including the kernel waking the application. The grant timer starts in the native pager. [Per-trial measurements](results/pager-rdma-roundtrip.csv)

| Page and operation | Fault to resume p50, µs (old → new) | p95, µs | p99, µs | Mean demand to grant, µs |
| --- | ---: | ---: | ---: | ---: |
| Compressible read | 315 → 80 | 988 → 877 | 3,045 → 2,079 | 327 → 216 |
| Compressible write upgrade | 125 → 31 | 889 → 773 | 3,125 → 1,038 | 254 → 150 |
| Random read | 318 → 224 | 944 → 985 | 1,374 → 1,358 | 338 → 290 |
| Random write upgrade | 194 → 34 | 879 → 723 | 1,482 → 1,212 | 267 → 144 |

Total user and system CPU time across both Node processes and their bridges, including setup, hashing and readback, rose from 1.04 to 1.34 CPU-seconds per compressible trial and from 1.14 to 1.60 per random trial. The RDMA paging bridge polls for up to 40 µs after activity and sleeps when idle. The interrupt-only arm disabled busy polling. The primary avoids installing an already resident page, and both pagers send ready frames immediately. The verbs bridge uses inline sends when supported and requests a completion event after one completion. The microbenchmark measures these changes together.

The page-fault harness was removed. Its round-trip timings are preserved in the trial record. [Trial record](results/pager-rdma-roundtrip.csv)

### Historical: Two Sparks: placement gains were not established

An 8-vCPU guest (four vCPUs on each Spark, 2 GiB) ran three unpinned shell workloads on direct RDMA under four policies, three runs each in rotated order. Every arm used one residency kernel (`feed29df3467dc89…`, built without the group waiter buckets) and the same page policy, including a 200 µs page hold: without the hold one smoke run spent 530 s in 15 million page waits on eight processes that share no data, which would have hidden any placement effect. Another project's Ray worker and Rust build held Spark A at a load near 21 throughout. Output hashes matched in all twelve runs. Medians with ranges. [All rows](results/placement-arms.csv)

| Workload | Linux alone | Fixed locality | Cost-based, cold | Cost-based, restored |
| --- | ---: | ---: | ---: | ---: |
| Independent pipelines (s) | 27.8 (24.3–28.6) | 28.7 (27.5–30.2) | 27.6 (24.9–28.9) | 24.6 (24.5–29.0) |
| Shared writes (s) | 5.0 (4.7–5.1) | 3.6 (2.8–6.3) | 4.7 (4.6–4.9) | 4.9 (4.6–5.1) |
| Independent CPU jobs (s) | 26.0 (22.2–30.3) | 18.7 (14.0–32.9) | 20.5 (19.2–22.2) | 28.7 (27.3–30.7) |
| Placements changed per run | 0 | 115–210 | 13–14, all exploration | 15–17, 0–3 not exploration |

These three runs per arm do not establish a consistent speed advantage over Linux alone. The cold and restored cost-based arms differ by 8 s in median CPU-job time; they also differ in saved calibration, so that gap cannot serve as a bound on measurement noise. The cost-based policy made 187–376 priced decisions per run and almost never moved a task by price: page waits were 45–133 µs, far below the default 1,200 µs migration price. The restored runs loaded the saved calibration and continued it (16, 30, then 39 logged outcomes). Each run logged only 9–16 outcomes, too few for any stratum to override the prices.

Both residency policies were explicitly selected for these trials. The next series measured the same workloads over the slower link.

### Historical: Two Sparks over TLS: the cost-based policy acts, the comparison is inconclusive

The same guest, kernel, workloads and page policy ran with RDMA switched off, so pages crossed the TLS fallback on the same cable. Nine runs, three per arm, in the order recorded in the results file. Output hashes matched in all nine. [All rows](results/placement-arms-tls.csv)

| Workload | Linux alone | Fixed locality | Cost-based, cold |
| --- | ---: | ---: | ---: |
| Independent pipelines (s) | 167.8 (76.4–185.1) | 100.7 (87.5–163.5) | 161.0 (96.0–185.9) |
| Shared writes (s) | 77.4 (36.1–117.5) | 50.6 (48.4–73.2) | 58.1 (53.7–86.1) |
| Independent CPU jobs (s) | 87.3 (30.3–92.6) | 43.2 (33.6–68.2) | 39.3 (22.9–98.0) |
| Placements changed per run | 0 | 174–285 | 140–207, 125–192 by price |

The small sample and drifting conditions leave the policy effect unresolved. The cost-based arm's measured mean page wait was 294 µs in its first run, 633 µs in its second and 973 µs in its third, and each arm's first run was its fastest. That drift confounds the policy comparison. The medians of both moving policies are lower than Linux alone on shared writes and CPU jobs, but three runs per arm under changing load do not establish a repeatable advantage.

What the series does show is that the prices act where a page is slow: the cost-based policy moved 125–192 tasks per run by price and held 34–55 recent movers with the dwell, against 0–3 priced moves on direct RDMA. A conclusive comparison needs runs paired in time (one of each arm back to back, repeated) on hosts without other work.

## Historical: Browser ownership model

Chrome 159.0.8154.33 on the Apple Metal 3 hardware adapter ran the portable 91-weight predictor with both backends. Each cell is median wall time per batch over 13 samples of eight awaited calls after five warm-up samples. The order of the backends alternated. Both received the same synthetic page observations and returned probabilities to JavaScript. Timings include input packing and GPU readback. These calls used the in-memory model. The timing excludes IndexedDB persistence.

| Pages per batch | JS predict (ms) | WebGPU predict (ms) | JS train (ms) | WebGPU train (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 0.0013 | 0.5025 | 0.0013 | 0.4456 |
| 256 | 0.0069 | 0.5119 | 0.0181 | 0.6119 |
| 4,096 | 0.0656 | 0.6444 | 0.2619 | 2.1700 |

JavaScript was faster at every tested batch size on this adapter. The WebGPU backend and adapter selector were removed first; the remaining CPU model was later removed with the retired shared-guest implementation. [Historical model](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/4ccae684386f3666dcdfd517134bae037c504693/packages/guest/src/ownership-model.ts)

## Historical: One Linux guest across two Sparks and a Mac

Spark A ran CPU 0, Spark B ran CPU 1 over a reliable-connected RDMA bridge, and the Mac ran CPU 2 over authenticated TCP on its 2.5 Gb/s Ethernet interface. The kernel's online CPU list was `0-2`. Each thread checked its assigned CPU before adding 1,024 to one shared C atomic. All five runs returned 3,072. Each run used 128 MiB of guest memory and LZ4. The payload column adds the three native pagers' transmitted payload bytes through the counter test. It includes compressed and raw pages, and measures a different quantity from NIC bytes.

Allowing read-only replicas reduced observed boot time from 290.2 s to 116.2 s. Those trials overlapped other work on the hosts. The former `--fabric-group` kernel isolated each vCPU's interrupt and WASI clock slots on 64 KiB pages. Its cold and restored trials booted in 135.1 s and 114.7 s. The restored run continued training every member. Workload and host scheduling variability preclude attributing the timing difference to the learner or to per-vCPU isolation alone. [Per-run counters and boot IDs](results/mixed-guest.csv)

## Historical: Gzip across physical hosts

Eight unpinned guest pipelines compressed and decompressed the 1,116,408-byte BusyBox executable and verified all eight SHA-256 digests. One 2,048 MiB guest used 20 vCPUs per selected host. The mixed setup connected the two Sparks through an RDMA paging bridge and the Mac over wired 2.5 GbE. On the two-Spark setup the pager used direct RDMA. The hosts shared load with other jobs. All providers reported zero active leases after each recorded run. [Workload](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/86029fbf1c0e42989cf67fddafb49ea1bde99ca3/lab/demos/fabric/gzip-trial.sh) · [Measurements, kernel hashes and transport receipts](results/fabric-critical-path.json)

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

### Historical: A Mac joined a running Spark guest

The former pool booted one Linux guest on two Sparks with CPU 2 reserved and 256 MiB of flat guest RAM. While the guest command was running, the consumer registered the Mac’s compute remote. The pool brought CPU 2 online 15.98 seconds after registration. The Sparks used an RDMA paging bridge, and the Mac used TCP on 2.5 GbE. All three pagers negotiated LZ4. [Physical receipt](./results/physical-pool-late-join.json)

The same shell observed CPUs 0–1 before and 0–2 after the join. Its PID, boot UUID and random shell variable survived. Both readings showed a single Linux memory node. Three guest pthreads then pinned themselves to CPUs 0, 1 and 2, verified which CPU ran them, and incremented one shared heap counter to 3,072. All three providers reported zero active leases when the job finished. This run added a host to a reserved CPU slot. Guest RAM capacity remained 256 MiB.
