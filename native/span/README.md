# fabric-span

`fabric-span` is the agent that runs inside each member guest of a Fabric span. It is one static Go binary for linux/arm64 and one for linux/amd64, and uses only the standard library. Native guests run Linux 7.3 with either user space, and the Wasm guest runs it with aarch64 user space. Every member of a span runs the same architecture. `abi_linux_ARCH.go` holds the syscall and audit numbers that differ.

It decides at each exec whether a process starts in this guest or on another member. A process owns no memory pages when it execs, so it can move then without sharing a page between hosts.

## Roles

`fabric-span member --name NAME [--cpus N]` speaks the hub protocol on stdin and stdout. It sends `hello` and starts each process the hub sends. A `spawn` with `supervise: true` is the user's root command, and it runs under the exec supervisor.

The supervisor installs a seccomp filter that sends `execve` and `execveat` to the member as user notifications. For each exec it applies the placement rule below. A local exec continues unchanged. A remote exec gets the stub path `/.s` written over its path in the caller's memory and then continues, so the kernel runs the stub.

`/.s` is a FUSE filesystem whose root is one regular file holding the stub executable. The kernel opens that file after it has copied the path and before it lets a vfork parent run again. The supervisor writes the caller's original bytes back while it answers that open. It takes a pidfd of the exec'ing thread at the notification and writes only while that thread is alive and blocked in the open. A redirect whose thread exits, or execs again, is dropped without a write, and its slot is freed. So is a redirect whose process exits before its stub checks in.

An exec that fails before the kernel opens `/.s` returns to its caller with `/.s` in its memory, and seccomp says nothing when it returns. The supervisor therefore keeps local every exec it can see will fail that way: an `execveat` with any flag, and a caller whose `PF_NPROC_EXCEEDED` flag is set. Two causes remain that it cannot foresee: a kernel allocation failure in `alloc_bprm`, and a fatal signal between the continue and the open. Either leaves `/.s` in the caller's path buffer, and in a vfork parent's memory. Only a mechanism that sees the syscall return, such as ptrace, or one that never writes the caller's memory, would close them. A caller that shares its memory with its parent, such as `posix_spawn`, `vfork` or Go's `os/exec`, finds its path intact when the call returns. A thread that reads the path while the exec is in flight can still see `/.s` for that short time.

The stub is a small static C program embedded in `fabric-span` and served as `/.s`. It asks the supervisor over the abstract socket `@fabric-span.stub` what it stands in for. The supervisor finds the stub by its PID, gives it an ID and sends a `spawn` to the hub. The `spawn` carries the caller's effective uid and gid, supplementary groups, umask and all 16 resource limits. The other member starts the process through the static `span-start` trampoline, which reads the spawn frame on fd 3 and applies the credentials before exec. The shim keeps the caller's descriptors and writes each output on its own thread. For a relayed stdin socket it reads only after the target grants credit. The command line remains the caller's because the supervisor restores it before the kernel copies `argv`. The stub executes locally only after a confirmed pre-exec refusal. It forwards supported signals and ends with the remote process's status or signal. A lost placement kills the stub immediately. The supervisor reports stub closure after its final credit or close so the providers can retire the route.

`fabric-span member --shared DIR [--work-disk] [--user USER]` seals the member's file tree as root before it sends `hello`. It refuses an export mounted at or under `/tmp`, `/var/tmp` or the home directory, since the shared directories would hide it. Each member ensures the target directories exist. One member claims initialization and sends a compressed archive through the scratch export. The archive keeps modes and hard links. The client unpacks the archive in a private directory beside the export, then renames all the trees into it together. Every member waits for that directory and binds the complete trees. A startup failure or cancellation ends the member jobs and discards the scratch directory.

The member creates the stub's mount point `/.s` and remounts the root, `/run` and `/dev` read-only where each is a mount of its own. `--user` takes NAME, UID, NAME:GID or UID:GID from the root's `/etc/passwd`. The root command runs as that user with `HOME` set to its home directory. Placed processes carry the caller's credentials. `fabric span` starts the member itself as root, passes the image's user, and mounts the scratch export at `/run/fabric-span/shared`. The bootstrap writes the agent to `/run/fabric-span/agent` before the root becomes read-only. A member that cannot seal its root exits with status 2 and prints the reason to stderr.

## File tree

A named environment running one explicit native member uses `--work-disk` alone. The member bind-mounts its own temporary directories and home before sealing the root. Those mounts stay writable on the private disk and require no seed transfer.

