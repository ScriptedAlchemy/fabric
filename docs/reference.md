# Reference

This page holds the details the guides leave out: presets, images and receipts, the library, benchmarks, the lower-level APIs, packages and tests. For a first read, start with [a day with Fabric](day-to-day.md).

See [project commands](project-commands.md) for automatic mounts, placement, network access, jobs and cache policy. The [setup guide](setup.md) covers `init`, `add`, `discover` and `status`.

## Four presets

A preset says where one guest runs. `fabric run --preset PRESET` picks it.

| Preset | Where a job runs | Backend | Chosen by |
| --- | --- | --- | --- |
| `local` | This machine | The native VM when this machine has a usable hypervisor, helper and image, otherwise the Wasm guest | `fabric run` |
| `fleet` | One ready enrolled provider with room. That can be the provider on this machine. | The native VM when that provider's probe passes, otherwise Wasm. Jobs below 128 MiB use Wasm. | `fabric batch`, `fabric run --preset fleet` |
| `workspace` | The provider that owns the worktree of the current directory | A native process as that provider's OS user | `fabric shell` |
| `portable` | This machine or this browser tab | The Wasm guest, always | `fabric run --preset portable`, `fabric open` |

`fabric on TERMS` and `fabric run --requires` select a fleet provider by architecture, backend and host OS. Set the same terms in `fabric.ts` with a static `project` declaration and pass `--placement project`.

```ts
export const project = { placement: { requires: ["arm", "host=linux"] } };
```

