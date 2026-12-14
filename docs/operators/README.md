# Fabric operator guides

Each page sets up one mode on a small lab you can run on one machine. It lists what you need, the commands, the output to expect and how to stop. For real projects on two machines, read [a day with Fabric](../day-to-day.md).

## Pick a mode

```mermaid
flowchart LR
  start{Where should the work run?}
  start -->|This machine, one command| local[Local and portable guests]
  local --> image[Images and roots]
  start -->|Several machines| providers[Enroll providers]
  providers --> span[Span runs one command with children on several members]
  providers --> fleet[Fleet run and batch put each job in one guest]
  providers --> groups[Groups give each build a private copy]
  providers --> shell[Workspace shell runs host processes in worktrees]
  providers --> share[Share, snapshot and revoke a directory]
  start -->|A web page| browser[Browser guest]
  start -->|Your Node program| node[Node and Module Federation]
  node --> app[Application services that keep state]
  node --> cpu[CPU online and snapshots]
  node --> shm[Shared memory]
```

| You want to | Read | Work runs in | You need |
| --- | --- | --- | --- |
| Run one command that starts child processes on several machines | [Span on two hosts](../span.md#open-a-span) · [Span in the lab](../tour.md#one-command-across-guests) · [Span from a program](../../demos/span/README.md) | One guest per member, children placed at `exec` | Two providers |
| Run one Linux command on this machine | [Local and portable guests](local-guests.md) | A native VM, or a Wasm guest | Node 24.20 or newer and a build |
| Use your Docker image or a root tar, with a live directory mounted | [Images and roots](images-and-roots.md) | A native VM | Linux KVM or Apple Virtualization. Docker for `--image` |
| Enroll machines, inspect them and keep providers running | [Providers](providers.md) | A provider process on each machine | OpenSSL and a network path between machines |
| Spread independent commands over machines | [Fleet run and batch](fleet-jobs.md) | One guest per job on a provider with room | Two providers |
| Run builds in private copies and publish checked outputs together | [Groups](groups.md) | One native guest per group | Native providers and a Docker image |
| Run host commands in each machine's worktree from one shell | [Workspace shell](workspace-shell.md) | Host processes on the workspace owner | Providers with `--workspace` and an approval |
| Give guests on other machines a directory, then take it back | [Share, snapshot and revoke](share-and-snapshots.md) | The guest mounts the owner's directory | Two providers |
| Run Linux in a browser tab | [Browser guest](browser.md) | A Wasm guest in the tab | Chromium |
| Call Linux from Node or add Fabric to a Module Federation host | [Node and Module Federation](node-and-federation.md) | A guest on the calling machine | Node and a build |
| Keep service state across calls | [Application services](application-services.md) | A JavaScript host process | Node only |
| Add CPUs to a running guest, or snapshot and restore it | [CPU online and snapshots](cpu-and-snapshots.md) | A Wasm guest | A kernel build |
| Map one memory region into several processes or guests | [Shared memory](shared-memory.md) | Host processes, or two Linux guests | Python 3 and Node 26, or Docker |
| Check health, read receipts and measure | [Diagnostics and benchmarks](diagnostics-and-benchmarks.md) | Depends on the mode | A build |

## Before you start

You need Node.js 24.20 or newer. Earlier Node 24 releases lack WebAssembly JSPI, which the Wasm guest needs.

Every page assumes a built checkout with `fabric` on your `PATH`. From the checkout root, run these commands once:

```sh
npm ci --ignore-scripts
scripts/build-kernel.sh
npm run build
export PATH="$PWD/node_modules/.bin:$PATH"
fabric doctor
```

- The kernel build needs Docker that can run ARM64 containers. The first build takes the longest.
- With the release tarballs installed in a project, use `npx fabric` in place of `fabric`. [How to build and install the tarballs](../../RELEASING.md#make-the-tarballs)

### The lab the pages share

Pages that need several machines start from the [two-provider lab](providers.md#start-a-two-provider-lab-on-one-machine). It runs providers `alpha` and `beta` on one machine with loopback addresses.

| In the lab | Is |
| --- | --- |
| `FABRIC_HOME=$PWD/.a` | Alpha's state. Prefix a command with it to submit as alpha. |
| `FABRIC_HOME=$PWD/.b` | Beta's state |
| Terminal 1, terminal 2 | The alpha and beta providers, left running |
| Terminal 3 | Every command you submit |
| Terminal 4 | `fabric share`, which runs in the foreground |
| `fixtures/input.bin`, `alpha/build.sh`, `beta/build.sh` | The inputs the pages use |

A fleet job in the lab can land on alpha or on beta. Alpha is also the provider you submit from. The [providers page](providers.md#enroll-a-second-machine) shows how to use real machines.

### Where a command runs

| You type in | The command runs | Reach it with |
| --- | --- | --- |
| A host terminal | On your machine, or on a host you reached with `ssh`. Every `fabric` command starts here. | Your terminal, or `ssh HOST` |
| The text after `--` | Inside the guest | `fabric run -- COMMAND` |
| A guest shell | Inside one guest, line by line, with no prompt | `fabric run --stdin -- sh`, or `fabric span --stdin -- sh` for a span's origin guest |
| The Fabric shell | As a host process on the workspace owner. No guest starts. | `fabric shell` |

`ssh` gives you the host. It does not put you inside a guest. [Host shell and guest shell](../span.md#a-shell-in-a-span) compares the four.

### How CPUs are counted

`--cpus N` sizes one guest. A program inside a guest sees that guest's vCPUs.

| Mode | `--cpus 2` gives | Read the count from |
| --- | --- | --- |
| `fabric run` | One guest with 2 vCPUs | `nproc` in the guest |
| `fabric batch`, `fabric groups` | 2 vCPUs for each job or group that sets `"cpus": 2` | `nproc` in each guest |
| `fabric span` with two members | Two guests with 2 vCPUs each, 4 in total | `onlineCpus` for each member in the receipt. [Sum them](../span.md#count-the-cores) |

## Grant only what a step needs

Fabric grants each kind of access separately. None of these walkthroughs runs `fabric` as root.

| Access | Who grants it | Command | Scope |
| --- | --- | --- | --- |
| Run guest jobs on the fabric | The seed operator | `fabric invite --out FILE` | One provider, one use, ten minutes to redeem |
| Run host commands as a provider's OS user | That provider's operator | `fabric approve ID --workspace-commands` | One caller on one provider |
| Mount a directory | The provider that owns it | `fabric share DIR --allow ID` | One export, one grant per job, read-only with `--mode ro` |
| Run code from another machine's release | The consumer | `fabricRemotes({ pins })` | Pinned digests, with the full authority of the process |
| Submit jobs from a browser page as this provider | The operator who runs the page | `fabric open` | Anyone on this machine who has the printed URL |

- Keep each `FABRIC_HOME` readable by its owner only.
- Send invite files privately, with mode `0600`.
- Prefer `--allow ID` over `--allow-all-members`, and `--mode ro` unless a guest must write.

## Clean up

- Press Ctrl-C in each terminal that runs `fabric up`, `fabric join`, `fabric share` or `fabric open`.
- Run `fabric service uninstall` if you installed a provider service.
- Delete the lab directory. It holds the `.a` and `.b` state directories.
- Delete `FABRIC_HOME/roots` and `FABRIC_HOME/image-archives` to drop cached images after their jobs have ended. The default `FABRIC_HOME` is `~/.fabric`. `FABRIC_HOME/work-disks` empties itself as guests end.
- Keep `FABRIC_HOME` on a local disk. Fabric stages the files a span, a group or a benchmark writes under `FABRIC_HOME/staging`. On Linux it refuses to start one unless it can show that directory reaches a disk, so a home on `/dev/shm`, on a network or FUSE filesystem, or on a container's own overlay is refused with the reason. Each command removes its own staging directory when it ends. A command that was killed leaves its directory there. Delete it once nothing from that command is still running.