With `--shared`, every member mounts the same exports. The places programs write by convention, `/tmp`, `/var/tmp` and the home directory, are directories of one export that the client's provider publishes for the run. Each starts with what the root holds there. Span also provides paths for member-local IPC.

| path | in a span member |
|---|---|
| exports the user mounts, `/tmp`, `/var/tmp`, the home directory | shared by every member; owners are the export's, as on any Fabric export |
| `/`, `/run`, `/dev` | read-only; device nodes in `/dev` stay usable |
| `/dev/shm` | private to each member |
| `/span-local` | native members only, private to each member, mode `1777` |
| `/sys/fs/cgroup` | writable by root and private to each member; a cgroup made on one member does not exist on another |
| `/proc`, `/sys`, `/dev/pts` | the kernel's own; a regular file cannot be created there |

A command that writes to the sealed image fails with `EROFS`. To make another path writable, mount a read-write export there. A shared writable mapping of a file on span storage is coherent between processes on one member. The export owner lets one member at a time hold such a mapping, and `mmap` on a second member fails with `EAGAIN` until the first has closed the file. Python's `multiprocessing` uses `/dev/shm` on its member. Two programs that agree on a POSIX name without passing a path can still land on different members.

Shared storage refuses FIFOs and Unix sockets. The provider passes `--work-disk` when it launches a native member. An unpinned job can still fall back to Wasm before boot. That member creates `/span-local` on its disk-backed overlay and bind-mounts it before sealing the root. The agent refuses an image entry or export that occupies the reserved path. A program such as Chromium can set `TMPDIR` to its own temporary directory under `/span-local` and keep its output on the export.

The proof builds the agent a second time with the `spanproof` tag into `span-proof`, which adds five test-only roles. `listen-unix PATH` binds and closes a Unix socket. `span-proof hub-local --agent PATH [--members 1|2] [--cpus A,B] -- COMMAND` is a hub that starts members of the agent at PATH in the same guest connected by pipes, runs COMMAND on the first member, relays frames, prints the command's output and exits with its status. Each member prints one accounting line to stderr when it stops. `wait-status`, `spawn-loop` and `socket-stdin` are callers the proof places processes from.

## Protocol

Two frame kinds share the member's stdin and stdout, in the order they were written. The frames are in `frame.go` and follow the shared brief and its 2026-12-09 addendum: `hello`, `capacity`, `load`, `spawn`, `in`, `in-end`, `out`, `signal`, `exit`, `stats`, `credit` and `closed`. Every frame but `in` and `out` is one JSON object on a line, at most 4 MiB including its newline. An `in` or `out` frame is a 22-byte binary header, holding a 16-byte process ID, a stream identifier and a payload length, followed by 1 to 65,536 raw bytes. Nothing is base64. A redirected `spawn` may carry the caller's `uid`, `gid`, `groups`, `umask` and `rlimits`. A missing, null, unknown or invalid field is a protocol error, and the member exits with status 2. For the root command's `spawn`, `env` lists overrides applied in order over the member's own environment, an empty `cwd` is the member's own directory, and a bare `path` is found on the resulting `PATH`. Every other `spawn` carries the exact environment and an absolute directory. The stub and the supervisor use the same frames on their socket. A `stats` frame
includes `elapsedMs` from process start confirmation to wait completion.

`capacity` goes from the hub to the origin. It carries `remote`, the vCPUs of the other members, `running`, the processes they run, `routed`, how many of the origin's `spawn` frames the hub had received when it built the frame, and `members`, the names the other members advertised in `hello`. For each member the hub counts the member's last reading plus the spawns it sent that the reading cannot show, and `running` is the sum. The hub sends it when every member has said hello and again each time a member reports a new reading. `load` goes from a member that is not the origin to the hub and carries `running`, the runnable tasks that member's guest shows, and `started`, how many of the spawns the hub sent it, counted in the order it received them, had started or failed to start when it took the reading. A member sends it at most every 100 ms, only when `running` or `started` changed, and only while it runs a process for the origin or last reported a nonzero reading. Every field of both frames is required, the origin never sends `load`, and a member cannot report more starts than the hub sent.

Every top-level integer field of every frame is an integer from 0 to 2^53-1 in any spelling of it, so `1.0` and `1e0` are 1, and a field that appears twice anywhere in a frame refuses it. `native/span/testdata/load-frames.json` holds the vectors that `frame_test.go` and `packages/contract/test/span.test.ts` both read. Integers nested in `groups` and `rlimits` keep their own decoding.

