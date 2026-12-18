# Fabric benchmarks

Compare runs within a record. Guest images, CPU allocations, link speeds
and competing workloads vary between experiments. Each range shows the
smallest and largest measured values. The [README](../../README.md#numbers)
summarizes the one-machine and two-machine results.

Historical records use aliases for personal hostnames, account paths and
private addresses. The aliases preserve which hosts communicated. Timings,
byte counts and content digests retain their measured values. Commit IDs in
the raw records identify the original builds before the history rewrite.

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
throughput. Moving the hash changes the work on each guest.

## Span output with a separate caller

On December 15 UTC, the GN100 submitted jobs over the LAN. Two GX10s
ran the guests. Each round sent 403,357,853 bytes of stdout over TLS
from the peer at `10.203.0.1` to the origin at `10.203.0.2`. The return
credit matched exactly. The input mount used RoCEv2.
One-minute load ranged from 7.91 to 8.48 on the caller, 3.43 to 4.35
on the origin and 1.23 to 1.96 on the peer.

The [three-host record](results/span-direct-three-host-2026-12-15.json)
has five alternating pairs per case, 40 commands and 420 successful
remote producers. The table gives the median and range for 128 MiB
of output per command, plus the producer labels.

| Remote producers | Output, MiB/s | Caller CPU, ms |
| ---: | ---: | ---: |
| 1 | 140.2, 132.5 to 154.6 | 12.2, 9.4 to 13.0 |
| 8 | 169.3, 157.9 to 193.7 | 14.1, 9.9 to 19.4 |
| 32 | 182.7, 169.6 to 202.2 | 32.8, 29.8 to 65.3 |

Each guest had four vCPUs here and 20 in the two-host run above.
The difference in throughput cannot be attributed to caller placement.
In a separate profile the caller's main thread was idle for 10,396
of 11,268 samples. The profile includes setup and both commands.
It leaves the throughput limit unresolved. The LAN counters include
other traffic. The provider receipts identify the stream endpoints.

## Matched commands on two 20-core GX10s

The [hash runs](results/span-matched-hash-2026-12-14.json) at `65fbc75e`
used 80 workers, each hashing 1 GiB with a five-second CPU cost hint.
The [developer runs](results/span-matched-real-2026-12-15.json) at
`7156b71d` installed dependencies, built and tested the project, printed
and checked 92 PDFs, built zstd and compressed Linux source. The hash series
completed five rotated rounds and the developer series completed three.
Warm-ups and solo job timings are
excluded from the medians. The developer run stopped when the origin
fell below 60 GiB free. The record retains both samples from the incomplete
fourth round and a separate warm-up after re-enrollment. We excluded
all three from the comparison. These observations do not establish
a general speedup.

| Command time in seconds | Hash first | Hash second | Developer first | Developer second |
| --- | ---: | ---: | ---: | ---: |
| Ordinary guest | 37.61 | n/a | 390.78 | n/a |
| Supervised guest | 37.09 | n/a | 377.28 | n/a |
| Distributed Span | 20.74 | n/a | 255.76 | n/a |
| Persistent supervised guest | 38.09 | 42.37 | 418.37 | 347.61 |
| Persistent distributed Span | 19.59 | 17.82 | 405.72 | 350.19 |
| Batch | n/a | n/a | 365.69 | n/a |

Only the persistent arms ran a second command on the same guest boots.
The records give the opening and closing times and whole-run durations
separately. Each Span member had 20 vCPUs and either 4 GiB for hashing
or 14 GiB for the developer mix. Batch used separate guests per job.
Neither machine could supply a 40-vCPU guest, so the three wide controls
remain unmeasured. The two-member Span reserved twice the resources of
the one-member Span.

The peer ran 30 to 43 hash workers on each measured distributed command.
For the developer mix we required the peer to run Chromium, the C build,
gzip and pigz. The origin handled the project build, tests and install.
Those placements describe the requested split. Host load also varied.
Before and after each launch the one-minute load on the origin and peer
ranged from 2.48 to 41.04 and 1.03 to 29.15 for hashing, respectively,
and 0.84 to 11.35 and 0.10 to 7.42 for the developer mix.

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

At this revision the peer sometimes had only 9 to 16 GiB available.
These runs did not establish a speedup at 20 vCPUs per guest.
The [earlier base mix](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/1fb98237c7a5ff7601516481b2457f6775720924/demos/cluster/results/span-mix-base-two-host-2026-12-12.json)
also lacked five alternating pairs.

## Physical Span placement

On December 13, 2026 UTC, native Fabric guests verified all 80 synthetic 1 GiB hashes in each of three runs. In the two-host run, automatic placement put 40 workers on the GX10 and 40 on the GN100. A newer build added Mac Studio as a third member. There, automatic placement put 79 workers on the GX10, 1 on the GN100 and none on Mac Studio, and explicit placement put 27, 27 and 26 on the same three. Each configuration ran once. The runs establish placement and output correctness. They do not measure speedup or repeatability. [Physical Span placement record](https://github.com/ScriptedAlchemy/unkernel-runner-lab/blob/1fb98237c7a5ff7601516481b2457f6775720924/demos/cluster/results/span-physical-placement-2026-12-13.json)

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

## Guest RAM beyond 4 GiB

The default public build supplies a wasm32 kernel and a memory64 companion. The remote selects the companion above 4 GiB and uses multiple Wasm memories above 16 GiB.

V8 in Node 26.13.1 on both Sparks rejects any memory64 maximum above 262,144 pages (16 GiB): "maximum memory size (3276800 pages) is larger than implementation limit (262144 pages)" for 200 GiB. `--wasm-max-mem-pages` does not raise it. A shared memory64 of exactly 16 GiB was allocated and touched on a Spark. `machine.capabilities().sharedMemory64LimitMiB` reports this limit for any host. The current machine runtime banks guest RAM across multiple memories above that per-memory limit.

## Adding vCPUs to a running guest

`node demos/fabric/cpu-online.mjs build/unkernel-cpu-online.wasm build/unkernel.wasm` on an M1 Ultra Mac Studio with Node 26.12.1, one run. This is a functional check, not a benchmark. A 1024 MiB guest booted with 4 CPUs present and 2 online. Four workers each hashed 24 rounds of 4 MiB with `sha256sum`. CPUs 2 and 3 came online while they ran, in 60 ms and 46 ms. Linux then reported `0-3` online and `nproc` 4. In the 3 s after onlining, each of the 4 CPUs accumulated 284 to 298 busy jiffies in `/proc/stat`. The workload finished in 11.8 s, and its hashes matched a reference computed on the host. Measured in guest seconds, throughput was 4.45 rounds/s on 2 CPUs and 9.37 rounds/s on 4 CPUs. Each present CPU reduced MemTotal by 9280 KiB, whether it was online or not.
