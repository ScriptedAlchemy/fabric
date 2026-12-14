# Fabric

**Fabric runs your Linux builds and tests on every machine you own, from one terminal.** You type a command once. Fabric starts a Linux guest on each machine, runs your command in one of them and starts its processes in the others.

[A day with Fabric](docs/day-to-day.md) · [Try it](#try-it-on-one-machine) · [How it works](#how-it-works) · [Numbers](#numbers) · [Install](#install) · [All docs](docs/README.md)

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
  src[("~/src on alpha<br/>mounted in both guests")]
  src --- a
  src --- b
```

## What it looks like

Two 20-core machines, `alpha` and `beta`, are enrolled. Your checkouts are in `~/src` on alpha. This script builds [Rspack](https://github.com/web-infra-dev/rspack) and runs 1,576 [T3 Code](https://github.com/pingdotgg/t3code) tests at the same time:

```sh
mkdir -p ~/out/build ~/out/tests
fabric share ~/src --as src --allow-all-members &
fabric share ~/out/build --as build-out --allow-all-members &
fabric share ~/out/tests --as test-tmp --allow-all-members &
fabric span --image dev:tools --mount src:/work --mount build-out:/scratch/build --mount test-tmp:/scratch/tests \
  --cwd /work --cpus 20 --memory-mib 28672 -- sh check.sh
```

```text
build: exit 0 after 209 s
tests: exit 0 after 237 s
```

The tests ran in a guest on alpha, beside the checkout, and the Rust build in a guest on beta. Both guests read and wrote the same `~/src`. This output and the table below were measured at `62d8fbe2`. That script sent the Rust build to beta with `export FABRIC_SPAN=remote` and kept cargo's output and the tests' temporary files in guest memory.

Today each job in `check.sh` carries the hint `FABRIC_SPAN_COST=cpu:10m`, which declares it a heavy job. Span balances declared jobs across the guests, and neither line names a machine. The script keeps its files in the two shared directories on disk. One run of it on two machines at `69e09202` kept the tests on alpha, sent the build to beta and took 916 s, with every test passing. It has not been timed against one machine.

| The same script on | Took |
| --- | ---: |
| One machine | 286 s and 298 s |
| Two machines | 243 s and 279 s |

[A day with Fabric](docs/day-to-day.md) has the script, the image and every step, with the output from the run.

## Three ways to split work

Each mode splits your work at a different place. Pick the row that matches what you already have.

| Mode | You write | Fabric runs | Use it for |
| --- | --- | --- | --- |
| **Span**, `fabric span` | One command or script | One guest per machine. The command's processes start in any of them and share your files. | A script or build that starts many processes |
| **Batch**, `fabric batch` | A file with one command per line | One fresh guest per line, on a machine with room | Many small independent jobs |
| **Groups**, `fabric groups` | A plan with one command per group | One guest per group, each with a private copy of your checkout | Builds that write the same paths |

Span keeps one command and one set of files across machines. Batch and Groups give each job its own guest and never split a job.

## What you can do with it

- **Build and test on two machines at once.** Run your pre-push script in a span and send the slow half to the second machine. [A day with Fabric](docs/day-to-day.md)
- **Run one command in a clean Linux guest.** `fabric run --image my:deps --mount .:/work` boots a VM from your Docker image with your checkout mounted. [Images and roots](docs/operators/images-and-roots.md)
- **Run a list of independent commands.** `fabric batch jobs.txt` puts each line in a fresh guest on a machine with room. [Fleet run and batch](docs/operators/fleet-jobs.md)
- **Build the same checkout several ways without collisions.** `fabric groups plan.json` gives each build a private copy and publishes the outputs together. [Groups](docs/operators/groups.md)
- **Drive worktrees on several machines from one shell.** `fabric shell` sends each line to the machine that owns the worktree. [Workspace shell](docs/operators/workspace-shell.md)
- **Give guests a directory, or a fixed snapshot of one.** `fabric share ~/src --as src`. [Share, snapshot and revoke](docs/operators/share-and-snapshots.md)
- **Run Linux in a browser tab.** `fabric open`. [Browser guest](docs/operators/browser.md)
- **Call Linux from Node or a Module Federation host.** [Node and Module Federation](docs/operators/node-and-federation.md)
- **Keep service state across calls.** [Application services](docs/operators/application-services.md)
- **Enroll machines and keep them running.** `fabric up`, `fabric join` and `fabric service`. [Providers](docs/operators/providers.md)

## How it works

Five words cover most of Fabric.

| Word | Means |
| --- | --- |
| Provider | The Fabric process on one machine. `fabric up` starts the first one, and `fabric join` adds a machine. |
| Guest | A Linux VM that a provider boots for a job. It uses KVM or Apple Virtualization, and falls back to a Wasm guest. A native guest boots in about half a second. |
| Span | One guest on each machine, joined for one command. A process picks its guest when it starts and stays there. |
| Export | A directory one machine shares with `fabric share`. Every guest that mounts it sees the same files. `--ttl` gives each job 10 minutes by default to bind its mount after grant issuance. |
| Receipt | The JSON line each command prints on stderr. It names the machines, the guests and what ran where. |

A span places a process when the process calls `exec`. It never moves a running process, and guests share files but no memory. [How Span places processes](docs/span.md)

## Numbers

Each row compares the same work on one machine and on two. The machines are 20-core ARM64 hosts. Rows with one time give a median, and the Rspack row gives both of its runs.

| Work | Mode | One machine | Two machines |
| --- | --- | ---: | ---: |
| [One shell starts 80 workers that each hash 1 GiB](demos/cluster/BENCHMARKS.md#automatic-span-placement-on-one-to-three-machines) | Span | 92.43 s | 46.71 s |
| [An Rspack build beside 1,576 T3 Code tests](docs/day-to-day.md#the-numbers-first) | Span | 286 s and 298 s | 243 s and 279 s |
| [24 hash jobs from one batch file](docs/reference.md#one-machine-versus-two) | Batch | 15.81 s | 8.61 s |
| [Eight CI jobs with the compression split in two](docs/reference.md#one-machine-versus-two) | Groups | 33.73 s | 22.80 s |
| [Eight CI jobs with the compression in one job](demos/cluster/BENCHMARKS.md#paired-groups-workload-on-two-gb10-hosts) | Groups | 27.16 s | 27.34 s |

The Rspack row was measured at `62d8fbe2`, when its script named the machine for the build and kept the build's output and the tests' temporary files in guest memory. The 80-worker row was measured at `eeec94b5`. Neither has been repeated since Span began to read each guest's load.

Two machines help when the work splits into parts that can run apart. The last row did not split. Its longest job stayed on one machine, so the second machine changed nothing. Other tenants ran on these hosts during every run.

Every number comes from a linked record. [All measurements](demos/cluster/BENCHMARKS.md) · [How to run a comparison](docs/reference.md#run-a-comparison)

## Try it on one machine

You need Node.js 24.20 or newer and a [built checkout](docs/reference.md#build-from-source).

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

With the seven release tarballs in one directory, run these commands in your Node project:

```sh
npm install /path/to/release/*.tgz
npx fabric doctor
npx fabric run --preset portable -- uname -sm
```

The last command prints `Linux aarch64`. [Build the tarballs or use a preview](RELEASING.md) · [Build from source](docs/reference.md#build-from-source)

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
- A running process never moves. Threads stay in their process's guest.
- Guests share files and pipes, not memory.
- Guests have no network. Install dependencies in the image, or on the host.
- A span fails when it loses a machine.

[Every Span limit](docs/span.md#what-span-does-not-do) · [What was removed and why](docs/reference.md#what-was-removed-and-why)

## Docs

| Read | For |
| --- | --- |
| [A day with Fabric](docs/day-to-day.md) | Real projects on two machines, command by command |
| [Span](docs/span.md) | How a span places processes, shares files and reports what ran where |
| [Tour](docs/tour.md) | Every mode on one machine in ten minutes |
| [Operator guides](docs/operators/README.md) | One page per mode, with setup and cleanup |
| [Reference](docs/reference.md) | Presets, images, receipts, benchmarks, packages and tests |