Every `spawn` but the root command's names in `root` the id of the root command it descends from, and the root command's carries none. Each root command has its own exec filter and listener, so the supervisor knows which root an exec belongs to. The hub uses `root` to credit a placed process to its command and to end it with that command.

A `spawn` that `FABRIC_SPAN_TARGET` pinned carries the member's name in `target`. The hub places it on the one other member that advertised that name and answers any other name with a `lost` kill. A member refuses a `spawn` whose `target` is not its own name.

Each `spawn` names an input mode in `stdin`. A root command can take `stream` input from the caller. A placed process with a parent-owned stdio socketpair takes `stream` input from its origin stub. The relay is one-way, so the process gets `EPIPE` when it writes to that stdin. A root without input gets `null-device`. The other member opens `/dev/null` for a placed `null-device` exec or gives an `eof-pipe` exec the read end of a pipe with no writer.

## Ending a command

A member that runs as root with cgroup v2 starts each process in a cgroup of its own: on the origin one per root command, holding the command and everything it starts there, stubs included; on another member one per root, with one inside it per placed process. A `signal` frame with SIGKILL ends the process it names together with every process in its cgroup, those that left its process group or session included, through `cgroup.kill`. A SIGKILL for a root id that names no running process on a member ends what that root left there, such as a daemon whose placed parent has exited. Any other signal goes to the process group of the process it names. A stopping member ends every process it started and waits until they have exited. A command that exits normally leaves running what it left running, until it is ended or its member stops. Without cgroup v2 or the right to make a cgroup, SIGKILL reaches only the process group, and a process that left it survives until its guest stops.

A walk of `/proc/PID/task/*/children` cannot do this: `setsid` forks when its caller leads a process group, and its child is reparented to init, outside any walk from the command. In a Wasm guest a tree that left its session through `setsid` and kept forking survived a walk five times out of five, and `cgroup.kill` emptied its cgroup five times out of five.

## Flow control

Each streamed descriptor, fd 0 toward a root that accepts input and fds 1 and 2 from every process, has an allowance that starts at 1 MiB. Its sender reads only while the allowance lasts, and its receiver grants bytes back with `credit` as they leave it onward. A remote process writing to a reader that does not keep up blocks in `write`, as on a full pipe, and no member or stub holds more than about 1 MiB of a stream. The allowance counts payload bytes, so while a provider's queue waits it joins the queued `in`, `out` and `credit` frames of each stream. Tiny writes then take few queue entries, and a process's other frames keep their place. When a stub cannot write a remote process's output because its reader is gone, it sends `closed`, and the member closes that descriptor of the process. Its next write fails with `EPIPE`, or kills it with `SIGPIPE`, as it would locally.

A member sends a stream's first eight chunks of output as it reads them. After that it gathers a steady stream of small writes for up to 5 ms, or 32 KiB, into one `out` frame, because every frame wakes each hop between the members. It keeps reading meanwhile, so the writer does not wait. It holds output of only one of a process's stdout and stderr at a time and sends it before anything it reads from the other, so the two go in the order they were read. Input for the process sends what is gathered and starts the count of eight again, as does a pause of 5 ms or a window whose second half was silent. Replies to input therefore go at once, and a process that waits for an answer by another way waits for a window at most once in nine chunks.

## Placement rule

An exec stays local when any of these hold:

