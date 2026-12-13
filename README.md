# Fabric

**Fabric Span lets one Linux command use several machines.** Start a script from Node or the CLI. Span can launch eligible child processes in guests on other machines while the script waits for them and collects their output and exit status.

[Quick start](#quick-start) · [Span CLI and Node API](#one-command-across-guests) · [Four presets](#four-presets) · [Ways to drive it](#ways-to-drive-it) · [Benchmarks](#benchmarks) · [Lower-level use](#lower-level-use) · [Packages and build](#packages-and-build) · [Test](#test)

## Quick start

With Node.js 24.20 or newer, run the [Span demo](demos/span/README.md) from the root of a [built checkout](#build-from-source).

```sh
node demos/span/smoke.mjs
```

One shell launches 40 SHA-256 workers. Look for `40 digests verified` and a positive count beside `fleet-2`. The demo then runs a second command on the same guests. Both providers run on your machine.

[Run it across machines](demos/span/README.md#run-across-machines) · [See measured results](#benchmarks)

### Which part of the work can run elsewhere?

| Your workload | Choose | Why |
| --- | --- | --- |
| A build starts several compilers in parallel, then links their object files | [Span](#one-command-across-guests) | Keep the build command intact. Mount a [shared directory](#share-a-directory) so the linker can read every compiler's output. |
| You already have a list of independent test shards | [Batch on a fleet](#a-batch) | Fleet places each job in one guest. Batch submits the list and reports results in input order. |
| Two builds write to the same `dist/` path and need different amounts of RAM | [Groups with `--workspace`](#give-each-group-a-private-checkout) | Set CPU and RAM limits for each group. Private copies of one snapshot keep writes separate. Fabric publishes declared outputs and selected changes together only after every group succeeds and verification passes. |

Span chooses where a process runs at [`exec`](native/span/README.md#placement-rule). Workers that share a heap or use the same `/dev/shm` object need to stay in one guest. For short tasks, starting a worker remotely can take longer than doing the work locally.

Fabric also exposes Linux guests through Module Federation to Node and browser applications.

| I want to… | Start here | You need |
| --- | --- | --- |
| Keep application state across calls | [Run the counter service](#run-the-counter-service) | Node and a checkout |
| Run a Linux command from Node | [Install Fabric](#install-fabric), then [load the machine](#the-library) | Node and the compiled packages |
| Set up two providers locally | [Follow the walkthrough](#ways-to-drive-it) | The installed CLI or a built checkout |
| Run a build and tests in isolated guests | [Run independent commands across hosts](#run-independent-commands-across-hosts) | A built CLI, a local Docker image, and native providers |
| Check Chromium input responsiveness | [Run the solo interaction check](scripts/developer-mix/README.md#solo-chromium-interactions) | The developer image and one native provider |
| Change Fabric itself | [Build from source](#build-from-source) | Node, Docker with ARM64 support, and a checkout |

### Run the counter service

From the repository root:

```sh
npm ci --ignore-scripts
npm run demo:application
```

The demo opens a counter, adds 4 and then 3, and checks that a second service reads 7. It exercises local, worker-thread and HTTP hosts using releases it builds itself. [Counter implementation](demos/application/src/counter.js) · [Service graph and expected output](demos/application/README.md)

### Install Fabric

With the seven release tarballs in one directory, run these commands in your Node project:

```sh
npm install /path/to/release/*.tgz
npx fabric doctor
npx fabric run --preset portable -- uname -sm
```

The last command prints `Linux aarch64` on stdout and a guest receipt on stderr. The tarballs include the Wasm kernels. For a commit preview, use the single install command in a successful preview job’s summary, then run the same two CLI commands. [How to build tarballs and find a verified preview](RELEASING.md)

### The library

`@fabric/client` loads the guest through Module Federation and runs commands from Node. `@fabric/cli` locates the Node remote in the installed package or built checkout.

Run this ES module in the project where you installed Fabric:

```js
import { loadNodeRemote } from "@fabric/client/node";
import { manifestUrl } from "@fabric/cli";

const { run } = await loadNodeRemote(manifestUrl(), "machine");
const result = await run("uname", ["-sm"], { cpus: 1, memoryMiB: 256 });
console.log(result.exitCode, result.stdout.trim());   // 0 Linux aarch64
```

The package also exports `EnrolledProviderPool` for fleet jobs and `openFilesystem()` for guest mounts. `PeerJobClient` from `@fabric/client/peer-jobs` submits guest jobs and workspace processes on pinned peer sessions. The enrolled workspace adapter resolves the owning provider and supplies its grant. [Package notes](packages/client/README.md)

### Your own Module Federation consumer

A host with its own Module Federation runtime adds Fabric as a remote. [`demos/consumer/node.mjs`](demos/consumer/node.mjs) uses the standard runtime with `nodeRemotes()` and a manifest on disk or over HTTP. `npm run test:consumer` builds a consumer against a remote on another origin and runs it in Node and Chromium.

For a static import such as `import { run } from "unkernel_remote/machine"`, use the declarations that ship alongside the remote manifest. On a web host, set `dts: { generateTypes: false, consumeTypes: { typesOnBuild: true } }` in the Module Federation plugin. Map `"unkernel_remote/*"` to `["./@mf-types/unkernel_remote/*"]` in your TypeScript `paths`. Install the same `unkernel` SDK version as the remote and run `tsc --noEmit` after the host build. A Node host using Rsbuild's Node preset can extract `node/@mf-types.zip` into `@mf-types/unkernel_remote/` before type-checking. Its declarations also reference `@fabric/contract`, `@module-federation/runtime` and Node types. [Typed consumer example](demos/consumer/README.md)

To run code from another machine's release, add `fabricRemotes({ cache, pins })`. It runs a release only when the sha256 of its artifact manifest matches a pin you supply and every file matches that manifest. The Federation tests in `npm test` seal two Node remotes and run `uname -sm` in a Linux guest through `fabric.run`. The consumer adopts the second release mid-run and calls a capability it had never seen. A pinned release runs with the full authority of the process. [What pinning checks and what it does not](packages/client/README.md#verified-releases)

### Build from source

A checkout needs Node.js 24.20 or newer and Docker that can run ARM64 containers. Earlier Node 24 releases lack WebAssembly JSPI, which the Wasm guest needs; `fabric doctor` says so. The first kernel build takes longest, because it builds LLVM's `wasm-ld` in a Docker volume.

```sh
npm ci --ignore-scripts
scripts/build-kernel.sh
npm run build
npx fabric doctor
npx fabric run -- uname -a
```

`fabric doctor` reports each backend. On a Mac with the native VM image built, it prints:

```text
Node.js v26.12.1
Fabric 0.0.0 from the checkout at /path/to/checkout
wasm (emulated) ready. Kernel SHA-256 62dcd1f5…561ea
native-vm (native) ready via vz. Image SHA-256 ca3a57ae…251270. Guest pages 4 KiB
```

Without the image, the `native-vm` line names what is missing and the command that builds it, `scripts/build-native-vm-image.sh arm64`. That build uses Docker and takes a few minutes. Until then, `fabric run` says it fell back to Wasm.

`fabric run` prints the command's output on stdout and a receipt on stderr. In this receipt the `local` preset picked the native VM:

```text
Linux fabric 6.12.120 #1 SMP PREEMPT Thu Jan  1 00:00:00 UTC 1970 aarch64 GNU/Linux
fabric: receipt {"job":"caea9fbc-…","provider":{"id":"SHA256:600d…","name":"my-mac"},"timings":{"queuedMs":0,"bootMs":375.7…,…},"decided":{"provider":"pinned","backend":"provider-rule"},"kind":"guest","backend":{"kind":"native-vm","cost":"native","hypervisor":"vz",…},"placement":{"onlineCpus":20,…}}
```

`npx fabric run --preset portable -- uname -a` prints `Linux unkernel 7.3.4+ … aarch64 Linux` and a receipt with `"backend":{"kind":"wasm","cost":"emulated",…}`. Pass `--report-fd 3` to send receipts to a separate descriptor. The [hello demo](demos/hello/README.md) explains each receipt field.

Pass `--stdin` to stream bytes from the CLI into the command with any preset. The guest receives EOF when the input ends.

## Four presets

| Preset | Where a job runs | Backend | Chosen by |
| --- | --- | --- | --- |
| `local` | This machine | The native VM when this machine has a usable hypervisor, helper and image, otherwise the Wasm guest | `fabric run` |
| `fleet` | One ready enrolled provider with room, one provider per job | The native VM when that provider's probe passes, otherwise the Wasm guest. Both backends support mounted exports. Jobs below 128 MiB use Wasm. A Wasm receipt says why it fell back. | `fabric batch`, `fabric run --preset fleet` |
| `workspace` | The provider that owns the worktree of the current directory | A native process as that provider's OS user | `fabric shell` |
| `portable` | This machine or this browser tab | The Wasm guest, always | `fabric run --preset portable`, `fabric open` |

`fabric run --cpus N --memory-mib N` sizes a guest, and a batch job sets `cpus` and `memoryMiB`. A native VM guest may be as large as its provider's guest-RAM budget, which defaults to 90% of the host's RAM. A Wasm guest takes at most 2048 MiB, so a larger job goes only to a provider with a native VM. Without a size, a guest gets 2048 MiB.

Native VMs have 60 seconds by default to reach agent readiness. The `runNativeJob` API accepts `bootTimeoutMs` to set that deadline explicitly. A readiness timeout stops the VM and includes any available console output.

A Docker image can supply the toolchain and dependencies while a native VM reads and writes your live checkout.

```text
fabric run --image my-project:deps --mount .:/work --cwd /work -- pnpm test
```

Use a project image with the tools and dependencies that its tests need. Install dependencies outside `/work` so the mount leaves them visible. Fabric uses the local Docker daemon, including locally built images, and pulls the reference if it is missing. It resolves the local tag on each run, so rebuilding the tag selects the new image. Fabric applies the image's environment, working directory and user. Override those with `--env`, `--cwd` and `--user`. A command after `--` replaces the image's entrypoint and command. Omit it to run both image defaults.

Use `.`, `./directory` or an absolute source path to mount a live directory in the local preset. The mount is writable by default. Append `:ro` for read-only access. On Linux, the 9p share reports host numeric owners. On macOS, Apple Virtualization reports files owned by the sharing user as guest root. `--user` sets the guest command's UID and GID, so a non-root command needs write permission under the ownership the guest sees. The host share runs with the permissions of the Fabric process. The mount covers any image files at its destination.

`--root` starts the VM from a prepared, uncompressed tar of the root filesystem. It also supports live local mounts.

```text
fabric run --root project.tar --mount .:/work --cwd /work -- pnpm test
```

The first local run builds a read-only disk image under `FABRIC_HOME/roots`. Later runs reuse it by Docker image ID or by the prepared archive's path, size and modification time. Fabric removes temporary exports and their stopped Docker containers. The guest's overlay lives in RAM, so writes outside live mounts disappear when the VM stops and count against `--memory-mib`. The receipt gains `"root":{"sha256":…,"cache":"hit"}`, where the digest is the archive's. A `"miss"` adds `buildMs`. With `--image`, the receipt also records `root.image.reference`, `root.image.identity` and `root.image.platform`. The guest looks up `--user` in the root's `/etc/passwd` and uses that home directory unless the environment supplies `HOME`. `--env` may repeat. `--timeout` takes `ms`, `s`, `m` or `h` and defaults to one hour for local native runs.

`--image` and `--root` need a native VM on Linux KVM or Apple Virtualization. Use `--root` when Docker is unavailable. Locally, replacing a prepared archive builds a new image and removes the old cache entry. A pending boot or transfer keeps its image through a private hard link until it finishes. To drop local cached images, stop their consumers before deleting `FABRIC_HOME/roots`. [How the root image is built](#native-linux-images-and-jobs)

Add `--preset fleet` to run on an enrolled native provider. A bare mount source such as `fixtures:/work` mounts a Fabric export in a native or Wasm fleet guest. With `--image`, the submitting machine exports the image through Docker for the one platform its ready native providers run, such as `linux/arm64`, and places the job only on providers of that platform. When they run several, it refuses before exporting anything and asks for `--platform linux/ARCH`. The export is kept in `FABRIC_HOME/image-archives` by image ID and platform, so a later run of the same image exports and reads nothing, and a new image ID for the same reference replaces it. A local run always uses this host's platform. Placement prefers an eligible provider that has the archive's SHA-256. Later runs of the same content on that provider send zero root bytes, even from another path. For a large first upload or build, allow more time with `--deadline 5m`. The command's `--timeout` begins at guest admission.

When both hosts have the [Linux ARM64 RoCEv2 helper](RELEASING.md#what-runs-from-an-installed-package), Fabric uses up to two shared RoCE links for the transfer. A local cached image from a compatible builder goes as a ready-to-boot disk and the receipt reports `buildMs: 0`. An archive goes as a tar that the provider verifies against its SHA-256 and builds inside a VM. Without an available RoCE path, the client streams the archive over pinned TLS.

RoCE admission and the one-time session key use pinned TLS. The RoCE payload is plaintext with keyed chunk digests. For a disk image the receiver verifies that the bytes match what the admitted sender sent for that archive identity. Enrolled senders are trusted to have built the disk from the named archive. A receiver can boot a verified image from RAM while it is written to disk.

Each provider counts stored images and staging against a 64 GiB cap and leaves 10 GiB free on the cache filesystem at admission. Durable images stay available across provider restarts. If a new root needs room, the provider reclaims the least recently used idle images and logs the bytes reclaimed. It protects images in active use or being persisted, and gives a newly staged image up to five minutes for its staging job to acquire it. A stale cache offer can be retried as an admission refusal. Interrupted or mismatched transfers leave no cache entry.

Every result names its backend. Its receipt names the provider that ran the job, the backend, the image digest and the timings. The backend is `native-vm`, emulated `wasm`, or a native process.

Job receipts include `transfers`. Each entry names the protocol and the IP endpoints that carried the job's peer session, root upload or mounted export requests. A mount entry gives its guest path. An entry's `sender` initiated the exchange, and responses travel back on the same link. Local CLI jobs have an empty list. A root cache hit and a mount served directly by the guest's own provider add no transfer entry.

## Ways to drive it

Use three terminals on one machine. Start all three in the **same empty directory**, with the installed `fabric` bin on each terminal’s `PATH`. For a built checkout, run `export PATH="/path/to/checkout/node_modules/.bin:$PATH"` in each terminal. Alpha and beta each use their own `FABRIC_HOME` and listen on loopback.

In the command terminal, create the inputs for the walkthrough:

```sh
mkdir alpha beta fixtures
echo 'echo built alpha' > alpha/build.sh
echo 'echo built beta' > beta/build.sh
printf 'fabric\n' > fixtures/input.bin
printf 'uname -sm\necho hello from the fleet\nprintf fabric | sha256sum\n' > jobs.txt
```

### More machines

**Terminal 1 (alpha).** Start the seed and leave it running.

```sh
FABRIC_HOME=$PWD/.a fabric up --fabric-name lab --name alpha --listen 127.0.0.1:47401 --no-announce --workspace "alpha=$PWD/alpha"
```

**Terminal 3 (commands).** Once alpha prints its provider ID, create a one-use invite. It expires after ten minutes.

```sh
FABRIC_HOME=$PWD/.a fabric invite --out lab.invite
```

**Terminal 2 (beta).** Join with the invite and leave beta running.

```sh
FABRIC_HOME=$PWD/.b fabric join --name beta --invite-file lab.invite --listen 127.0.0.1:47402 --no-announce --workspace "beta=$PWD/beta"
```

**Terminal 3.** Once beta prints its provider ID, list both members. Use this terminal for the batch and shell examples below.

```sh
FABRIC_HOME=$PWD/.a fabric ls
```

Each provider prints `Fabric lab provider NAME SHA256:… at https://…` when ready. `fabric ls` lists every provider that passed its TLS identity check and capability probe, with the backends from its capability document. A provider lists `native-vm` only when its native VM probe passes.

`fabric doctor` lists TCP and RoCEv2 on local links and explains when RoCEv2 is unavailable. `fabric ls` shows each reachable peer's link declaration and preferred route. `fabric route PROVIDER` prints the selected route and ordered candidates as JSON. It accepts a provider name or ID. A RoCEv2 route includes the local address, remote address and local verbs device. A TCP route includes its URL.

Roots and mounted exports prefer shared RoCEv2. Pinned TLS uses TCP. Within either transport, Fabric orders links by the estimated time to carry one 1 MiB frame. The estimate is the measured round trip plus the frame at the link's declared speed, so capacity decides between links whose round trips are equal. A link of unknown speed counts as 1 Gb/s. The TCP probe times one connection handshake from the calling process. That figure includes the wait for the process's event loop, so a busy process reads high. Every candidate is timed in the same turn, which keeps the wait common to them. The RoCEv2 probe averages four one-byte round trips after the queue pair connects. Selection waits up to 4 ms for the first samples and caches later samples as they arrive. Links with no sample follow the sampled ones in order of advertised speed, and the main address stays as a fallback. `fabric ls` and `fabric route` print each candidate's round trip and frame estimate. A failed setup can try another candidate. A failed request after dispatch ends that request.

```text
PROVIDER  STATE  ID  BACKENDS
alpha  ready  SHA256:0648007f…83b9  wasm,native-vm,process
beta  ready  SHA256:6e0d7cbc…248b  wasm,native-vm,process
```

`fabric approve ID --workspace-commands` and `fabric revoke ID` grant and remove access. Every provider runs its own workspace commands without an approval. [Enrollment, restarts and routed networks](demos/fabric/MEMBERSHIP.md)

### A batch

```sh
FABRIC_HOME=$PWD/.a fabric run --preset fleet -- uname -sm
FABRIC_HOME=$PWD/.a fabric batch jobs.txt --deadline 30s
```

A fleet run prints `Linux aarch64` on an ARM64 guest and a receipt naming the provider and the backend that ran it. Each line of `jobs.txt` is one guest shell command or one JSON job. When every job has finished, the batch prints each job's status line in input order, followed by its output with every line prefixed by the job number, the provider and the stream. Job stdout stays on stdout and job stderr on stderr. A summary follows the last job:

```text
#1 exit 0 · alpha · native-vm · receipt {…}
#1 alpha stdout | Linux aarch64
#2 exit 0 · beta · native-vm · receipt {…}
#2 beta stdout | hello from the fleet
#3 exit 0 · alpha · native-vm · receipt {…}
#3 alpha stdout | ad2a542c84c7060f1f2ec92f6f7d2d675cf1fc8b47e0c75071d86380efabbb53  -
3 done, 0 failed, 0 queued · 0.65 s
```

On a provider without a usable native VM, the line says `wasm` and the receipt carries `fallback` with the reason. `--json` writes each job's outcome, including stdout and stderr, as one JSON line on stdout. Exit zero means every job finished successfully. A lost or unknown job is never replayed. The [fleet demo](demos/fleet/README.md) covers the file format and a provider joining mid-batch.

### One command across guests

```sh
FABRIC_HOME=$PWD/.a fabric span --provider alpha --provider beta --origin alpha --backend wasm --memory-mib 128 -- sh -c 'printf "hello from span\n"'
```

```text
hello from span
```

Span starts one Linux guest on each selected provider. The command starts in the origin guest.
When the origin is busy, eligible child processes can start in another member. The origin keeps
their place in the process tree and relays their input, output, signals and status. Use the same
Fabric export in every member to share files the processes need. Every member mounts it uncached,
so a file one member's process finished writing reads in full on another member at its next open.
A Wasm guest outside a span caches names, attributes and pages of a mount for up to a second.

Native span members use ARM64 guests. Images need a POSIX shell, the bootstrap utilities and a writable `/tmp`.
Remote placement needs the guest agent to run as root.

Use `--stdin` to forward input. The CLI writes a receipt to stderr. Pass `--record FILE` for JSON Lines with
the root and remotely started processes. The receipt includes observed vCPUs, process counts,
CPU milliseconds and mount transfers. If a member dies, the command fails and the other guests
are cancelled.

A Node program imports the span from the Fabric remote and keeps its guests booted between commands.
Save this as `span.mjs` in a project where Fabric is installed:

```js
import { loadNodeRemote } from "@fabric/client/node";
import { manifestUrl } from "@fabric/cli";

const { openSpan } = await loadNodeRemote(manifestUrl(), "span");
await using span = await openSpan({ providers: ["alpha", "beta"], backend: "wasm", cpus: 5, memoryMiB: 1024 });
const jobs = await span.run("sh", ["-c", "for i in 1 2 3 4 5 6 7 8; do sh -c 'echo $0' $i & done; wait"]);
console.log(jobs.exitCode, jobs.stdout.split("\n").filter(Boolean).sort().join(" "));
const again = await span.run("uname", ["-m"]);
console.log(again.stdout.trim(), span.members.map(member => member.provider.name).join(" "));
```

```sh
FABRIC_HOME=$PWD/.a node span.mjs
```

```text
0 1 2 3 4 5 6 7 8
aarch64 alpha beta
```

`openSpan` takes the options of `fabric span`: providers, origin, vCPUs and memory per member, backend,
an image or root, and mounts. It resolves once every member has booted. `run` takes a command, its arguments,
`stdin`, `env`, `cwd`, `onStdout`, `onStderr` and `signal`. An async `stdin` that has not finished gets `return`
when the command ends, even while it waits for its next chunk. It returns the exit code or signal, the output and a
record for the root and for each process started on another member that had exited when the command ended.
A process still running then appears only in the report `close` returns. Collected output keeps the first
1,048,576 characters of each stream, or one fewer rather than half a character, and `truncated` says when it was
cut. It keeps a leading byte order mark. A callback's promise holds the
command's writes and `run` until it settles. An abort or `close` does not wait for it: an aborted command's
remaining output is discarded and its callback is not called again. A callback that throws kills its command,
and `run` rejects with its error. Commands run one at a time. A command ends when its process has exited and
nothing holds its output open. A process it leaves running with its output elsewhere keeps running into later
commands. If it starts a placed process during a later command, that process is still owned by the earlier
command: it is recorded in the span report, not attributed to or killed with the later command. Aborting `run`
kills the command's root and outstanding placed processes, and waits for their exits. The member uses cgroup v2
when available so that the kill reaches descendants that changed process groups or sessions. Without cgroup v2,
the kill falls back to the process group.
`close` waits for the running command, ends every guest
and returns the report. A browser page cannot open a span, because the `fabric open` API submits only single
fleet jobs and only for its own page. The [span demo](demos/span/README.md) runs 40 jobs across two members
with five vCPUs each.

Run `fabric bench span --workload mix --image REF` to measure Chromium rendering,
an offline Fabric dependency install, a Fabric build and test run, a C build of
zstd, single-thread and multithreaded compression, and a 50 ms wake probe at the
same time. The [tools image recipe](native/span/mix-work/README.md) pins the Fabric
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
`--only one,span` measures only the missing runs of those arms, in that order; `alone`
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

### One shell across worktrees

`fabric shell` is a line-based shell that sends each command line to the machine that owns the current workspace and runs it there as a native process under `/bin/sh`. It is not a distributed POSIX shell. It keeps the working directory and the job list, and variables, terminal state and files stay on each machine. Each destination's operator approves the caller first. A provider runs its own workspace commands without an approval, so here only beta approves alpha.

```sh
ALPHA_ID=$(FABRIC_HOME=$PWD/.b fabric ls | awk '$1 == "alpha" {print $3}')
FABRIC_HOME=$PWD/.b fabric approve "$ALPHA_ID" --workspace-commands
FABRIC_HOME=$PWD/.a fabric shell
```

Type these lines into the Fabric shell. After the final refusal, press Ctrl-D to return to terminal 3:

```text
workspaces
cd /workspace/alpha
sh build.sh &
cd /workspace/beta
sh build.sh &
jobs
wait
cd /tmp
```

The shell prints the following. `jobs` lists the two background builds, one on each provider, with their exit codes if they already finished. The last line is a refusal on stderr, after a `fabric:` prefix, because no provider owns `/tmp`.

```text
alpha
beta
[1] running /workspace/alpha sh build.sh
[2] running /workspace/beta sh build.sh
built alpha
built beta
fabric: /tmp belongs to no workspace. Workspaces: /workspace/alpha, /workspace/beta.
```

The [two-worktree demo](demos/workspace/README.md) builds TypeScript in two Git worktrees through one shell. [Provider setup on two machines](demos/fabric/workspace-shell.md)

### Share a directory

Open a fourth terminal in the same directory for the foreground share command. The machine that owns a directory exports it. Guest jobs mount it with a grant that the exporting provider issues per job. Joining a fabric does not grant files.

```sh
BETA_ID=$(FABRIC_HOME=$PWD/.a fabric ls | awk '$1 == "beta" {print $3}')
FABRIC_HOME=$PWD/.a fabric share ./fixtures --as fixtures --allow "$BETA_ID" --mode rw
```

Back in terminal 3, read the file, withdraw the export, and try reading it again:

```sh
FABRIC_HOME=$PWD/.a fabric run --preset fleet --mount fixtures:/work:ro -- sha256sum /work/input.bin
FABRIC_HOME=$PWD/.a fabric unshare fixtures
FABRIC_HOME=$PWD/.a fabric run --preset fleet --mount fixtures:/work:ro -- sha256sum /work/input.bin
```

The share command in terminal 4 prints the exporter's ID and the IDs that `--allow` adds:

```text
Mount grants are issued to SHA256:0648007f…83b9, SHA256:6e0d7cbc…248b. Each job gets its own grant, valid for that job only.
```

The first run prints `b61615b47ab1b62743b0642135c062e870cd335de57a22ebe88487911ebac4ef  /work/input.bin` from a guest on whichever provider fleet placement chose. Its receipt names the provider, the guest backend and the mount transfer. After `fabric unshare`, the `fabric share` process exits and the second run is refused:

```text
fabric: refused · mount-denied · unknown export fixtures
```

The exporting provider always receives grants for its own export. `--allow ID` adds one more recipient each time it is given, and `--allow-all-members` adds every member. Fleet placement sends a mount job only to a provider that receives grants for every export the job mounts. When no ready provider does, the job is refused with `mount-denied` before it is submitted, and the message names the providers that may mount. A workspace command cannot mount an export. Fabric coordinates advisory record locks at the export owner. The [share demo](demos/share/README.md) lists what the checks cover.

Publish stable inputs with `fabric share DIR --as NAME --snapshot`. Keep the source unchanged until the share prints a snapshot ID. Copying is not atomic against writes. Pass `--mount NAME@SNAPSHOT:/inputs` to a fleet run or span, set `snapshot` on a batch mount, or use `openSpan({ mounts: [{ export: NAME, at: "/inputs", snapshot: SNAPSHOT }] })`. Each guest mounts that version read-only and caches its metadata and file pages. Job and Span member receipts include the snapshot ID. Keep outputs on a writable mount. To publish new bytes alongside an existing snapshot, share the directory again under a new name and use the new ID. The provider stores the copy under `FABRIC_HOME`, removes it when the share ends, and reclaims copies abandoned by a crash on its next start. A share cannot contain or be inside the private snapshot store.

### The browser

```sh
FABRIC_HOME=$PWD/.a fabric open
```

Chromium opens a loopback page with a command box. Each submission boots a fresh Wasm Linux guest in the tab and shows its output and receipt. Because alpha runs a provider with this `FABRIC_HOME`, the page also lists the providers and runs a command on the fleet or in a workspace through alpha, as `fabric run --preset fleet` and `fabric shell` do. The printed URL carries a per-session token in its fragment, and the page's API refuses a request without that token or from another origin. `--no-browser` prints the URL, `http://127.0.0.1:PORT/?guest#session=TOKEN`, and leaves the server running. [Browser demo](demos/browser/README.md) · [Own a browser guest with an Effect scope](packages/client/README.md#use-a-browser-guest-from-effect)

When you finish, press Ctrl-C in the terminal running `fabric open`, then in beta’s and alpha’s terminals. The share process exits when you run `fabric unshare`. The walkthrough keeps its membership files in `.a` and `.b` inside the example directory. For providers on different machines, follow the [network enrollment guide](demos/fabric/MEMBERSHIP.md).

### Trust

Fabric grants four scopes separately. A consumer's pins decide whose code it loads. An invite from the seed lets a provider run guest jobs. Each destination's operator allows native workspace commands with `fabric approve`. The exporting provider allows each mount with `fabric share`.

## Persistent application services

`@fabric/application` composes long-lived capability instances from verified Module Federation releases. Register local, worker-thread or HTTP hosts, then place a service on an explicit host, beside a named resource, or with another service. The host binds its resources and dependencies when opening the service. Colocated dependencies retain their actual JavaScript object identity; calls across hosts use asynchronous, schema-checked bindings.

```sh
npm run demo:application
```

This needs only `npm ci --ignore-scripts`, with no kernel or Docker build. The demo builds two real Federation releases, preserves counter state across calls and HTTP observer reattachment, binds services across a worker boundary, adopts a new release while existing instances keep the old one, and checks dependency-aware teardown. HTTP runs on loopback in this demo.

Service handles report their host, release digest and contract version. Detaching an observer leaves the service alive. Closing its owning coordinator tears down its service graph. Persistence lasts for the host process; placement is explicit, and uncertain calls are never replayed. Application-host authorization is separate from job enrollment. [Application API and trust boundaries](packages/application/README.md) · [Complete demo](demos/application/README.md) · [Pack the application runtime without kernels](RELEASING.md#application-packages-without-kernels)

## Benchmarks

Two workloads on December 13, 2026 illustrate when another machine helped.

- **[Automatic Span placement](demos/cluster/BENCHMARKS.md#automatic-span-placement-on-one-to-three-machines)** split 80 workers evenly between a GX10 and a GN100. Each worker hashed 1 GiB. Median command time after guest readiness fell from 92.43 s on the GX10 to 46.71 s across the two machines. Adding a Mac Studio raised the median to 54.57 s. Each guest added five vCPUs and 1 GiB of RAM. The six rounds per configuration used `FABRIC_SPAN_COST=cpu:5s` under varying host load.
- **[Paired Groups runs](demos/cluster/BENCHMARKS.md#paired-groups-workload-on-two-gb10-hosts)** moved two of eight jobs, the build and Node tests, to the GN100. The GX10 guest running three successive compression passes finished last in every measured run. Across five pairs, median time from CLI startup through output verification was 27.16 s on one host and 27.34 s on two. The ranges overlapped.

### One machine versus two

Each row compares the same workload on one physical machine and on two. Times are medians.
The ratio is the one-machine median divided by the two-machine median, computed from unrounded times.
A ratio above 1 means the two-machine median was lower. Rows differ in workload, timing boundaries
and host load, so compare within a row. Each mode links to its raw measurements.

| Mode | Workload | One machine | Two machines | Ratio | Runs per setup |
| --- | --- | ---: | ---: | ---: | ---: |
| [Fleet · native VM](demos/cluster/results/fleet-2026-12-13T08-42-14.357Z-50be4ebf-d774-410d-9cda-e57f312c06e8.json) | 24 small hash jobs, up to 8 guests per host | 1.17 s | 0.68 s | 1.71× | 3 |
| [Fleet · Wasm](demos/cluster/results/fleet-2026-12-13T08-42-20.420Z-a67c1a16-1b6c-437a-b042-89188386a6fd.json) | 24 small hash jobs, up to 8 guests per host | 2.18 s | 1.33 s | 1.64× | 3 |
| [Fleet · native VM](demos/cluster/results/fleet-2026-12-06T10-33-45.174Z-acefcd5d-3277-4100-bb1d-aea71b01ccdf.json) | 24 small hash jobs, concurrent guests | 0.93 s | 0.82 s | 1.13× | 3 |
| [Fleet · native VM](demos/cluster/results/fleet-2026-12-06T09-57-07.224Z-ef59bb91-95e9-4ee4-9046-9dad07d9a4fe.json) | 24 small hash jobs, one guest per host at a time | 4.85 s | 2.82 s | 1.72× | 3 |
| [Fleet · Wasm](demos/cluster/results/fleet-2026-12-06T09-57-31.455Z-8568396d-2fed-40ea-bc5d-f6eff76012de.json) | 24 small hash jobs, one guest per host at a time | 8.59 s | 4.52 s | 1.90× | 3 |
| [Batch · native VM](demos/cluster/results/batch-native-vm-arm-2026-12-06.json) | 24 larger hash jobs | 15.81 s | 8.61 s | 1.84× | 2 |
| [Batch · Wasm](demos/cluster/results/batch-native-vm-arm-2026-12-06.json) | 24 larger hash jobs | 48.59 s | 25.58 s | 1.90× | 2 |
| [Groups · native VM](demos/cluster/results/groups-split-2026-12-12.json) | Mixed workload with split compression | 33.73 s | 22.80 s | 1.48× | 5 |
| [Groups · native VM](demos/cluster/results/groups-mix-real-two-host-2026-12-12.json) | Mixed workload with private scratch | 30.47 s | 29.41 s | 1.04× | 5 retained |
| [Span · native VM](demos/cluster/results/span-matched-controls-two-host-2026-12-12.json) | One command, 80 SHA-256 workers × 1 GiB | 35.43 s | 26.99 s | 1.31× | 3 |

The first two rows compare an Acer GN100 alone with the same Acer and a GX10 on December 13, 2026.
Each host admitted up to eight guests at once. Both hosts completed jobs in all three distributed rounds.
[Per-host job counts, timing ranges and load](demos/cluster/BENCHMARKS.md#fleet-on-two-gb10-machines)

The other Fleet and Batch rows used two GX10s on December 6, 2026. Fleet timed the whole queue of jobs sized 1, 8 or 24 MiB,
including placement, boot and teardown. Batch timed the CLI for jobs sized 64, 128 or 256 MiB with one guest at a time
per host. Both use the same scheduler. [Admission settings and host load](demos/cluster/BENCHMARKS.md#concurrent-admission)

The Groups rows ran on a GX10 and an Acer GN100 on December 12 and timed CLI launch through output verification.
The split workload used warm roots and learned placement on both sides. The origin's one-minute load
average rose from 7.87 to a peak of 18.2 on 20 cores. The benchmark did not record peer load per run.

The private-scratch result was inconclusive. The five retained pairs out of ten had overlapping ranges. One machine took 30.20 to 30.69 s
and two took 27.98 to 30.51 s.

The Span medians come from `alphaOriginCampaign.summary.all` in the December 12 record.
The driver started the timer after checking guest boot IDs on an open span. Adding a second GX10
to `node-alpha` doubled the allocation from 20 to 40 vCPUs. Other tenants were busy during every two-machine run, and those runs ranged from
21.41 to 37.43 s. This ratio does not establish a repeatable gain.

A [placement check with an earlier scheduler](demos/cluster/results/span-physical-placement-2026-12-13.json) on December 13
verified all 80 hashes. Automatic placement gave the two GB10s and Mac Studio 79, 1 and 0 workers.
Explicit placement gave them 27, 27 and 26. That check had no one-machine control.
Span chooses a member for a process at exec and does not move it afterward. The
[archived Popcorn Linux experiment](demos/cluster/results/popcorn-arm64-kvm-2026-12-08.json)
tested migration of running threads.

### Run a comparison

To compare one machine with two, set `ORIGIN` and `PEER` to enrolled provider
names on distinct physical hosts. The first provider runs the one-machine
baseline. The wide control below needs 10 vCPUs and 2 GiB on that host.
This example uses 64 MiB per worker and five vCPUs per guest. The Span row
above used the [scale driver](scripts/measure-span/bench74/scale.mjs) with
1 GiB per worker and 20 vCPUs per guest.

Run the same command with `--backend wasm` and a fresh output directory to
measure portable guests. See [the Span comparisons](#one-command-across-guests)
for timing boundaries and how to read the ratios. Use the `comparisons` rows for
supervised commands. Without `--matched-controls`, `speedupOverOne` compares the
ordinary guest's execution time with a command timed after Span members are ready.

```sh
fabric bench span --workload hash --backend native-vm --job-mib 64 \
  --provider "$ORIGIN" --provider "$PEER" --cpus 5 --memory-mib 1024 \
  --matched-controls --rounds 3 --out ./span-native
```

For Fleet, use a fleet with exactly two ready providers on different machines. The provider with the most advertised cores runs the
baseline, with ties broken by name. Check `jobsByHost` for each arm in the saved record. For Groups, build
[the image with the probe](native/span/mix-work/README.md#compare-independent-fleet-guests)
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
| Can more providers finish a batch sooner? | [Fleet benchmark](demos/fleet/README.md) | Compare the same jobs on one provider and on the fleet. |
| Do the Rspack build and Chromium document processing overlap T3 Code tests? | [Developer contention run](scripts/developer-mix/README.md) | Check `ok`, each job's exit, and `testOverlapMs` in `result.json`. |
| Did a scroll or click change the page? | [Solo Chromium interactions](scripts/developer-mix/README.md#solo-chromium-interactions) | Inspect each scheduled action in `outputs/interact/log`, including missed inputs. |

The mixed run measures document processing. The solo interaction check measures input response.
See [how to interpret the developer workload](demos/cluster/BENCHMARKS.md#interpret-the-developer-workload) before comparing runs.

`fabric bench MODE --rounds N --out DIR` measures one mode and writes a record. `local` compares the native VM with Wasm on this host. `portable` and `browser` measure Wasm only. `fleet`, `workspace` and `mount --across` compare one placement with another on enrolled machines. `fleet` and `workspace` take `--local-providers 2` to run on two providers started on this machine, and `mount` without `--across` does the same. `fleet` requests Wasm guests unless given `--backend native-vm`. Every record says where it ran and what it does not show, and a loopback record is labelled `local-socket`, not a hardware result. See the historical records below for host and transport details.

<details>
<summary>Hardware, transport and historical benchmark records</summary>

`fabric bench speed --out DIR` records host ceilings, link streams, Fabric reads and root transfers, and measurements inside ordinary native and Wasm guests, including native local directory mounts and Wasm fleet exports. Give each participating provider a workspace named `speed-NAME` pointing at its built checkout, and approve the invoking member for workspace commands on those providers. For example, a provider named `worker` starts with `--workspace speed-worker=/path/to/checkout`. Use `fabric bench speed --local-providers 2 --size-mib 1` for a loopback trial.

The default payload is 128 MiB. `--size-mib` accepts 1–2048, with caps of 128 MiB for Fabric reads, 64 MiB for guest mount I/O and 256 MiB for the root archive payload. The native tmpfs fill uses six times the selected size, up to 12 GiB. The benchmark skips an unsafe host below 20 GiB available memory or 50 GiB free disk. Each disk write goes in 256 MiB chunks, and each socket stream between hosts in 1 MiB chunks. Both stop at the selected size or after about 20 seconds, so a disk kept busy by other work gives a lower rate over fewer bytes and the row records the bytes it wrote. Read each row beside its physical host or interface pair. A percentage refers to a matching ceiling in that record. Page rows show the average latency per requester and the aggregate rate for one or four requesters. The 2 MiB Fabric read uses multiple byte frames. The same record gives the reason for skipped measurements, including the lack of a guest that spans machines. The ARM64 hardware run includes independent checks on both hosts and all three links. [Hardware speed record](demos/cluster/results/speed-hardware-2026-12-08.json) A later run on the same day used the installed provider services, after file data moved to 1 MiB byte frames. On one cable it read a granted export at 244 MiB/s over Fabric RoCEv2 and 186 MiB/s over pinned TLS, where the first record has 37 and 35 MiB/s. A 4 KiB fetch still took 3.4 ms. The Acer had a load average of 21 from other work and 15 GiB of swap in use during that run, so its guest rows are lower than in the first record. [Installed-service speed record](demos/cluster/results/speed-installed-services-2026-12-08.json) After mounted files moved onto peer sessions, a third run that day on the same installed services fetched 4 KiB in 0.088 ms and 0.026 ms over Fabric RoCEv2 on that cable, where the second record has 3.354 ms and 0.873 ms, and read a granted export at 1,999 and 3,673 MiB/s. Raw RoCEv2 fetched 4 KiB in 0.007 ms and read 13,312 MiB/s in the same run. The Acer had a load average of 49 and other work on its disk, so its direct disk write reads 45 MiB/s over 1,024 MiB. [Peer-session speed record](demos/cluster/results/speed-peer-link-phase-one-2026-12-08.json)

| What | Median result | Where it ran | Does not show |
| --- | --- | --- | --- |
| [24 hash jobs on one provider, then on two](demos/cluster/results/fleet-2026-12-06T08-48-29.971Z-2985fcff-5178-44d4-b5f9-05e63db916d3.json) | 8.65 s on one, 4.51 s on two. All job digests matched | Hardware, 2 GX10 over HTTPS, 3 rounds | Idle hosts, shared files or memory, long jobs, provider loss, the native VM |
| [The same 24 jobs in native VMs, one GX10 then three hosts](demos/cluster/results/fleet-2026-12-06T09-58-12.324Z-d9a88c62-3ccc-495d-9603-0539c493931c.json) | 4.94 s on one, 2.10 s on three. Digests matched | Hardware, 2 GX10 and an Acer GN100, KVM, 3 rounds | Idle hosts (the Acer ran other work), more than one guest per provider at a time |
| [The same 24 native-VM jobs with concurrent admission, one GX10 then two](demos/cluster/results/fleet-2026-12-06T10-33-45.174Z-acefcd5d-3277-4100-bb1d-aea71b01ccdf.json) | 0.93 s on one, 0.82 s on two. Across three concurrent records, 0.87–0.97 s and 0.73–0.82 s. With `--max-jobs 1` alternated in the same session, [4.86–5.00 s and 2.73–2.99 s](demos/cluster/results/fleet-2026-12-06T10-32-23.263Z-69d4a719-c2d9-40fa-87d7-0b4b26864804.json). Digests matched | Hardware, 2 GX10, KVM, 3 rounds | Free memory (a GPU job held about 99 GiB per host), guests that touch their declared RAM, long jobs |
| [60 heavier and 120 small native-VM jobs, one GX10 then three hosts](demos/cluster/results/batch-concurrent-admission-arm-2026-12-06.json) | Concurrent: 60 jobs 3.89 s on one GX10 and 2.75–2.91 s on three, 120 jobs 3.81–3.84 s and 2.34–2.49 s. With `--max-jobs 1`: 39.27 s and 14.29 s, 25.18 s and 10.08 s. Digests matched | Hardware, 2 GX10 and an Acer GN100, KVM, `fabric batch` | Idle hosts, more than one session, cold caches. One three-host bench guest [was lost when its init exited](demos/cluster/results/native-vm-init-exit-2026-12-06.json) |
| [The same batches and bench with the live-memory guard, alternating floors](demos/cluster/results/batch-memory-guard-arm-2026-12-06.json) | 60 heavier jobs on one GX10: 3.81–3.97 s at the default floor, 3.76–4.05 s at floor 0. The 24-job bench on two GX10s: 0.67–0.69 s and 0.71–0.79 s. 8,888 guests, none lost. 1,000 guests on the Acer from four clients: 57–88 s, 0 lost. Digests matched | Hardware, 2 GX10 and an Acer GN100, KVM, image `f6215b84` | Free memory (a GPU job left 7–12 GiB per host), guests that touch their declared RAM, a host near its floor |
| [More guest RAM and CPU than one machine has](demos/cluster/results/three-host-capacity-2026-12-08.json) | 12 guests of 20 GiB, each filling 16 GiB: 51.3 and 57.4 s on three hosts, 155.9 and 189.7 s on the Acer alone. 60 one-CPU guests each hashing 3 GiB: 24.0 and 25.7 s on three hosts, 67.6 and 67.9 s on the Acer alone. Every job finished and every digest matched. [24 small jobs](demos/cluster/results/fleet-2026-12-08T03-06-34.785Z-d1665078-52f5-410a-a55d-d550e062807f.json): 1.44 s on one host, 0.74 s on three | Hardware, an Acer GN100 seed and 2 GX10, KVM, 2 runs per arm, 2026-12-08 | One guest larger than its host, shared files or memory, idle hosts. Guests on the Acer filled RAM far more slowly than on the GX10s |
| [Two hosts with the third enrolled but powered off](demos/cluster/results/fleet-dead-member-2026-12-08.json) | 60 CPU guests took 48.2 and 49.6 s on two hosts and 79.0 and 81.0 s on one, because each scheduling round waited about 3 s for the dead member. With the fix they took 42.6 and 45.6 s on two and 66.5 and 66.9 s on one, against 48.6 to 50.4 s and 76.8 to 76.9 s for the old scheduler in the same alternation. Twelve 20 GiB guests took 54.2 and 60.2 s on two hosts and 169.4 and 187.5 s on one | Hardware, Acer GN100 and one GX10, native VMs under KVM, HTTPS on the LAN, two runs per arm, 2026-12-08 | Three hosts: the third was down, so the three-host speedup is not re-measured on the current scheduler. A member that drops packets silently. The memory ratio mixes scale with the GX10 having more free memory |
| [The three-host run repeated on the current scheduler](demos/cluster/results/three-host-capacity-rerun-2026-12-08.json) | 60 CPU guests took 31.7 and 32.4 s on three hosts and 74.6 and 74.8 s on one, 2.33 times, short of the 2.5 fixed beforehand. Twelve 20 GiB guests took 53.7 and 93.6 s on three and 234.9 and 267.9 s on one, 3.41 times. Each job in the three-host CPU batch waited 0.7 to 5.5 s beyond its boot and run, most of it before its provider accepted it | Hardware, Acer GN100 and two GX10s shared with their owner's containers, native VMs under KVM, two runs per arm, 2026-12-08 | An idle fabric. Where the acceptance time goes on the providers. Guests also ran longer than in the first record, and this cannot separate host load from the guest |
| [The three-host run after the acceptance wait was removed](demos/cluster/results/three-host-capacity-admission-fix-2026-12-08.json) | 60 CPU guests took 27.6 and 27.9 s on three hosts and 70.0 and 70.8 s on one, 2.54 times against the 2.5 fixed beforehand. Twelve 20 GiB guests took 85.8 and 103.4 s on three and 304.7 and 312.1 s on one, 3.26 times. Per-job wait beyond boot and run was 0.2 to 0.8 s | Hardware, Acer GN100 and two GX10s shared with their owner's containers, native VMs under KVM, two runs per arm, 2026-12-08 | A margin: 2.54 from two runs per arm on shared hosts. Why the Acer fills guest memory several times more slowly than the GX10s, which sets the memory batch's three-host time |
| [A private TypeScript monorepo's tests in one 20-vCPU, 48 GiB guest](demos/cluster/results/large-guest-suite-2026-12-08.json) | A 699-test subset passed in all six alternating runs: 231.8, 234.9 and 292.4 s in the guest, 164.0, 165.0 and 202.1 s in Docker on the same host. The full pass had 38,085 passed and 19 failed in the guest against 38,091 and 15 in Docker. From a prepared disk image, with nothing unpacked per run, the subset took a median 276.1 s against Docker's 239.1 s [on the Acer at load 7 to 24](demos/cluster/results/large-guest-disk-root-2026-12-08.json), and 244.5 s against 181.7 s [on a quieter GX10](demos/cluster/results/large-guest-disk-root-quiet-2026-12-08.json) whose kernel has 64 KiB pages and huge pages off. There the guest used about 669 CPU-seconds against Docker's 509, and [a guest kernel that also uses 64 KiB pages closed the gap](demos/cluster/results/large-guest-cpu-gap-2026-12-08.json): 185.0 s against 184.0 s over five alternating pairs, with peak guest memory rising from 7.5 to 13.9 GiB. On the other GX10, with 4 KiB pages and huge pages backing 99% of the guest, seven alternating pairs gave [237.8 s against 230.2 s](demos/cluster/results/large-guest-disk-root-beta-2026-12-08.json), 1.03 times, with the gap smaller than the run-to-run spread. Beside 30 fleet batches of 60 jobs the guest took 332.1 s and the batch median rose from 4.46 to 6.60 s, with all 1,800 digests verified | Hardware, Acer GN100 for the guest and all three hosts for the batches, KVM, 2026-12-08 | Guest times include unpacking the root archive into guest RAM on every run. Five tests failed only in the guest, on image `f6215b84`: it had no IPv6, no cgroup v2 entry, and left stopped child processes visible. The image has since gained IPv6, a cgroup v2 mount, orphan reaping and per-thread children lists, and those tests have not been rerun on it. The guest ran through [a library harness, since removed](https://github.com/ScriptedAlchemy/unkernel-runner-lab/tree/56658d0f37d99fcb90e1b875b134563dce3cc671/demos/guest-suite), not one `fabric` command. `fabric run --root` now does this in one command and has not been timed on this suite |
| [The same monorepo's tests through `fabric run --root`](demos/cluster/results/native-root-real-suite-2026-12-08.json) | The 699-test subset passed twice with Docker's counts: 307 s on first use, which built the image from a 7.2 GB archive in 37 s, and 262 s from the cache. The full pass had 38,090 passed and 16 failed against Docker's earlier 38,089 and 17: fifteen failures are shared, and the IPv6 and process-tree tests that failed in the guest before now pass | Hardware, Acer GN100, KVM, load 2 to 13, single runs, 2026-12-08 | Speed against Docker, or a same-session Docker pair. One test fails only in the guest because it relies on the host's core-dump handling, and browser assertions vary run to run on both sides |
| [`fabric run --root` against Docker on a lightly loaded Acer](demos/cluster/results/native-root-acer-pairs-2026-12-08.json) | The 699-test subset took a median 154.9 s through the command and 159.4 s in Docker over seven alternating pairs, a ratio of 0.97. The guest was faster in every pair, and all 16 runs reported 699 passed, 0 failed and 1 skipped | Hardware, Acer GN100, KVM, load 2 to 5 beside the owner's containers, rule fixed before the first run, 2026-12-08 | Why the guest was faster: its writes go to RAM and Docker's go to disk, and that was not isolated. The first use, which builds the image. The full pass. The same host under heavy load, where the earlier harness measured 1.155 |
| [The same monorepo's tests placed on another host through `fabric run --preset fleet --root`](demos/cluster/results/fleet-root-real-project-2026-12-08.json) | Over RoCEv2 the 10.2 GB root image reached the other host in 0.48 s, 171 Gb/s, with no build there, and the subset passed 699 with 1 skipped on first use and again from the stored image. Everything outside the test run took 4.8 s on first use and 1.0 s after. Over pinned TLS the same first use had taken 12.8 s to send the archive and 25.5 s to build, 46.5 s outside the test run | Hardware, Acer GN100 to a GX10 over two direct cables, KVM, single runs, sender's page cache warm, 2026-12-08 | A cold sender, where its disk sets the pace. Repeatability. The test counts of the TLS runs, whose output the older command cut |
| [A stock Debian root in a native guest from one command](demos/cluster/results/native-root-run-2026-12-08.json) | `fabric run --root` on a 98 MiB `docker export` of `debian:trixie-slim` with 8 vCPUs and 8 GiB took 1.32 s the first time, which built the image in 0.5 s, and 0.98 s the second, which reused it. Ten alternating boots each of the image before and after its kernel gained IPv6 and children lists: median 183.0 and 183.4 ms | Hardware, Acer GN100, KVM, load 4 to 9, 2026-12-08 | A large archive or a real suite. Each root run is one observation on a busy host, and its command ran for 15 ms. File capabilities are not kept |
| [Commander.js through `fabric run --image`, with and without a live source mount](demos/cluster/results/native-image-mount-acer-2026-12-08.json) | Every run of the unchanged suite reported 1,367 passed. The live mount took a median 3.694 s vs 2.480 s in Docker, 1.49× against the 1.25× target. With the source in the image, Fabric took 3.046 s vs 2.514 s. A trace found 34,498 9p requests and 0.993 s covered by matched request intervals. A source edit changed the test result on a root cache hit | Hardware, Acer GN100, KVM, five alternating mounted pairs, 2026-12-08 | Cold-cache times, other suites, fleet placement or macOS mount performance. The trace measures intervals in QEMU and does not isolate application wait time |
| [24 TypeScript builds on one worktree owner, then on two](demos/cluster/results/workspace-2026-12-06T08-52-28.804Z-265a61a9-1e0d-4d17-9204-c122da2c2684.json) | Cold 4.02 s on one, 2.60 s on two. Warm 3.43 s on one, 2.21 s on two. All build digests matched | Hardware, 2 GX10 over HTTPS, 3 rounds | Idle hosts, cold filesystem caches, large projects, shared filesystems |
| [24 TypeScript builds on one worktree owner, then on three](demos/cluster/results/workspace-2026-12-06T10-06-09.902Z-1413d0da-67b0-4ef6-9e83-7eed1c5179c8.json) | Cold 3.99 s on one, 1.72 s on three. Warm 3.41 s on one, 1.48 s on three. [On the Acer alone](demos/cluster/results/workspace-2026-12-06T10-06-57.167Z-d6c905ba-d7be-4e20-be6e-dadb7586c1ca.json): cold 5.02 s, warm 4.35 s | Hardware, 2 GX10 and an Acer GN100, 3 rounds | Idle hosts, cold filesystem caches, large projects. Host processes, so the native VM does not apply |
| [Write and read 1 MiB through a mounted export](demos/cluster/results/mount-2026-12-06T06-21-09.784Z-133fa243-4642-45e5-a604-79b306514346.json) | 2.01 s with the guest on the exporting host, 3.68 s on the other | Hardware, 2 GX10 over HTTPS, 3 rounds | Concurrent writers, locks, many small files, large transfers |
| [Pause a guest, copy its snapshot, resume on another host](demos/cluster/results/checkpoint-motion-2026-12-06T05-50-38.595Z-8562dbae-6b5d-4098-a92a-6362fde7f7af.json) | 1.93 s at 256 MiB guest RAM, 2.05 s at 2 GiB, 2.67 s at 8 GiB. Snapshots were 18, 45 and 154 MiB. All 15 digests matched | Hardware, 2 GX10, snapshot copied with `scp`, 5 rounds | A guest with densely dirtied RAM, guests above 16 GiB, more than one vCPU |
| [Hash 256 MiB, and a 256-file gzip loop](demos/cluster/results/local-2026-12-05T08-56-29.930Z-8130ad8d-70d6-40a7-ac51-e04142aacee9.json) | Native VM 1.98 s and 0.38 s, Wasm 3.76 s and 0.99 s | Hardware, one M1 Ultra Mac, no network, 3 rounds | Other machines, multi-vCPU jobs, real compilers. The two backends run different kernel builds |

The first fleet and workspace records were captured on 2026-12-06 at `60d7f0f` while both Sparks ran other work (load 10–13). At that revision, the Spark user had no `/dev/kvm` access, so every Spark guest ran in Wasm. The workspace benchmark ran TypeScript as host processes.

The native-VM rows were captured later that day with `fabric bench fleet --backend native-vm` at `95ec4e6`, after the Spark user joined the `kvm` group. The GX10 load averages were 1–2, and the Acer's were 3–5 from its own work. On the GX10 pair, native and Wasm records alternated within one session. In that session, the native VM finished the 24 small jobs 1.8× faster on one GX10 and 1.6× faster on two. Each guest boots in about 105 ms on KVM, against about 42 ms for Wasm, and that boot time dominates these 1–24 MiB jobs. With 64–256 MiB per job, `fabric batch` took 15.8 s native against 48.6 s Wasm on one GX10, and 8.6 s against 25.6 s on two ([runs](demos/cluster/results/batch-native-vm-arm-2026-12-06.json)). Wasm in this session was within 1% of the `60d7f0f` Wasm record despite the lower load. At `95ec4e6` each provider ran one guest at a time, so the one-provider arm was serial. [Every run and its limits](demos/cluster/BENCHMARKS.md#native-vm-on-the-arm-fleet)

The concurrent-admission rows were captured at `3d96699` on the same hosts and image, alternating `--max-jobs 1` with the default. One GX10 ran 8–13 of the small guests at once and 20 of the heavier ones. It finished the 24 small jobs 5.0–5.7× faster than with `--max-jobs 1`, the 24 heavier jobs 6.3–6.7× faster, and 60 heavier jobs 10× faster. Three hosts with concurrency were only 1.3–1.6× faster than one concurrent GX10, so concurrency now matters more than spreading jobs across machines. Each host carried a GPU job holding about 99 GiB, and the guests used about 150 MiB each of their 1990 MiB declared. Under concurrent load, a few one-vCPU native guests had their init exit before reporting: 49 of 1,500 on the Acer and 2 of 1,500 on a GX10, against none of 750 one at a time. [Every run, host samples and the failure](demos/cluster/BENCHMARKS.md#concurrent-admission)

The live-memory guard row was captured at `f529dd4` on the same hosts, with the image whose init has `/dev/console` and `/dev/null`. Providers refused 123 guest starts for live headroom and 1,473 for free cores, mostly when four clients shared the Acer. Every refused guest started later, and no guest was lost in 8,888 runs. Alternating the default floor (about 6.2 GiB here) with `--memory-floor-mib 0` and `2048` showed no difference larger than the run-to-run spread. The guard therefore did not limit concurrency at the 7–12 GiB these hosts had available. These runs do not measure a host with less than about 6.4 GiB available, where the default floor admits no guest; there a job stays queued and names the missing headroom ([guest memory admission](demos/fabric/MEMBERSHIP.md#guest-memory-admission)). [Refusals, floors and stress runs](demos/cluster/BENCHMARKS.md#live-memory-guard)

Each time covers the whole job, including guest boot where there is a guest and admission over HTTPS across machines. The checkpoint time runs from the snapshot call to the restored guest's final digest. The checkpoint row is not a preset or a `fabric bench` mode. `demos/fabric/checkpoint-motion.mjs` recorded it, and it needs two hosts reachable over SSH. [Historical measurements and their limits](demos/cluster/BENCHMARKS.md)

</details>

## Lower-level use

### Boot a guest by hand

Load the Node manifest and run `uname -sm`. It prints `Booted Linux aarch64 from …` and stops the guest.

```sh
node demos/fabric/import-machine.mjs dist/node/mf-manifest.json
```

For Chromium, run `npm run serve:federation`, open `http://127.0.0.1:4173/`, enter `http://127.0.0.1:4173/web/mf-manifest.json` in **HTTP manifest** and click **Boot HTTP remote**. A browser remote needs cross-origin isolation for shared Wasm memory, and the included server sets the headers. `npm test` checks the Node and browser remotes.

Remote jobs use enrolled providers. Start them with `fabric up` and `fabric join`, then submit with `fabric run --preset fleet`, `fabric batch` or `fabric shell`. The [membership guide](demos/fabric/MEMBERSHIP.md) covers discovery, grants and revocation.

An enrolled provider runs guests concurrently while their requested CPUs and RAM fit. Use `--max-jobs N` with `fabric up` or `fabric join` to cap concurrent jobs. A cap of 1 runs them serially.

`fabric up` and `fabric join` accept `--memory-budget-mib N` to limit the sum of declared RAM reserved by active guests, and `--memory-floor-mib N` to reserve live headroom for other host work. The default floor is 1 GiB or 5% of the effective memory limit (physical RAM capped by Node's process or cgroup limit), whichever is larger. A cancelled guest retains its declared RAM reservation until its worker stops. See [guest memory admission](demos/fabric/MEMBERSHIP.md#guest-memory-admission).

### Stay joined

`fabric up` and `fabric join` run in the foreground. `fabric service install` records that command and the current `FABRIC_HOME`, then installs a per-user service that runs it and restarts it after a failure. The service uses the Node binary and `fabric` entry that ran the install, whether that was a checkout or an installed package.

```sh
fabric service install up --fabric-name lab --name alpha
fabric service install join --name beta --invite-file lab.invite
fabric service status
fabric service logs
fabric service uninstall
```

On Linux the unit is `~/.config/systemd/user/fabric.service`, enabled with `systemctl --user enable --now`. If linger is off, the install output tells you to run `loginctl enable-linger` so the service keeps running after logout. On macOS the agent is `~/Library/LaunchAgents/fabric.plist`, with `RunAtLoad` and `KeepAlive`, loaded with `launchctl bootstrap gui/$UID`.

An invite works once. After the first join saves membership, the service starts again without `--invite-file` and reuses that `FABRIC_HOME`. A provider asked for any port, which is the default, keeps the port it first bound across restarts, so members still reach a restarted seed at the address they saved. A provider that crashed leaves its control socket behind; the next start removes it when nothing answers on it. [Enrollment and restarts](demos/fabric/MEMBERSHIP.md#restart-and-routed-seeds)

`fabric service install` checks first that the provider could start: that this checkout or package has a build, and that the build reads every saved file in `FABRIC_HOME`. When it could not, the command names the file or the missing build and leaves the running service alone. Without that check a provider that exits at start is restarted every five seconds.

A service inherits its groups from `systemd --user`, which started at your first login. If you were added to `kvm` after that, the service cannot open `/dev/kvm` and guests fall back to Wasm. `fabric service install` and `fabric service status` say so, unless `/dev/kvm` grants your user access another way, as an ACL does; restart the user manager (`sudo systemctl restart user@$UID.service`) or reboot.

### Run independent commands across hosts

Use `fabric groups` when a build and its tests can run in separate checkouts.
Each group gets a native guest with a private writable root, temporary files,
and local sockets. Keep processes that need live shared state in one group.
For a shell whose children share files across guests, use [Span](#one-command-across-guests).

Start a local provider and enroll a second native provider of the same
architecture. Replace ALPHA and BETA with their names or IDs. Save this plan
as `groups.json`. Both guests use the same temporary path.

```json
{
  "groups": [
    {
      "id": "first", "provider": "ALPHA", "cpus": 1, "memoryMiB": 512,
      "command": ["/bin/sh", "-ec", "echo 0 >/tmp/same; cat /tmp/same >/out/proof"],
      "outputs": [{"path": "proof", "sha256": "9a271f2a916b0b6ee6cecb2426f0b3206ef074578be55d9bc94f6f3fe3ab86aa"}]
    },
    {
      "id": "second", "provider": "BETA", "cpus": 1, "memoryMiB": 512,
      "command": ["/bin/sh", "-ec", "echo 1 >/tmp/same; cat /tmp/same >/out/proof"],
      "outputs": [{"path": "proof", "sha256": "4355a46b19d348dc2f57c046f8ef63d4538ebb936000f3c9ee954a27460dd865"}]
    }
  ]
}
```

Use an image with a shell and `cat`. Choose a new output path in an existing directory.

```sh
fabric groups groups.json --image debian:bookworm-slim --out results --deadline 12m --json
cat results/first/proof results/second/proof
```

Group IDs must be unique ignoring case. Expect `0` and `1` on separate lines. Omit `provider` to let the fleet choose
a compatible provider. Set a top-level `"providers": ["alpha", "beta"]` in the
plan to limit scheduling and access to unpinned output exports to those providers.
Pins must resolve within the list. The deadline bounds admission. The report lists each
guest's provider, outcome, and timings in plan order.

Declare every file under `/out`. Fabric computes each file's SHA-256 and checks
any digest you supply. It publishes the directory only after every command
succeeds and every output passes. Linux clients need GNU `mv` with `--no-copy`.
See [how the fleet prepares images](demos/fleet/README.md#when-a-job-waits-for-an-image)
if a group waits even though the provider has spare cores.
The [mixed workload comparison](native/span/mix-work/README.md#compare-independent-fleet-guests)
includes a build, browser, install, and test example.

In [five warm comparisons](demos/cluster/results/groups-mix-real-two-host-2026-12-12.json),
the median time through output verification was 30.47 seconds on one host and
29.41 seconds on two. The ranges overlapped. The peer ran the build and tests,
but the three sequential pigz compressions on the origin finished last in every
retained run. A [separate 40-task compression check](demos/cluster/results/groups-capacity-2026-12-12.json)
averaged 32.53 guest CPUs over one complete two-host command. Each process
stayed in one guest. This single check measures capacity only.

### Give each group a private checkout

Use `--workspace` for commands that expect to write beside their inputs. For
example, save this plan as `edit.json` and point it at a small directory
containing `message.txt`. Both commands read the same starting version.

```json
{
  "groups": [
    {
      "id": "edit", "cpus": 1, "memoryMiB": 512,
      "command": ["sh", "-ec", "echo edited >>message.txt"],
      "changes": ["message.txt"], "outputs": []
    },
    {
      "id": "check", "cpus": 1, "memoryMiB": 512,
      "command": ["sh", "-ec", "cat message.txt >/out/original"],
      "outputs": [{"path": "original"}]
    }
  ]
}
```

```sh
fabric groups edit.json --workspace ./checkout --image debian:bookworm-slim --out ./results-edit --deadline 12m --json
cat results-edit/check/original
cat results-edit/edit/.fabric-changes.json
cat results-edit/edit/.fabric-changes.bin
```

Keep the source still during capture. The directory walk cannot take an atomic
snapshot of concurrent edits. Use a directory suitable for sharing in full
with every selected provider, including hidden files. Keep the output directory
and `FABRIC_HOME` outside it. The image must leave `/workspace` unused.
The snapshot keeps file contents, read, write and execute permissions, the
sticky bit and symlink targets. It drops setuid and setgid bits.
It gives ownership to the image user, flattens hard links to separate files
and normalizes timestamps. Special files such as sockets cannot be inputs.
Create sockets inside the guest and keep them outside selected outputs.

Fabric packages the checkout with the image and starts each command in
`/workspace`. Each guest reads a cached disk and writes to its own RAM overlay.
Allow guest memory for files created or copied up as well as the build itself.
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
command. It publishes each group's changes separately under its ID. Two
groups may edit the same path. Fabric never merges those edits or writes them
back into the checkout. Omit `changes` to discard all private edits.

* `.fabric-changes.json` lists `path`, `before` and `after` in UTF-8 byte order.
  A missing entry is `null`. A rename appears as a removal and an addition
  when both paths are selected. Symlink targets are data. Permissions are
  numeric Unix mode bits. The manifest limit is 16 MiB.
* `.fabric-changes.bin` concatenates whole new or modified file contents in
  manifest order. Read `after.size` bytes for each regular file whose SHA-256
  differs from its previous content. Unchanged files, permission-only edits,
  links and removals consume no bytes. Both filenames are reserved when
  `changes` is set.

### Native Linux images and jobs

On Apple Silicon, `npm run build` builds and signs the Virtualization.framework helper. On Linux ARM64 or x86-64, install the matching QEMU system emulator and util-linux `setpriv`, and make `/dev/kvm` accessible. Build the reference image once:

```sh
scripts/build-native-vm-image.sh arm64
```

On Linux ARM64 hosts with 64 KiB pages, Fabric selects `build/native-vm/arm64-64k` when it is available. Build it with `scripts/build-native-vm-image.sh arm64-64k`. Fabric uses the default image until then, and `FABRIC_NATIVE_IMAGE_DIR` overrides automatic selection. On one host, a 699-test suite took 1.32–1.35 times Docker's time with 4 KiB guest pages. Matching page sizes cut guest page faults about fourfold and brought that ratio to 1.005. Peak guest memory rose from 7.5 to 13.9 GiB in the suite. An idle 2 GiB VM used about 12 MiB more host memory after 10 seconds. [Suite measurements](demos/cluster/results/large-guest-cpu-gap-2026-12-08.json) and [boot and idle measurements](demos/cluster/results/native-image-64k-pages-2026-12-08.json).

`runNativeJob()` boots a fresh VM for one command and returns its exit status, stdout and stderr as separate byte streams, and a receipt:

```js
import { loadNodeRemote } from "@fabric/client/node";

const machine = await loadNodeRemote(new URL("./dist/node/mf-manifest.json", import.meta.url), "machine");
const availability = await machine.probeNativeJob();
if (!availability.available) throw new Error(availability.reason);

const result = await machine.runNativeJob("sh", ["-c", "printf out; printf err >&2; exit 7"]);
console.log(result.exitCode, result.stdout.toString(), result.stderr.toString());   // 7 out err
```

Options: `input`, `env`, `cwd`, `user`, `cpus`, `memoryMiB`, `signal`, `timeoutMs`, `maxOutputBytes`, `onStdout`, `onStderr`, `mounts: [{ host, guest, readOnly }]`, `disks: [{ host, serial, readOnly }]` and `root`. `maxOutputBytes` defaults to 8 MiB per stream, and the result flags a truncated stream. `timeoutMs` defaults to 60 s, which `fabric run` raises to one hour. The result's `observed` holds the online CPUs and `MemTotal` the guest's own agent read.

The native image uses Linux 6.12 from a pinned kernel.org tarball and BusyBox.
Loopback is the native guest's only network interface. Processes in the same guest can
reach each other, but they cannot reach the internet.
Build dependencies into the image before you submit a job. Enrolling a provider connects Fabric
to that provider and leaves the guest's network unchanged.

The guest mounts cgroup v2 at `/sys/fs/cgroup`. Its init process reaps orphaned processes.
A missing command exits 127.

A job can run in your own root filesystem in place of BusyBox. `prepareRoot()` from `@fabric/guest/root-image` turns an uncompressed tar into a read-only image and caches it, and `runNativeJob()` takes the result as `root`:

```js
import { prepareRoot } from "@fabric/guest/root-image";
import { runNativeJob } from "@fabric/guest/native-job";

await using root = await prepareRoot("/data/project.tar", { cacheDir: "/data/roots" });   // { image, sha256, cache: "hit" | "miss", buildMs? }
const result = await runNativeJob("pnpm", ["-r", "test"], { root, cpus: 20, memoryMiB: 49152, user: 1000, cwd: "/work",
  env: { CI: "1" }, timeoutMs: 1_800_000, maxOutputBytes: 0, onStdout: chunk => process.stdout.write(chunk) });
```

Keep the returned root alive until every job or transfer using it has finished; `await using` releases its private image link when the scope ends. Each preparation owns a separate link to the cached image, so one consumer's cleanup cannot remove another's image. The cache filesystem must support hard links. A later build cleans up pins left by dead processes. If an old process ID has been reused, cleanup conservatively keeps that pin until the replacement process exits.

The image is built inside a native guest with the image's own BusyBox, so the host needs no filesystem tools and no root: one pass over the archive on the host takes its SHA-256 and the owner of each symbolic link, then the guest formats a sparse file as ext2 and unpacks the tar into it. Owners, modes, hard links, symbolic links and their owners, device nodes, FIFOs and setuid bits are kept. Extended attributes are not, so file capabilities are lost, and an archive with a pax `size`, `uid` or `gid` record (a file over 8 GiB or an ID over 2,097,151) is refused. The guest mounts the image read-only, puts a tmpfs overlay on top and makes that its root before the command starts. `disks` attaches any other raw image as a virtio-blk device that the guest finds by its serial under `/sys/block`. A KVM guest returns memory it has freed to its host while it keeps running, and admission still counts the RAM the job declared. On one Apple Silicon Mac with one CPU it took about 190 ms to boot and under 2 ms to run `true`. That does not show build or storage performance. Linux ARM64 KVM job execution is measured in the fleet records above. `test/native-job.test.mjs`, including the 9p host-directory share in both directions, passed on a GX10 with KVM at `a166331`. Built with `scripts/build-native-vm-image.sh x86_64`, the x86-64 image passed the same tests and the full suite on a 96-vCPU x86-64 Ubuntu 24.04 VM with KVM at `df7e242`. There a one-vCPU guest boots in about 0.5 s and a 64-vCPU guest in about 1 s, against about 0.1 s on the GX10.

On that same VM, [24 digest-checked native-VM jobs](demos/cluster/results/x86-kvm-loopback-fleet-2026-12-07.json) took a median 5.10 s on one enrolled provider and 5.17 s on two colocated providers (five rounds per arm). A [separate run with manual enrollment](demos/cluster/results/fleet-2026-12-07T20-06-13.696Z-987c4487-2daf-43d3-9b4f-3f8098691129.json) measured 3.65 s and 2.53 s respectively. Both trials used nested KVM and loopback on the same machine. They verify native execution, not repeatable speedup or scaling across physical hosts.

`runLinuxImage({ kernel, root, append, memoryMiB, readyText, signal })` boots your own kernel with a root disk or an `initrd` until a marker appears on the console. It needs a host-architecture Linux kernel with virtio console and block drivers, and a disk whose `/init` prints the marker.

### Bring a CPU online and restore a snapshot

Build the CPU-online kernel with `scripts/build-kernel.sh --cpu-online`. This boots two declared CPUs with one online, writes a file, saves and restores the guest, and brings the second CPU online:

```js
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadNodeRemote } from "@fabric/client/node";

const manifest = new URL("./dist/node/mf-manifest.json", import.meta.url);
const machine = await loadNodeRemote(manifest, "machine");
const kernel = await readFile("build/unkernel-cpu-online.wasm");
let vm = await machine.boot(kernel, { cpus: 2, onlineCpus: 1, memoryMiB: 256 });
try {
  const written = await vm.exec("sh", ["-ec", "echo restored >/tmp/proof"]);
  assert.equal(written.exitCode, 0, written.stderr);
  const snapshot = machine.encodeSnapshot(await vm.snapshot({ stop: true }));
  vm = await machine.boot(kernel, { restore: machine.decodeSnapshot(snapshot) });
  const result = await vm.exec("cat", ["/tmp/proof"]);
  assert.equal(result.stdout.trim(), "restored");
  assert.equal((await vm.onlineCpu(1)).onlineCpus, 2);
  console.log(result.stdout.trim(), "with both CPUs online");
} finally {
  await vm.stop();
}
```

Declare all CPUs at boot. Guest RAM is fixed for the guest's life. Restore with the same kernel and compatible disks, mounts and devices.

### Large guests

The Node remote selects the memory64 kernel above 4 GiB and banked Wasm memory above 16 GiB. `run("grep", ["MemTotal", "/proc/meminfo"], { cpus: 2, memoryMiB: 18432 })` boots a sparse 18 GiB guest and reports more than 16 GiB. It needs a host with that much address space. It does not fill or measure the RAM. [Memory measurements and limits](demos/cluster/BENCHMARKS.md#guest-ram-beyond-4-gib)

### Files, shared memory and other exposes

- `node scripts/filesystem-smoke.mjs` serves a temporary directory over HTTP, mounts it in Node and Chromium guests through the `./filesystem` expose, and checks the writes from a native shell on one machine. [Filesystem provider setup](demos/fabric/workspace-shell.md#share-files-with-browser-and-node-guests)
- `npm run demo:shared-memory` maps the same POSIX shared-memory object into host Python and Node processes. It requires Python 3 and a Node build with `--experimental-ffi` (tested with Node 26). [Host example](demos/shared-memory/python_owner.py)
- To try sharing a page between **two Linux guests**, run the following from an installed checkout with Docker. The example first verifies that a private page stays isolated, then checks that both guests see the same writes through the shared page. [Guest example](demos/shared-memory/separate-guests.mjs)

  ```sh
  docker run --rm --platform linux/arm64 -v "$PWD:/work:ro" -w /work node:26.13.1-bookworm \
    node --experimental-wasm-memory-control demos/shared-memory/separate-guests.mjs
  ```

- Publishers can add a startup module or snapshot as separate exposes. [Python and Node services](demos/services/README.md) · [Omarchy guest](demos/omarchy/README.md)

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

The client and guest do not depend on each other or on the provider. The provider can import the guest. `npm run build` type-checks and emits declarations with TypeScript, emits package JavaScript and bundles the CLI with Rslib, bundles the remotes and browser app into `dist/` with Rsbuild, then builds native helpers and the Linux ARM64 span agent. The span agent build needs Go or Docker on Linux. `npm run typecheck`, `npm run build:packages`, `npm run build:federation` and `npm run build:native` run one step each. `npm test` rebuilds the package JavaScript, declarations and CLI bundle. When a federation build exists, it refreshes the build if inputs changed, then rebuilds its native helpers. Direct tests that need the federation build refuse stale output. A checkout and an installed package run the same CLI bundle. In a checkout, `npm run build:cli` builds and links that command without building guest assets. `npm test` builds the command it exercises and uses package exports directly from source. The default kernel build produces `build/unkernel.wasm` and `build/unkernel-memory64.wasm`. Set `UNKERNEL_KERNEL_FILE` to bundle another compatible kernel.

## Test

Install the Playwright Chromium version for this checkout if it is missing. The networking checks use loopback providers.

```sh
npm test
npm run test:demos
npm run gate
```

`npm run test:demos` runs hello, fleet, workspace, share, browser, consumer and application. `npm run test:application` runs the application lifecycle and transport checks plus its real Federation demo without a kernel build. The guest services smoke uses separate guest runtime archives.

`npm test` runs the Node suite with Node's test runner and the Federation and Chromium projects with Rstest. When the Wasm kernel is present, Rstest builds and serves the remotes in a temporary directory. A checkout without a kernel still runs the Node tests and prints the reason it skips remote execution.

Select files, directories or quoted globs for a focused run. `--project` selects `node`, `federation` or `browser`, and `--test-name-pattern` filters test names in either runner. Unmatched paths and unsupported options fail before any suite starts.

```sh
npm test -- packages/application/test/contract.test.ts
npm test -- 'packages/contract/test/*.test.ts' --test-name-pattern 'parses|rejects'
npm test -- --project federation test/rstest/federation/release-gate.test.mjs
```

After a current build, `node scripts/test.mjs` accepts the same selectors without rerunning npm's preparation steps. With no selectors, `npm test` keeps the complete Node and Rstest gate.

`npm run gate` starts with a clean build of the packages, CLI and remotes. It then runs the tests, demo smokes, portable filesystem smoke and native VM checks. Supply the subtree kernels in `build/` and the host's native VM image before running the gate. On a host without Chromium, the gate runs the Node portion of the portable filesystem and consumer smokes and reports the skipped browser checks.


## What was removed and why

- **One Wasm guest spanning machines.** The same-kernel five-library build took 9.569 s on one host and a median 27.752 s across two. These are fixed workload timings. [Matched build and hash records](demos/cluster/results/native-wire-40-core-general.json)
- **Live admission and multi-host provider negotiation.** Late admission demonstrated that a reserved CPU could come online. The experiment measured functional admission on fixed guest RAM. [Late admission](demos/cluster/results/physical-pool-late-join.json) · [Nine-member local socket boot](demos/cluster/results/flat-nine-local.json)
- **One native Linux guest across two hosts.** Unpinned hashing took 20.39 s across two machines and 0.07 s on one, on a coarse clock for this guest command. [Native hash record](demos/cluster/results/native-kvm-unpinned-hash.json)
- **Region lending.** The codec and transfer checks proved byte integrity for borrowed pages. They did not run an application that needed lending. [Metal codec and transfer evidence](demos/cluster/results/metal-codec.csv)
- **Learned wake-up placement and speculative page ownership.** Active placement slowed the matched cold build and some other workloads. Speculative ownership helped some Cargo arms but hurt readers and sort. [Placement comparison](demos/cluster/results/placement-shadow-40-core-general.json) · [Ownership audit](demos/cluster/results/ownership-cost-audit-40-core-balanced.json)
- **GPU page codecs and GPU ownership training.** CPU LZ4 encoded individual pages faster than either GPU path. CPU training and prediction also won at every tested size on the measured browser adapter. [GPU codec trials](demos/cluster/results/cuda-codecs.csv) · [Metal trials](demos/cluster/results/metal-codec.csv) · [Browser model timings](demos/cluster/BENCHMARKS.md#historical-browser-ownership-model)
- **Adaptive page holds and learned successor prediction.** The measured adaptive holds lacked a repeatable win over fixed holds. The learned predictor lost throughput when successors changed. [Hold trials](demos/cluster/results/page-hold.csv) · [Successor trials](demos/cluster/results/context-summary.csv)
- **Distributed scheduler, wire and layout variants.** Some helped a specific path, but faster transfer did not make split work comparably fast. The tested in-place receive and alignment changes slowed key controls. [Wire trials](demos/cluster/results/native-wire-40-core-general.json) · [Alignment trials](demos/cluster/results/kernel-alignment-40-core-general.json)
- **Nested KVM pilot and obsolete measurement runners.** Neither inner guest reached readiness in the pilot. The old harnesses and orphan scripts were retired while their records stayed available. [Nested KVM trial](demos/cluster/results/giantvm-nested-kvm.json) · [Old harness results](demos/cluster/results/guest.csv)
- **One guest across three hosts, and pinning process trees to a host.** Six emulated vCPUs on an Acer and two GX10s booted as one Linux with one boot ID and a shared heap. Twelve integer jobs took 5.30–5.34 s on the Acer's two CPUs, 3.92–4.26 s with one GX10 added and 5.06–6.19 s on all three. On two GX10s, pinning each process tree to one host cut page traffic by about a quarter and left times within the spread. With work running on both GX10s, a foreground task on the Acer woke up to 195 ms late (p99) in the shared guest and 1.1 ms late with one guest per host, and the same work took 22.5 s against 6.9 s. [Foreground latency](demos/cluster/results/acer-guest-responsiveness-2026-12-08.json) · [Three-host capacity](demos/cluster/results/acer-shared-guest-capacity-2026-12-08.json) · [Two-host placement](demos/cluster/results/shared-guest-locality-2026-12-08.json) · [Functional checks](demos/cluster/results/three-host-coherent.json)
- **Thread migration between kernels (Popcorn Linux).** With one ARM64 KVM guest per host, a process on the Acer sent a thread to each GX10 and got both back with verified results. Three workers took 221 ms on one kernel and 269 ms across three with private memory, and 220 ms against 1,661 ms when they shared one counter (medians of five). The first touch of a remote page took 0.6 ms over QEMU UDP on a direct cable, against 48 ns locally. A program has to call the migration library, so an unmodified compiler or Node process does not migrate, and the 5.2 kernel runs on these machines only as a guest. [ARM64 record](demos/cluster/results/popcorn-arm64-kvm-2026-12-08.json) · [x86-64 record](demos/cluster/results/popcorn-kvm-round-trip-2026-12-08.json) · [Archived lab](https://github.com/ScriptedAlchemy/unkernel-runner-lab/tree/5af1a2d6418c848e565f7f38fb354834a96ff0b2/lab/popcorn)
- **Pager read-ahead feedback and Linux memory tiering.** The feedback switch engaged and every arm took 2.41–2.62 s. Tiering promoted and demoted pages inside one x86-64 KVM guest whose tiers were both host RAM. [Pager ablation](demos/cluster/results/hotbox-pager-ablation.json) · [Tiering probe](demos/cluster/results/tpp-numa-tiering.json)
- **RDMA transport probes outside a guest.** An NCCL all-reduce on the three GPUs and a UCX file transfer between CPU processes both passed on the direct links. Neither ran a guest or changed a Fabric path.
- **The page-grant kernel.** A one-CPU kernel asked a host callback before mapping each guest page. It was the hook for per-page ownership, and nothing else used it.

**Decision.** One kernel per guest, one guest per host, and one fabric across hosts. Work that needs more than one machine is split into guests, and `fabric batch`, `fabric run --preset fleet` and `fabric shell` place them. Delete the quarantined lab and the pager. No preset moves a running guest: local, fleet, workspace, and portable each start a job where it runs, and a lost fleet job is not replayed. On this Mac, two Node processes paused a one-vCPU guest after 12 of 24 hashes, copied the snapshot, and restored it in a second process. All fifteen runs, five each at 256 MiB, 2048 MiB, and 8192 MiB, printed `0c217a40e0e665631783b7aea71dd179ac7e6ac70508e7abc71ec0add9444012`, the same digest as an uninterrupted run. Median time from the snapshot call to that digest was 655 ms, 743 ms, and 1122 ms. Encoded snapshots were about 18 MiB, 45 MiB, and 154 MiB because zero pages are left out. This is a local-process result on one Mac13,2, not a move between machines and not the cost of a guest whose RAM is full. The lab pair is split across hosts at boot and cannot pause a running guest onto another machine without new work. [Checkpoint motion](demos/cluster/results/local-2026-12-06T05-11-44.139Z-e2f4c873-7ea9-4e52-b50c-aac1e058bba0.json) The same motion between two GX10 hosts is in the benchmark table above.

The [benchmark notes](demos/cluster/BENCHMARKS.md) keep historical measurements and their limits.

