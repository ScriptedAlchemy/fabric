# Native span mix image

Build this image on an ARM64 Docker host with the two Wasm kernel files from
Fabric commit `a6f3ccece6b9124b180f3de42f290733d30870d2`. The Dockerfile checks
their digests and the dependency lockfile. It pins the base images, Debian
package index, zstd source archive and Linux source archive.

From the repository root, with `build/unkernel.wasm` and
`build/unkernel-memory64.wasm` available, run:

```sh
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git archive --format=tar a6f3ccece6b9124b180f3de42f290733d30870d2 > "$stage/project.tar"
cp build/unkernel.wasm build/unkernel-memory64.wasm "$stage/"
cp native/span/mix-work/{Dockerfile,browser.mjs,check.mjs,test-files.txt} "$stage/"
docker build --platform linux/arm64 -t fabric-span-mix:real "$stage"
```

```sh
fabric bench span --workload mix --image fabric-span-mix:real \
  --provider ALPHA --provider BETA --deadline 8m --timeout 20m
```

With 20 vCPUs per member the default policy can keep every job on the
origin. To require specific jobs to start on another physical machine,
add one `--remote-job` per job to the command above. For example, use
`--remote-job browser --remote-job pigz --remote-job gzip --remote-job c-build`.
Choose any workload job in the tier except the probe. Unnamed jobs keep
their usual placement policy.

This applies to the distributed arms only. A successful child of a job
that started on the origin cannot satisfy the request. Both commands
of a persistent run need their own placements. Changing the selection
starts a separate series. A forced run measures that choice of jobs.
Use a run without the flags to check automatic placement.

The native guest runs with loopback only. Chromium reuses a browser to print the repository's 23 Markdown
documents four times. PDF text extraction checks the source document marker
in each print. The browser and the Node test suite each get a fresh temporary
directory on the guest’s work disk. Chromium needs local sockets. The Node
tests need caches that belong to the guest user and refuse the ownership
they see on a shared export. The shell removes the directory on success
or error. A hard kill
can leave that directory until the guest shuts down. A later command gets a fresh directory.
Native Span members use `/span-local`. Ordinary fleet jobs use `/tmp`.
The PDF files and proof go to the benchmark export.

The package installation uses `npm ci --offline` and checks the installed versions
and workspace links against the lockfile. Build and test jobs prepare separate
checkouts and unpack the pinned dependencies on the shared export. Setup is
recorded separately from command duration and counts toward the mix's makespan.
The build runs `npm run build`, checks the Federation manifests and executes the
emitted CLI and contract code. The [Node test selection](test-files.txt) ran each file individually in one
five-vCPU native guest before running all 42 files together. The combined
run passed 268 tests. The worker request timeout test failed during qualification
and the checkpoint suite skipped without a checkpoint artifact. The selection
also excludes browser, nested guest, hardware and other integration fixtures.

The C build compiles and links zstd from source and uses the resulting executable
to compress Linux 6.12.120. A full Linux compilation is a separate span experiment
because it takes too long for repeated mixed runs. Gzip compresses the same source
archive once. Pigz uses six workers and compresses it three times. The harness
decodes each compressed output independently and checks the decoded SHA-256
against the pinned archive. The probe measures at least 200 monotonic deadlines
at 50 ms intervals and continues through the other jobs in the shared-guest
arms. Its solo and batch windows remain fixed. Records distinguish each job's
overlap with the probe during setup and execution, so a short observation is
not presented as evidence about a longer job.

The BusyBox smoke tier uses `mix-work`, the static ARM64 workload fixture built
beside the span agent. It exercises the same launch, verification and reporting
paths in Wasm and native guests.

## Compare independent fleet guests

Run `npm run build` on the ARM64 client, then add the same static probe to
the pinned image. Keep the original image for the Span control.

```sh
docker build --network none -t fabric-groups:real -f - dist/span/linux-arm64 <<'DOCKER'
FROM fabric-span-mix:real
COPY mix-work /opt/span/mix-work
DOCKER
```

Replace ALPHA and BETA with enrolled providers on different physical hosts.
Each invocation needs a new output directory. Keep enough disk space for
five compressed Linux archives per invocation.

```sh
node scripts/measure-groups.mjs --image fabric-groups:real --out shared-one --provider ALPHA --shared-scratch
node scripts/measure-groups.mjs --image fabric-groups:real --out private-one --provider ALPHA
node scripts/measure-groups.mjs --image fabric-groups:real --out private-two --provider ALPHA --provider BETA
```

The first two runs isolate the cost of unpacking, building and cleaning up on
an export versus guest storage. Each job has its own export in both cases.
The last two runs isolate placement. The jobs request 33 vCPUs in total, so
a 20-core provider must queue some jobs. ALPHA keeps the archive writers and the
probe. BETA runs the project build and tests. The split reserves 20 vCPUs
and 7,424 MiB on ALPHA and 13 vCPUs and 7,168 MiB on BETA. Both plans raise
gzip's reservation to 2,048 MiB because the 512 MiB guest reported output
errors during the initial mixed runs. The guest counters
show how much CPU time each job actually used.