[Choose a machine](placement.md#requirement-terms) lists the terms. [Project settings](project-commands.md#choose-providers-for-a-repository) lists the other `placement` values, and the `cache` setting.

Walkthroughs: [local and portable guests](operators/local-guests.md) · [images and roots](operators/images-and-roots.md) · [fleet run and batch](operators/fleet-jobs.md) · [workspace shell](operators/workspace-shell.md)

<details>
<summary>Guest size, Docker images, prepared roots and receipts</summary>

`fabric run --cpus N --memory-mib N` sizes a guest, and a batch job sets `cpus` and `memoryMiB`. A native VM guest may be as large as its provider's guest-RAM budget, which defaults to 90% of the host's RAM. A Wasm guest takes at most 2048 MiB, so a larger job goes only to a provider with a native VM. Without a size, a guest gets 2048 MiB. Both fleet backends support mounted exports, and a Wasm receipt says why it fell back.

Native VMs have 60 seconds by default to reach agent readiness. The `runNativeJob` API accepts `bootTimeoutMs` to set that deadline explicitly. A readiness timeout stops the VM and includes any available console output.

A Docker image can supply the toolchain and dependencies while a native VM reads and writes your live checkout.

```text
fabric run --image my-project:deps --mount .:/work --cwd /work -- pnpm test
```

Install dependencies outside `/work` so the mount leaves them visible. Fabric uses the local Docker daemon, including locally built images, and pulls the reference if it is missing. It resolves the local tag on each run, so rebuilding the tag selects the new image. Fabric applies the image's environment, working directory and user. Override those with `--env`, `--cwd` and `--user`. A command after `--` replaces the image's entrypoint and command. Omit it to run both image defaults.

Use `.`, `./directory` or an absolute source path to mount a live directory in the local preset. The mount is writable by default. Append `:ro` for read-only access. On Linux, the 9p share reports host numeric owners. On macOS, Apple Virtualization reports files owned by the sharing user as guest root. `--user` sets the guest command's UID and GID, so a non-root command needs write permission under the ownership the guest sees. The host share runs with the permissions of the Fabric process. The mount covers any image files at its destination.

`--root` starts the VM from a prepared, uncompressed tar of the root filesystem. It also supports live local mounts.

```text
fabric run --root project.tar --mount .:/work --cwd /work -- pnpm test
```

The first local run builds a read-only disk image under `FABRIC_HOME/roots`. Later runs reuse it by Docker image ID or by the prepared archive's path, file identity, link count, size, modification time and change time. Fabric removes temporary exports and their stopped Docker containers. The guest writes to a [work disk](#work-disks) of its own, so writes outside live mounts and `/dev/shm` disappear when the VM stops and do not count against `--memory-mib`. The receipt gains `"root":{"sha256":…,"cache":"hit"}`, where the digest is the archive's. A `"miss"` adds `buildMs`. With `--image`, the receipt also records `root.image.reference`, `root.image.identity` and `root.image.platform`. The guest looks up `--user` in the root's `/etc/passwd` and uses that home directory unless the environment supplies `HOME`. `--env` may repeat. `--timeout` takes `ms`, `s`, `m` or `h` and defaults to one hour for local native runs.

`--image` and `--root` need a native VM on Linux KVM or Apple Virtualization. Use `--root` when Docker is unavailable. Locally, replacing a prepared archive builds a new image and removes the old cache entry. A pending boot or transfer keeps its image through a private hard link until it finishes. Review idle images with `fabric clean --budget-mib 0 --dry-run` and omit `--dry-run` to remove the eligible entries. [How the root image is built](#native-linux-images-and-jobs)

To build a `--root` tar from a JS setup script instead of a Dockerfile, see [build a root image with a script](image-build.md).

Add `--preset fleet` to run on an enrolled native provider. A bare mount source such as `fixtures:/work` mounts a Fabric export in a native or Wasm fleet guest. With `--image`, the submitting machine exports the image through Docker for the one platform its ready native providers run, such as `linux/arm64`, and places the job only on providers of that platform. When they run several, it refuses before exporting anything and asks for `--platform linux/ARCH`. The export is kept in `FABRIC_HOME/image-archives` by image ID and platform, so a later run of the same image exports and reads nothing, and a new image ID for the same reference replaces it. A local run always uses this host's platform. A `--root` archive names its own platform: Fabric reads the first executable ELF file in it, places the job only on providers of that instruction set, and refuses a `--platform` or a local run for another one. An archive without an ELF executable still needs `--platform` on a mixed fleet. With `--root`, the submitting machine keeps the archive's SHA-256 in `FABRIC_HOME/root-digests` by path, file identity, link count, size, modification time and change time, so a later run of the unchanged archive reads none of it. A replaced or rewritten archive is read again. Placement prefers an eligible provider that has the archive's SHA-256. Later runs of the same content on that provider send zero root bytes, even from another path. Admission defaults to 15 minutes with a root or image and 60 seconds otherwise. For a longer first upload or build, use `--deadline 30m`. The command's `--timeout` begins at guest admission.

A fleet run or span whose image is named by digest, such as `--image alpine@sha256:DIGEST`, uploads nothing and needs no Docker. The submitting machine reads the image's manifest and configuration for its defaults and keeps them in `FABRIC_HOME/image-documents`. Each provider that runs the job downloads the layers from the registry, checks every one against the digest, and builds the root image. The digest of a multi-platform image works on every architecture.

- The guest finds the digest in `FABRIC_IMAGE`, and the receipt in `root.image.identity`.
- Providers of one user on one machine keep one copy of the built image in the `images` directory of the [machine directory](project-commands.md#review-disk-use), `~/.cache/unkernel-fabric/machine` or `FABRIC_MACHINE_DIR`. It must be on the filesystem of `FABRIC_HOME`, otherwise the provider keeps its own copy under `FABRIC_HOME/fleet-roots` and says so in its log.
- Providers on one local network copy images from each other. A provider first asks all of them for the image. If none has it, one provider downloads it for the whole network: the one with the fastest declared link, and among equals the lowest ID. One that is off, refuses or takes too long is passed over, and the registry comes last. The neighbours together get ten seconds without a new byte of the image. A provider that waits for another's download sees how much has arrived there, so a large layer can take longer. A tailnet does not count as a local network. Every file is checked against the image's digest, whoever sent it, and a provider passes on only files that the named image has.
- Compressed layers stay in the `layers` directory beside the shared images, 16 GiB at most, for other providers and for later images that share them. They are the first thing a provider removes when it needs space.
- An image goes when a provider needs its space and no job on the machine uses it. Those unused for longest go first. `fabric clean` removes images and layers that no job has used for seven days, and never one that a job holds.
- A provider downloads at most three files at a time from one registry and six in all, for itself and others together, of which others get at most two and three, over HTTPS and from public addresses only. A registry on a private network, a tailnet or the machine itself is refused. So is one whose login tokens come from another domain, such as `lscr.io`, which uses `ghcr.io`. Name the image at that domain instead if it is there. An image may name at most 1,500,000 files. For a private image, name a tag: Docker on the submitting machine then exports it with your login.
- An image whose user names a group needs `--user` with a numeric group. File capabilities and other extended attributes are not kept.
- Local runs and `fabric groups` still use Docker.

For fleet runs, `--deadline` includes the local `--root` archive check. If Fabric reports that the deadline elapsed reading the local archive, no guest was submitted. Check that the submitting machine can read the file and that its volume is responding.

For live and snapshot exports, `--ttl` on `fabric share` sets how long a job has to bind its mount after the grant is issued. The default is 10 minutes and the maximum is 24 hours. A bound mount lasts until the job ends, the export is withdrawn, or the mount loses its membership lease or peer session. Removing a member ends its lease.

When both hosts have the [Linux ARM64 RoCEv2 helper](../RELEASING.md#what-runs-from-an-installed-package), Fabric uses up to two shared RoCE links for the transfer. A local cached image from a compatible builder goes as a ready-to-boot disk and the receipt reports `buildMs: 0`. An archive goes as a tar that the provider verifies against its SHA-256 and builds inside a VM. Without an available RoCE path, the client streams the archive over pinned TLS.

RoCE admission and the one-time session key use pinned TLS. The RoCE payload is plaintext with keyed chunk digests. For a disk image the receiver verifies that the bytes match what the admitted sender sent for that archive identity. Enrolled senders are trusted to have built the disk from the named archive. Each side moves the file through registered buffers of at most 132 MiB for each link, whatever the file's size. The receiver writes to its cache filesystem and reports success only after it has verified the bytes and synced them to disk.

Each provider counts stored images and staging against a 64 GiB cap and leaves 10 GiB free on the cache filesystem at admission. Images stay available across provider restarts. If a new root needs room, the provider reclaims the least recently used idle images and logs the bytes reclaimed. It protects images in active use, and gives a newly staged image up to five minutes for its staging job to acquire it. A stale cache offer can be retried as an admission refusal. Interrupted or mismatched transfers leave no cache entry.

Every result names its backend. Its receipt names the provider that ran the job, the backend, the image digest and the timings. The backend is `native-vm`, emulated `wasm`, or a native process.

Job receipts include `transfers`. Each entry names the protocol and the IP endpoints that carried the job's peer session, root upload or mounted export requests. A mount entry gives its guest path. An entry's `sender` initiated the exchange, and responses travel back on the same link. Local CLI jobs have an empty list. A root cache hit and a mount served directly by the guest's own provider add no transfer entry.

</details>

## Install and build

### Install Fabric

Install the preview in a Node project with Node.js 24.20 or newer.

```sh
npm install --ignore-scripts "https://pkg.pr.new/ScriptedAlchemy/fabric/@fabric/cli@e53c1179e8059321974c38708cf9f3bb22c66399"
npx fabric doctor
npx fabric run --preset portable --no-project -- uname -sm
```

The last command prints `Linux aarch64` on stdout and an exit line on stderr. Add `-g` for a global `fabric`. Each Fabric dependency resolves to the same commit. npm installs eight JavaScript packages and selects one of four optional platform packages. Keep optional dependencies enabled. [What a canary ships](../RELEASING.md#what-runs-from-an-installed-package)

Without access to pkg.pr.new, use the [tarball installer](setup.md#offline-installation-from-tarballs) to select the correct platform.

### The library

`@fabric/client` loads the guest through Module Federation and runs commands from Node. `@fabric/cli` locates the Node remote in the installed package or built checkout. The [README](../README.md#the-library) has the example that `test/packed-cli.test.mjs` runs.

The package also exports `EnrolledProviderPool` for fleet jobs and `openFilesystem()` for guest mounts. `PeerJobClient` from `@fabric/client/peer-jobs` submits guest jobs and workspace processes on pinned peer sessions. [Package notes](../packages/client/README.md)

<details>
<summary>Your own Module Federation consumer, typed imports and pinned releases</summary>

A host with its own Module Federation runtime adds Fabric as a remote. [`demos/consumer/node.mjs`](../demos/consumer/node.mjs) uses the standard runtime with `nodeRemotes()` and a manifest on disk or over HTTP. `npm run test:consumer` builds a consumer against a remote on another origin and runs it in Node and Chromium.

For a static import such as `import { run } from "unkernel_remote/machine"`, use the declarations that ship alongside the remote manifest. On a web host, set `dts: { generateTypes: false, consumeTypes: { typesOnBuild: true } }` in the Module Federation plugin. Map `"unkernel_remote/*"` to `["./@mf-types/unkernel_remote/*"]` in your TypeScript `paths`. Install the same `unkernel` SDK version as the remote and run `tsc --noEmit` after the host build. A Node host using Rsbuild's Node preset can extract `node/@mf-types.zip` into `@mf-types/unkernel_remote/` before type-checking. Its declarations also reference `@fabric/contract`, `@module-federation/runtime` and Node types. [Typed consumer example](../demos/consumer/README.md)

To run code from another machine's release, add `fabricRemotes({ cache, pins })`. It runs a release only when the sha256 of its artifact manifest matches a pin you supply and every file matches that manifest. The Federation tests in `npm test` seal two Node remotes and run `uname -sm` in a Linux guest through `fabric.run`. The consumer adopts the second release mid-run and calls a capability it had never seen. A pinned release runs with the full authority of the process. [What pinning checks and what it does not](../packages/client/README.md#verified-releases)

</details>

### Build from source

A checkout needs Node.js 24.20 or newer and Docker that can run ARM64 containers. Earlier Node 24 releases lack WebAssembly JSPI, which the Wasm guest needs, and `fabric doctor` says so. The first kernel build takes longest, because it builds LLVM's `wasm-ld` in a Docker volume. On Apple Silicon the build also needs macOS 13 or later, the Xcode Command Line Tools and Go 1.27.5 or later for the [native helper](setup.md#enable-native-project-images).

```sh
npm ci --ignore-scripts
scripts/build-kernel.sh
npm run build
npx fabric doctor
npx fabric run --no-project uname -a
```

On a Mac with the native VM image built, `fabric doctor` shows Apple Virtualization as `vz`. The versions and hashes in this example vary by build.

```text
Node.js v26.12.1
Fabric 0.0.0 from the checkout at /path/to/checkout
wasm (emulated) ready. Kernel SHA-256 62dcd1f5…561ea
native-vm (native) ready via vz. Image SHA-256 ca3a57ae…251270. Guest pages 4 KiB
```

Without the image, the `native-vm` line names what is missing and the command that builds it, `scripts/build-native-vm-image.sh arm64`. Until then, `fabric run` says it fell back to Wasm.

`fabric run` prints the command's output on stdout. Its last line on stderr gives the guest's exit status, or the job state when there is none, with the provider, backend, elapsed time and job ID. `--report-fd 3` adds the full receipt. This ARM64 run used the native VM under KVM. The example shortens IDs and uses a sample provider name.

```text
$ fabric run --no-project --report-fd 3 -- uname -a 3>&2
fabric: job 9b57ad92-… · guest · no automatic project mount
Linux fabric 7.3.10 #1 SMP PREEMPT Thu Jan  1 00:00:00 UTC 1970 aarch64 GNU/Linux
fabric: receipt {"job":"9b57ad92-…","provider":{"id":"SHA256:bd41…","name":"my-linux"},"timings":{"queuedMs":0,"bootMs":2184.9…,…},"decided":{"provider":"pinned","backend":"provider-rule"},"kind":"guest","backend":{"kind":"native-vm","cost":"native","hypervisor":"kvm",…},"placement":{"onlineCpus":20,…}}
fabric: exit 0 · my-linux native-vm · 3.4 s · fabric explain 9b57ad92
```

- `npx fabric run --preset portable -- uname -a` prints `Linux unkernel 7.3.4+ … aarch64 Linux` and a receipt with `"backend":{"kind":"wasm","cost":"emulated",…}`.
- `--report-fd 3` writes the report lines, the receipt and the exit line to descriptor 3 and leaves stderr to the command. Each line keeps its `fabric: ` prefix, so the output is text lines and not bare JSON. `fabric inspect JOB --json` returns the same receipt later.
- Use the local job ID with `fabric inspect`, `fabric logs` and `fabric cancel`. The submitter sends a separate ID to the provider and records it in `receipt.job`. `fabric explain JOB` shows both IDs for a fleet guest.
- For a scheduled fleet guest, `timings.queuedMs` measures the submitter’s time from queue entry until it receives the provider’s admission reply. It includes placement, retries after refusals, grants and provider root staging. Local preparation before queue entry is outside this interval. The provider measures boot, execution and shutdown separately. Local runs and direct submissions without the fleet scheduler report zero queue time.
- Earlier placement messages summarize the last refusal at each stage on each provider. They can appear after the receipt. An accepted guest is never resubmitted on the strength of those messages. A project job in `finishing` has exited and the submitter is cleaning up. If the local provider does not confirm an export withdrawal within 30 seconds, the job fails and retains its receipt.
- If a fleet job loses its result, `fabric explain last` shows the provider and the last confirmed stage. A provider failure and an interrupted peer stream have different messages. A boot confirms that the guest started. Only a receipt confirms the outcome. Check for side effects before retrying.
- `--input FILE` hands the command a file of any size at `/fabric/inputs/NAME`, read-only. `NAME` is the file's own name, or the one in `--input NAME=FILE`. The receipt lists each input's `name`, `bytes` and `sha256` under `inputs`, and `fabric explain JOB` prints them. It works in every preset and with `fabric submit`. `--distributed` and `--span` refuse it. For example, `fabric run --preset fleet --no-project --input data.bin -- wc -c /fabric/inputs/data.bin` counts the bytes of a local file without mounting the project.
- A single fleet guest accepts up to 65,536 UTF-16 code units in the executable path and in each argument. Pass anything larger with `--input`.
- `--stdin` streams input into a command that reads standard input, as in `fabric run --preset fleet --no-project --stdin -- wc -c < data.bin`. `fabric submit` has no standard input, so a detached job takes its data from `--input`.
- The [hello demo](../demos/hello/README.md) explains each receipt field, and the [local guests walkthrough](operators/local-guests.md) covers sizing, input and limits.

The [counter service](operators/application-services.md) runs without a kernel build.

## Persistent application services

`@fabric/application` keeps long-lived service instances from verified Module Federation releases on local, worker-thread or HTTP hosts. You place each service on an explicit host, beside a named resource, or with another service.

The [counter service demo](operators/application-services.md) also binds services across a worker boundary and adopts a new release while existing instances keep the old one. Uncertain calls are never replayed.

[Application services walkthrough](operators/application-services.md) · [Application API and trust boundaries](../packages/application/README.md) · [Complete demo](../demos/application/README.md) · [Pack the application runtime without kernels](../RELEASING.md#application-packages-without-kernels)

## Benchmarks

Two workloads on December 13, 2026 show when another machine helped.

- **[Automatic Span placement](../demos/cluster/BENCHMARKS.md#automatic-span-placement-on-one-to-three-machines)** split 80 workers evenly between a GX10 and a GN100. Each worker hashed 1 GiB. Median command time after guest readiness fell from 92.43 s on the GX10 to 46.71 s across the two machines. Adding a Mac Studio raised the median to 54.57 s. Each guest added five vCPUs and 1 GiB of RAM. The six rounds per configuration used `FABRIC_SPAN_COST=cpu:5s` under varying host load. They were measured at `eeec94b5`, before Span read each guest's load, and have not been repeated.
- **[Paired Groups runs](../demos/cluster/BENCHMARKS.md#paired-groups-workload-on-two-gb10-hosts)** moved two of eight jobs, the build and Node tests, to the GN100. The GX10 guest running three successive compression passes finished last in every measured run. Across five pairs, median time from CLI startup through output verification was 27.16 s on one host and 27.34 s on two. The ranges overlapped.

### One machine versus two

Each row compares the same workload on one physical machine and on two. Times are medians.
The ratio is the one-machine median divided by the two-machine median, computed from unrounded times.
A ratio above 1 means the two-machine median was lower. Rows differ in workload, timing boundaries
and host load, so compare within a row. Each mode links to its raw measurements.

| Mode | Workload | One machine | Two machines | Ratio | Runs per setup |
| --- | --- | ---: | ---: | ---: | ---: |
| [Fleet · native VM](../demos/cluster/results/fleet-2026-12-13T08-42-14.357Z-50be4ebf-d774-410d-9cda-e57f312c06e8.json) | 24 small hash jobs, up to 8 guests per host | 1.17 s | 0.68 s | 1.71× | 3 |
| [Fleet · Wasm](../demos/cluster/results/fleet-2026-12-13T08-42-20.420Z-a67c1a16-1b6c-437a-b042-89188386a6fd.json) | 24 small hash jobs, up to 8 guests per host | 2.18 s | 1.33 s | 1.64× | 3 |
| [Fleet · native VM](../demos/cluster/results/fleet-2026-12-06T10-33-45.174Z-acefcd5d-3277-4100-bb1d-aea71b01ccdf.json) | 24 small hash jobs, concurrent guests | 0.93 s | 0.82 s | 1.13× | 3 |
| [Fleet · native VM](../demos/cluster/results/fleet-2026-12-06T09-57-07.224Z-ef59bb91-95e9-4ee4-9046-9dad07d9a4fe.json) | 24 small hash jobs, one guest per host at a time | 4.85 s | 2.82 s | 1.72× | 3 |
| [Fleet · Wasm](../demos/cluster/results/fleet-2026-12-06T09-57-31.455Z-8568396d-2fed-40ea-bc5d-f6eff76012de.json) | 24 small hash jobs, one guest per host at a time | 8.59 s | 4.52 s | 1.90× | 3 |
| [Batch · native VM](../demos/cluster/results/batch-native-vm-arm-2026-12-06.json) | 24 larger hash jobs | 15.81 s | 8.61 s | 1.84× | 2 |
| [Batch · Wasm](../demos/cluster/results/batch-native-vm-arm-2026-12-06.json) | 24 larger hash jobs | 48.59 s | 25.58 s | 1.90× | 2 |
| [Groups · native VM](../demos/cluster/results/groups-split-2026-12-12.json) | Mixed workload with split compression | 33.73 s | 22.80 s | 1.48× | 5 |
| [Groups · native VM](../demos/cluster/results/groups-mix-real-two-host-2026-12-12.json) | Mixed workload with private scratch | 30.47 s | 29.41 s | 1.04× | 5 retained |
| [Span · native VM](https://github.com/ScriptedAlchemy/fabric/blob/1fb98237c7a5ff7601516481b2457f6775720924/demos/cluster/results/span-matched-controls-two-host-2026-12-12.json) | One command, 80 SHA-256 workers × 1 GiB | 35.43 s | 26.99 s | 1.31× | 3 |

<details>
<summary>Hosts, dates and load behind each row</summary>

The first two rows compare an Acer GN100 alone with the same Acer and a GX10 on December 13, 2026.
Each host admitted up to eight guests at once. Both hosts completed jobs in all three distributed rounds.
[Per-host job counts, timing ranges and load](../demos/cluster/BENCHMARKS.md#fleet-on-two-gb10-machines)

The other Fleet and Batch rows used two GX10s on December 6, 2026. Fleet timed the whole queue of jobs sized 1, 8 or 24 MiB,
including placement, boot and teardown. Batch timed the CLI for jobs sized 64, 128 or 256 MiB with one guest at a time
per host. Both use the same scheduler. [Admission settings and host load](../demos/cluster/BENCHMARKS.md#concurrent-admission)

The Groups rows ran on a GX10 and an Acer GN100 on December 12 and timed CLI launch through output verification.
The split workload used warm roots and learned placement on both sides. The origin's one-minute load
average rose from 7.87 to a peak of 18.2 on 20 cores. The benchmark did not record peer load per run.

The private-scratch result was inconclusive. The five retained pairs out of ten had overlapping ranges. One machine took 30.20 to 30.69 s
and two took 27.98 to 30.51 s.

The Span medians come from `alphaOriginCampaign.summary.all` in the December 12 record.
The driver started the timer after checking guest boot IDs on an open span. Adding a second GX10
to `node-alpha` doubled the allocation from 20 to 40 vCPUs. Other tenants were busy during every two-machine run, and those runs ranged from
21.41 to 37.43 s. This ratio does not establish a repeatable gain.

A [placement check with an earlier scheduler](https://github.com/ScriptedAlchemy/fabric/blob/1fb98237c7a5ff7601516481b2457f6775720924/demos/cluster/results/span-physical-placement-2026-12-13.json) on December 13
verified all 80 hashes. Automatic placement gave the two GB10s and Mac Studio 79, 1 and 0 workers.
Explicit placement gave them 27, 27 and 26. That check had no one-machine control.

</details>

### Run a comparison

To compare one machine with two, set `ORIGIN` and `PEER` to enrolled provider
names on distinct physical hosts. The first provider runs the one-machine
baseline. The wide control below needs 10 vCPUs and 2 GiB on that host.
This example uses 64 MiB per worker and five vCPUs per guest. The Span row
above used the [scale driver](../scripts/measure-span/bench74/scale.mjs) with
1 GiB per worker and 20 vCPUs per guest.

Run the same command with `--backend wasm` and a fresh output directory to
measure portable guests. Use the `comparisons` rows for supervised commands.
Without `--matched-controls`, `speedupOverOne` compares the ordinary guest's
execution time with a command timed after Span members are ready.

```sh
fabric bench span --workload hash --backend native-vm --job-mib 64 \
  --provider "$ORIGIN" --provider "$PEER" --cpus 5 --memory-mib 1024 \
  --matched-controls --rounds 3 --out ./span-native
```

For Fleet, use a fleet with exactly two ready providers on different machines. The provider with the most advertised cores runs the
baseline, with ties broken by name. Check `jobsByHost` for each arm in the saved record. For Groups, build
[the image with the probe](../native/span/mix-work/README.md#compare-independent-fleet-guests)
and set `IMAGE` to `fabric-groups:real`. Use fresh output directories.

```sh
fabric bench fleet --backend native-vm --rounds 3 --out ./fleet-native
fabric bench fleet --backend wasm --rounds 3 --out ./fleet-wasm
node scripts/measure-groups.mjs --compare --image "$IMAGE" --rounds 5 \
  --provider "$ORIGIN" --provider "$PEER" --out ./groups
```

Choose the workload by the question you want to answer.

| Question | Run | Check |
| --- | --- | --- |
| Can more providers finish a batch sooner? | [Fleet benchmark](../demos/fleet/README.md) | Compare the same jobs on one provider and on the fleet. |
| Do the Rspack build and Chromium document processing overlap T3 Code tests? | [Developer contention run](../scripts/developer-mix/README.md) | Check `ok`, each job's exit, and `testOverlapMs` in `result.json`. |
| Did a scroll or click change the page? | [Solo Chromium interactions](../scripts/developer-mix/README.md#solo-chromium-interactions) | Inspect each scheduled action in `outputs/interact/log`, including missed inputs. |

The mixed run measures document processing. The solo interaction check measures input response.
See [how to interpret the developer workload](../demos/cluster/BENCHMARKS.md#interpret-the-developer-workload) before comparing runs.

`fabric bench MODE --rounds N --out DIR` measures one mode and writes a record. The [diagnostics walkthrough](operators/diagnostics-and-benchmarks.md#measure-a-mode) lists what each mode compares and where it runs.

- `fleet`, `workspace` and `mount --across` compare one placement with another on enrolled machines. `fleet` and `workspace` take `--local-providers 2` to run on two providers started on this machine, and `mount` without `--across` does the same.
- `fleet` requests Wasm guests unless given `--backend native-vm`.
- Every record says where it ran and what it does not show. A loopback record is labelled `local-socket`, not a hardware result.

<details>
<summary><code>fabric bench span</code> workloads, arms, records and resume</summary>

Run `fabric bench span --workload mix --image REF` to measure Chromium rendering,
an offline Fabric dependency install, a Fabric build and test run, a C build of
zstd, single-thread and multithreaded compression, and a 50 ms wake probe at the
same time. The [tools image recipe](../native/span/mix-work/README.md) pins the Fabric
checkout, compilers, browsers and data. Project files, `node_modules` and build
outputs live on the same shared Fabric export. You can also supply the image as
an uncompressed export with `--root ARCHIVE.tar`. Real workloads run in native
ARM64 guests. Use `--workload mix --tier base --local-providers 2 --only alone,one,wide`
for a local correctness check with BusyBox. A distributed sample needs work on
another physical host.

The mix measures each job alone first. It compares one guest with five vCPUs, one
with ten, a span of five plus five, and independent guest jobs dispatched in one
fleet batch. Pass `--cpus N` to change
the per-member count. Select enrolled providers with two or three `--provider` flags.
With three members the wide guest has three times the per-member count. The batch
uses actual fleet offers and keeps each build graph, thread group and pipeline inside
one guest. Span can place individual child execs.

The record contains the makespan, each job's placement, duration, slowdown
against its solo run, and checked output hashes. It includes p50, p95 and p99 wake
lateness, host loads, and agent accounting. Each arm has a warm-up and five measured
rounds by default, with rotated arm order and a range alongside the ratio of medians.
A distributed Span sample needs a process that exits successfully on each selected
remote host. In the mixed workload that process must carry a selected job's label.
The latency probe alone cannot qualify, and each supervised member must report
its final counters. These checks establish placement but do not measure how much
useful work overlapped across hosts. A failed job keeps its
error and the record retains the other jobs' evidence. The summary gives each
job's solo time and, for each arm, its median time, slowdown with range, the
members it ran on and its failures, with the probe's median p50, p95 and p99.

The record is rewritten as each run ends. Running the
same command with the same `--out` directory continues that record with the runs
it lacks, and does nothing once it holds them all. Completed series keep a failing
exit status if any measured, warm-up or solo run failed. Resume identity includes
the resolved command, expected outputs, fixture inputs, memory and other guest
settings, immutable root/image identities, ordered provider and physical-host
identities, and the runner, agent, release and kernel fingerprints. A changed input
starts a separate record. Older records without these fingerprints remain readable
as saved results but are not resumed. Additional live `--mount` exports start a new
series on every invocation because their contents have no immutable snapshot.
Fresh loopback-provider fixtures also start a new series with their new provider IDs.
`--max-runs N` stops after N
runs, so each run can take a host lock of its own. `--no-warmup` skips the warm-ups.
`--only one,span` measures only the missing runs of those arms, in that order. `alone`
names the solo jobs. The record keeps its full plan, so later runs fill in the rest.

Use `--matched-controls` to add supervised single-member arms (`supervised`,
`supervised-wide`) and paired-command arms (`persistent-one`, `persistent-wide`,
`persistent-span`). The `comparisons` rows divide the one-machine median by
the distributed median. A value above 1 means the distributed command finished
sooner. Compare `supervised` with `span` to measure an added machine at the
same per-guest size. Compare `supervised-wide` with `span` to keep the total
resources fixed. Cold command timing starts once guests are ready. Persistent
comparisons report the first and second commands separately. Check the recorded
host loads and placement before attributing a difference to distribution.
The wide arms reserve the same total CPU and RAM as the distributed arms. A
persistent run opens one span, runs a first and a steady command against
separate output directories, checks both sets of digests and then closes the span.
The record keeps member boot IDs, per-member reservations, and separate open,
first-command, steady-command and close timings. These arms retain the regular
cold controls. Plain guests keep private writable scratch. Supervised arms use
Span's shared scratch and sealed roots, so the controls do not separate the
filesystem policy from supervision. A resumed series continues between measured
samples and never splits the two commands of one persistent sample.
`--batch-rounds N` keeps the batch arm to the first N measured rounds.

`--workload hash` runs 80 jobs that each hash `--job-mib` MiB, 64 by default, and
verifies their 80 files in each arm. Its short CPU-bound jobs check placement and
output. The mix adds builds, compression, rendering and a wake probe.
For a build benchmark, use `--workload command --image REF --output-dir DIR --manifest FILE`
and pass the command after `--`. Set DIR relative to the benchmark export mounted at `/span-bench`.
The manifest maps paths relative to the output directory to
expected SHA-256 hashes. The command writes to `FABRIC_SPAN_OUTPUT`.

</details>

<details>
<summary>Hardware, transport and historical benchmark records</summary>

`fabric bench speed --out DIR` records host ceilings, link streams, Fabric reads and root transfers, and measurements inside ordinary native and Wasm guests, including native local directory mounts and Wasm fleet exports. Give each participating provider a workspace named `speed-NAME` pointing at its built checkout, and approve the invoking member for workspace commands on those providers. For example, a provider named `worker` starts with `--workspace speed-worker=/path/to/checkout`. Use `fabric bench speed --local-providers 2 --size-mib 1` for a loopback trial.

The default payload is 128 MiB. `--size-mib` accepts 1–2048, with caps of 128 MiB for Fabric reads, 64 MiB for guest mount I/O and 256 MiB for the root archive payload. The native tmpfs fill uses six times the selected size, up to 12 GiB. The benchmark skips an unsafe host below 20 GiB available memory or 50 GiB free disk. Each disk write goes in 256 MiB chunks, and each socket stream between hosts in 1 MiB chunks. Both stop at the selected size or after about 20 seconds, so a disk kept busy by other work gives a lower rate over fewer bytes and the row records the bytes it wrote. Read each row beside its physical host or interface pair. A percentage refers to a matching ceiling in that record. Page rows show the average latency per requester and the aggregate rate for one or four requesters. The 2 MiB Fabric read uses multiple byte frames. The same record gives the reason for skipped measurements, including the lack of a guest that spans machines. The ARM64 hardware run includes independent checks on both hosts and all three links. [Hardware speed record](../demos/cluster/results/speed-hardware-2026-12-08.json) A later run on the same day used the installed provider services, after file data moved to 1 MiB byte frames. On one cable it read a granted export at 244 MiB/s over Fabric RoCEv2 and 186 MiB/s over pinned TLS, where the first record has 37 and 35 MiB/s. A 4 KiB fetch still took 3.4 ms. The Acer had a load average of 21 from other work and 15 GiB of swap in use during that run, so its guest rows are lower than in the first record. [Installed-service speed record](../demos/cluster/results/speed-installed-services-2026-12-08.json) After mounted files moved onto peer sessions, a third run that day on the same installed services fetched 4 KiB in 0.088 ms and 0.026 ms over Fabric RoCEv2 on that cable, where the second record has 3.354 ms and 0.873 ms, and read a granted export at 1,999 and 3,673 MiB/s. Raw RoCEv2 fetched 4 KiB in 0.007 ms and read 13,312 MiB/s in the same run. The Acer had a load average of 49 and other work on its disk, so its direct disk write reads 45 MiB/s over 1,024 MiB. [Peer-session speed record](../demos/cluster/results/speed-peer-link-phase-one-2026-12-08.json)

| What | Median result | Where it ran | Does not show |
| --- | --- | --- | --- |
| [24 hash jobs on one provider, then on two](../demos/cluster/results/fleet-2026-12-06T08-48-29.971Z-2985fcff-5178-44d4-b5f9-05e63db916d3.json) | 8.65 s on one, 4.51 s on two. All job digests matched | Hardware, 2 GX10 over HTTPS, 3 rounds | Idle hosts, shared files or memory, long jobs, provider loss, the native VM |
| [The same 24 jobs in native VMs, one GX10 then three hosts](../demos/cluster/results/fleet-2026-12-06T09-58-12.324Z-d9a88c62-3ccc-495d-9603-0539c493931c.json) | 4.94 s on one, 2.10 s on three. Digests matched | Hardware, 2 GX10 and an Acer GN100, KVM, 3 rounds | Idle hosts (the Acer ran other work), more than one guest per provider at a time |
| [The same 24 native-VM jobs with concurrent admission, one GX10 then two](../demos/cluster/results/fleet-2026-12-06T10-33-45.174Z-acefcd5d-3277-4100-bb1d-aea71b01ccdf.json) | 0.93 s on one, 0.82 s on two. Across three concurrent records, 0.87–0.97 s and 0.73–0.82 s. With `--max-jobs 1` alternated in the same session, [4.86–5.00 s and 2.73–2.99 s](../demos/cluster/results/fleet-2026-12-06T10-32-23.263Z-69d4a719-c2d9-40fa-87d7-0b4b26864804.json). Digests matched | Hardware, 2 GX10, KVM, 3 rounds | Free memory (a GPU job held about 99 GiB per host), guests that touch their declared RAM, long jobs |
| [60 heavier and 120 small native-VM jobs, one GX10 then three hosts](../demos/cluster/results/batch-concurrent-admission-arm-2026-12-06.json) | Concurrent: 60 jobs 3.89 s on one GX10 and 2.75–2.91 s on three, 120 jobs 3.81–3.84 s and 2.34–2.49 s. With `--max-jobs 1`: 39.27 s and 14.29 s, 25.18 s and 10.08 s. Digests matched | Hardware, 2 GX10 and an Acer GN100, KVM, `fabric batch` | Idle hosts, more than one session, cold caches. One three-host bench guest [was lost when its init exited](../demos/cluster/results/native-vm-init-exit-2026-12-06.json) |
| [The same batches and bench with the live-memory guard, alternating floors](../demos/cluster/results/batch-memory-guard-arm-2026-12-06.json) | 60 heavier jobs on one GX10: 3.81–3.97 s at the default floor, 3.76–4.05 s at floor 0. The 24-job bench on two GX10s: 0.67–0.69 s and 0.71–0.79 s. 8,888 guests, none lost. 1,000 guests on the Acer from four clients: 57–88 s, 0 lost. Digests matched | Hardware, 2 GX10 and an Acer GN100, KVM, image `f6215b84` | Free memory (a GPU job left 7–12 GiB per host), guests that touch their declared RAM, a host near its floor |
| [More guest RAM and CPU than one machine has](../demos/cluster/results/three-host-capacity-2026-12-08.json) | 12 guests of 20 GiB, each filling 16 GiB: 51.3 and 57.4 s on three hosts, 155.9 and 189.7 s on the Acer alone. 60 one-CPU guests each hashing 3 GiB: 24.0 and 25.7 s on three hosts, 67.6 and 67.9 s on the Acer alone. Every job finished and every digest matched. [24 small jobs](../demos/cluster/results/fleet-2026-12-08T03-06-34.785Z-d1665078-52f5-410a-a55d-d550e062807f.json): 1.44 s on one host, 0.74 s on three | Hardware, an Acer GN100 seed and 2 GX10, KVM, 2 runs per arm, 2026-12-08 | One guest larger than its host, shared files or memory, idle hosts. Guests on the Acer filled RAM far more slowly than on the GX10s |
| [Two hosts with the third enrolled but powered off](../demos/cluster/results/fleet-dead-member-2026-12-08.json) | 60 CPU guests took 48.2 and 49.6 s on two hosts and 79.0 and 81.0 s on one, because each scheduling round waited about 3 s for the dead member. With the fix they took 42.6 and 45.6 s on two and 66.5 and 66.9 s on one, against 48.6 to 50.4 s and 76.8 to 76.9 s for the old scheduler in the same alternation. Twelve 20 GiB guests took 54.2 and 60.2 s on two hosts and 169.4 and 187.5 s on one | Hardware, Acer GN100 and one GX10, native VMs under KVM, HTTPS on the LAN, two runs per arm, 2026-12-08 | Three hosts: the third was down, so the three-host speedup is not re-measured on the current scheduler. A member that drops packets silently. The memory ratio mixes scale with the GX10 having more free memory |
| [The three-host run repeated on the current scheduler](../demos/cluster/results/three-host-capacity-rerun-2026-12-08.json) | 60 CPU guests took 31.7 and 32.4 s on three hosts and 74.6 and 74.8 s on one, 2.33 times, short of the 2.5 fixed beforehand. Twelve 20 GiB guests took 53.7 and 93.6 s on three and 234.9 and 267.9 s on one, 3.41 times. Each job in the three-host CPU batch waited 0.7 to 5.5 s beyond its boot and run, most of it before its provider accepted it | Hardware, Acer GN100 and two GX10s shared with their owner's containers, native VMs under KVM, two runs per arm, 2026-12-08 | An idle fabric. Where the acceptance time goes on the providers. Guests also ran longer than in the first record, and this cannot separate host load from the guest |
| [The three-host run after the acceptance wait was removed](../demos/cluster/results/three-host-capacity-admission-fix-2026-12-08.json) | 60 CPU guests took 27.6 and 27.9 s on three hosts and 70.0 and 70.8 s on one, 2.54 times against the 2.5 fixed beforehand. Twelve 20 GiB guests took 85.8 and 103.4 s on three and 304.7 and 312.1 s on one, 3.26 times. Per-job wait beyond boot and run was 0.2 to 0.8 s | Hardware, Acer GN100 and two GX10s shared with their owner's containers, native VMs under KVM, two runs per arm, 2026-12-08 | A margin: 2.54 from two runs per arm on shared hosts. Why the Acer fills guest memory several times more slowly than the GX10s, which sets the memory batch's three-host time |
| [A private TypeScript monorepo's tests in one 20-vCPU, 48 GiB guest](../demos/cluster/results/large-guest-suite-2026-12-08.json) | A 699-test subset passed in all six alternating runs: 231.8, 234.9 and 292.4 s in the guest, 164.0, 165.0 and 202.1 s in Docker on the same host. The full pass had 38,085 passed and 19 failed in the guest against 38,091 and 15 in Docker. From a prepared disk image, with nothing unpacked per run, the subset took a median 276.1 s against Docker's 239.1 s [on the Acer at load 7 to 24](../demos/cluster/results/large-guest-disk-root-2026-12-08.json), and 244.5 s against 181.7 s [on a quieter GX10](../demos/cluster/results/large-guest-disk-root-quiet-2026-12-08.json) whose kernel has 64 KiB pages and huge pages off. There the guest used about 669 CPU-seconds against Docker's 509, and [a guest kernel that also uses 64 KiB pages closed the gap](../demos/cluster/results/large-guest-cpu-gap-2026-12-08.json): 185.0 s against 184.0 s over five alternating pairs, with peak guest memory rising from 7.5 to 13.9 GiB. On the other GX10, with 4 KiB pages and huge pages backing 99% of the guest, seven alternating pairs gave [237.8 s against 230.2 s](../demos/cluster/results/large-guest-disk-root-beta-2026-12-08.json), 1.03 times, with the gap smaller than the run-to-run spread. Beside 30 fleet batches of 60 jobs the guest took 332.1 s and the batch median rose from 4.46 to 6.60 s, with all 1,800 digests verified | Hardware, Acer GN100 for the guest and all three hosts for the batches, KVM, 2026-12-08 | Guest times include unpacking the root archive into guest RAM on every run. Five tests failed only in the guest, on image `f6215b84`: it had no IPv6, no cgroup v2 entry, and left stopped child processes visible. The image has since gained IPv6, a cgroup v2 mount, orphan reaping and per-thread children lists, and those tests have not been rerun on it. The guest ran through [a library harness, since removed](https://github.com/ScriptedAlchemy/fabric/tree/56658d0f37d99fcb90e1b875b134563dce3cc671/demos/guest-suite), not one `fabric` command. `fabric run --root` now does this in one command and has not been timed on this suite |
| [The same monorepo's tests through `fabric run --root`](../demos/cluster/results/native-root-real-suite-2026-12-08.json) | The 699-test subset passed twice with Docker's counts: 307 s on first use, which built the image from a 7.2 GB archive in 37 s, and 262 s from the cache. The full pass had 38,090 passed and 16 failed against Docker's earlier 38,089 and 17: fifteen failures are shared, and the IPv6 and process-tree tests that failed in the guest before now pass | Hardware, Acer GN100, KVM, load 2 to 13, single runs, 2026-12-08 | Speed against Docker, or a same-session Docker pair. One test fails only in the guest because it relies on the host's core-dump handling, and browser assertions vary run to run on both sides |
| [`fabric run --root` against Docker on a lightly loaded Acer](../demos/cluster/results/native-root-acer-pairs-2026-12-08.json) | The 699-test subset took a median 154.9 s through the command and 159.4 s in Docker over seven alternating pairs, a ratio of 0.97. The guest was faster in every pair, and all 16 runs reported 699 passed, 0 failed and 1 skipped | Hardware, Acer GN100, KVM, load 2 to 5 beside the owner's containers, rule fixed before the first run, 2026-12-08 | Why the guest was faster: its writes go to RAM and Docker's go to disk, and that was not isolated. The first use, which builds the image. The full pass. The same host under heavy load, where the earlier harness measured 1.155 |
| [The same monorepo's tests placed on another host through `fabric run --preset fleet --root`](../demos/cluster/results/fleet-root-real-project-2026-12-08.json) | Over RoCEv2 the 10.2 GB root image reached the other host in 0.48 s, 171 Gb/s, with no build there, and the subset passed 699 with 1 skipped on first use and again from the stored image. Everything outside the test run took 4.8 s on first use and 1.0 s after. Over pinned TLS the same first use had taken 12.8 s to send the archive and 25.5 s to build, 46.5 s outside the test run | Hardware, Acer GN100 to a GX10 over two direct cables, KVM, single runs, sender's page cache warm, 2026-12-08 | A cold sender, where its disk sets the pace. Repeatability. The test counts of the TLS runs, whose output the older command cut |
| [A stock Debian root in a native guest from one command](../demos/cluster/results/native-root-run-2026-12-08.json) | `fabric run --root` on a 98 MiB `docker export` of `debian:trixie-slim` with 8 vCPUs and 8 GiB took 1.32 s the first time, which built the image in 0.5 s, and 0.98 s the second, which reused it. Ten alternating boots each of the image before and after its kernel gained IPv6 and children lists: median 183.0 and 183.4 ms | Hardware, Acer GN100, KVM, load 4 to 9, 2026-12-08 | A large archive or a real suite. Each root run is one observation on a busy host, and its command ran for 15 ms. File capabilities are not kept |
| [Commander.js through `fabric run --image`, with and without a live source mount](../demos/cluster/results/native-image-mount-acer-2026-12-08.json) | Every run of the unchanged suite reported 1,367 passed. The live mount took a median 3.694 s vs 2.480 s in Docker, 1.49× against the 1.25× target. With the source in the image, Fabric took 3.046 s vs 2.514 s. A trace found 34,498 9p requests and 0.993 s covered by matched request intervals. A source edit changed the test result on a root cache hit | Hardware, Acer GN100, KVM, five alternating mounted pairs, 2026-12-08 | Cold-cache times, other suites, fleet placement or macOS mount performance. The trace measures intervals in QEMU and does not isolate application wait time |
| [24 TypeScript builds on one worktree owner, then on two](../demos/cluster/results/workspace-2026-12-06T08-52-28.804Z-265a61a9-1e0d-4d17-9204-c122da2c2684.json) | Cold 4.02 s on one, 2.60 s on two. Warm 3.43 s on one, 2.21 s on two. All build digests matched | Hardware, 2 GX10 over HTTPS, 3 rounds | Idle hosts, cold filesystem caches, large projects, shared filesystems |
| [24 TypeScript builds on one worktree owner, then on three](../demos/cluster/results/workspace-2026-12-06T10-06-09.902Z-1413d0da-67b0-4ef6-9e83-7eed1c5179c8.json) | Cold 3.99 s on one, 1.72 s on three. Warm 3.41 s on one, 1.48 s on three. [On the Acer alone](../demos/cluster/results/workspace-2026-12-06T10-06-57.167Z-d6c905ba-d7be-4e20-be6e-dadb7586c1ca.json): cold 5.02 s, warm 4.35 s | Hardware, 2 GX10 and an Acer GN100, 3 rounds | Idle hosts, cold filesystem caches, large projects. Host processes, so the native VM does not apply |
| [Write and read 1 MiB through a mounted export](../demos/cluster/results/mount-2026-12-06T06-21-09.784Z-133fa243-4642-45e5-a604-79b306514346.json) | 2.01 s with the guest on the exporting host, 3.68 s on the other | Hardware, 2 GX10 over HTTPS, 3 rounds | Concurrent writers, locks, many small files, large transfers |
| [Pause a guest, copy its snapshot, resume on another host](../demos/cluster/results/checkpoint-motion-2026-12-06T05-50-38.595Z-8562dbae-6b5d-4098-a92a-6362fde7f7af.json) | 1.93 s at 256 MiB guest RAM, 2.05 s at 2 GiB, 2.67 s at 8 GiB. Snapshots were 18, 45 and 154 MiB. All 15 digests matched | Hardware, 2 GX10, snapshot copied with `scp`, 5 rounds | A guest with densely dirtied RAM, guests above 16 GiB, more than one vCPU |
| [Hash 256 MiB, and a 256-file gzip loop](../demos/cluster/results/local-2026-12-05T08-56-29.930Z-8130ad8d-70d6-40a7-ac51-e04142aacee9.json) | Native VM 1.98 s and 0.38 s, Wasm 3.76 s and 0.99 s | Hardware, one M1 Ultra Mac, no network, 3 rounds | Other machines, multi-vCPU jobs, real compilers. The two backends run different kernel builds |

The first fleet and workspace records were captured on 2026-12-06 at `60d7f0f` while both Sparks ran other work (load 10–13). At that revision, the Spark user had no `/dev/kvm` access, so every Spark guest ran in Wasm. The workspace benchmark ran TypeScript as host processes.

The native-VM rows were captured later that day with `fabric bench fleet --backend native-vm` at `95ec4e6`, after the Spark user joined the `kvm` group. The GX10 load averages were 1–2, and the Acer's were 3–5 from its own work. On the GX10 pair, native and Wasm records alternated within one session. In that session, the native VM finished the 24 small jobs 1.8× faster on one GX10 and 1.6× faster on two. Each guest boots in about 105 ms on KVM, against about 42 ms for Wasm, and that boot time dominates these 1–24 MiB jobs. With 64–256 MiB per job, `fabric batch` took 15.8 s native against 48.6 s Wasm on one GX10, and 8.6 s against 25.6 s on two ([runs](../demos/cluster/results/batch-native-vm-arm-2026-12-06.json)). Wasm in this session was within 1% of the `60d7f0f` Wasm record despite the lower load. At `95ec4e6` each provider ran one guest at a time, so the one-provider arm was serial. [Every run and its limits](../demos/cluster/BENCHMARKS.md#native-vm-on-the-arm-fleet)

The concurrent-admission rows were captured at `3d96699` on the same hosts and image, alternating `--max-jobs 1` with the default. One GX10 ran 8–13 of the small guests at once and 20 of the heavier ones. It finished the 24 small jobs 5.0–5.7× faster than with `--max-jobs 1`, the 24 heavier jobs 6.3–6.7× faster, and 60 heavier jobs 10× faster. Three hosts with concurrency were only 1.3–1.6× faster than one concurrent GX10, so concurrency now matters more than spreading jobs across machines. Each host carried a GPU job holding about 99 GiB, and the guests used about 150 MiB each of their 1990 MiB declared. Under concurrent load, a few one-vCPU native guests had their init exit before reporting: 49 of 1,500 on the Acer and 2 of 1,500 on a GX10, against none of 750 one at a time. [Every run, host samples and the failure](../demos/cluster/BENCHMARKS.md#concurrent-admission)

The live-memory guard row was captured at `f529dd4` on the same hosts, with the image whose init has `/dev/console` and `/dev/null`. Providers refused 123 guest starts for live headroom and 1,473 for free cores, mostly when four clients shared the Acer. Every refused guest started later, and no guest was lost in 8,888 runs. Alternating the default floor (about 6.2 GiB here) with `--memory-floor-mib 0` and `2048` showed no difference larger than the run-to-run spread. The guard therefore did not limit concurrency at the 7–12 GiB these hosts had available. These runs do not measure a host with less than about 6.4 GiB available, where the default floor admits no guest. There a job stays queued and names the missing headroom ([guest memory admission](../demos/fabric/MEMBERSHIP.md#guest-memory-admission)). [Refusals, floors and stress runs](../demos/cluster/BENCHMARKS.md#live-memory-guard)

Each time covers the whole job, including guest boot where there is a guest and admission over HTTPS across machines. The checkpoint time runs from the snapshot call to the restored guest's final digest. The checkpoint row is not a preset or a `fabric bench` mode. `demos/fabric/checkpoint-motion.mjs` recorded it, and it needs two hosts reachable over SSH. [Historical measurements and their limits](../demos/cluster/BENCHMARKS.md)

</details>

## Lower-level use

### Boot a guest by hand

Load the Node manifest and run `uname -sm`. It prints `Booted Linux aarch64 from …` and stops the guest.

```sh
node demos/fabric/import-machine.mjs dist/node/mf-manifest.json
```

- For Chromium, `npm run serve:federation` serves the build with a test page at `http://127.0.0.1:4173/`. Enter `http://127.0.0.1:4173/web/mf-manifest.json` in **HTTP manifest** and click **Boot HTTP remote**. A browser remote needs cross-origin isolation for shared Wasm memory, and that server and `fabric open` set the headers. [Run Linux in a browser tab](operators/browser.md)
- `npm test` checks the Node and browser remotes.
- More Node entry points are in the [Node and Module Federation walkthrough](operators/node-and-federation.md).

### Stay joined

`fabric up`, `fabric join` and `fabric share` run in the foreground. They stop when the shell or script that started them ends, even if it was killed, so a script that dies leaves nothing behind. `nohup`, `setsid`, `&` and `systemd-run --scope` do not change that. Pass `--keep-running` to start one that should outlive the shell. A service manager that starts them itself, such as `systemd-run` without `--scope`, needs no option. For a service, start with [`fabric init` and `fabric add`](setup.md#enroll-a-second-machine). From a signed full npm preview, setup installs the private service runtime automatically.

Use `fabric service install` from a managed installation or a checkout for custom provider options. It records the command and `FABRIC_HOME` and restarts the provider after a failure. A managed service runs its own Node runtime and CLI. A checkout's service runs the checkout. `fabric service restart` starts the installed build beside the running one. New work goes to it at once, and [running jobs finish on the old one](setup.md#jobs-during-an-update).

A provider runs guests concurrently while their CPUs and RAM fit. `--max-jobs`, `--memory-budget-mib` and `--memory-floor-mib` set the limits. Each native guest also needs room for its [work disk](#work-disks), which `--work-disk-mib` sizes. [Providers walkthrough](operators/providers.md#limit-what-a-provider-admits) · [Guest memory admission](../demos/fabric/MEMBERSHIP.md#guest-memory-admission)

```sh
fabric service install up --fabric-name lab --name alpha
fabric service install join --name beta --invite-file lab.invite
fabric service restart
fabric service status
fabric service logs
fabric service uninstall
```

<details>
<summary>Service files, restarts and the kvm group</summary>

On Linux the unit is `~/.config/systemd/user/fabric.service`, enabled with `systemctl --user enable --now`. If linger is off, the install output tells you to run `loginctl enable-linger` so the service keeps running after logout. On macOS the agent is `~/Library/LaunchAgents/fabric.plist`, with `RunAtLoad` and `KeepAlive`, loaded with `launchctl bootstrap gui/$UID`.

An invite works once. After the first join saves membership, the service starts again without `--invite-file` and reuses that `FABRIC_HOME`. A provider asked for any port, which is the default, keeps the port it first bound across restarts, so members still reach a restarted seed at the address they saved. A provider that crashed leaves its control socket behind, and the next start removes it when nothing answers on it. [Enrollment and restarts](../demos/fabric/MEMBERSHIP.md#restart-and-routed-seeds)

`fabric service install` checks first that the provider could start: that this checkout or package has a build, and that the build reads every saved file in `FABRIC_HOME`. When it could not, the command names the file or the missing build and leaves the running service alone. Without that check a provider that exits at start is restarted every five seconds.

A service inherits its groups from `systemd --user`, which started at your first login. If you were added to `kvm` after that, the service cannot open `/dev/kvm` and guests fall back to Wasm. `fabric service install` and `fabric service status` say so, unless `/dev/kvm` grants your user access another way, as an ACL does. Restart the user manager with `sudo systemctl restart user@$UID.service`, or reboot.

</details>

### Run independent commands across hosts

Use `fabric groups` when a build and its tests can run in separate checkouts.

- Each group gets a native guest with a private writable root, temporary files and local sockets.
- Fabric publishes the output directory only after every command succeeds and every declared output under `/out` passes its digest check.
- Keep processes that need live shared state in one group. For a shell whose children share files across guests, use [Span](tour.md#one-command-across-guests).

```sh
fabric groups plan.json --image REF --workspace "$HOME/src/project" --out "$HOME/results" --deadline 30m --json
```

The [Groups walkthrough](operators/groups.md#run-two-packages-on-two-machines) has a plan that tests two T3 Code packages in private copies on two machines and publishes both logs.

<details>
<summary>Plan fields, providers and output checks</summary>

Group IDs must be unique ignoring case. Omit `provider` to let the fleet choose
a compatible provider. Set a top-level `"providers": ["alpha", "beta"]` in the
plan to limit scheduling and access to unpinned output exports to those providers.
Pins must resolve within the list. The deadline bounds admission. The report lists each
guest's provider, outcome, and timings in plan order.

Declare every file under `/out`. Fabric computes each file's SHA-256 and checks
any digest you supply. Linux clients need GNU `mv` with `--no-copy` or
`/usr/bin/python3` with libc support for `renameat2`.
See [how the fleet prepares images](../demos/fleet/README.md#when-a-job-waits-for-an-image)
if a group waits even though the provider has spare cores.
The [mixed workload comparison](../native/span/mix-work/README.md#compare-independent-fleet-guests)
includes a build, browser, install, and test example.

In [five warm comparisons](../demos/cluster/results/groups-mix-real-two-host-2026-12-12.json),
the median time through output verification was 30.47 seconds on one host and
29.41 seconds on two. The ranges overlapped. The peer ran the build and tests,
but the three sequential pigz compressions on the origin finished last in every
retained run. A [separate 40-task compression check](../demos/cluster/results/groups-capacity-2026-12-12.json)
averaged 32.53 guest CPUs over one complete two-host command. Each process
stayed in one guest. This single check measures capacity only.

</details>

### Give each group a private checkout

Use `--workspace DIR` for commands that expect to write beside their inputs. Every group starts in a private copy of the same directory. A group's `changes` field selects edits to publish. In this `edit.json`, one group appends to `message.txt` and the other reads it:

```json
{"groups": [
  {"id": "edit", "cpus": 1, "memoryMiB": 512, "command": ["sh", "-ec", "echo edited >>message.txt"], "changes": ["message.txt"], "outputs": []},
  {"id": "check", "cpus": 1, "memoryMiB": 512, "command": ["sh", "-ec", "cat message.txt >/out/original"], "outputs": [{"path": "original"}]}
]}
```

```sh
fabric groups edit.json --workspace ./checkout --image debian:bookworm-slim --out ./results-edit --deadline 12m --json
cat results-edit/check/original
cat results-edit/edit/.fabric-changes.json
cat results-edit/edit/.fabric-changes.bin
```

- Keep the source unchanged during capture.
- `check` reads the starting `message.txt`, not the other group's edit.
- Fabric publishes each group's selected changes under its ID, as `.fabric-changes.json` with `before` and `after` entries and `.fabric-changes.bin` with the new contents. It never writes them back into the checkout.

<details>
<summary>Snapshot rules, incremental capture and the change files</summary>

The directory walk cannot take an atomic
snapshot of concurrent edits. Use a directory suitable for sharing in full
with every selected provider, including hidden files. Keep the output directory
and `FABRIC_HOME` outside it. The image must leave `/workspace` unused.
The snapshot keeps file contents, read, write and execute permissions, the
sticky bit and symlink targets. It drops setuid and setgid bits.
It gives ownership to the image user, flattens hard links to separate files
and normalizes timestamps. Special files such as sockets cannot be inputs.
Create sockets inside the guest and keep them outside selected outputs.

Fabric packages the checkout with the image and starts each command in
`/workspace`. Each guest reads a cached disk and writes to its own
[work disk](#work-disks). Size that disk for files created or copied up.
A source change can require rebuilding and transferring the combined root.
Unchanged runs still read the source to identify it. Use `/out` for ordinary
artifacts and leave short-lived build files in the private checkout.

For repeat builds, add `--incremental` to `--workspace DIR` on a local
filesystem with reliable inode numbers and high-resolution change times.
Keep the source still. The first capture saves a local index. Later runs
check the tree twice and reuse file hashes when device, inode, mode, size,
mtime and ctime match. The provider may receive the original cached contents
as well as the edits. Only use this mode when both are suitable for sharing.

Fabric sends up to 128 changed regular files with each job, at most 48 KiB
per file and 256 KiB of encoded edits in total. The agent writes them into
its private overlay before it captures the starting state for `changes`.
Larger changes, new or removed paths, permission changes, symlink changes
and evicted bases trigger a full capture. In this mode `workspaceSha256`
identifies the effective tree and owner, while the root digest identifies
the cached base. `workspaceEditCount` counts the files sent with each job.

The optional `changes` list selects disjoint relative files or subtrees.
Use literal paths. Each existing parent must be a directory. If a command
replaces a parent with a file or symlink, collection fails. Select the parent
itself to publish that replacement. Fabric compares those entries before and after a successful
command. Two groups may edit the same path. Fabric never merges those edits.
Omit `changes` to discard all private edits.

* `.fabric-changes.json` lists `path`, `before` and `after` in UTF-8 byte order.
  A missing entry is `null`. A rename appears as a removal and an addition
  when both paths are selected. Symlink targets are data. Permissions are
  numeric Unix mode bits. The manifest limit is 16 MiB.
* `.fabric-changes.bin` concatenates whole new or modified file contents in
  manifest order. Read `after.size` bytes for each regular file whose SHA-256
  differs from its previous content. Unchanged files, permission-only edits,
  links and removals consume no bytes. Both filenames are reserved when
  `changes` is set.

</details>

### Native Linux images and jobs

For a full preview, check the [host requirements](setup.md#enable-native-project-images). The platform package supplies the image.

In a source checkout, `npm run build` builds and signs the Virtualization.framework helper on Apple Silicon. Build the image for the host architecture with Docker, or on Linux with `buildah`, `crun` and `netavark`, which need no daemon or root. Use `arm64` on Apple Silicon and Linux ARM64, or substitute `x86_64` on Linux x86-64.

```sh
scripts/build-native-vm-image.sh arm64
```

The first build compiles the kernel. Later builds reuse it from Docker's build cache unless the kernel version, configuration, patches or pinned Debian inputs change. `NATIVE_VM_KERNEL_DIR=DIRECTORY` keeps the kernel part outside that cache.

On Linux ARM64 hosts with 64 KiB pages, Fabric selects `build/native-vm/arm64-64k` when it is available. Build it with `scripts/build-native-vm-image.sh arm64-64k`. `FABRIC_NATIVE_IMAGE_DIR` overrides automatic selection. On one host, a 699-test suite took 1.32–1.35 times Docker's time with 4 KiB guest pages. Matching page sizes brought that ratio to 1.005. [Suite measurements](../demos/cluster/results/large-guest-cpu-gap-2026-12-08.json) · [Boot and idle measurements](../demos/cluster/results/native-image-64k-pages-2026-12-08.json)

`runNativeJob()` boots a fresh VM for one command and returns its exit status, stdout and stderr as separate byte streams, and a receipt. [Run a native VM job from Node](operators/node-and-federation.md#run-a-native-vm-job) has a program you can run.

- The native image uses Linux 7.3.10 from a pinned kernel.org tarball and BusyBox.
- Guests have only loopback by default, so include dependencies in the image. Explicit placement with [`--network direct`](project-commands.md#choose-a-toolchain-and-network) requests outbound access. Providers must opt in with `--allow-guest-network`.
- The guest mounts cgroup v2 at `/sys/fs/cgroup`, its init reaps orphaned processes, and a missing command exits 127.

<details>
<summary><code>runNativeJob</code> options, custom roots and measurements</summary>

Options: `input`, `env`, `cwd`, `user`, `cpus`, `memoryMiB`, `signal`, `timeoutMs`, `maxOutputBytes`, `onStdout`, `onStderr`, `mounts: [{ host, guest, readOnly }]`, `disks: [{ host, serial, readOnly }]`, `root`, `workDiskMiB` and `workDiskDir`. `maxOutputBytes` defaults to 8 MiB per stream, and the result flags a truncated stream. `timeoutMs` defaults to 60 s, which `fabric run` raises to one hour. The result's `observed` holds the online CPUs and `MemTotal` the guest's own agent read.

A job can run in your own root filesystem in place of BusyBox. `prepareRoot()` from `@fabric/guest/root-image` turns an uncompressed tar into a read-only image and caches it, and `runNativeJob()` takes the result as `root`:

```js
import { prepareRoot } from "@fabric/guest/root-image";
import { runNativeJob } from "@fabric/guest/native-job";

await using root = await prepareRoot("/data/project.tar", { cacheDir: "/data/roots" });   // { image, sha256, cache: "hit" | "miss", buildMs? }
const result = await runNativeJob("pnpm", ["-r", "test"], { root, cpus: 20, memoryMiB: 49152, user: 1000, cwd: "/work",
  env: { CI: "1" }, timeoutMs: 1_800_000, maxOutputBytes: 0, onStdout: chunk => process.stdout.write(chunk) });
```

Keep the returned root alive until every job or transfer using it has finished. `await using` releases its private image link when the scope ends. Each preparation owns a separate link to the cached image, so one consumer's cleanup cannot remove another's image. The cache filesystem must support hard links. A later build cleans up pins left by dead processes. If an old process ID has been reused, cleanup conservatively keeps that pin until the replacement process exits.

A native guest uses its own BusyBox to format a sparse file as ext2 and unpack the tar. The Linux host needs `fallocate` and `mkfs.ext4` to prepare the builder's work disk. The host scans the archive once for its SHA-256 and the owner of each symbolic link. The builder preserves owners, modes, hard links, symbolic links, device nodes, FIFOs, and setuid bits. It drops extended attributes, including file capabilities, and refuses archives with pax `size`, `uid`, or `gid` records. The job mounts the image read-only under a writable overlay before its command starts. `disks` attaches other caller-owned raw images as virtio-blk devices. The guest finds each device by its serial under `/sys/block`. The caller chooses the storage for those images.

#### Work disks

A native VM's private work disk holds its root overlay's writable layer. That layer includes `/tmp`, `/var/tmp`, `/run`, and the home directory unless a mount covers them. File data uses disk capacity. The host and guest still use reclaimable RAM to cache those files. `/dev/shm` uses guest RAM for explicit shared-memory IPC. A single named environment with an image or an explicit native backend keeps its temporary directories and home on that private disk. In a distributed [Span](span.md), `/tmp`, `/var/tmp`, and home are shared paths served by the exporting provider. Each member has its own `/dev/shm`. A native member also binds `/span-local` to its work disk's writable overlay for local IPC.

The default is a provisional 8192 MiB per disk. Set `--work-disk-mib` on `fabric up`, `fabric join`, or `fabric service install`. `workDiskMiB` sets the size for one `runNativeJob()` call. `FABRIC_WORK_DISK_MIB` sets the default for both. The size is independent of `--memory-mib`. Writes beyond the guest filesystem's capacity fail with `ENOSPC`.

On Linux the host creates a private file under `FABRIC_HOME/work-disks`, allocates its blocks with `fallocate`, and formats it with `mkfs.ext4`. It checks the allocated blocks and free inodes after formatting. A direct `runNativeJob()` call uses `work-disks` under the native helper cache unless it receives `workDiskDir`. A caller supplying `workDisk` must provide a private, writable, fully allocated regular file and the filesystem information. `runNativeJob()` verifies the file before taking ownership. QEMU receives the verified open file. The guest checks its size and, when the host formatted it, the filesystem UUID. KVM disables discard and write-zeroes on this device because those operations can release blocks from the host file. The guest limits requests to this disk to 1 MiB and QEMU does not merge them. Larger writes make a Linux host whose free memory is fragmented reclaim and swap memory. Once QEMU holds the disk, Fabric unlinks its pathname. The kernel frees the blocks when the final descriptor closes.

A guest that serves many jobs can use a growing disk on Linux: `workDisks.allocate(mib, signal, { grows: true })`. Its size is a limit, not a reservation. The file takes host space as the guest writes, and the guest agent returns deleted space every minute. It needs 16 GiB free above the disk floor and pending root uploads to start, and `growthRefusal()` says when the guest should take no more jobs. Nothing reserves those 16 GiB, so two guests can start on the same room and an ordinary disk can take it. If the host falls below 5 GiB free, not counting space promised to an upload, Fabric pauses all growing guests and resumes them at 7.5 GiB. Everything in them stops meanwhile, and their filesystems see no failed write. The job's time limits stop too. Below 10 GiB free the provider removes idle cached root images first. After five minutes Fabric ends the guest that grew most since the host last had 10 GiB free, and gives the others five more minutes. Each `openWorkDisks()` store looks after its own guests. A provider opens one, so only an old build and its replacement can each end a guest. No provider asks for such a disk yet.

Work disks on Linux require ext4 or XFS on verified block backing. Fabric follows directory links at setup and refuses an allocation if the resolved directory changes. It refuses loop devices and overlays for work disks. The allocation and format tools operate on the same open file. If the named file changes, Fabric refuses the disk and leaves the replacement alone. A provider that cannot make work disks still advertises its native VM and refuses native jobs with the reason. A local `fabric run` reports the storage error and names `--preset portable`.

The provider keeps 10 GiB free on each filesystem used for work disks and root staging. It allocates a work disk before admitting a native job. If the preparation deadline fires, the provider returns `WorkDiskTimeout` and starts no guest. A root upload's unwritten bytes count against work disks on the same filesystem. The provider reserves the builder's work disk before accepting an archive over TLS or RoCEv2. A compatible ready-built image needs no builder disk. The provider can reclaim idle roots if a disk needs space. Cancellation before publication leaves no new root. A root published before cancellation remains cached.

Linux also checks the backing of root images, exported container archives, uploaded roots, and `FABRIC_HOME/staging`. It accepts ext4, XFS, and f2fs on verified block backing. It checks device stacks in sysfs and confirms a loop device's live backing file identity when available. It refuses memory filesystems and devices, missing backing evidence, and unsupported filesystems such as btrfs, ZFS, network filesystems, and FUSE. An overlay's mount options give a pathname without identifying its live writable directory. Use a bind mount or volume on a verified disk filesystem inside a container. A provider whose root store fails this check keeps no roots.

On macOS the allocator checks for APFS, writes the entire disk file, and asks the guest to format it. APFS snapshots and clones can require new space for subsequent writes. The Apple Virtualization helper has no verified discard or reservation guarantee.

On one Apple Silicon Mac with one CPU, a guest took about 190 ms to boot and under 2 ms to run `true`. That does not show build or storage performance. Linux ARM64 KVM job execution is measured in the fleet records above. `test/native-job.test.mjs`, including the 9p host-directory share in both directions, passed on a GX10 with KVM at `a166331`. Built with `scripts/build-native-vm-image.sh x86_64`, the x86-64 image passed the same tests and the full suite on a 96-vCPU x86-64 Ubuntu 24.04 VM with KVM at `df7e242`. There a one-vCPU guest boots in about 0.5 s and a 64-vCPU guest in about 1 s, against about 0.1 s on the GX10.

On that same VM, [24 digest-checked native-VM jobs](../demos/cluster/results/x86-kvm-loopback-fleet-2026-12-07.json) took a median 5.10 s on one enrolled provider and 5.17 s on two colocated providers (five rounds per arm). A [separate run with manual enrollment](../demos/cluster/results/fleet-2026-12-07T20-06-13.696Z-987c4487-2daf-43d3-9b4f-3f8098691129.json) measured 3.65 s and 2.53 s respectively. Both trials used nested KVM and loopback on the same machine. They verify native execution, not repeatable speedup or scaling across physical hosts.

`runLinuxImage({ kernel, root, append, memoryMiB, readyText, signal })` boots your own kernel with a root disk or an `initrd` until a marker appears on the console. It needs a host-architecture Linux kernel with virtio console and block drivers, and a disk whose `/init` prints the marker. A kernel, `initrd`, or root you pass as a file path uses the storage you supply. One you pass as bytes or a URL is copied under `images` in the native helper cache, `~/.cache/unkernel-fabric` unless `XDG_CACHE_HOME` is set, and the copy is removed when the VM closes. On Linux that cache must be on a disk.

</details>

### Bring a CPU online and restore a snapshot

A Wasm guest can boot with some declared CPUs offline, save its state and bring a CPU online after a restore. Build the kernel for it with `scripts/build-kernel.sh --cpu-online`.

- Declare all CPUs at boot. Guest RAM is fixed for the guest's life.
- Restore with the same kernel and compatible disks, mounts and devices.
- The [CPU online and snapshots walkthrough](operators/cpu-and-snapshots.md#snapshot-restore-and-bring-a-cpu-online) has a program that boots two declared CPUs with one online, restores a snapshot and prints `restored with both CPUs online`.

On one Mac Studio, two Node processes paused a one-vCPU guest after 12 of 24 hashes, copied the snapshot, and restored it in a second process. All fifteen runs, five each at 256 MiB, 2048 MiB, and 8192 MiB, printed `0c217a40e0e665631783b7aea71dd179ac7e6ac70508e7abc71ec0add9444012`, the same digest as an uninterrupted run. Median time from the snapshot call to that digest was 655 ms, 743 ms, and 1122 ms. Encoded snapshots were about 18 MiB, 45 MiB, and 154 MiB because zero pages are left out. This is a local-process result on one Mac13,2, not a move between machines and not the cost of a guest whose RAM is full. [Checkpoint motion](../demos/cluster/results/local-2026-12-06T05-11-44.139Z-e2f4c873-7ea9-4e52-b50c-aac1e058bba0.json) The same motion between two GX10 hosts is in the benchmark table above.

### Large guests

The Node remote selects the memory64 kernel above 4 GiB and banked Wasm memory above 16 GiB. `run("grep", ["MemTotal", "/proc/meminfo"], { cpus: 2, memoryMiB: 18432 })` boots a sparse 18 GiB guest and reports more than 16 GiB. It needs a host with that much address space. It does not fill or measure the RAM. [Memory measurements and limits](../demos/cluster/BENCHMARKS.md#guest-ram-beyond-4-gib)

### Files, shared memory and other exposes

| To | Run | Details |
| --- | --- | --- |
| Mount one directory in Node and Chromium guests over HTTP | `node scripts/filesystem-smoke.mjs` | [Filesystem provider setup](../demos/fabric/workspace-shell.md#share-files-with-browser-and-node-guests) |
| Map one POSIX shared-memory object into host Python and Node processes | `npm run demo:shared-memory` | [Shared memory walkthrough](operators/shared-memory.md#share-memory-between-host-processes) |
| Share one page between two Linux guests | The Docker command in the walkthrough | [Shared memory walkthrough](operators/shared-memory.md#share-a-page-between-two-linux-guests) |
| Publish a startup module or a snapshot as a separate expose | | [Python and Node services](../demos/services/README.md) · [Omarchy guest](../demos/omarchy/README.md) |

The host shared-memory demo requires Python 3 and a Node build with `--experimental-ffi`, tested with Node 26. Both demos run on one machine.

## Packages and build

| Workspace | Owns |
| --- | --- |
| `@fabric/contract` | Wire types and their parsers |
| `@fabric/peer` | Node peer sessions and mount membership leases |
| `@fabric/guest` | One local Wasm guest or native VM, CPU bring-up, snapshots and guest assets |
| `@fabric/provider` | Job admission, workspace, filesystem and membership servers, and release hosting |
| `@fabric/client` | Enrolled fleet scheduling, workspace and filesystem clients, verified releases and remote loading |
| `@fabric/application` | Persistent service instances, explicit placement, dependency bindings, local/worker/HTTP hosts and lifecycle management |
| `@fabric/bench` | The `fabric bench` modes and their records |
| `@fabric/cli` | The `fabric` command |

The client and guest do not depend on each other or on the provider. The provider can import the guest.

<details>
<summary>What each build script does</summary>

`npm run build` type-checks and emits declarations with TypeScript, emits package JavaScript and bundles the CLI with Rslib, bundles the remotes and browser app into `dist/` with Rsbuild, then builds native helpers and the Linux ARM64 span agent. The span agent build needs Go or Docker on Linux. `npm run typecheck`, `npm run build:packages`, `npm run build:federation` and `npm run build:native` run one step each. `npm test` rebuilds the package JavaScript, declarations and CLI bundle. When a federation build exists, it refreshes the build if inputs changed, then rebuilds its native helpers. Direct tests that need the federation build refuse stale output. A checkout and an installed package run the same CLI bundle. In a checkout, `npm run build:cli` builds and links that command without building guest assets. `npm test` builds the command it exercises and uses package exports directly from source. The default kernel build produces `build/unkernel.wasm` and `build/unkernel-memory64.wasm`. Set `UNKERNEL_KERNEL_FILE` to bundle another compatible kernel.

</details>

## Test

Install the Playwright Chromium version for this checkout if it is missing. The networking checks use loopback providers.

```sh
npm test
npm run test:demos
npm run gate
```

Select files, directories or quoted globs for a focused run. `--project` selects `node`, `federation` or `browser`, and `--test-name-pattern` filters test names in either runner. Unmatched paths and unsupported options fail before any suite starts.

```sh
npm test -- packages/application/test/contract.test.ts
npm test -- 'packages/contract/test/*.test.ts' --test-name-pattern 'parses|rejects'
npm test -- --project federation test/rstest/federation/release-gate.test.mjs
```

<details>
<summary>What each test command covers</summary>

`npm run test:demos` runs hello, fleet, workspace, share, browser, consumer and application. `npm run test:application` runs the application lifecycle and transport checks plus its real Federation demo without a kernel build. The guest services smoke uses separate guest runtime archives.

`npm test` runs the Node suite with Node's test runner and the Federation and Chromium projects with Rstest. When the Wasm kernel is present, Rstest builds and serves the remotes in a temporary directory. A checkout without a kernel still runs the Node tests and prints the reason it skips remote execution.

After a current build, `node scripts/test.mjs` accepts the same selectors without rerunning npm's preparation steps. With no selectors, `npm test` keeps the complete Node and Rstest gate.

`npm run gate` starts with a clean build of the packages, CLI and remotes. It then runs the tests, demo smokes, portable filesystem smoke and native VM checks. Supply the subtree kernels in `build/` and the host's native VM image before running the gate. The [fleet job](operators/fleet-ci.md) runs the Linux test suite inside a VM. Run hardware checks separately on trusted builds. On a host without Chromium, the gate runs the Node portion of the portable filesystem and consumer smokes and reports the skipped browser checks.

</details>

## Why each guest runs on one machine

Fleet and Span can place a job or a new process on another host. Each of
their guests keeps its own kernel and memory. In a [matched five-library build](../demos/cluster/results/native-wire-40-core-general.json),
one Wasm guest took 9.569 seconds on one machine and a median of 27.752
seconds when it shared pages across two. The cost of moving pages
outweighed the extra CPUs in that workload.

See [Span placement](span.md#where-a-process-runs) for the current policy.
The [experiment archive](https://github.com/ScriptedAlchemy/fabric/blob/1fb98237c7a5ff7601516481b2457f6775720924/demos/cluster/BENCHMARKS.md#historical-last-shared-guest-trials)
includes the earlier shared-guest, paging and scheduling measurements.

The experimental [coherent KVM worker](../native/coherent/README.md) boots one
Linux kernel across two preprovisioned ARM64 hosts. Only
`fabric.session({ memory: "coherent" })` opens it. Span remains the way to
spread work across the fleet.