- the exec is the root command's own exec, or a stub running its process here;
- the file is missing, not executable, neither ELF nor `#!`, or under a root that does not see `/.s`;
- the caller, or a child it would fork, is in another mount, PID, network, IPC, UTS, cgroup, time or user namespace than the supervisor. The process would start in the other member's own namespaces and leave its sandbox, and from another network namespace the stub could not reach the supervisor's abstract socket. `FABRIC_SPAN=remote` does not override this, and a `FABRIC_SPAN_TARGET` pin to another member is refused. Execs outside the namespace are placed as usual;
- it is an `execveat` with any flag or relative to a descriptor;
- the caller is past `RLIMIT_NPROC`, so the exec would fail with `EAGAIN`;
- its path, argv, environment or cwd is not UTF-8;
- the caller supplies no argv or an empty argv[0], which the hub cannot place;
- its complete spawn frame would exceed 4 MiB including the newline or 10,000 JSON values and containers. The supervisor reports `wire-limit` before changing the caller's exec, including when `FABRIC_SPAN=remote` is set;
- its credentials do not fit the Span wire format, including more than 64 supplementary groups or a finite resource limit beyond 2^53−1. The supervisor reports `credentials-local` and does not change the caller's credentials;
- fd 0 cannot be recreated on another member. A read-only `/dev/null`, an anonymous pipe at EOF, and a parent-created anonymous Unix stream socketpair are eligible. A live FIFO or regular file whose position a parent could share stays local even with `FABRIC_SPAN=remote`. GNU make gives its parallel jobs that do not own stdin a drained pipe. The supervisor polls that open file with `pidfd_getfd` without reading it;
- it inherits a descriptor above 2 without close-on-exec, which the other member could not give it;
- fd 1 or 2 belongs to a job's pipeline and was opened after the root command started. Parent-owned anonymous stream socketpairs used by Node subprocess stdio are eligible for the relay;
- the path is shorter than `/.s`;
- its executable resolves inside, or its path, argv, environment or working directory mentions, `/dev/shm` or, in a native member, `/span-local`. When placement would send the exec to another member, the supervisor keeps it local and counts `dev-shm` or `local-scratch`;
- `FABRIC_SPAN=local` is the first `FABRIC_SPAN` entry in the environment the exec passes on.

Without remote capacity the supervisor reads only the exec's environment, for `FABRIC_SPAN_TARGET`, and
continues the original syscall before reading its arguments or descriptors and reports `no-remote-slot`. With a peer, an explicit `FABRIC_SPAN=local` skips descriptor
inspection and is not counted by load. The supervisor reads argument and environment vectors in page
batches and does not reuse their bytes across exec notifications.

Automatic placement first checks CPU availability. The origin reads the number of runnable tasks its
guest kernel shows, the fourth field of `/proc/loadavg` less the reading thread. That count covers every
process and thread in the guest, whether or not the supervisor tracks it, so it sees the `rustc` workers
that inherit a jobserver descriptor and the test-runner workers that inherit an IPC descriptor. It does not
count a task that sleeps, and it can exceed the vCPUs, which lets a burst split in proportion to the members'
vCPUs. The supervisor reads it at decision time, at most once per 25 ms, and only for an exec that reaches the
placement rule with a peer announced. An origin that receives no exec reads nothing.

A reading cannot see a process the supervisor kept here a moment ago that has not started to run. The running
count is the last reading plus the processes kept here since it, each counted once however often it execs. A
new reading drops the processes kept before it began and keeps those kept while it was being taken, which it may
not show. A kept process that exits, or that a later exec sends to another member, stops counting at once. A
kept process that is not tracked (no family and no declaration) has no exit watch and counts until the next
reading, at most 25 ms. The supervisor still tracks a kept process through a pidfd until it exits,
but only to teach the cost model how long its family runs.

The other members report the same reading. A member that is not the origin reads its own load every 100 ms
while it runs a process for the origin or last reported a nonzero reading, and sends a `load` frame only when
the reading or its count of started spawns changes, so an idle span sends nothing. The hub keeps, for each
member, the numbers of the spawns it sent that no report counts yet. A report counts the first `started`
of them, so a report built before a spawn reached the member leaves that spawn counted, and a spawn that exits
leaves the count. The hub adds each member's reading and uncounted spawns into the `capacity` frame it sends the
origin, beside the other members' vCPUs. The origin numbers its spawns in the order it sends them to the hub, and
the frame's `routed` says which of them the frame includes. The origin's count for the other members is the
frame's `running` plus the execs it has sent since, those not yet at the hub and those the hub received after it
built the frame, less those that exited. A free origin vCPU keeps
an eligible exec local. When the origin is full, an exec stays local if the other members' running count over
their vCPUs is no lighter than the origin's, and a tie favors the origin.

Under pressure, Span compares projected CPU time saved with measured offload
overhead. It estimates the CPU slowdown from processes sharing vCPUs. The peer
reports elapsed execution time and CPU use. The origin subtracts the reported
elapsed time from the interval between its exec inspection and the peer's stats
arriving. The difference includes setup, dispatch and return delivery. Span keeps
a smoothed overhead estimate and adds smoothed variation to it. It tracks up to
256 command families by executable pathname. The first arguments distinguish
shell scripts, inline shell commands, BusyBox applets, and direct Python and Node
entrypoints. Python and Node script arguments do not change the family. Span
does not try to find the entrypoint behind arbitrary interpreter options.

