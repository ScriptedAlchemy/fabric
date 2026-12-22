# Span

A span runs one command across guests on several machines. Fabric boots one guest on each machine you select. Your command starts in the first guest, the origin. The caller chooses where placed processes start and records their exits. The providers send placed stdout, stderr and stream credits over their enrolled TLS sessions. The caller receives the root command's output and supplies its input.

```mermaid
flowchart LR
  cli["fabric span -- COMMAND"] --> origin
  subgraph hostA["Machine alpha"]
    origin["Origin guest<br/>your command and its local children"]
  end
  subgraph hostB["Machine beta"]
    member["Member guest<br/>children placed here"]
  end
  origin -- "child placed at exec" --> member
  member -- "placed stdout and stderr over provider TLS" --> origin
  origin -- "credits and closes over provider TLS" --> member
  files[("Shared files<br/>your mounts, /tmp, /var/tmp, home")]
  files --- origin
  files --- member
```

For real projects in a span, read [a day with Fabric](day-to-day.md). This page explains the rules.

A command that needs macOS tools can [call a host function](host-calls.md) through its SDK session. The owner chooses the function independently of process placement. The Mac can be outside the Span.

## Open a span

Run `fabric span` on a machine that runs a provider. Without `--provider`, the span takes every ready provider by default. With `--max-resources` it takes only providers that can admit a native Span guest now. Every member of a span runs one instruction set. Pass `--platform linux/amd64` with `--image` or `--root` to run it on x86-64 providers. Without `--platform`, a fleet with both kinds uses its ARM64 providers. The first by name is the origin. Each other provider must be able to connect to the origin’s provider over TLS. If a link cannot open, the span fails before your command starts. Losing a link during a command stops the span. Fabric never replays a process whose start is uncertain.

```sh
fabric span --cpus 20 --memory-mib 16384 -- nproc
```

```text
20
```

