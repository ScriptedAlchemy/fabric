# Fabric operator guides

Each guide covers one Fabric workflow. Field reports name the hosts and checkout used for recorded runs. Run the local demos from a built checkout.

| You want to | Guide | Command or call | Pick it over Span when |
| --- | --- | --- | --- |
| Run one command whose child processes can use several machines | [Span](../span.md) | `fabric span` | |
| Build Rspack and test T3 Code across two machines | [A day with Fabric](../day-to-day.md) | `fabric span --image` | |
| Enroll two machines | [Providers](providers.md) | `fabric join` | Every multi-machine mode starts here |
| Run one Linux command on this machine | [Local guests](local-guests.md) | `fabric run` | The command needs one machine |
| Boot your Docker image with your checkout mounted | [Images and roots](images-and-roots.md) | `fabric run --image` | One guest with your tools is enough |
| Run independent commands on machines with room | [Fleet jobs](fleet-jobs.md) | `fabric run --preset fleet`, `fabric batch` | Jobs share no processes |
| Run builds in private copies and publish checked outputs | [Groups](groups.md) | `fabric groups` | Jobs must not see each other's writes |
| Run host commands in each machine's worktree | [Workspace shell](workspace-shell.md) | `fabric shell` | The command needs the host's network or tools |
| Give guests a live directory or a fixed snapshot of one | [Shares and snapshots](share-and-snapshots.md) | `fabric share` | |
| Run Linux in a browser tab | [Browser](browser.md) | `fabric open` | You want a page, not a terminal |
| Call Linux from a Node program | [Node and Module Federation](node-and-federation.md) | `loadNodeRemote()` | Your program decides what runs |
| Load a repository's test policy on demand | [Federated checks](federated-checks.md) | `node demos/consumer/checks.mjs` | Several tools need to share the same rules for choosing jobs |
| Keep service state across calls | [Application services](application-services.md) | `createApplicationFabric()` | A later call needs an earlier call's memory |
| Add CPUs to a running guest and restore snapshots | [CPU online and snapshots](cpu-and-snapshots.md) | `onlineCpu()` | One guest must grow or resume |
| Map one memory region into several processes | [Shared memory](shared-memory.md) | `npm run demo:shared-memory` | Everything that maps it runs on one machine |
| Run this repository's KVM, RDMA and two-machine tests in CI | [Fleet CI](fleet-ci.md) | `fabric on --workspace` from a self-hosted runner | |
| Check health and measure | [Diagnostics and benchmarks](diagnostics-and-benchmarks.md) | `fabric doctor`, `fabric bench` | Before you trust a placement or a number |

## Before you start

