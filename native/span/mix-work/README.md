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