Inspect `result.json` and the CLI logs in each directory. The elapsed time
includes CLI launch, image preparation, queueing, guest startup, publication
and independent verification of all ten proofs. The probe covers its own
fixed ten-second window. Its latency can only describe jobs active during
that window. A successful invocation alone cannot establish scaling. Check
physical host identity and concurrent guest CPU activity independently,
separate cold and warm caches, and alternate repeated comparisons.

### Run a paired placement comparison

Build `fabric-groups:real` with the probe as shown above. Pass `--compare`
and name two enrolled providers on different physical machines. In each
round, ALPHA runs all the jobs once. For the other run, ALPHA and BETA
split the same jobs between them.

```sh
node scripts/measure-groups.mjs --image fabric-groups:real --out paired-placement \
  --provider ALPHA --provider BETA --compare --rounds 5
```

The default is five rounds. Odd rounds start with one machine. Even rounds
start with two. Each run gets a fresh directory for its plan, CLI logs,
outputs and receipts. Allow space for all ten runs. You can use the same
workspace, compression and placement options as for a single run.

Read `paired-placement/result.json` before comparing times.

- Check `ok` and `errors`. A failed or incomplete comparison has no summary.
- Check `runs[].groupsByHost` for completed work on both machines in each
  two-machine run. Compare the host identities and load samples in
  `before` and `after`. These samples can miss changes during a run.
- Check `inputs` and `proofs`. The workspace, root, container image, native
  Linux image and verified outputs must match across runs. Groups compares
  decoded archive hashes and saves the compressed hashes in each run's record.

`summary.ratioOfMedians` divides the one-machine median by the two-machine
median. Read it alongside the ranges in `summary.one` and `summary.two`.
The clock starts at CLI launch and stops after the client verifies the
published outputs. The first pair counts. Later runs reuse image and root
caches.

Before moving more jobs, check which guest finishes last. In the
[paired GB10 runs](../../../demos/cluster/BENCHMARKS.md#paired-groups-workload-on-two-gb10-hosts),
the second machine ran the project build and tests. The first still ran
three successive compression passes and finished last in every measured
run. Groups places each command as a unit. To spread compression across
hosts, [split the archive work](#split-the-archive-work-and-learn-placement)
or use [Span](../../../demos/span/README.md) with a command that launches
independent compressor processes.

### Reuse an unpacked project in Groups

Prepare a directory containing `project/` from the same image used for the
run. The build and test guests each get their own writable view of the
project and its dependencies. The install job still starts with a fresh
checkout. All eight jobs keep their original proof checks.

```sh
mkdir -p snapshot/project
docker run --rm --network none fabric-groups:real cat /opt/span/project.tar | tar -xf - -C snapshot/project
docker run --rm --network none fabric-groups:real cat /opt/span/dependencies.tar | tar -xf - -C snapshot/project
node scripts/measure-groups.mjs --image fabric-groups:real --workspace snapshot --out cow-one --provider ALPHA
node scripts/measure-groups.mjs --image fabric-groups:real --workspace snapshot --out cow-two --provider ALPHA --provider BETA
```

The initial extraction above is outside the measurement. Each run includes
reading the snapshot, preparing the combined image and verifying the outputs.
Compare `receipts.workspaceSha256` across runs and inspect each guest's
root cache status before comparing times. Use separate invocations for the
shared scratch control.

### Split the archive work and learn placement

Use the same snapshot and image for all runs. Warm each arm once and keep
its history fixed while alternating the order of measured pairs.

```sh
measure() {
  node scripts/measure-groups.mjs --image fabric-groups:real --workspace snapshot \
    --incremental --compression-parts 2 --provider ALPHA "$@"
}
measure --provider BETA --out warm-two
measure --out warm-one
measure --history warm-one/result.json --out one-1
measure --history warm-two/result.json --provider BETA --out two-1
```

With 2 to 16 parts, each compressor reads contiguous ranges of the Linux tar.
Each pigz guest uses six threads for three passes. Each gzip guest uses one
thread for one pass. Each reserves 2 GiB. Both arms do the same work.
The owner checks every part against its receipt, concatenates gzip members
in source order and decodes all four archives against the original tar hash
before publishing `assembled/`. A multi-member gzip reader is required.
The compressed bytes can differ from a single-stream run. The timer includes
assembly and verification. Inspect `assemblyMs`, `assembled` and `elapsedMs`.

The planner assumes 20 cores per provider. It starts the probe on ALPHA,
spreads each compressor across providers and schedules longer jobs first.
It forecasts queueing from reservations and uses measured CPU seconds to
balance ties. Repeat `--history` to take medians over several successful
runs. Without history, split runs use estimates. The default unsplit run
without history keeps the original fixed placement. Planning happens before
the CLI timer starts. The planner does not migrate a running job.

With multiple compression parts, add `--work-stealing` to let either named
provider take queued ranges as capacity becomes available. Running ranges stay
on their original provider. Add `--pipeline` to stream completed ranges into
the archive verifier while other guests run. The CLI withdraws each export
and hashes its files before handing them to the verifier over Node IPC.
The assembled directory appears only after receipt checks and decoded hashes
pass. With pipelining, `assemblyMs` covers only the remaining work at final
publication. Use `elapsedMs` to compare full runs.
