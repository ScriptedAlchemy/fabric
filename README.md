# Fabric

**Run Linux builds and tests on your own machines from one terminal.** Fabric runs a project command locally by default. Choose a machine by name or use a Span to spread eligible child processes across several machines. Each machine runs its own Linux guest.

[First run](#first-run) · [Add a second machine](#add-a-second-machine) · [Files, placement and network](#files-placement-and-network) · [Run a project](#run-a-project) · [Everyday development](#everyday-development) · [A shell on two machines](#a-shell-on-two-machines) · [A day with Fabric](docs/day-to-day.md) · [Module Federation](docs/module-federation.md) · [How it works](#how-it-works) · [Numbers](#numbers) · [Install](#install) · [All docs](docs/README.md)

## First run

On macOS or Linux with Node.js 24.20 or newer, install the verified portable preview in one command.

```sh
npm install -g --ignore-scripts "https://pkg.pr.new/ScriptedAlchemy/fabric/@fabric/cli@1b7e5cf2c27a5f4cd385329b937b2841bd7f86fa"
```

Check the installation and run Linux without sharing any files.

```sh
fabric doctor
fabric run --preset portable --no-project -- uname -sm
fabric explain last
```

The Wasm guest prints `Linux aarch64`. No enrollment is required. `logs` and `explain` show the saved output and where the job ran.

The pinned preview predates this checkout's [four optional platform packages](RELEASING.md#what-runs-from-an-installed-package). That change is unpublished. A full preview installs the matching package automatically, with no compilation. Docker images and custom roots require [native VM support](docs/setup.md#enable-native-project-images).

In a project directory, preview the guest's access, then run a command. The second command gives the guest write access to the current directory at `/workspace`.

```sh
fabric run --dry-run ls -a
fabric run ls -a
```

With a signed full preview, start a provider and open a Linux shell in the same directory.

```sh
fabric init --name alpha
fabric dev
```

`init` makes this machine the first member of your fabric and starts its provider as a user service. [`fabric dev`](docs/environments.md#a-day-in-one-repository) opens a shell that sees and writes the same files. Press `Ctrl-]` to detach and run `fabric dev` again to reattach. In a linked worktree, `fabric dev` works in a [private Git import](docs/environments.md#work-in-a-checkout) instead. A project with one recognized lockfile, such as `package-lock.json`, gets a [matching image](docs/environments.md#choose-a-development-image), which needs Docker and a native VM. Run [checks beside the open shell](docs/environments.md#run-checks-while-a-shell-is-open) from a second terminal.

## Add a second machine

If alpha is already running, continue in another terminal. Otherwise choose how to start it.

- Run `fabric up --name alpha` to use this terminal as the provider. Leave it open.
- With a signed full preview, run `fabric init --name alpha` for a per-user service. Fabric [sets up the service runtime](docs/setup.md#managed-installation) automatically. The pinned portable example above supports the foreground path.

In another terminal on alpha, use an SSH alias for `beta` that connects without a prompt.

```sh
fabric add beta --name beta
fabric status
fabric run --on beta --no-project uname -sm
```

If beta needs Fabric, `add` installs alpha's release. It enrolls beta and starts its service. `status` lists both machines and their CPUs. The last command prints `Linux` and the guest architecture on beta.

Keep one fabric for all your machines. Run `fabric add` from alpha for each new machine instead of starting another seed. Every checkout, worktree and terminal on a machine uses the same Fabric home, `~/.fabric`, so leave `FABRIC_HOME` unset. A [second home](docs/operators/fleet-jobs.md#use-providers-from-another-enrollment) adds only the provider IDs you list for it.

Docker project images need [native VM support](docs/setup.md#enable-native-project-images) on each host. The [setup guide](docs/setup.md) covers LAN discovery, invite files and resuming an interrupted setup.

```mermaid
flowchart LR
  you["Your terminal on alpha<br/>fabric span -- sh check.sh"] --> a
  subgraph alpha["Machine alpha"]
    a["Linux guest, 20 vCPUs<br/>check.sh, T3 Code tests"]
  end
  subgraph beta["Machine beta"]
    b["Linux guest, 20 vCPUs<br/>Rspack build"]
  end
  a -- "starts a process" --> b
  b -- "output and exit status" --> a
  src[("Source on alpha<br/>mounted in both guests")]
  src --- a
  src --- b
```

## Files, placement and network

Fabric keeps work on this machine, isolated from the network, until you ask for more.

- **Placement is opt-in.** `fabric run` and `fabric dev` use this machine. A command goes elsewhere only with `--on NAME`, `--requires TERMS`, `--preset fleet`, `--distributed`, `--span` or `--auto`. `fabric dev` takes `--fleet`, `--span` or `--on`. The `placement` setting in `fabric.ts` applies only with `--placement project`. [Choose a machine](docs/placement.md)
- **A guest sees one directory.** It gets the project directory at `/workspace`, and a linked worktree's Git directories read-only. It sees no other host path unless you add `--mount`. `--dry-run` lists every mount. A host command in a provider's own worktree, with `fabric shell` or `fabric on ... --workspace NAME`, needs that provider to [approve you](docs/operators/workspace-shell.md#approve-the-caller).
- **Native or portable.** `fabric doctor` reports `native-vm` when this machine can boot a KVM or Apple Virtualization guest. The default `local` preset uses it and falls back to the Wasm guest for stock commands. `--preset portable` always uses Wasm. Docker images, `--root` archives and guests above 2,048 MiB need a native VM.
- **Networking is explicit.** Guests see only loopback. `--network direct` requests outbound access, and the provider must opt in with `--allow-guest-network` on `fabric up`, `fabric join` or `fabric service install`. `fabric status` then prints `direct network approved`. `--auto` cannot use direct networking. [Choose a toolchain and network](docs/project-commands.md#choose-a-toolchain-and-network)
- **ARM64 and x86-64 machines can share a fabric.** Each provider advertises its native guest architecture. Send a one-shot job to either with `fabric on arm -- COMMAND` or `fabric on x64 -- COMMAND`. `--platform` picks an image's platform, and a `--root` archive picks its own from its programs. `fabric dev`, other environments and native Span members need ARM64 providers today. On an x86-64 provider, an environment without an image runs in the Wasm guest.

Pick how the guest gets your project files by where you want its writes.

| Files | Used by | Writes |
| --- | --- | --- |
| The live directory | `fabric run` on this machine, `fabric dev`, `--distributed` and `--live` | Land in your checkout |
| A private copy of what Git shows | One fleet guest, from `--on`, `--requires`, `--preset fleet` or an automatic fleet choice | Disappear at exit. `--output PATH` keeps named files under `artifacts/JOB` in your Fabric home. |
| None | `--no-project`, and `fabric on` without `--project` | Disappear at exit |

[Copied and live project files](docs/project-commands.md#copied-and-live-project-files)

## Run a project

Use `--dry-run` to check access before sharing files. **With the pinned portable preview, `fabric run --on beta` mounts your checkout read-write.**

In this checkout, a single fleet guest gets a [private copy](docs/project-commands.md#copied-and-live-project-files) at `/workspace`. Its changes disappear at exit. Use `--output PATH` to save a file after success or `--live` to edit your checkout. With `--distributed`, both guests can write to the live checkout.

```sh
fabric run --dry-run --on beta ls -a
fabric run --on beta ls -a
fabric run --distributed sh -ec 'pwd; FABRIC_SPAN=remote /bin/ls -a </dev/null'
fabric ps
fabric dashboard
```

The second command lists the project on beta. The third starts a shell on the Span origin and asks the other guest to list the same files. Replace the shell command with `sh check.sh` to run your own script.

Use `--local` to stay on this machine, `--no-project` to omit the directory, or `--auto` to choose from observed runs. `fabric run npm test` selects a Node image and needs Docker, a native guest and dependencies prepared for Linux. A [trusted host shell](docs/operators/workspace-shell.md) needs separate approval.

[Jobs and cleanup](docs/project-commands.md) · [Persistent environments](docs/environments.md) · [TypeScript and coding agents](docs/sdk.md) · [Module Federation](docs/module-federation.md) · [The dashboard](docs/federated-control.md)

## Everyday development

Pick the row that matches the task. Each command runs from your project directory after [enrollment](docs/setup.md), and the last column says where the guest's writes end up.

| To | Run | Writes go to |
| --- | --- | --- |
| Run one command against this checkout | `fabric run npm test` | Your checkout, live at `/workspace` |
| Keep a Linux shell open in this checkout | `fabric dev`. `Ctrl-]` detaches and `fabric dev` reattaches. | Your checkout, or a private import for a linked worktree. |
| Work on a PR without touching your checkout | `fabric env create pr-a --git . --base origin/main --fleet --image node:24-bookworm` | A private copy under your Fabric home. Fetch commits back with `git fetch`. |
| Test while that shell stays open | `fabric env check NAME -- sh check.sh`, with the name from `fabric env list` | A throwaway layer on the check's guest, gone when it exits |
| Check that a test read the inputs you meant | `fabric env check NAME --base origin/main --expect package-lock.json=SHA256 -- npm test` | A throwaway layer. A changed input fails the check as stale. |
| Build from a copy taken before the command starts and keep its result | `fabric env check NAME --frozen --output dist/index.html -- npm run build` | A private copy. Declared outputs go to `artifacts/JOB` in your Fabric home. |
| Open a guest dev server in your browser | `fabric dev --forward auto`, then open the printed URL | The environment workspace |
| Start a long job and close the terminal | `id=$(fabric submit --preset fleet sh check.sh)`, then `fabric wait "$id"` | A private copy that disappears at exit |
| Run in an ARM64 guest on a Linux host | `fabric on arm host=linux -- uname -sm` | This command mounts no project files |
| Use macOS tools | `fabric on macos --workspace app -- xcodebuild -version` | The provider's approved worktree |
| Use a Linux provider's GPU | `fabric on cuda --workspace train --image train:local -- python3 train.py` | The provider's approved worktree, mounted in its local Docker image |
| Send GPU work from a `fabric dev` shell | `fabric dev --allow-dispatch --allow-cuda train --cuda-image sha256:DIGEST`, then `fabric on cuda -- python3 train.py` in the shell | The provider's approved worktree |
| Spread one script's heavy jobs over machines | `fabric run --distributed sh check.sh` | Your checkout |
| Run each build in its own copy | `fabric groups plan.json --image IMAGE --workspace . --out out` | `out`, only after every group succeeds |

Keep repository settings and federated tasks in one `fabric.ts`. Fabric reads the optional `project` export without executing the module.

```ts
export const project = { cpus: 2, placement: "fleet" };
```

`fabric run npm test` requests two CPUs locally. Use `fabric run --placement project npm test` to let the fleet choose a provider. The same file can export `task` and `run` for a [published command](docs/remote-tasks.md) with its own requirements.

Live development and independent checks take no automatic workspace snapshots. Each active native VM reserves an 8 GiB work disk on its provider by default. Files in guest scratch disappear when it stops.

Fabric never replays a command with an uncertain outcome. Check its effects before you run it again.

Use `--idle-timeout 10m` to release an idle environment. `fabric quiet 30m` makes a provider decline new work while its running jobs finish. `fabric clean --dry-run` lists the caches and abandoned scratch it can reclaim.

- [Environments](docs/environments.md) covers live and private workspaces, checks, stop, resume and removal.
- [Project commands](docs/project-commands.md) covers `submit`, `wait`, `logs`, `cancel` and disk cleanup.
- [Choose a machine](docs/placement.md) covers requirement terms, what to do when nothing matches, host workspaces and CUDA.

## Share a tool through Module Federation

Declare the command, its inputs and its machine requirements in [`fabric.ts`](docs/remote-tasks.md). The same file can hold [`project` defaults](#everyday-development). Add `--publish-task ./fabric.ts` to provider startup. Fabric bundles the remote outside the repository.

Review the release before trusting its pin. The task runs JavaScript with your permissions. On a paired machine, set `FABRIC_PIN` to the printed pin to inspect the task, call it or expose it as an MCP tool.

```sh
fabric tasks
fabric call repo.greet -- Zack
fabric agent --pin "$FABRIC_PIN"
```

For TypeScript, run `fabric bindgen --pin "$FABRIC_PIN"` and import `createFabric` from `./fabric.generated.ts`. Your editor can complete provider and workspace names, task arguments and service methods. [Generate bindings and check for drift](docs/sdk.md#generate-typed-names-and-tasks)

A repo can publish its test-selection rules once. Your editor, CI runner and agents can load the same approved version on demand without installing the repo's tooling in each project. You still choose where the tests run.

Try these examples from a [built checkout](docs/reference.md#build-from-source). Each starts two temporary providers on this computer.

| Try | What to look for |
| --- | --- |
| [`node demos/consumer/tasks.mjs`](docs/remote-tasks.md#try-it-on-one-machine) | A peer supplies an artifact verifier. A guest checks a file and detects a later edit. Add `--wasm` for portable Rspack. |
| [`node demos/consumer/checks.mjs`](docs/operators/federated-checks.md) | One changed script selects one Linux check. A shared change selects two. Each guest receives only its script. |
| [`node demos/consumer/peer.mjs`](docs/module-federation.md#keep-state-locally-or-on-a-provider) | A runtime plugin routes a module request. The consumer keeps one counter locally and calls a separate counter on the publisher. |

See [how to publish a release and hook into module loading](docs/module-federation.md).

## A shell on two machines

With two [enrolled machines](docs/setup.md) ready, check how many CPUs a program sees. This example requests two vCPUs and 512 MiB per guest. It does not share your project.

```sh
fabric run --distributed --no-project --cpus 2 --memory-mib 512 nproc
fabric ps
```

Copy the job ID for `nproc` from `fabric ps`. Replace `JOB` with that ID:

```sh
fabric explain JOB
```

`nproc` prints `2` because a program sees only its own guest. With two providers, `explain` reports four online vCPUs but only one provider ran a process. `nproc` starts no children. A `make -j"$(nproc)"` or a test runner's default worker count sizes itself for one guest.

For a shell, add `--stdin` and run `sh`. A shell needs less than a build, so this span asks for 4 vCPUs and 4,096 MiB in each guest and boots the stock guest, with no image or share:

```sh
fabric span --provider alpha --provider beta --cpus 4 --memory-mib 4096 --stdin -- sh
```

The shell runs in the guest on alpha and prints no prompt. Type these lines, then press Ctrl-D to end the shell and the span:

```sh
nproc
cat /proc/sys/kernel/random/boot_id
FABRIC_SPAN=remote /bin/busybox cat /proc/sys/kernel/random/boot_id </dev/null
```

On two GX10s at `cd324051`, the shell printed:

```text
4
4b85738d-a7a5-4df0-acd2-08d9e91e4d25
a07515ab-ffc8-487c-8b74-f268e41eec35
```

`FABRIC_SPAN=remote` sends the last command to beta, so it prints a different boot ID. Without that setting, this command stays on alpha while it has a free vCPU. Span places a program only when it starts with `exec`, and the stock guest's shell can run `cat` without one, so the line names `/bin/busybox`. `</dev/null` lets Span move it, because a program that holds the shell's input stays beside the shell. [A shell in a span](docs/span.md#a-shell-in-a-span)

## A working day on two machines

A span places a program when it starts, and the program stays there with its threads and the workers it shares pipes with. Two heavy jobs can go to two machines. One multithreaded build cannot. [A day with Fabric](docs/day-to-day.md) runs a pre-push `check.sh` that builds [Rspack](https://github.com/web-infra-dev/rspack) and tests [T3 Code](https://github.com/pingdotgg/t3code) at the same time:

```sh
fabric span --provider alpha --provider beta --image dev:tools --mount src:/work --mount build-out:/scratch/build --mount test-tmp:/scratch/tests \
  --cwd /work --cpus 20 --memory-mib 16384 --deadline 15m --record check.jsonl -- sh check.sh
```

- The script starts the build and the tests as two background jobs and marks each `FABRIC_SPAN_COST=cpu:10m`. Span sends a declared job to the guest with fewer declared jobs per vCPU, so while both jobs run, each has a guest of its own. Neither names a machine.
- Cargo's `rustc` workers stay with the build, and the test runner's workers stay with the tests. The tests set `FABRIC_SPAN=local`, because SQLite in WAL mode needs every connection in one guest.
- Each job writes to its own shared directory on disk.
- In a run at `69e09202` with 16,384 MiB per guest, the tests ran on alpha, the build ran on beta and all 1,576 tests passed. Which job lands where can change from run to run.

The guide has the image, the three shares, `check.sh` in full, the placement record and the limits found on these projects.

## Three ways to split work

| Mode | You write | Fabric runs | Use it for |
| --- | --- | --- | --- |
| **Span**, `fabric span` | One command or script | One guest per machine. Each program the command starts runs in one of them, and all share your files. | A script that starts several heavy jobs |
| **Batch**, `fabric batch` | A file with one command per line | One fresh guest per line, on a machine with room | Many small independent jobs |
| **Groups**, `fabric groups` | A plan with one command per group | One guest per group, each with a private copy of your checkout | Builds that write the same paths |

`fabric run --preset` chooses where a single guest runs. Use `--distributed` for a Span.

- `local`, the default, boots a native VM on this machine, or the Wasm guest for a stock command when `fabric doctor` reports that `native-vm` is unavailable.
- `fleet` uses an enrolled provider with room, which can be this machine.
- `portable` always boots the Wasm guest on this machine.

[All presets](docs/reference.md#four-presets)

## What you can do with it

- **Build and test on two machines at once.** Run your pre-push script in a span. While its declared heavy jobs run at the same time, Span spreads them over the machines. [A day with Fabric](docs/day-to-day.md)
- **Run one command in a clean Linux guest.** `fabric run --image IMAGE --mount .:/work --cwd /work -- COMMAND` boots a VM from your Docker image with your checkout live at `/work`. [Images and roots](docs/operators/images-and-roots.md)
- **Build a reusable image from a script instead of a Dockerfile.** `fabric image build recipe.mjs --out tools.tar` then `fabric run --root tools.tar`. [Build a root image with a script](docs/image-build.md)
- **Run independent jobs where there is room.** `fabric run --preset fleet` and `fabric batch jobs.txt` put each job in a fresh guest on a machine with room. [Fleet jobs](docs/operators/fleet-jobs.md)
- **Build or test one checkout several ways without collisions.** `fabric groups plan.json --image IMAGE --workspace DIR --out NEW_DIR` gives each group a private copy and publishes the outputs only when all succeed. [Groups](docs/operators/groups.md)
- **Drive worktrees on several machines from one shell.** `fabric shell` runs each line as a host process on the machine that owns the worktree, with that machine's user and network. [Workspace shell](docs/operators/workspace-shell.md)
- **Give guests a directory, or a fixed snapshot of one.** `fabric share ~/src --as src`, or add `--snapshot`. [Shares and snapshots](docs/operators/share-and-snapshots.md)
- **Run Linux in a browser tab.** `fabric open`. [Browser guest](docs/operators/browser.md)
- **Call Linux from Node or a Module Federation host.** [Node and Module Federation](docs/operators/node-and-federation.md)
- **Request an iOS build from Linux.** Grant a VM or Span command one function on a Mac. [Host functions](docs/host-calls.md)
- **Keep service state across calls.** [Application services](docs/operators/application-services.md)
- **Enroll two machines and check where a job runs.** `fabric up`, `fabric join` and `fabric ls`. [Providers](docs/operators/providers.md)

## How it works

| Word | Means |
| --- | --- |
| Provider | The Fabric process on one machine. `fabric up` starts the first one, and `fabric join` adds a machine. |
| Guest | A Linux VM that a provider boots for a job, with KVM or Apple Virtualization, or a Wasm guest where neither is available. It has only loopback networking by default; direct networking is opt-in. A native guest writes to its own work disk. |
| Span | One guest on each machine, joined for one command. Span places each process on a guest at `exec`. It stays there until it exits. |
| Export | A directory one machine shares with `fabric share`. Every guest that mounts it sees the same files. `--ttl` gives each job 10 minutes by default to bind its mount after grant issuance. |
| Receipt | A JSON line that names the machines, the guests and what ran where. Guest receipts include the requested `network`. `fabric run` and `fabric span` write it to `--report-fd` and job history, `fabric inspect JOB --json` prints it, and `fabric batch` prints one for each job with its results. Without `--report-fd`, a run ends with one exit line on stderr. |

Guests in a Span share files. Each guest has its own memory. [How Span places processes](docs/span.md)

## Numbers

Each row compares the same work on one machine and on two. The machines are 20-core ARM64 hosts. Some rows gave each guest part of a machine, so read the notes under the table before you compare rows. The Rspack row shows both runs per setup, and the other rows show medians.

| Work | Mode | One machine | Two machines | Runs per setup |
| --- | --- | ---: | ---: | ---: |
| [One shell starts 80 workers that each hash 1 GiB](demos/cluster/BENCHMARKS.md#automatic-span-placement-on-one-to-three-machines) | Span | 92.43 s | 46.71 s | 6 |
| [An Rspack build beside 1,576 T3 Code tests](docs/day-to-day.md#the-numbers-first) | Span | 286 s and 298 s | 243 s and 279 s | 2 |
| [24 hash jobs from one batch file](docs/reference.md#one-machine-versus-two) | Batch | 15.81 s | 8.61 s | 2 |
| [Eight CI tasks with gzip and pigz each split in two](docs/reference.md#one-machine-versus-two) | Groups | 33.73 s | 22.80 s | 5 |
| [Eight CI jobs with separate, unsplit gzip and pigz](demos/cluster/BENCHMARKS.md#paired-groups-workload-on-two-gb10-hosts) | Groups | 27.16 s | 27.34 s | 5 |

- The 80-worker row put one guest with 5 vCPUs and 1 GiB on each compute host. One machine means 5 vCPUs on a GX10, and two machines means 10 vCPUs on a GX10 and a GN100. The same Mac Studio exported the workspace in both setups, and each worker carried `FABRIC_SPAN_COST=cpu:5s`. The time runs from guest readiness to the result. It was measured at `eeec94b5` under changing load.
- The Rspack row uses the four runs on two GX10s, with 20 vCPUs in each guest. A fifth run used a loaded Acer GN100 as the second machine, took 344 s and is [listed on its own](docs/day-to-day.md#the-numbers-first). All five ran at `62d8fbe2`. That `check.sh` forced the build onto the second machine with `FABRIC_SPAN=remote` and kept cargo's output and the tests' temporary files in guest memory. The time covers the CLI process. Other tenants ran on both GX10s.
- The Batch row ran at `95ec4e6`, when each provider ran one guest at a time. It compares one guest slot on a GX10 with one slot on each of two GX10s. The time covers the `fabric batch` process. The GX10s had one-minute loads between 0.9 and 1.89 when these runs started.
- Both Groups rows ran on a GX10 and an Acer GN100, both shared with other work, and time CLI launch through output verification. The split row cuts gzip and pigz into two jobs each, which makes ten jobs from eight tasks. The unsplit row keeps each compressor in one job. Its longest job stayed on one machine, and its five pairs showed no consistent gain. The unsplit record keeps CPU time per job. It reports host assignments and output hashes for the experiment as a whole.

Neither Span row has been repeated since Span began to read each guest's load. The `check.sh` in [A day with Fabric](docs/day-to-day.md#build-one-project-and-test-the-other-at-once) now declares its jobs and keeps its files on disk, and has not been timed as a one-machine and two-machine pair. The operator guides are functional checks and give no one-machine versus two-machine times.

Run `node scripts/readme-benchmarks.mjs` from the repository root to print the table from the records. [All measurements](demos/cluster/BENCHMARKS.md) · [How to run a comparison](docs/reference.md#run-a-comparison)

## Try Span from a source checkout

A contributor can watch Span place processes without installing anything. You need Node.js 24.20 or newer and a [built checkout](docs/reference.md#build-from-source).

```sh
node demos/span/smoke.mjs
```

The demo starts two providers on this machine, opens a span and starts 40 hash workers from one shell. Two of the lines it prints:

```text
40 digests verified; jobs started on other members: fleet-2 1
Span demo passed on native-vm guests.
```

`fleet-2 1` means the second guest ran one of the 40 workers. The count changes from run to run. Both guests share one machine here, so the demo shows placement and no speedup. Next steps:

- [Tour every mode on one machine](docs/tour.md), with commands the test suite replays.
- [Enroll a second machine](docs/operators/providers.md#enroll-a-second-machine), then follow [a day with Fabric](docs/day-to-day.md).

## Install

The [setup guide](docs/setup.md) covers global and managed installs, updates and native VM support. To use the portable preview in one Node project, omit `-g`.

```sh
npm install --ignore-scripts "https://pkg.pr.new/ScriptedAlchemy/fabric/@fabric/cli@1b7e5cf2c27a5f4cd385329b937b2841bd7f86fa"
npx fabric doctor
npx fabric run --preset portable --no-project -- uname -sm
```

The last command prints `Linux aarch64`. [What a canary ships](RELEASING.md#what-runs-from-an-installed-package) · [Offline tarballs](RELEASING.md#make-the-tarballs) · [Build from source](docs/reference.md#build-from-source)

### The library

A Node program runs a Linux command the same way:

```js
import { loadNodeRemote } from "@fabric/client/node";
import { manifestUrl } from "@fabric/cli";

const { run } = await loadNodeRemote(manifestUrl(), "machine");
const result = await run("uname", ["-sm"], { cpus: 1, memoryMiB: 256 });
console.log(result.exitCode, result.stdout.trim());   // 0 Linux aarch64
```

[Span from a program](demos/span/README.md) · [Module Federation consumers and pinned releases](docs/reference.md#the-library)

## Limits

- A program in a span sees its own guest's CPUs. With two 20-vCPU guests, `nproc` prints 20.
- A running process never moves. Threads, and workers that share a pipe or descriptor with their parent, stay in their parent's guest.
- Guests share files and pipes. Each guest has its own memory. `/dev/shm` is private to each guest, and only one guest at a time can map a shared file writable.
- A span's `/tmp` and every other shared directory refuse sockets and FIFOs. For a native program that needs a socket, such as Chromium, give just that program a fresh `TMPDIR` under [`/span-local`](docs/span.md#files) on its guest's work disk.
- A span's `/tmp` is shared by every job. Give each heavy job its own shared directory on disk for `TMPDIR` and build output.
- Guests have only loopback by default. [Direct networking](docs/project-commands.md#choose-a-toolchain-and-network) requests outbound access and requires each provider to opt in with `--allow-guest-network`. On macOS, the native helper uses the system resolver and ordinary outbound sockets. `--auto` cannot use direct networking. Prepare dependencies in the image or on the host.
- A span fails when it loses a machine.

[Every Span limit](docs/span.md#what-span-does-not-do) · [Why each guest runs on one machine](docs/reference.md#why-each-guest-runs-on-one-machine)

## Docs

| Read | For |
| --- | --- |
| [Project commands](docs/project-commands.md) | Run, submit, follow, cancel and clean up jobs |
| [Environments](docs/environments.md) | Live checkouts, private PR branches, checks beside an open shell |
| [Choose a machine](docs/placement.md) | Architecture and host requirements, macOS tools and CUDA |
| [Module Federation](docs/module-federation.md) | Publish a tool, route module requests or call a service on a provider |
| [A day with Fabric](docs/day-to-day.md) | Real projects on two machines, command by command |
| [Span](docs/span.md) | How a span places processes, shares files and reports what ran where |
| [Tour](docs/tour.md) | Every mode on one machine in ten minutes |
| [Operator guides](docs/operators/README.md) | One page per mode, with setup and cleanup |
| [Reference](docs/reference.md) | Presets, images, receipts, benchmarks, packages and tests |