A short local lifetime includes waiting and contention, so it bounds useful work
from above. It can lower a family's estimate and never raises it. A family with
only that bound stays local when even the bound would not pay for offloading.
Otherwise it needs a remote measurement like an unknown family. A long lifetime
alone does not show how much time the process spent on CPU. A remote run that uses less than half
its elapsed time on CPU gives no evidence of useful CPU work. Span allows one
exploration at a time, with at least eight eligible exec attempts between probes.
While a family's first exploration runs, its siblings with their own socketpair
stdio can use other free peer vCPUs.
An unknown family can probe when the origin is busy and a peer has a free vCPU.
After 64 decisions that keep a learned family local on cost under those same
conditions, it can probe again when the shared probe budget allows. Starting
the probe resets the count even if it fails. A successful probe replaces the
stale CPU estimate with the new observation.

Before the first remote exit, a burst of CPU-intensive commands can arrive
while the origin still has no overhead measurement. For CPU hints above
150 ms, Span uses 150 ms as the initial overhead estimate, the same one the
heavy-job floor starts from. This rounds up
the high end of the [Wasm pilot observations](../../demos/cluster/results/span-placement-cost-2026-12-11.json).
Hints of 150 ms or less and commands without hints still use the probe budget.
The first positive overhead measurement replaces the estimate.

The projected saving must exceed estimated overhead by 25% to start automatically
placing a known family. A family that has cleared that threshold keeps placing above
a 10% margin until it falls below it. Span reports `break-even` when the cost
model keeps a process local and counts that process among those kept since the last reading.

Set `FABRIC_SPAN_COST=cpu:250ms` on a command with an expected useful CPU duration
or `FABRIC_SPAN_COST=io` on a command that should stay near its shared data. The
first matching environment entry supplies the hint. `FABRIC_SPAN=remote` skips
the output pipeline, load and cost checks and still requires a peer and eligible
process. `FABRIC_SPAN=local` keeps the process here without counting it toward load.
A `cpu` hint is the CPU estimate in the comparison above, and it only matters once the
origin's running count fills its vCPUs. `io` keeps a process local under any load.

### Pinning a process to a member

`FABRIC_SPAN_TARGET=NAME command < /dev/null` runs `command` on the member that advertised `NAME`, from a
shell in the origin. The name is the one in the member's `hello`. `fabric span` gives each member its
provider's name. It must match exactly one member, so two providers that share a name cannot be pinned. The first `FABRIC_SPAN_TARGET` entry in the environment the exec
passes on decides, and an empty value pins nothing. A pin decides before load, cost, `FABRIC_SPAN` and
`FABRIC_SPAN_COST`, and it uses only the members and exports the span already has.

- The origin's own name keeps the process in the origin without inspecting its descriptors. The supervisor counts `target-local`.
- One other member's name sends the process there whatever the load. The supervisor counts `target`.
- Any other outcome fails the exec in its caller with `EPERM`, which a shell reports as status 126, after one line on the caller's stderr that starts `fabric-span: FABRIC_SPAN_TARGET=NAME:`. The command runs on no member. The supervisor counts `target-refused`.

An exec is refused when no member or more than one member has the name, and when any fact in the list above
would keep it local: stdin that is not `/dev/null` or a drained pipe, an inherited descriptor above 2, a
terminal, a path shorter than `/.s`, `/dev/shm` or `/span-local`, credentials or a frame the wire cannot
carry. An output pipe does not refuse it, as with `FABRIC_SPAN=remote`. A pinned process whose member
could not start it ends with status 126 and the member's error on stderr. Its stub does not run it in the
origin. A process lost with its member dies by `SIGKILL` and is not placed again, pinned or not.

A path that names no executable file is left to the kernel, so a shell that tries each `PATH` directory
reads one refusal, at the program it finds. The pin stays in the environment the process passes on. On
another member that changes nothing, because only the origin places execs. In the origin every later exec
of the shell that exported it is pinned too.

### Declared heavy jobs

A hint says how much CPU a process will use, not how many vCPUs. Two jobs that start in the same millisecond
have loaded nothing yet, so load cannot tell them apart. When the hinted work is at least 100 times the
offload overhead, a wrong guess about where it runs costs at most 1% of the work, so Span assumes the process
may fill a member and balances such jobs by count. The overhead is the estimate the cost model already
keeps, the smoothed setup plus its deviation, or 150 ms before the first remote exit. The floor is 100 times
that: 15 s at first, and lower once a remote exit measures a smaller overhead.