On two 20-core ARM64 hosts, this took 1.7 seconds from command to exit. A [span from a 12 GB image](day-to-day.md#build-one-project) boots as fast once both machines hold the image. `--cpus` and `--memory-mib` size each guest, not the span. Without them, each member gets 1 vCPU and 2048 MiB. If a selected provider allows less RAM per guest, every member gets that amount. With `--image` or `--root`, only that provider's member does.

| Flag | Does |
| --- | --- |
| `--provider NAME` | Picks a machine. Repeat it for each member. |
| `--origin NAME` | Picks the guest where the command starts |
| `--origin-cpus N`, `--origin-memory-mib N` | Sizes the origin on its own. Needs `--origin`. Use a small origin when it only starts work on the other members. |
| `--user USER` | Runs the command as this user instead of the image's |
| `--image REF`, `--root FILE.tar` | Boots every guest from your Docker image or root archive |
| `--platform linux/ARCH` | Picks the platform of `--image` or `--root` when the ready providers run more than one |
| `--backend wasm\|native-vm` | Pins every member to one backend. Without it, each provider chooses. |
| `--max-resources` | Sizes each native guest from its provider's live CPU and RAM offer |
| `--mount NAME:/path` | Mounts a `fabric share` export in every guest |
| `--cwd PATH`, `--env KEY=VALUE` | Sets the command's directory and environment |
| `--network isolated\|direct` | Sets networking for every member. Defaults to `isolated`. |
| `--stdin` | Forwards your terminal's input to the command |
| `--record FILE` | Writes one JSON line for the root and one for each process placed on another member |
| `--deadline DURATION` | Bounds startup, including admission and a hello from every member. Defaults to 60 seconds, or 15 minutes with `--image` or `--root`. |
| `--report-fd FD` | Writes the warnings, the JSON receipt and the exit line to an open descriptor of 3 or higher |
| `--record-fd FD` | Writes two JSON lines for programs. The first registers the job ID. The second gives its outcome. |

Use `--max-resources` with `--backend native-vm`, `--image` or `--root` in place of `--cpus` and `--memory-mib`. Each guest gets the free cores up to its provider's per-guest CPU limit. Its RAM is the smallest of the available host headroom, remaining guest RAM budget and per-guest RAM limit. Every selected provider must have an offer large enough to boot a native Span guest. After all members finish preparing their roots and mounts, Fabric refreshes the same providers’ offers together. It can reduce each guest’s CPU count and RAM to fit the new offer, up to the size selected initially. If any member can no longer fit, the Span fails before dispatch. In a multi-member Span, a confirmed busy refusal can get up to three immediate retries on the same provider within the admission deadline. Each retry needs a fresh offer that fits a smaller guest. A remaining refusal ends startup and cancels the other members. The command starts only after every member is ready.

The dashboard and `fabric ps` list the command on the machine that started it. Open the job or run `fabric explain JOB` to see which members ran processes. The submitting machine retains the same bounded output as `fabric run`. Use `fabric logs JOB` to read it.

## Count the cores

A program in a span sees one guest. With two 20-vCPU guests, `nproc` prints 20, so `make -j"$(nproc)"` starts 20 jobs. The receipt lists every guest:

```sh
fabric span --cpus 20 --memory-mib 16384 --report-fd 3 -- nproc 3>span.report
sed -n 's/^fabric: receipt //p' span.report | node -e '
const { members } = JSON.parse(require("fs").readFileSync(0, "utf8"));
for (const m of members) console.log(m.provider.name, "vCPUs", m.onlineCpus, "processes", m.processes);
console.log("total vCPUs", members.reduce((n, m) => n + m.onlineCpus, 0));'
```

```text
20
alpha vCPUs 20 processes 1
beta vCPUs 20 processes 0
total vCPUs 40
```

`processes` counts the command itself on the origin, and the processes that ran there on every other guest.

## Matching versions

Every machine in a Span with more than one member must run a Fabric version with the same stream format. A machine with another format is refused before its guest starts, and Span names it. Update the providers and the client to one version. A Span on one machine has no such requirement.

## Where a process runs

Span decides when a process calls `exec`. A placed process and its threads execute in one guest. The parent waits and signals through a stub with the original child PID.

Span applies the first row that matches:

| The exec | Runs |
| --- | --- |
| Runs in its own mount, PID, network or other Linux namespace, for example under `unshare` | In the guest of its parent, even with `FABRIC_SPAN=remote`. A `FABRIC_SPAN_TARGET` naming another member is refused |
| Inherits a descriptor above 2 that lacks close-on-exec, or has a stdin other than `/dev/null`, a pipe at EOF, or an anonymous subprocess socketpair | In the guest of its parent |
| Names `/dev/shm` in its path, arguments, environment or working directory | In the guest of its parent |
| Runs a native member’s `/span-local` executable, even through a symlink, or names that directory in its path, arguments, environment or working directory | In the guest of its parent |
| Uses a named or otherwise unrepresentable socket for output or inherits a Node IPC channel | In the guest of its parent |
| Has `FABRIC_SPAN=local` in its environment | In the guest of its parent |
| Has `FABRIC_SPAN=remote` in its environment | In another guest |
| Writes to a pipe its parent made | In the guest of its parent |
| Starts while the origin has a free vCPU | On the origin |
| Starts while the origin is full and another guest has room | In the other guest, when the expected CPU time exceeds the cost of starting it there |

Node's ordinary `child_process.spawn()` pipes use anonymous socketpairs on Linux. Span relays stdin toward the child and stdout and stderr toward the parent, with independent credit and EOF on each stream. Stdin goes one way: a child running on another member that writes to its stdin socket gets `EPIPE`. Set `FABRIC_SPAN=local` on a command that replies on its stdin. While Span measures an unknown command, other subprocesses in the same command family can use idle peer CPUs. The parent receives the exit code or signal and can cancel a detached process group while sibling checks continue. Span forwards supported signals from the stub to the remote process group, including a signal addressed to the stub PID.

Node's `fork()` IPC channel and Cargo's jobserver descriptors keep those children beside their parent. Span includes those workers when it reads the origin kernel's runnable task count. The original parent and PID are visible to the caller through the stub. The remote program sees the executing guest's physical PID and ancestry through procfs. The stub reports status once the output descriptors finish, including when a descendant holds them open.

Three environment variables change placement:

- `FABRIC_SPAN=remote COMMAND` sends that command to another guest. Its workers run there too. Export the variable only in the command you want to send, because every exec on the origin that inherits it goes to the other guest.
- `FABRIC_SPAN_COST=cpu:5s COMMAND` tells Span the command needs about 5 seconds of CPU. Span uses it as the CPU estimate when the origin is full, and places a burst of them without probing one first.
- `FABRIC_SPAN_COST=cpu:10m COMMAND` declares a heavy job when the hint is at least 100 times Span's measured cost of starting a process on another guest. The threshold is 15 seconds until a remote process has exited and measured that cost. It is lower afterwards. Mark each heavy command in a script with the same hint and name no machine. Span puts each declared job on the guest with the smaller share of declared jobs per CPU, the origin first on a tie, and so the first goes to the origin and the second to another guest. A declared job lasts as long as the process that declared it. Its children inherit the hint and are placed by the ordinary rules. A hint below the threshold is only a CPU estimate. Span ignores a hint above 1 hour.
- `FABRIC_SPAN_COST=io COMMAND` keeps the command in its parent's guest under any load. `FABRIC_SPAN=remote` and `FABRIC_SPAN_TARGET` still move it.
- `FABRIC_SPAN_TARGET=NAME COMMAND </dev/null` runs that command on the one member named NAME. Use it only when the command must run on that machine. It does not balance load. The exec fails when NAME matches no single member or the command cannot leave the origin, as with a live stdin. [Details](../native/span/README.md#pinning-a-process-to-a-member)

The [agent notes](../native/span/README.md#placement-rule) list every case.

## See where each process ran

`--record FILE` writes one JSON line for the root command and one for each process that ran in another guest. Each line has the guest, `argv0`, start and end times, CPU milliseconds, peak memory and exit status.

```sh
grep -o '"name":"[^"]*"' span.jsonl | sort | uniq -c
```

The receipt's `processes` count per member gives the same totals. For a direct check, print `/proc/sys/kernel/random/boot_id` from a process. Each guest has its own.

## Files

Span shares the mounted exports and supplies each member with private directories for IPC.

| Path | Holds | Lives |
| --- | --- | --- |
| Your `--mount` paths | A directory you shared with `fabric share` | On the machine that shared it. Writes land there at once. |
| `/tmp`, `/var/tmp` and the home directory | What the image holds there, copied in when the span opens | Until the span ends |
| `/dev/shm` | A memory disk private to each guest | Until the span ends |
| `/span-local` | A private directory on each native member's work disk | Until the span ends |
| Everything else | The image | Read-only |

- Mount a shared directory for anything you keep, such as a build's output.
- Span reserves `/span-local` for native members. Leave the path out of the image and place exports elsewhere. The directory starts empty with mode `1777`. Create a separate directory under it for each program invocation and remove it when the program exits.
- Keep toolchains out of the image's home directory. Span packs the home directory into shared storage each time it opens. With a 1.9 GB Rust toolchain there, a span took 32 to 36 seconds to open. With an empty home directory it took under a second.
- A file one guest finished writing reads in full in another guest at its next open.
- Open files on shared exports use the exporting provider's soft file descriptor limit, with 64 descriptors reserved for other operations. An open beyond the budget returns `EMFILE`.
- Ordinary reads and writes on a live export reach its owner. Keep file-heavy work near the files. Guests can cache mapped pages and read-only snapshots.
- `/tmp`, `/var/tmp`, the home directory and an SDK session's workspace show the owner each guest user gives a file, and `chown` works there. On the host the files belong to the provider's user. Files on your own `--mount` exports show as uid 1000, and `chown` there reports success and changes nothing. Git needs `safe.directory` for a repository on such an export when the command runs as another user.
- `--ttl` on `fabric share` sets how long a guest has to bind its mount after the grant is issued. The default is 10 minutes. Once mounted, the directory stays available until the member job ends, the export is withdrawn, or the mount loses its membership lease or peer session.

### Put shared files on a data volume

The machine that opens the span holds `/tmp`, `/var/tmp`, the home directory and an SDK session's workspace under `FABRIC_HOME/staging/span`. To keep them on another local disk, link `FABRIC_HOME/span-scratch` to a private directory there:

```sh
mkdir -p -m 700 /Volumes/data/fabric/span-scratch
ln -s /Volumes/data/fabric/span-scratch ~/.fabric/span-scratch
```

- New spans use the link at once. The provider needs no restart, and spans that are already open stay where they started.
- `fabric clean` and the automatic sweep check both locations for scratch whose owner died.
- The directory must belong to you and be writable only by you. On Linux it must be on a [verified disk](reference.md#work-disks).
- If the link points at a directory that is missing, such as an unmounted volume, new spans fail and name the link. They do not fall back to the home's disk.
- A closing span releases its original directory even if the link now points elsewhere. If its volume is unavailable, Fabric can withdraw the export and reports that it could not remove the directory. Run `fabric clean` with the original volume mounted and linked to reclaim abandoned scratch.
- `fabric storage` lists the linked directory and its size. The other parts of `FABRIC_HOME/staging` stay in the home.

This moves files. It does not shorten the network round trip a remote member pays for each small write.

## A shell in a span

Pass `--stdin` with `sh` as the command. The shell runs in the origin guest. This session used the image and mount from [a day with Fabric](day-to-day.md):

```sh
fabric span --image dev:tools --mount src:/work --cwd /work/t3code --cpus 20 --memory-mib 28672 --stdin -- sh
```

```text
nproc
20
cat /proc/sys/kernel/random/boot_id
bc1932fa-c0d7-4646-93ff-ce9bb103c62a
FABRIC_SPAN=remote cat /proc/sys/kernel/random/boot_id </dev/null
a1f155eb-b4a1-4cb1-b83e-ba010fe75841
```

The two IDs differ because the third line ran in the other guest.

- The shell has no terminal. It prints no prompt and has no line editing.
- A child of this shell inherits its stdin, which keeps the child on the origin. Add `</dev/null` to a command you want Span to place.
- Ctrl-D ends the shell and the span.
- The default guest image has BusyBox `ash`, which runs applets such as `cat` inside the shell with no exec. Span can place only a command that execs.

| You type in | Each line runs |
| --- | --- |
| `ssh HOST` | On the host, as your user |
| `fabric run --no-project --stdin -- sh` | In one fresh guest |
| `fabric span --stdin -- sh` | In the origin guest of a span |
| `fabric shell` | As a host process on the machine that owns the worktree. No guest starts. |

## What Span does not do

- It does not move a running process. Threads stay in their process's guest.
- It does not share memory between guests. `/dev/shm` is private to each guest.
- It does not let two guests map one file shared and writable at once. While one guest holds such a mapping, `mmap` in another fails with `EAGAIN`. A bound job retains the claim after its grant expires, until the file closes or the binding ends. Coordinate ordinary writes with mapped writes in the application. Native SQLite in WAL mode maps its index this way. A connection from another guest reports `disk I/O error` until the holder closes it. Keep connections together with `FABRIC_SPAN=local` or use `journal_mode=DELETE`.
- Shared mounts, including `/tmp`, `/var/tmp` and home, refuse FIFOs and Unix sockets. For a native program such as Chromium, set `TMPDIR` just for that program to a directory you create in `/span-local`.
- It gives each guest only loopback unless the span requests direct networking. `--network direct`, or `fabric run --distributed --network direct`, asks every member to use direct networking. Every selected provider must opt in with `--allow-guest-network` and advertise it. If one does not, the span refuses before reserving a member, allocating a work disk or booting a guest.
- Each member uses its provider’s [outbound network path](project-commands.md#choose-a-toolchain-and-network). Direct networking does not forward host loopback or connect guests to one another. Keep a server and its client in one guest with `FABRIC_SPAN=local`.
- It does not make short tasks faster. Starting a process in another guest can take longer than running it on the origin.
- It does not replace a lost machine. Processes placed there die by `SIGKILL`, the other guests keep running, and Span places nothing more there. The command decides how to handle the failed process, as it would for any child. `fabric span` names the lost machine on stderr at once and warns again at the end. Losing the origin ends the span. A machine that returns can join the next span.

## Popcorn Linux and Span

[Popcorn Linux](https://popcornlinux.org/) runs one kernel on each machine and moves running threads between them. Span moves nothing that is running.

| | Popcorn Linux | Span |
| --- | --- | --- |
| When work moves | When a running thread calls `migrate()` | Once, when a process calls `exec` |
| What crosses machines | The thread, then each memory page it touches | The new program's path, arguments, environment and working directory |
| Program changes | Calls to the migration library | None |
| Memory | One process uses several machines' memory | Private to each guest |

Fabric tried thread migration on 2026-12-08 with one ARM64 KVM guest on each of three hosts. A process sent a thread to each of the other two and got both back with correct results.

| Measured | One kernel | Three kernels |
| --- | ---: | ---: |
| Three workers with private memory | 221 ms | 269 ms |
| Three workers that share one counter | 220 ms | 1,661 ms |
| First touch of a page | 48 ns, local | 0.6 ms, remote |

The program had to call the migration library, so an unmodified compiler or Node process did not migrate. Fabric archived the experiment and built Span. [Record](../demos/cluster/results/popcorn-arm64-kvm-2026-12-08.json)

## Set up two machines

| Check | How |
| --- | --- |
| Both machines have the same Fabric build | [Build from source](reference.md#build-from-source) |
| Both machines have the native VM image, unless you pin `--backend wasm` | `scripts/build-native-vm-image.sh arm64`, or `x86_64` on x86-64 |
| Both providers are running | `fabric up` on the first and `fabric join` on the second. [Providers](operators/providers.md) |
| You run `fabric span` beside a provider | Use the same user and `FABRIC_HOME` as that provider |

To try a span on one machine first, follow the [tour](tour.md#one-command-across-guests).