Use Node.js 24.20 or newer. Follow [Build from source](../reference.md#build-from-source) on each machine that runs Fabric, then put the checkout's `fabric` on the `PATH` of every terminal you use for Fabric:

```sh
export PATH="/path/to/checkout/node_modules/.bin:$PATH"
```

With a global [Fabric install](../setup.md#install-a-pkgprnew-canary), use `fabric up` for a foreground provider. For a per-user service, run `fabric init` from a signed full preview. It creates a [managed installation](../setup.md#managed-installation) automatically. In one project, use `npx fabric`. Two machines also need [an enrollment](providers.md#enroll-a-second-machine), and every terminal on a machine exports that machine's `FABRIC_HOME`.

| A host needs | For | Without it |
| --- | --- | --- |
| OpenSSL on the `PATH` | The provider's TLS key, made on first start | `fabric up` and `fabric join` cannot start |
| util-linux `flock` and `/proc/self/fd`, on Linux | Locking provider startup in `FABRIC_HOME` | The provider stops with `The Fabric control listener needs flock from util-linux` |
| QEMU, util-linux `setpriv` and read and write access to `/dev/kvm`, on Linux | Native guests | `fabric doctor` reports `native-vm` unavailable and names the reason |
| `fallocate` and `mkfs.ext4`, on Linux | Each native guest's [work disk](../reference.md#work-disks) | Native jobs are refused, and the message names util-linux and e2fsprogs |
| Apple Silicon, macOS 13 or later and the [signed helper and image](../setup.md#enable-native-project-images) | Native guests through Apple Virtualization | Guests run in Wasm |
| Linux ARM64, the [RoCEv2 helper and peer addon](../../RELEASING.md#optional-rocev2-transport), their runtime libraries and an active RoCEv2 interface | RoCEv2 root staging and peer file frames | Fabric uses pinned TLS |

Keep `FABRIC_HOME` on a local disk, readable by its owner only. The default is `~/.fabric`.

- On Linux, work disks need ext4 or XFS on a verified block device, and Fabric refuses loop devices and overlays for them. On a Mac they need APFS. A provider keeps 10 GiB of that filesystem free, and each native guest takes 8,192 MiB unless `--work-disk-mib` says otherwise.
- A span, a group or a benchmark stages files under `FABRIC_HOME/staging`. On Linux Fabric refuses memory filesystems, btrfs, ZFS, network filesystems and FUSE there, and the message says `Set FABRIC_HOME to a directory on a local disk`.
- A provider that cannot make work disks still lists `native-vm` and refuses each native job with the reason. A local `fabric run` reports the storage error and names `--preset portable`.

### Where a command runs

| You type in | The command runs | Reach it with |
| --- | --- | --- |
| A host terminal | On your machine, or on a host you reached with `ssh`. Every `fabric` command starts here. | Your terminal, or `ssh HOST` |
| The text after `--` | Inside the guest | `fabric run --no-project -- COMMAND` |
| A guest shell | Inside one guest, line by line, with no prompt | `fabric run --no-project --stdin -- sh`, or `fabric span --stdin -- sh` for a span's origin guest |
| The Fabric shell | As a host process on the workspace owner. No guest starts. | `fabric shell` |

### How CPUs are counted

`--cpus N` sizes one guest. A program inside a guest sees that guest's vCPUs, never the total.

| Mode | `--cpus 20` gives | `nproc` prints | Read the total from |
| --- | --- | --- | --- |
| `fabric run` | One guest with 20 vCPUs | 20 | `placement.onlineCpus` in the receipt |
| `fabric batch`, `fabric groups` | No flag. `"cpus": 20` in a JSON batch line or in a group of the plan gives that job or group 20 vCPUs | 20 in each guest | `placement.onlineCpus` in each job's receipt |
| `fabric span` on two machines | Two guests with 20 vCPUs each, 40 in all | 20 | `onlineCpus` for each member. [Sum them](../span.md#count-the-cores) |

## Grant only what a step needs

Fabric grants each kind of access separately. None of these guides runs `fabric` as root.

| Access | Who grants it | Command or call | Scope |
| --- | --- | --- | --- |
| Run guest jobs on the fabric | The seed operator | `fabric invite --out FILE` | One provider, one use, ten minutes to redeem |
| Run host commands as a provider's OS user | That provider's operator | `fabric approve ID --workspace-commands` | One caller on one provider |
| Mount a directory | The provider that owns it | `fabric share DIR --allow ID` | One export, one grant per job, read-only with `--mode ro` |
| Run code from another machine's release | The consumer | [`fabricRemotes({ pins })`](../reference.md#the-library) | Pinned digests, with the full authority of the process |
| Submit jobs from a browser page as this provider | The operator who runs the page | `fabric open` | Anyone on this machine who has the printed URL |

- Send invite files privately, with mode `0600`.
- Prefer `--allow ID` over `--allow-all-members`, and `--mode ro` unless a guest must write.
- A workspace command runs as the provider's OS user, with that user's files and network. Approve only callers you would give a shell.

## Clean up

- Press Ctrl-C in each terminal that runs `fabric up`, `fabric join`, `fabric share` or `fabric open`.
- Providers reclaim idle cached images on their own, and `FABRIC_HOME/work-disks` empties itself as guests end. Keep `FABRIC_HOME` itself. It holds the machine's identity and enrollment.
- Each command removes its own directory under `FABRIC_HOME/staging` when it ends. A killed command leaves its directory. Delete it once nothing from that command is still running.