An exec declares a heavy job when its first `FABRIC_SPAN_COST` entry is `cpu:D` with D at or above the floor
and differs from the first such entry in the environment its calling process started with, which the
supervisor reads from `/proc/PID/environ`. Only a hint at or above the floor causes that read. The
children of a declared job inherit the hint, so they declare nothing and follow the ordinary rule: the
declared job lasts as long as the process that declared it. An unreadable start environment declares nothing.
A process that overwrites its own environment in place changes what `/proc/PID/environ` shows, and so changes what
counts as its start hint.
A user marks each heavy job with the same hint and names no machine, for example
`FABRIC_SPAN_COST=cpu:10m make build & FABRIC_SPAN_COST=cpu:10m pnpm test &`.

A declaration replaces the free-vCPU rule and nothing else. It goes to the origin or to the other
members, whichever has the smaller share of live declared jobs per vCPU: the origin's over its vCPUs, against
the other members' over the vCPUs in the last `capacity` frame. The origin wins a tie. With a 20 vCPU origin
and 40 vCPUs elsewhere, three declared jobs go to the origin, the others, the others. Without peer capacity
a declared job stays local. The count is of declared jobs, not of load. A declared job kept here counts
until its process exits. One placed elsewhere counts until its exit arrives, which a lost member also sends.
The `reasons=` line names the outcomes `declared-local` and `declared-remote`. Every fact in the list
above, `FABRIC_SPAN=local`, `FABRIC_SPAN=remote` and `FABRIC_SPAN_COST=io` still decide first. The hub gives
a placed process to the member with the most free vCPUs, counting the load that member last reported and what
the hub has sent it since, so declared jobs sent away in a row go to different members when several are free. A placed process that sleeps is not part of that load, so when more placed processes are alive on a member than its load shows, the hub counts those instead.

Each member inspects at most four exec notifications at a time across its roots.
Before substituting the stub path it checks the notification is still valid and
checks and reserves capacity under the member lock.

`/proc/self/exe` is sent as the caller's own executable, because BusyBox runs its applets that way. Any other path under `/proc` stays local.

## Running separate jobs in one guest

Every native member has the launcher `/usr/local/bin/fabric-job`. It runs one command apart from the other jobs in that guest:

```sh
FABRIC_SPAN_COST=cpu:10m fabric-job --memory-mib 8192 --user runner --disk /home/runner/_work -- /path/to/command </dev/null
```

- The job sees only its own processes, and System V IPC is private.
- Its root is a private writable copy of the guest's whole image, so it can change shared caches without affecting others. The guest's mounts, disks and scratch directories are not in it.
- `--bind SRC:DST[:ro]` adds a file or directory of the guest, such as one job's folder on an export.
- It has its own network namespace, so two jobs can listen on the same port. In a guest with direct networking it reaches the internet and the guest's DNS server over IPv4. Private networks, the host, the guest and the other jobs are closed to it.
- `--isolated` leaves the job only its own loopback, also in a guest with direct networking.
- `/tmp`, `/var/tmp` and each `--disk DIR` are directories directly on the work disk. The rest of the root is an overlay.
- `--cpus N` runs the job on N of the guest's cores, those the fewest jobs use. Every tool then plans its work for N cores. Without it, several test suites side by side each start work for the whole guest.
- Past the required `--memory-mib` the kernel ends this job only. `--pids` bounds its processes and threads.
- It has its own user namespace. `--user` names a user of the image, by default `runner`, and `root` works like in a container: it has no power outside the job. Keyrings and per-user limits are the job's own. Files under `--bind` keep owners the job does not know, so it can write there only where others may.
- Everything it started ends with it, and its files are removed. The next job removes the files of one whose launcher was killed.
- The exit status is the command's, 128 plus the signal that ended it, 126 or 127 when it cannot start, 125 when the launcher fails and 2 for wrong arguments.

Start it as root, so the Span needs an image whose user is root. Span places the launcher like any other command, and the job stays on that member.

`test/job-proof.sh` checks all of this in a native guest that runs the CI image, including a second job that looks for the first one's secret.

### A project's setup

A job can start on the result of its project's setup instead of the bare image:

```sh
fabric-job --memory-mib 8192 --layers /layers --base sha256:IMAGE --project /path/to/checkout \
  --setup ci/setup.sh --setup-file package-lock.json -- npm test </dev/null
```

