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

The native guest runs with loopback only. Chromium reuses a browser to print the repository's 23 Markdown
documents four times. PDF text extraction checks the source document marker
in each print. Its profile stays in its default guest temporary directory.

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