`ci/setup.sh` runs once, as root, in a job of its own on the image. What it changed becomes a read-only layer between the image and the private files of every later job with the same key. The key is the SHA-256 of the image's ID, the architecture, and the name, executable bit and bytes of the script and each `--setup-file`.

- The setup sees only the script and the named files, in `/fabric/setup`, and has the guest's network. It gets a clean environment, no input, and none of the files the calling job had open. The caller's memory and process limits apply to it.
- Jobs cannot see the store. The launcher computes the key from the copies it hands to the setup, so a changed script or lockfile can only make a layer under its own key.
- Files in `/tmp`, `/var/tmp`, `/run` and `/fabric` are not kept, nor are `/etc/hosts`, `/etc/resolv.conf` and `/etc/machine-id`. A setup leaves variables for later jobs in `/etc/environment`, one `NAME=value` per line. A variable that the caller sets stays, except `PATH`. `HOME` is always the user's.
- Jobs that need the same missing layer wait for the one that makes it, on every guest that shares the store. If that setup fails, runs out of memory or finds the store full, they fail with it and show its log. On another guest a full store cannot pass that on, and the setup runs once more there. The next job tries again. A cancelled or killed setup keeps nothing, and a waiting job takes over.
- `--layers` is a directory that outlives the guest. In a live Span it is in the machine store, which the provider mounts at `/fabric/machine`. A Fabric export works too. `keys/KEY` leads to `blobs/DIGEST`, a tar with the image's owners, hard links, deleted files and replaced directories. `logs/KEY` is the output of the last setup. Two providers of one machine share the store but no locks. Then a setup can run twice, and both results are whole. A guest checks the digest while it unpacks the tar on its work disk, once.
- A store keeps up to 64 GiB and drops the layers unused for longest. A guest drops its unused copies when less than a quarter of its work disk is free.

A setup must not depend on anything it does not name. The network is the exception: a download without a fixed version is whatever it was when the layer was made.

`test/layer-proof.sh` checks this in one native guest, and `test/layer-attack.sh` checks setups that break things or run out of room. `test/layer-span-proof.sh` checks it on two members that share only an export.

### A job's network

`job_network_linux.go` gives each job a veth pair and one address from 10.0.2.128/25, on QEMU's user network. The guest routes between the pair and `eth0` and answers QEMU's ARP requests for the job. No address is translated, so the connection gate on the host sees which job opens a connection and gives each its own turn. [Connection limit](../../docs/operators/providers.md#limit-what-a-provider-admits)

The guest's routing rules close the private networks. The job has the same routes, which make a refused connection fail at once, but they are not the barrier: an unprivileged socket bound to the interface with `SO_BINDTODEVICE` ignores them.

The guest kernel needs `CONFIG_VETH` and `CONFIG_IP_MULTIPLE_TABLES`. On an older guest image a job with direct networking fails with status 125 and names the missing feature. A guest has room for 126 such jobs at once. Apple Virtualization uses another network, so a job in a direct guest on a Mac is refused. Without direct networking a job has only its own loopback.

The rules match the job's address. A job cannot take another, because its network namespace belongs to the guest and the job's root has no power there: no raw or packet sockets, and no change to an address, a route or a setting. Nor can root in a job listen on ports below 1024.

Public addresses stay reachable, public DNS servers among them. So does a public address of the host itself, if it has one.

`test/job-network.test.mjs` tries each way out in a real guest.

## Build and test

`node scripts/build-span.mjs [dist]` builds `fabric-span` and the static `span-stub` and `span-start` binaries in `dist/span/linux-arm64` and `dist/span/linux-amd64`, and records every SHA-256 in `dist/span/manifest.json`. The Go build uses the `span_shim` tag to embed the shims for its architecture. A host with no x86-64 C compiler, Zig or Docker skips the linux/amd64 agent and leaves it out of the manifest. A preview refuses to pack without it. Linux hosts without Go use the pinned Go image from the native VM recipe when Docker is available. Direct Linux `go build` and `go test` without that tag use the Go stub and `__start` role. The distributed artifacts always embed the C programs. The binary is not in the VM image. The hub sends the binary over the member job's stdin before the first control frame.

`go test ./...` checks the frame codec and the placement rule on any host. `test/span-agent.test.mjs` runs `test/guest-proof.sh` in a native guest, and `test/rstest/federation/span-agent-wasm.test.mjs` runs it in a Wasm guest. Both need Go or Docker on Linux, and the native test also skips without a usable native VM. The proof builds `test/spawn-caller.c` statically when the host can and then checks 1,000 redirected spawns each through `posix_spawn`, `clone(CLONE_VM)` and a path in read-only memory.

For cross-host verification, build the same CLI and agent on two physical Linux ARM64 hosts, stage the same native KVM image on both, then run from the origin:

```sh
node scripts/span-two-host.mjs --build "$PWD" --listen "$ORIGIN_IPV4" \
  --peer "$PEER_SSH" --peer-build "$PEER_CHECKOUT" --peer-listen "$PEER_IPV4" \
  --out ./span-two-host-run
```

Use non-loopback addresses on a shared wired link. SSH from the origin to the peer must work without a prompt; `--peer-node` can name the peer's Node executable when it is not on the noninteractive PATH. The harness pins the `arm64` image on both hosts; use `--image-variant arm64-64k` to test that image instead. It hashes the selected image, CLI, agent and Linux ARM64 transport helpers on both hosts. It starts temporary providers, records guest placement and transfer endpoints, and reports cleanup separately without changing installed services.

The probes check stdin ownership and descriptor type, next-command progress during orphaned output, and the SHA-256 of 200,000 flushed lines. A separate teardown probe kills one origin stub and checks its peer's process exit and reaping. The default placement probe keeps a burst of workers live together and checks placement by load without forcing it. Timings are observations, not pass/fail thresholds.

`test/two-host/node-stdio.mjs` runs under an ARM64 Linux Span with Node installed. It starts ordinary Node children with piped stdio, checks their executing guest, sends and receives more than a credit window, waits for stderr EOF before signaling the child, and cancels one detached group while another completes. It also checks that a child with an IPC descriptor stays with its parent. For a local Linux correctness run, use `span-proof hub-local --agent ./fabric-span --cpus 1,24 -- node node-stdio.mjs`.

For the persistent-session proof, add `--persistent-probe native/span/test/two-host/persistent.mjs`.
It verifies on the still-running peer that aborting a command kills its detached descendant and does not
kill a process belonging to an earlier command. To also exercise a representative shared-file workload,
pass `--workload-archive /path/to/source.tar`; twelve workers compress the archive by default placement
and the origin independently decompresses and verifies all twelve outputs against the host's source digest.

## What it does not do

- It does not place an exec that BusyBox ash runs inside the shell without exec'ing. The native guest's ash does that for some applets named without a path, such as `sleep`, `cat`, `head` and `sha256sum`.
- An EOF pipe on another member is a new pipe: a process that later reopens the original pipe for writing through `/proc` reaches nobody.
- It reports a remote process's exit once its stdout and stderr reach end of file. A background descendant that keeps them open delays the exit.
- A remote process starts with default signal dispositions. The stub does not forward a signal that its own process started with ignored.
- `/proc/PID/exe` of a stub names `/.s`.
- The supervisor needs root in the guest to mount `/.s`. Without it every exec runs locally.
- A span started inside a span runs all its execs where they are. The outer span keeps placing processes. A program inside a span cannot install its own seccomp listener, since the kernel allows one per filter tree and fails the second with `EBUSY`.
- When the member that runs the supervisor dies, every later exec in its tree fails with `ENOSYS`, since the kernel answers a notification without a listener that way. In a span the member is its guest job, so its death ends the job.
- The stub and credential trampoline are static C binaries built by `scripts/build-span.mjs`; `scripts/build-native.mjs` runs that build, and `span/manifest.json` publishes their digests. The Go member embeds the two binaries so the FUSE stub and exec trampoline match the agent. The C stub uses three tasks, including two descriptor writer threads. The single-host comparison records stub and member process measurements. The old Go stub held about 7.5 MB RSS and six to eight tasks per process and could fail when `RLIMIT_NPROC` had no room for Go threads.
- A remote process's stdout and stderr are separate pipes, so with `2>&1` their order across the two is lost.
- A spawn has no deadline. A hub that never answers holds the caller until the member stops.
- The export owner grants a shared writable mapping to one guest page cache at a time. The claim survives the bind grant deadline while the job remains bound. A second native SQLite WAL client receives `SQLITE_IOERR_SHMMAP` while the first member holds the index mapping. Before mapping claims, six runs at `4288c231` left one row after a reader on the other host held a transaction while the writer committed 3,000 to 4,355 rows. A rollback journal retained the rows. The [Span limits record](../../demos/cluster/results/span-limits-2026-12-13.json) holds the runs.
- The export owner places each append write at EOF. A large guest write can span multiple 9P writes, and other members can append between those writes.
